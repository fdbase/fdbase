//! Extension package installer, TUF-Lite registry verifier, and local manifest scanner
//! backed by PG17 `installed_extensions` (ADR-0013 P0-2).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::{DateTime, Utc};
use fdbase_core::audit::AuditService;
use fdbase_ext::{
    FDBPKG_MANIFEST_FILENAME, FdbpkgLimits, ManifestV2, RegistryIndexSnapshot, RegistryTrustStore,
    TufLiteVerifier, WireHub, extract_fdbpkg_safely, fetch_verified_snapshot,
    verify_and_validate_fdbpkg,
};
use fdbase_platform::db::DbPool;
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_proto::{AppError, Principal, Role, UserId};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use utoipa::ToSchema;

const MAX_REMOTE_FDBPKG_BYTES: usize = 50 * 1024 * 1024;
const REMOTE_DOWNLOAD_TIMEOUT_SECS: u64 = 30;

/// Installed external extension record persisted in PG17 `installed_extensions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InstalledExtensionRecord {
    pub id: String,
    pub slug: String,
    pub version: String,
    pub manifest_schema_version: String,
    pub manifest: ManifestV2,
    pub source_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    pub installed_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload for `POST /api/v1/extensions/install`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InstallExtensionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_index_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_sig_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_snapshot_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_snapshot_sig_b64: Option<String>,
    #[serde(default)]
    pub registry_public_keys: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_id: Option<String>,
    #[serde(default)]
    pub last_seen_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ManifestV2>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
}

/// Response payload for `POST /api/v1/extensions/install`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InstallExtensionResponse {
    pub extension: InstalledExtensionRecord,
    pub extracted_files: Vec<String>,
}

/// Response payload for `DELETE /api/v1/extensions/{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UninstallExtensionResponse {
    pub id: String,
    pub slug: String,
    pub uninstalled: bool,
    pub disconnected_wire: bool,
    pub removed_files: bool,
}

struct PreparedInstall {
    manifest: ManifestV2,
    source_kind: String,
    package_sha256: Option<String>,
    signature_key_id: Option<String>,
    install_path: Option<String>,
    extracted_files: Vec<String>,
}

/// Manages extension installation, verification, extraction, uninstall, and local dev rescan.
#[derive(Debug, Clone)]
pub struct ExtensionInstallerService {
    db: DbPool,
    data_dir: PathBuf,
    extensions_dir: PathBuf,
    audit: AuditService,
}

impl ExtensionInstallerService {
    #[must_use]
    pub fn new(db: DbPool, data_dir: PathBuf, audit: AuditService) -> Self {
        let extensions_dir = data_dir.join("extensions");
        Self {
            db,
            data_dir,
            extensions_dir,
            audit,
        }
    }

    /// Installs or upgrades an external extension from a verified `.fdbpkg`, TUF-Lite signed
    /// registry snapshot, or validated local dev/MCP manifest.
    pub async fn install(
        &self,
        principal: &Principal,
        req: InstallExtensionRequest,
    ) -> Result<InstallExtensionResponse, AppError> {
        if !matches!(principal.role, Role::Owner | Role::Admin) {
            return Err(AppError::Forbidden(
                "organization owner or admin role is required to install extensions".into(),
            ));
        }

        let limits = FdbpkgLimits::default();
        let prep = if req.package_base64.is_some()
            || (req.registry_index_url.is_some() && req.registry_sig_url.is_some())
            || (req.registry_snapshot_base64.is_some() && req.registry_snapshot_sig_b64.is_some())
        {
            self.prepare_package_or_registry(&req, &limits).await?
        } else if let Some(manifest) = req.manifest {
            manifest.validate()?;
            let kind = match req.source_kind.as_deref().unwrap_or("local_dev") {
                "local_dev" => "local_dev",
                "mcp" => "mcp",
                other => {
                    return Err(AppError::BadRequest(format!(
                        "manifest-only install requires source_kind 'local_dev' or 'mcp', got '{other}'"
                    )));
                }
            };
            PreparedInstall {
                manifest,
                source_kind: kind.to_string(),
                package_sha256: None,
                signature_key_id: None,
                install_path: req.install_path,
                extracted_files: Vec::new(),
            }
        } else {
            return Err(AppError::BadRequest(
                "install requires package_base64, registry_index_url+registry_sig_url, or manifest"
                    .into(),
            ));
        };

        let record = self
            .upsert_installed_record(
                &prep.manifest,
                &prep.source_kind,
                prep.package_sha256.as_deref(),
                prep.signature_key_id.as_deref(),
                prep.install_path.as_deref(),
                Some(principal.user_id),
            )
            .await?;

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "extension.installed",
                "extension",
                Some(&record.id),
                json!({
                    "id": record.id,
                    "slug": record.slug,
                    "version": record.version,
                    "source_kind": record.source_kind,
                    "package_sha256": record.package_sha256,
                    "signature_key_id": record.signature_key_id,
                    "extracted_file_count": prep.extracted_files.len(),
                }),
                None,
            )
            .await?;

