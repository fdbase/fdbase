//! L2 Fitout installation and RFC 7396 L4-vendor / L5-tenant overlay persistence service.

use std::collections::BTreeMap;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::{
    AppError, ApplyOverlayPatchRequest, FitoutAssetKind, FitoutInstallId, FitoutInstallStatus,
    FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest, OrgId, OverlayLayerKind,
    OverlayRevisionId, OverlayRevisionSummary, OverlayUpgradeResult, Principal, SpaceId,
};
use serde_json::{Map, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::overlay::{
    collect_leaf_key_paths, compute_effective_fitout, rfc7396_merge,
    scan_fitout_for_plaintext_secrets, validate_oklch_theme_tokens,
};

/// Upper bound on rows returned by fitout install and revision list queries.
pub const MAX_FITOUT_LIST_LIMIT: i64 = 200;

const MAX_PACK_ID_LEN: usize = 128;
const MAX_PACK_NAME_LEN: usize = 200;
const MAX_VERSION_LEN: usize = 64;
const MAX_REQUIRES_PLUGINS: usize = 64;

/// PostgreSQL 17 service managing declarative fitout installations and RFC 7396 overlay revisions.
#[derive(Debug, Clone)]
pub struct FitoutService {
    db: DbPool,
}

impl FitoutService {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }

    /// Validates a declarative [`FitoutManifestSpec`]: checks `pack_id`, `name`, `version`,
    /// OKLCH theme tokens, and enforces zero plaintext secrets.
    pub fn validate_manifest(manifest: &FitoutManifestSpec) -> Result<(), AppError> {
        let pack_id = manifest.pack_id.trim();
        if !is_valid_pack_id(pack_id) {
            return Err(AppError::BadRequest(
                "manifest pack_id must be 2..=128 chars using lowercase ASCII letters, digits, '.', '_', '-', or '/' without '..'".into(),
            ));
        }

        let name = manifest.name.trim();
        if name.is_empty() || name.len() > MAX_PACK_NAME_LEN {
            return Err(AppError::BadRequest(format!(
                "manifest name must be 1..={MAX_PACK_NAME_LEN} characters"
            )));
        }

        let version = manifest.version.trim();
        if !is_valid_version_tag(version) {
            return Err(AppError::BadRequest(format!(
                "manifest version must be 1..={MAX_VERSION_LEN} non-whitespace characters"
            )));
        }

        if manifest.requires_plugins.len() > MAX_REQUIRES_PLUGINS {
            return Err(AppError::BadRequest(format!(
                "manifest requires_plugins cannot exceed {MAX_REQUIRES_PLUGINS} entries"
            )));
        }
        for plugin in &manifest.requires_plugins {
            if plugin.trim().is_empty() {
                return Err(AppError::BadRequest(
                    "manifest requires_plugins must not contain empty entries".into(),
                ));
            }
        }

        if !(manifest.config_json.is_object() || manifest.config_json.is_null()) {
            return Err(AppError::BadRequest(
                "manifest config_json must be a JSON object or null".into(),
            ));
        }

        validate_oklch_theme_tokens(&manifest.theme_tokens)?;

        let config_findings = scan_fitout_for_plaintext_secrets(&manifest.config_json);
        if !config_findings.is_empty() {
            return Err(AppError::BadRequest(format!(
                "fitout manifest rejected: plaintext secret detected ({})",
                config_findings.join("; ")
            )));
        }

        let tokens_value = serde_json::to_value(&manifest.theme_tokens)
            .map_err(|err| AppError::Internal(format!("failed serializing theme_tokens: {err}")))?;
        let token_findings = scan_fitout_for_plaintext_secrets(&tokens_value);
        if !token_findings.is_empty() {
            return Err(AppError::BadRequest(format!(
                "fitout manifest rejected: plaintext secret detected in theme_tokens ({})",
                token_findings.join("; ")
            )));
        }

        Ok(())
    }

    /// Imports and installs (or upserts) a validated template, theme, or fitout manifest into a
    /// space, computes its initial `effective_json`, and records an `L4Vendor` revision.
    pub async fn import_fitout(
        &self,
        principal: &Principal,
        req: ImportFitoutRequest,
    ) -> Result<FitoutInstallSummary, AppError> {
        Self::validate_manifest(&req.manifest)?;

        let pack_id = req.manifest.pack_id.trim().to_string();
        let pack_name = req.manifest.name.trim().to_string();
        let version = req.manifest.version.trim().to_string();
        let asset_kind = req.manifest.asset_kind;
        let base_manifest_json = build_base_manifest_json(&req.manifest)?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting fitout tx: {err}")))?;

        let existing = sqlx::query(
            r#"
            SELECT id, l4_vendor_overlay_json, l5_tenant_overlay_json
            FROM fitout_installs
            WHERE org_id = $1 AND space_id = $2 AND pack_id = $3
            FOR UPDATE
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(req.space_id.as_uuid())
        .bind(&pack_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed checking existing fitout: {err}")))?;

        let (install_id, l4_overlay, l5_overlay) = match existing {
            Some(row) => {
                let id = FitoutInstallId::from_uuid(
                    row.try_get::<Uuid, _>("id")
                        .map_err(map_install_col_err("id"))?,
                );
                let l4: Value = row
                    .try_get("l4_vendor_overlay_json")
                    .map_err(map_install_col_err("l4_vendor_overlay_json"))?;
                let l5: Value = row
                    .try_get("l5_tenant_overlay_json")
                    .map_err(map_install_col_err("l5_tenant_overlay_json"))?;
                (id, l4, l5)
            }
            None => (
                FitoutInstallId::new(),
                Value::Object(Map::new()),
                Value::Object(Map::new()),
            ),
        };

        let effective_json =
            compute_effective_fitout(&base_manifest_json, &l4_overlay, &l5_overlay);

        let install_row = sqlx::query(
            r#"
            INSERT INTO fitout_installs (
                id, org_id, space_id, pack_id, pack_name, version, asset_kind,
                base_manifest_json, l4_vendor_overlay_json, l5_tenant_overlay_json,
                effective_json, status, installed_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            ON CONFLICT (space_id, pack_id) DO UPDATE
            SET pack_name = EXCLUDED.pack_name,
                version = EXCLUDED.version,
                asset_kind = EXCLUDED.asset_kind,
                base_manifest_json = EXCLUDED.base_manifest_json,
                effective_json = EXCLUDED.effective_json,
                status = EXCLUDED.status,
                installed_by = EXCLUDED.installed_by,
                updated_at = now()
            RETURNING id, org_id, space_id, pack_id, pack_name, version, asset_kind,
                      l5_tenant_overlay_json, effective_json, status, created_at, updated_at
            "#,
        )
        .bind(install_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(req.space_id.as_uuid())
        .bind(&pack_id)
        .bind(&pack_name)
        .bind(&version)
        .bind(asset_kind.as_str())
        .bind(&base_manifest_json)
        .bind(&l4_overlay)
        .bind(&l5_overlay)
        .bind(&effective_json)
        .bind(FitoutInstallStatus::Installed.as_str())
        .bind(principal.user_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed upserting fitout install: {err}")))?;

        let summary = row_to_install_summary(install_row)?;

        let revision_id = OverlayRevisionId::new();
        sqlx::query(
            r#"
            INSERT INTO fitout_overlay_revisions (
                id, org_id, space_id, install_id, layer, version_tag, patch_json, applied_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            "#,
        )
        .bind(revision_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(req.space_id.as_uuid())
        .bind(summary.id.as_uuid())
        .bind(OverlayLayerKind::L4Vendor.as_str())
        .bind(&version)
        .bind(&base_manifest_json)
        .bind(principal.user_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed recording initial fitout revision: {err}"))
        })?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing fitout import: {err}")))?;

        Ok(summary)
    }

    /// Lists fitout installations in a space (bounded to `MAX_FITOUT_LIST_LIMIT`).
    pub async fn list_installs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<FitoutInstallSummary>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, pack_id, pack_name, version, asset_kind,
                   l5_tenant_overlay_json, effective_json, status, created_at, updated_at
            FROM fitout_installs
            WHERE org_id = $1 AND space_id = $2
            ORDER BY updated_at DESC, created_at DESC
            LIMIT $3
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(MAX_FITOUT_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing fitout installs: {err}")))?;

        rows.into_iter().map(row_to_install_summary).collect()
    }

    /// Loads a single fitout installation by ID scoped to `principal.org_id`.
    pub async fn get_install(
        &self,
        principal: &Principal,
        install_id: FitoutInstallId,
    ) -> Result<FitoutInstallSummary, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, pack_id, pack_name, version, asset_kind,
                   l5_tenant_overlay_json, effective_json, status, created_at, updated_at
            FROM fitout_installs
            WHERE id = $1 AND org_id = $2
            "#,
        )
        .bind(install_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading fitout install: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("fitout install '{install_id}' not found")))?;

        row_to_install_summary(row)
    }

    /// Lists overlay patch revisions for a fitout installation (bounded to `MAX_FITOUT_LIST_LIMIT`).
    pub async fn list_revisions(
        &self,
        principal: &Principal,
        install_id: FitoutInstallId,
    ) -> Result<Vec<OverlayRevisionSummary>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, install_id, layer, version_tag, patch_json, created_at
            FROM fitout_overlay_revisions
            WHERE org_id = $1 AND install_id = $2
            ORDER BY created_at DESC
            LIMIT $3
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(install_id.as_uuid())
        .bind(MAX_FITOUT_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing overlay revisions: {err}")))?;

        rows.into_iter().map(row_to_revision_summary).collect()
    }

    /// Applies an RFC 7396 overlay patch at either the `L5Tenant` or `L4Vendor` layer.
    ///
    /// - `L5Tenant`: merges `patch_json` into `l5_tenant_overlay_json`, recomputes `effective_json`,
    ///   persists the updated install + revision.
    /// - `L4Vendor`: merges `patch_json` into `l4_vendor_overlay_json`, advances `version` to
    ///   `version_tag`, marks `status = upgraded`, and recomputes `effective_json` with existing
    ///   `l5_tenant_overlay_json` on top so every L5 tenant customization is preserved.
    pub async fn apply_overlay_patch(
        &self,
        principal: &Principal,
        install_id: FitoutInstallId,
        req: ApplyOverlayPatchRequest,
    ) -> Result<OverlayUpgradeResult, AppError> {
        validate_overlay_patch(&req)?;
        let version_tag = req.version_tag.trim().to_string();

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting overlay patch tx: {err}"))
        })?;

        let existing_row = sqlx::query(
            r#"
            SELECT space_id, version, status,
                   base_manifest_json, l4_vendor_overlay_json, l5_tenant_overlay_json
            FROM fitout_installs
            WHERE id = $1 AND org_id = $2
            FOR UPDATE
            "#,
        )
        .bind(install_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed loading fitout for patch: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("fitout install '{install_id}' not found")))?;

        let space_id = SpaceId::from_uuid(
            existing_row
                .try_get::<Uuid, _>("space_id")
                .map_err(map_install_col_err("space_id"))?,
        );
        let version_before: String = existing_row
            .try_get("version")
            .map_err(map_install_col_err("version"))?;
        let status_raw: String = existing_row
            .try_get("status")
            .map_err(map_install_col_err("status"))?;
        let current_status = FitoutInstallStatus::from_str(&status_raw)?;
        let base_manifest: Value = existing_row
            .try_get("base_manifest_json")
            .map_err(map_install_col_err("base_manifest_json"))?;
        let existing_l4: Value = existing_row
            .try_get("l4_vendor_overlay_json")
            .map_err(map_install_col_err("l4_vendor_overlay_json"))?;
        let existing_l5: Value = existing_row
            .try_get("l5_tenant_overlay_json")
            .map_err(map_install_col_err("l5_tenant_overlay_json"))?;

        let (new_l4, new_l5, version_after, new_status, vendor_keys_applied) = match req.layer {
            OverlayLayerKind::L5Tenant => {
                let merged_l5 = rfc7396_merge(&existing_l5, &req.patch_json);
                (
                    existing_l4,
                    merged_l5,
                    version_before.clone(),
                    current_status,
                    Vec::new(),
                )
            }
            OverlayLayerKind::L4Vendor => {
                let merged_l4 = rfc7396_merge(&existing_l4, &req.patch_json);
                let applied_keys = collect_leaf_key_paths(&req.patch_json);
                (
                    merged_l4,
                    existing_l5,
                    version_tag.clone(),
                    FitoutInstallStatus::Upgraded,
                    applied_keys,
                )
            }
        };

        let effective_json = compute_effective_fitout(&base_manifest, &new_l4, &new_l5);
        let tenant_l5_keys_preserved = collect_leaf_key_paths(&new_l5);

        let updated_row = sqlx::query(
            r#"
            UPDATE fitout_installs
            SET l4_vendor_overlay_json = $1,
                l5_tenant_overlay_json = $2,
                effective_json = $3,
                version = $4,
                status = $5,
                updated_at = now()
            WHERE id = $6 AND org_id = $7
            RETURNING id, org_id, space_id, pack_id, pack_name, version, asset_kind,
                      l5_tenant_overlay_json, effective_json, status, created_at, updated_at
            "#,
        )
        .bind(&new_l4)
        .bind(&new_l5)
        .bind(&effective_json)
        .bind(&version_after)
        .bind(new_status.as_str())
        .bind(install_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating fitout install: {err}")))?;

        let install = row_to_install_summary(updated_row)?;

        let revision_id = OverlayRevisionId::new();
        sqlx::query(
            r#"
            INSERT INTO fitout_overlay_revisions (
                id, org_id, space_id, install_id, layer, version_tag, patch_json, applied_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            "#,
        )
        .bind(revision_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(install_id.as_uuid())
        .bind(req.layer.as_str())
        .bind(&version_tag)
        .bind(&req.patch_json)
        .bind(principal.user_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed recording overlay patch revision: {err}"))
        })?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing overlay patch tx: {err}"))
        })?;

        Ok(OverlayUpgradeResult {
            install,
            version_before,
            version_after,
            vendor_keys_applied,
            tenant_l5_keys_preserved,
        })
    }

    /// Deletes all fitout installations (and cascades overlay revisions) for a space.
    pub async fn delete_space_fitouts(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        sqlx::query("DELETE FROM fitout_installs WHERE org_id = $1 AND space_id = $2")
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed deleting space fitouts: {err}")))?;
        Ok(())
    }
}