        Ok(InstallExtensionResponse {
            extension: record,
            extracted_files: prep.extracted_files,
        })
    }

    /// Uninstalls an extension by ID or slug, disconnects any live Wire session, cleans its
    /// `plugin_states` toggles, and removes extracted files confined under `<data_dir>/extensions`.
    pub async fn uninstall(
        &self,
        principal: &Principal,
        id_or_slug: &str,
        wire: &WireHub,
    ) -> Result<UninstallExtensionResponse, AppError> {
        if !matches!(principal.role, Role::Owner | Role::Admin) {
            return Err(AppError::Forbidden(
                "organization owner or admin role is required to uninstall extensions".into(),
            ));
        }

        let target = id_or_slug.trim();
        if target.is_empty() {
            return Err(AppError::BadRequest(
                "extension id must not be empty".into(),
            ));
        }

        let record = self.find_installed(target).await?.ok_or_else(|| {
            AppError::NotFound(format!("installed extension '{target}' not found"))
        })?;

        let disconnected_wire = !wire.disconnect_plugin(&record.id).await.is_empty()
            || (record.slug != record.id && !wire.disconnect_plugin(&record.slug).await.is_empty());

        sqlx::query(
            "DELETE FROM plugin_states WHERE org_id = $1 AND (plugin_id = $2 OR plugin_id = $3)",
        )
        .bind(principal.org_id.as_uuid())
        .bind(&record.id)
        .bind(&record.slug)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("clean plugin_states on uninstall: {err}")))?;

        sqlx::query("DELETE FROM installed_extensions WHERE id = $1")
            .bind(&record.id)
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("delete installed_extensions: {err}")))?;

        let removed_files = record
            .install_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|p| remove_confined_dir(&self.extensions_dir, Path::new(p)));

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "extension.uninstalled",
                "extension",
                Some(&record.id),
                json!({
                    "id": record.id,
                    "slug": record.slug,
                    "disconnected_wire": disconnected_wire,
                    "removed_files": removed_files,
                }),
                None,
            )
            .await?;

        Ok(UninstallExtensionResponse {
            id: record.id,
            slug: record.slug,
            uninstalled: true,
            disconnected_wire,
            removed_files,
        })
    }

    /// Lists all persisted external extensions ordered by ID.
    pub async fn list_installed(&self) -> Result<Vec<InstalledExtensionRecord>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, slug, version, manifest_schema_version, manifest_json, source_kind,
                   package_sha256, signature_key_id, install_path, installed_at, updated_at
            FROM installed_extensions
            ORDER BY id ASC
            "#,
        )
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("list installed_extensions: {err}")))?;

        let mut records = Vec::with_capacity(rows.len());
        for row in rows {
            match decode_installed_row(&row) {
                Ok(rec) => records.push(rec),
                Err(err) => tracing::warn!(
                    error = format!("{err:#}"),
                    "skipping malformed installed_extensions row"
                ),
            }
        }
        Ok(records)
    }

    /// Scans `<data_dir>/extensions/*` and `<data_dir>/plugins/*` for canonical
    /// `fdbase-extension.json` (plus legacy `manifest.json`/`plugin.json`) and syncs valid
    /// manifests into PG17 `installed_extensions`.
    pub async fn sync_local_manifests(
        &self,
        installed_by: Option<UserId>,
    ) -> Result<Vec<ManifestV2>, AppError> {
        let discovered = scan_valid_local_manifests(&self.data_dir);
        let mut synced = Vec::with_capacity(discovered.len());
        for (manifest, dir_path) in discovered {
            let install_path = dir_path.to_string_lossy().to_string();
            self.upsert_installed_record(
                &manifest,
                "local_dev",
                None,
                None,
                Some(&install_path),
                installed_by,
            )
            .await?;
            synced.push(manifest);
        }
        Ok(synced)
    }

    async fn prepare_package_or_registry(
        &self,
        req: &InstallExtensionRequest,
        limits: &FdbpkgLimits,
    ) -> Result<PreparedInstall, AppError> {
        let mut expected_sha256 = req.expected_sha256.clone();
        let mut public_key = req.public_key.clone();
        let mut signature_b64 = req.signature_b64.clone();
        let mut signature_key_id = req.signature_key_id.clone();
        let mut source_kind = req
            .source_kind
            .clone()
            .unwrap_or_else(|| "package".to_string());
        let mut archive_bytes =
            match req.package_base64.as_deref() {
                Some(b64) => Some(BASE64_STANDARD.decode(b64.trim()).map_err(|err| {
                    AppError::BadRequest(format!("invalid package_base64: {err}"))
                })?),
                None => None,
            };

        let verified_snapshot: Option<RegistryIndexSnapshot> =
            if let (Some(snap_b64), Some(snap_sig)) = (
                req.registry_snapshot_base64.as_deref(),
                req.registry_snapshot_sig_b64.as_deref(),
            ) {
                let trust = build_trust_store(&req.registry_public_keys)?;
                let raw = BASE64_STANDARD.decode(snap_b64.trim()).map_err(|err| {
                    AppError::BadRequest(format!("invalid registry_snapshot_base64: {err}"))
                })?;
                Some(TufLiteVerifier::verify_snapshot_bytes(
                    &raw,
                    snap_sig.trim(),
                    &trust,
                    req.last_seen_seq,
                    Utc::now(),
                )?)
            } else if let (Some(index_url), Some(sig_url)) = (
                req.registry_index_url.as_deref(),
                req.registry_sig_url.as_deref(),
            ) {
                let trust = build_trust_store(&req.registry_public_keys)?;
                Some(
                    fetch_verified_snapshot(index_url, sig_url, &trust, req.last_seen_seq, false)
                        .await?,
                )
            } else {
                None
            };

        if let Some(snapshot) = verified_snapshot {
            let target = req.package_id.as_deref().ok_or_else(|| {
                AppError::BadRequest("package_id is required for registry installs".into())
            })?;
            let entry = snapshot
                .entries
                .iter()
                .find(|e| e.id == target || e.slug == target)
                .ok_or_else(|| {
                    AppError::NotFound(format!(
                        "package '{target}' not found in verified registry snapshot"
                    ))
                })?;
            let kid = entry
                .key_id
                .clone()
                .unwrap_or_else(|| snapshot.key_id.clone());
            let key_pem = req.registry_public_keys.get(&kid).cloned().ok_or_else(|| {
                AppError::Forbidden(format!(
                    "missing public key for verified registry key_id '{kid}'"
                ))
            })?;
            if archive_bytes.is_none() {
                archive_bytes = Some(download_remote_fdbpkg(&entry.download_url).await?);
            }
            expected_sha256 = Some(entry.sha256.clone());
            signature_b64 = Some(entry.signature_b64.clone());
            public_key = Some(key_pem);
            signature_key_id = Some(kid);
            source_kind = "registry".to_string();
        }

        let bytes = archive_bytes.ok_or_else(|| {
            AppError::BadRequest("missing .fdbpkg bytes for package/registry install".into())
        })?;
        let verified = verify_and_validate_fdbpkg(
            &bytes,
            expected_sha256.as_deref(),
            public_key.as_deref(),
            signature_b64.as_deref(),
            limits,
        )?;
        let dest_dir = self.extensions_dir.join(&verified.manifest.slug);
        if dest_dir.exists() {
            let _ = fs::remove_dir_all(&dest_dir);
        }
        let extracted = extract_fdbpkg_safely(&bytes, &dest_dir, limits)?;
        Ok(PreparedInstall {
            manifest: extracted.manifest,
            source_kind,
            package_sha256: Some(extracted.archive_sha256),
            signature_key_id,
            install_path: Some(dest_dir.to_string_lossy().to_string()),
            extracted_files: extracted.files,
        })
    }

    async fn find_installed(
        &self,
        id_or_slug: &str,
    ) -> Result<Option<InstalledExtensionRecord>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, slug, version, manifest_schema_version, manifest_json, source_kind,
                   package_sha256, signature_key_id, install_path, installed_at, updated_at
            FROM installed_extensions
            WHERE id = $1 OR slug = $1
            LIMIT 1
            "#,
        )
        .bind(id_or_slug)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("query installed_extensions: {err}")))?;

        row.as_ref().map(decode_installed_row).transpose()
    }

    async fn upsert_installed_record(
        &self,
        manifest: &ManifestV2,
        source_kind: &str,
        package_sha256: Option<&str>,
        signature_key_id: Option<&str>,
        install_path: Option<&str>,
        installed_by: Option<UserId>,
    ) -> Result<InstalledExtensionRecord, AppError> {
        let manifest_json = serde_json::to_value(manifest)
            .map_err(|err| AppError::Internal(format!("serialize manifest_json: {err}")))?;
        let row = sqlx::query(
            r#"
            INSERT INTO installed_extensions (
                id, slug, version, manifest_schema_version, manifest_json, source_kind,
                package_sha256, signature_key_id, install_path, installed_by, installed_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
            ON CONFLICT (id) DO UPDATE SET
                slug = EXCLUDED.slug,
                version = EXCLUDED.version,
                manifest_schema_version = EXCLUDED.manifest_schema_version,
                manifest_json = EXCLUDED.manifest_json,
                package_sha256 = COALESCE(EXCLUDED.package_sha256, installed_extensions.package_sha256),
                signature_key_id = COALESCE(EXCLUDED.signature_key_id, installed_extensions.signature_key_id),
                install_path = COALESCE(EXCLUDED.install_path, installed_extensions.install_path),
                updated_at = NOW()
            RETURNING id, slug, version, manifest_schema_version, manifest_json, source_kind,
                      package_sha256, signature_key_id, install_path, installed_at, updated_at
            "#,
        )
        .bind(&manifest.id)
        .bind(&manifest.slug)
        .bind(&manifest.version)
        .bind(&manifest.schema_version)
        .bind(&manifest_json)
        .bind(source_kind)
        .bind(package_sha256)
        .bind(signature_key_id)
        .bind(install_path)
        .bind(installed_by.map(|u| u.as_uuid()))
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "upsert installed_extensions '{}': {err}",
                manifest.id
            ))
        })?;
        decode_installed_row(&row)
    }
}