fn build_base_manifest_json(manifest: &FitoutManifestSpec) -> Result<Value, AppError> {
    let mut base_map = match &manifest.config_json {
        Value::Object(map) => map.clone(),
        Value::Null => Map::new(),
        _ => {
            return Err(AppError::BadRequest(
                "manifest config_json must be a JSON object or null".into(),
            ));
        }
    };

    if !manifest.theme_tokens.is_empty() {
        let tokens_val = serde_json::to_value(&manifest.theme_tokens)
            .map_err(|err| AppError::Internal(format!("failed serializing theme_tokens: {err}")))?;
        base_map.insert("theme_tokens".to_string(), tokens_val);
    }

    if !manifest.requires_plugins.is_empty() {
        let plugins_val = serde_json::to_value(&manifest.requires_plugins).map_err(|err| {
            AppError::Internal(format!("failed serializing requires_plugins: {err}"))
        })?;
        base_map.insert("requires_plugins".to_string(), plugins_val);
    }

    Ok(Value::Object(base_map))
}

fn validate_overlay_patch(req: &ApplyOverlayPatchRequest) -> Result<(), AppError> {
    if !is_valid_version_tag(req.version_tag.trim()) {
        return Err(AppError::BadRequest(format!(
            "overlay version_tag must be 1..={MAX_VERSION_LEN} non-whitespace characters"
        )));
    }

    let Some(patch_obj) = req.patch_json.as_object() else {
        return Err(AppError::BadRequest(
            "overlay patch_json must be a JSON object".into(),
        ));
    };

    let secret_findings = scan_fitout_for_plaintext_secrets(&req.patch_json);
    if !secret_findings.is_empty() {
        return Err(AppError::BadRequest(format!(
            "overlay patch rejected: plaintext secret detected ({})",
            secret_findings.join("; ")
        )));
    }

    if let Some(theme_val) = patch_obj.get("theme_tokens")
        && !theme_val.is_null()
    {
        let Some(token_obj) = theme_val.as_object() else {
            return Err(AppError::BadRequest(
                "overlay patch theme_tokens must be a JSON object or null".into(),
            ));
        };
        let mut tokens = BTreeMap::new();
        for (k, v) in token_obj {
            if v.is_null() {
                continue;
            }
            let Some(val_str) = v.as_str() else {
                return Err(AppError::BadRequest(format!(
                    "overlay patch theme_tokens.{k} must be a string or null"
                )));
            };
            tokens.insert(k.clone(), val_str.to_string());
        }
        validate_oklch_theme_tokens(&tokens)?;
    }

    Ok(())
}

fn is_valid_pack_id(pack_id: &str) -> bool {
    let bytes = pack_id.as_bytes();
    if bytes.len() < 2 || bytes.len() > MAX_PACK_ID_LEN {
        return false;
    }
    if pack_id.contains("..") || pack_id.starts_with('/') || pack_id.ends_with('/') {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|&b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b'/')
    })
}

fn is_valid_version_tag(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= MAX_VERSION_LEN
        && !version
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
}

fn row_to_install_summary(row: sqlx::postgres::PgRow) -> Result<FitoutInstallSummary, AppError> {
    let id = FitoutInstallId::from_uuid(
        row.try_get::<Uuid, _>("id")
            .map_err(map_install_col_err("id"))?,
    );
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_install_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_install_col_err("space_id"))?,
    );
    let pack_id: String = row
        .try_get("pack_id")
        .map_err(map_install_col_err("pack_id"))?;
    let pack_name: String = row
        .try_get("pack_name")
        .map_err(map_install_col_err("pack_name"))?;
    let version: String = row
        .try_get("version")
        .map_err(map_install_col_err("version"))?;
    let asset_kind_raw: String = row
        .try_get("asset_kind")
        .map_err(map_install_col_err("asset_kind"))?;
    let asset_kind = FitoutAssetKind::from_str(&asset_kind_raw)?;
    let status_raw: String = row
        .try_get("status")
        .map_err(map_install_col_err("status"))?;
    let status = FitoutInstallStatus::from_str(&status_raw)?;
    let effective_json: Value = row
        .try_get("effective_json")
        .map_err(map_install_col_err("effective_json"))?;
    let l5_overlay: Value = row
        .try_get("l5_tenant_overlay_json")
        .map_err(map_install_col_err("l5_tenant_overlay_json"))?;
    let l5_custom_keys = collect_leaf_key_paths(&l5_overlay);
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_install_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_install_col_err("updated_at"))?;

    Ok(FitoutInstallSummary {
        id,
        org_id,
        space_id,
        pack_id,
        pack_name,
        version,
        asset_kind,
        status,
        effective_json,
        l5_custom_keys,
        created_at,
        updated_at,
    })
}