fn remove_confined_dir(extensions_dir: &Path, target: &Path) -> bool {
    let (Ok(root), Ok(dest)) = (fs::canonicalize(extensions_dir), fs::canonicalize(target)) else {
        return false;
    };
    dest.starts_with(&root) && dest != root && fs::remove_dir_all(&dest).is_ok()
}

fn build_trust_store(keys: &HashMap<String, String>) -> Result<RegistryTrustStore, AppError> {
    if keys.is_empty() {
        return Err(AppError::BadRequest(
            "registry_public_keys must contain at least one trusted Ed25519 key".into(),
        ));
    }
    let mut store = RegistryTrustStore::new();
    for (key_id, pem_or_b64) in keys {
        store.add_trusted_key(key_id, pem_or_b64)?;
    }
    Ok(store)
}

async fn download_remote_fdbpkg(url: &str) -> Result<Vec<u8>, AppError> {
    validate_outbound_url_with_dns(url, false)?;
    let client = build_safe_http_client(false, Duration::from_secs(REMOTE_DOWNLOAD_TIMEOUT_SECS))?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|err| AppError::Internal(format!("download fdbpkg: {err}")))?;
    if !resp.status().is_success() {
        return Err(AppError::BadRequest(format!(
            "remote fdbpkg download returned HTTP {}",
            resp.status()
        )));
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_REMOTE_FDBPKG_BYTES as u64)
    {
        return Err(AppError::BadRequest(
            "remote fdbpkg exceeds maximum allowed size".into(),
        ));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| AppError::Internal(format!("read fdbpkg stream: {err}")))?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_REMOTE_FDBPKG_BYTES {
            return Err(AppError::BadRequest(
                "remote fdbpkg exceeds maximum allowed size".into(),
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn col_err(col: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("read installed_extensions.{col}: {err}"))
}

fn decode_installed_row(row: &sqlx::postgres::PgRow) -> Result<InstalledExtensionRecord, AppError> {
    let manifest_json: serde_json::Value = row
        .try_get("manifest_json")
        .map_err(|e| col_err("manifest_json", e))?;
    let manifest: ManifestV2 = serde_json::from_value(manifest_json)
        .map_err(|e| AppError::Internal(format!("parse installed_extensions manifest: {e}")))?;
    Ok(InstalledExtensionRecord {
        id: row.try_get("id").map_err(|e| col_err("id", e))?,
        slug: row.try_get("slug").map_err(|e| col_err("slug", e))?,
        version: row.try_get("version").map_err(|e| col_err("version", e))?,
        manifest_schema_version: row
            .try_get("manifest_schema_version")
            .map_err(|e| col_err("manifest_schema_version", e))?,
        manifest,
        source_kind: row
            .try_get("source_kind")
            .map_err(|e| col_err("source_kind", e))?,
        package_sha256: row
            .try_get("package_sha256")
            .map_err(|e| col_err("package_sha256", e))?,
        signature_key_id: row
            .try_get("signature_key_id")
            .map_err(|e| col_err("signature_key_id", e))?,
        install_path: row
            .try_get("install_path")
            .map_err(|e| col_err("install_path", e))?,
        installed_at: row
            .try_get("installed_at")
            .map_err(|e| col_err("installed_at", e))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|e| col_err("updated_at", e))?,
    })
}

/// Scans `<data_dir>/extensions/*` and `<data_dir>/plugins/*` for canonical
/// `fdbase-extension.json` (falling back to `manifest.json`/`plugin.json`) and returns validated
/// `(ManifestV2, directory)` pairs.
pub(crate) fn scan_valid_local_manifests(data_dir: &Path) -> Vec<(ManifestV2, PathBuf)> {
    let mut found = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    for dir_name in ["extensions", "plugins"] {
        let Ok(entries) = fs::read_dir(data_dir.join(dir_name)) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            for manifest_name in [FDBPKG_MANIFEST_FILENAME, "manifest.json", "plugin.json"] {
                let manifest_path = path.join(manifest_name);
                let Ok(raw) = fs::read(&manifest_path) else {
                    continue;
                };
                match serde_json::from_slice::<ManifestV2>(&raw) {
                    Ok(manifest) => {
                        if let Err(err) = manifest.validate() {
                            tracing::warn!(path = %manifest_path.display(), error = format!("{err:#}"), "skipping invalid local extension manifest");
                            break;
                        }
                        if seen_ids.insert(manifest.id.clone()) {
                            found.push((manifest, path.clone()));
                        }
                        break;
                    }
                    Err(err) => {
                        tracing::warn!(path = %manifest_path.display(), error = %err, "skipping unparseable local extension manifest");
                        break;
                    }
                }
            }
        }
    }
    found.sort_by(|a, b| a.0.id.cmp(&b.0.id));
    found
}

#[cfg(test)]
#[path = "extension_installer_test.rs"]
mod tests;