fn row_to_revision_summary(row: sqlx::postgres::PgRow) -> Result<OverlayRevisionSummary, AppError> {
    let id = OverlayRevisionId::from_uuid(
        row.try_get::<Uuid, _>("id")
            .map_err(map_revision_col_err("id"))?,
    );
    let install_id = FitoutInstallId::from_uuid(
        row.try_get::<Uuid, _>("install_id")
            .map_err(map_revision_col_err("install_id"))?,
    );
    let layer_raw: String = row
        .try_get("layer")
        .map_err(map_revision_col_err("layer"))?;
    let layer = OverlayLayerKind::from_str(&layer_raw)?;
    let version_tag: String = row
        .try_get("version_tag")
        .map_err(map_revision_col_err("version_tag"))?;
    let patch_json: Value = row
        .try_get("patch_json")
        .map_err(map_revision_col_err("patch_json"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_revision_col_err("created_at"))?;

    Ok(OverlayRevisionSummary {
        id,
        install_id,
        layer,
        version_tag,
        patch_json,
        created_at,
    })
}

fn map_install_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading fitout_installs.{col}: {err}"))
}

fn map_revision_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| {
        AppError::Internal(format!(
            "failed reading fitout_overlay_revisions.{col}: {err}"
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::db::resolve_test_database_url;
    use fdbase_proto::{Role, SessionId, UserId};
    use serde_json::json;

    use super::*;

    #[test]
    fn validate_manifest_rejects_secrets_and_css_injection() {
        let mut bad_tokens = BTreeMap::new();
        bad_tokens.insert(
            "--bg".to_string(),
            "url(https://evil.test/x.png)".to_string(),
        );
        let bad_theme = FitoutManifestSpec {
            pack_id: "themes/bad-css".to_string(),
            name: "Bad Theme".to_string(),
            version: "1.0.0".to_string(),
            asset_kind: FitoutAssetKind::Theme,
            requires_plugins: Vec::new(),
            theme_tokens: bad_tokens,
            config_json: json!({}),
        };
        assert!(FitoutService::validate_manifest(&bad_theme).is_err());

        let leaked_manifest = FitoutManifestSpec {
            pack_id: "fitout/leaked".to_string(),
            name: "Leaked Fitout".to_string(),
            version: "1.0.0".to_string(),
            asset_kind: FitoutAssetKind::Fitout,
            requires_plugins: Vec::new(),
            theme_tokens: BTreeMap::new(),
            config_json: json!({"api_key": "sk-live-secret-12345"}),
        };
        assert!(FitoutService::validate_manifest(&leaked_manifest).is_err());
    }

    #[tokio::test]
    async fn pg17_fitout_import_l5_customization_and_l4_v1_1_upgrade_preserves_l5()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let schema_version = db.run_migrations(&migrations_dir, "0.6.0").await?;
        assert!(schema_version >= 21);

        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_id = SpaceId::new();
        let unique = Uuid::new_v4().simple().to_string();

        sqlx::query("INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("Fitout Org {unique}"))
            .bind(format!("fitout-org-{unique}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) \
             VALUES ($1, $2, $3, $4, $5, 'owner', 'active')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("fitout-{unique}@fdbase.local"))
        .bind("Fitout Owner")
        .bind("hash_placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, name, slug, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind("Fitout Test Space")
        .bind(format!("fitout-space-{unique}"))
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let principal = Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: format!("fitout-{unique}@fdbase.local"),
            display_name: "Fitout Owner".to_string(),
            session_id: SessionId::new(),
        };

        let svc = FitoutService::new(db.clone());

        // 1. Import fitout v1.0
        let mut theme_tokens = BTreeMap::new();
        theme_tokens.insert(
            "--brand-primary".to_string(),
            "oklch(0.62 0.18 250)".to_string(),
        );
        let installed = svc
            .import_fitout(
                &principal,
                ImportFitoutRequest {
                    space_id,
                    manifest: FitoutManifestSpec {
                        pack_id: "fitout/sales-crm".to_string(),
                        name: "Sales CRM Fitout".to_string(),
                        version: "1.0.0".to_string(),
                        asset_kind: FitoutAssetKind::Fitout,
                        requires_plugins: vec!["core.tables".to_string()],
                        theme_tokens,
                        config_json: json!({
                            "prompts": {
                                "sales_coach": "Vendor v1.0 sales coach"
                            },
                            "tables": {
                                "deals": {
                                    "stage": "open"
                                }
                            }
                        }),
                    },
                },
            )
            .await?;

        assert_eq!(installed.version, "1.0.0");
        assert_eq!(installed.status, FitoutInstallStatus::Installed);
        assert!(installed.l5_custom_keys.is_empty());
        assert_eq!(
            installed.effective_json["prompts"]["sales_coach"],
            json!("Vendor v1.0 sales coach")
        );

        // 2. Tenant applies L5 patch customizing `prompts.sales_coach` and `tables.deals.custom_field`
        let l5_result = svc
            .apply_overlay_patch(
                &principal,
                installed.id,
                ApplyOverlayPatchRequest {
                    layer: OverlayLayerKind::L5Tenant,
                    version_tag: "tenant-l5-1".to_string(),
                    patch_json: json!({
                        "prompts": {
                            "sales_coach": "Tenant L5 bespoke coach"
                        },
                        "tables": {
                            "deals": {
                                "custom_field": "enterprise_arr"
                            }
                        }
                    }),
                },
            )
            .await?;

        assert_eq!(
            l5_result.install.effective_json["prompts"]["sales_coach"],
            json!("Tenant L5 bespoke coach")
        );
        assert_eq!(
            l5_result.install.effective_json["tables"]["deals"]["custom_field"],
            json!("enterprise_arr")
        );
        assert_eq!(
            l5_result.tenant_l5_keys_preserved,
            vec![
                "prompts.sales_coach".to_string(),
                "tables.deals.custom_field".to_string()
            ]
        );

        // 3. Vendor upgrades with overlay v1.1 adding `tables.shipments` & updating `prompts.sales_coach`
        let upgrade = svc
            .apply_overlay_patch(
                &principal,
                installed.id,
                ApplyOverlayPatchRequest {
                    layer: OverlayLayerKind::L4Vendor,
                    version_tag: "1.1.0".to_string(),
                    patch_json: json!({
                        "prompts": {
                            "sales_coach": "Vendor v1.1 updated coach"
                        },
                        "tables": {
                            "shipments": {
                                "carrier": "dhl",
                                "status": "in_transit"
                            }
                        },
                        "theme_tokens": {
                            "--brand-accent": "oklch(0.71 0.15 160)"
                        }
                    }),
                },
            )
            .await?;

        assert_eq!(upgrade.version_before, "1.0.0");
        assert_eq!(upgrade.version_after, "1.1.0");
        assert_eq!(upgrade.install.status, FitoutInstallStatus::Upgraded);
        assert!(
            upgrade
                .vendor_keys_applied
                .contains(&"tables.shipments.carrier".to_string())
        );
        assert_eq!(
            upgrade.tenant_l5_keys_preserved,
            vec![
                "prompts.sales_coach".to_string(),
                "tables.deals.custom_field".to_string()
            ]
        );

        // Effective JSON has vendor's new `tables.shipments` AND still has tenant's L5 customizations!
        assert_eq!(
            upgrade.install.effective_json["tables"]["shipments"]["carrier"],
            json!("dhl")
        );
        assert_eq!(
            upgrade.install.effective_json["theme_tokens"]["--brand-accent"],
            json!("oklch(0.71 0.15 160)")
        );
        assert_eq!(
            upgrade.install.effective_json["prompts"]["sales_coach"],
            json!("Tenant L5 bespoke coach")
        );
        assert_eq!(
            upgrade.install.effective_json["tables"]["deals"]["custom_field"],
            json!("enterprise_arr")
        );

        // 4. Verify list/get/revisions & cleanup
        let listed = svc.list_installs(&principal, space_id).await?;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, installed.id);

        let fetched = svc.get_install(&principal, installed.id).await?;
        assert_eq!(fetched.version, "1.1.0");

        let revisions = svc.list_revisions(&principal, installed.id).await?;
        assert_eq!(revisions.len(), 3);

        svc.delete_space_fitouts(org_id, space_id).await?;
        assert!(svc.list_installs(&principal, space_id).await?.is_empty());

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
