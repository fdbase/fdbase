//! Local desktop zero-config bootstrap session & P2-2 portable encrypted backup/restore/sync routes.
//!
//! Pending Wave 2 route mounts (do not modify `lib.rs` / `openapi.rs` in Wave 1):
//! - `POST /api/v1/local/backups`                   -> `routes::local::create_encrypted_backup`
//! - `POST /api/v1/local/backups/verify-or-restore` -> `routes::local::verify_or_restore_backup`
//! - `POST /api/v1/local/backups/sync-remote`       -> `routes::local::sync_backup_to_remote`

use std::fs;
use std::path::{Component, Path};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::Utc;
use fdbase_proto::dto::auth::AuthResponse;
use fdbase_proto::{AppError, ErrorBody, Principal, Role};
use fdbase_updater::{
    BackupKdfParams, EncryptedBackupManifest, PgDumpBackupConfig, RemoteSyncReceipt,
    RestoreBackupReceipt, collect_local_blobs, create_encrypted_backup_bundle,
    decrypt_and_verify_backup_bundle, push_encrypted_backup_to_remote,
    restore_decrypted_bundle_to_dir, run_pre_upgrade_pg_dump, validate_backup_passphrase,
    write_encrypted_backup_file,
};
use serde::{Deserialize, Serialize};
use tracing::info;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{AuthPrincipal, extract_client_metadata};
use crate::error::ApiResult;
use crate::state::AppState;

const BOOTSTRAP_TOKEN_HEADER: &str = "x-fdbase-bootstrap-token";

fn require_org_admin(principal: &Principal) -> Result<(), AppError> {
    if matches!(principal.role, Role::Owner | Role::Admin) {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "organization owner or admin role is required".into(),
        ))
    }
}

/// Request payload for `POST /api/v1/local/backups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateEncryptedBackupRequest {
    /// User passphrase (>= 12 chars) used to derive the AES-256-GCM key via Argon2id.
    pub passphrase: String,
    /// Optional human-readable label for the source machine/instance.
    #[serde(default)]
    pub source_instance: Option<String>,
    /// Optional custom archive filename (must be a safe single filename without path separators).
    #[serde(default)]
    pub filename: Option<String>,
    /// Whether to include a live `pg_dump` snapshot when `DATABASE_URL` is configured (default true).
    #[serde(default = "default_true")]
    pub include_pg_dump: bool,
    /// Whether to include local `<data_dir>/blobs` files (default true).
    #[serde(default = "default_true")]
    pub include_blobs: bool,
}

const fn default_true() -> bool {
    true
}

/// Response returned by `POST /api/v1/local/backups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateEncryptedBackupResponse {
    pub backup_filename: String,
    pub backup_path: String,
    pub archive_size_bytes: u64,
    pub archive_sha256: String,
    pub manifest: EncryptedBackupManifest,
}

/// Mode for `POST /api/v1/local/backups/verify-or-restore`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BackupRestoreMode {
    VerifyOnly,
    Restore,
}

/// Request payload for `POST /api/v1/local/backups/verify-or-restore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VerifyOrRestoreBackupRequest {
    /// Passphrase used to derive the Argon2id decryption key.
    pub passphrase: String,
    /// Either a safe backup filename inside `<data_dir>/backups/` or inline base64 archive bytes.
    #[serde(default)]
    pub backup_filename: Option<String>,
    #[serde(default)]
    pub archive_b64: Option<String>,
    /// Whether to only verify integrity/checksums or restore blobs + PG dump onto disk.
    pub mode: BackupRestoreMode,
    /// Optional target directory under `<data_dir>/restores/` (defaults to a fresh timestamped dir).
    #[serde(default)]
    pub restore_subdir: Option<String>,
}

/// Response returned by `POST /api/v1/local/backups/verify-or-restore`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VerifyOrRestoreBackupResponse {
    pub verified: bool,
    pub mode: BackupRestoreMode,
    pub manifest: EncryptedBackupManifest,
    pub restore_receipt: Option<RestoreBackupReceipt>,
}

/// Request payload for `POST /api/v1/local/backups/sync-remote`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SyncBackupToRemoteRequest {
    /// Safe filename of an existing encrypted backup inside `<data_dir>/backups/`.
    pub backup_filename: String,
    /// HTTPS URL of the target self-hosted `fdbased` instance backup receive endpoint.
    pub remote_url: String,
    /// Bearer token for authenticating against the remote self-hosted `fdbased` instance.
    pub remote_bearer_token: String,
}

/// Exchanges the one-time local desktop bootstrap token for a standard Owner JWT session.
///
/// Only enabled when the server is running in `fdbase local` mode with a configured bootstrap
/// token. Enforces loopback-only `Host` header validation (anti-DNS-Rebinding) and constant-time
/// token verification.
#[utoipa::path(
    post,
    path = "/api/v1/local/bootstrap-session",
    tag = "Local",
    responses(
        (status = 200, description = "Issued local owner JWT session", body = AuthResponse),
        (status = 401, description = "Missing or invalid bootstrap token", body = ErrorBody),
        (status = 403, description = "Non-loopback Host header rejected", body = ErrorBody),
        (status = 404, description = "Local bootstrap endpoint disabled", body = ErrorBody)
    )
)]
pub async fn bootstrap_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<AuthResponse>> {
    let Some(expected_token) = state.local_bootstrap_token.as_deref() else {
        return Err(AppError::NotFound("local bootstrap endpoint is disabled".into()).into());
    };

    let host_header = headers
        .get(header::HOST)
        .and_then(|val| val.to_str().ok())
        .unwrap_or("");
    if !is_loopback_host(host_header) {
        return Err(AppError::Forbidden(
            "Host header must be a loopback address (127.0.0.1, [::1], or localhost)".into(),
        )
        .into());
    }

    let provided_token = headers
        .get(BOOTSTRAP_TOKEN_HEADER)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if provided_token.is_empty()
        || !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes())
    {
        return Err(AppError::Unauthorized("invalid local bootstrap token".into()).into());
    }

    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .auth
        .issue_local_owner_session(user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok(Json(resp))
}

/// Creates a portable AES-256-GCM encrypted backup archive (Argon2id key derivation) bundling the
/// local PG17 logical dump and `<data_dir>/blobs` with SHA-256 manifest checksums.
#[utoipa::path(
    post,
    path = "/api/v1/local/backups",
    tag = "Local",
    security(("bearer_auth" = [])),
    request_body = CreateEncryptedBackupRequest,
    responses(
        (status = 201, description = "Encrypted backup archive created", body = CreateEncryptedBackupResponse),
        (status = 400, description = "Invalid backup parameters", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn create_encrypted_backup(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateEncryptedBackupRequest>,
) -> ApiResult<(StatusCode, Json<CreateEncryptedBackupResponse>)> {
    require_org_admin(&principal)?;
    validate_backup_passphrase(&req.passphrase)?;

    let backups_dir = state.config.data_dir.join("backups");
    let backup_filename = match req.filename.as_deref() {
        Some(custom) => validate_safe_filename(custom)?,
        None => format!(
            "fdbase-backup-{}-{}.fdbk",
            Utc::now().format("%Y%m%dT%H%M%SZ"),
            &Uuid::new_v4().simple().to_string()[..8]
        ),
    };
    let output_path = backups_dir.join(&backup_filename);

    let pg_dump_bytes = if req.include_pg_dump {
        if let Some(ref db_url) = state.config.database_url {
            let tmp_dump = backups_dir.join(format!(".pgdump-{}.sql", Uuid::new_v4().simple()));
            let dump_res = run_pre_upgrade_pg_dump(&PgDumpBackupConfig {
                database_url: db_url.clone(),
                output_path: tmp_dump.clone(),
                pg_dump_bin: None,
            })
            .await;
            match dump_res {
                Ok(_receipt) => {
                    let bytes = fs::read(&tmp_dump).map_err(|err| {
                        AppError::Internal(format!("failed reading temporary pg_dump: {err}"))
                    })?;
                    let _ = fs::remove_file(&tmp_dump);
                    Some(bytes)
                }
                Err(err) => {
                    let _ = fs::remove_file(&tmp_dump);
                    return Err(err.into());
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let blobs = if req.include_blobs {
        collect_local_blobs(&state.config.data_dir.join("blobs"))?
    } else {
        std::collections::BTreeMap::new()
    };

    let source_instance = req
        .source_instance
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("fdbase-local")
        .to_string();

    let bundle = create_encrypted_backup_bundle(
        &source_instance,
        env!("CARGO_PKG_VERSION"),
        pg_dump_bytes.as_deref(),
        &blobs,
        &req.passphrase,
        BackupKdfParams::default(),
    )?;

    write_encrypted_backup_file(&output_path, &bundle.archive_bytes)?;

    info!(
        org_id = %principal.org_id,
        backup_filename = %backup_filename,
        archive_size_bytes = bundle.archive_bytes.len(),
        blob_count = bundle.manifest.blob_count,
        pg_dump_included = bundle.manifest.pg_dump_included,
        "created encrypted portable backup archive"
    );

    Ok((
        StatusCode::CREATED,
        Json(CreateEncryptedBackupResponse {
            backup_filename,
            backup_path: output_path.display().to_string(),
            archive_size_bytes: bundle.archive_bytes.len() as u64,
            archive_sha256: bundle.archive_sha256,
            manifest: bundle.manifest,
        }),
    ))
}

/// Verifies (and optionally restores) an AES-256-GCM encrypted backup archive, detecting wrong
/// passphrases, header/ciphertext tampering, and inner SHA-256 manifest mismatches.
#[utoipa::path(
    post,
    path = "/api/v1/local/backups/verify-or-restore",
    tag = "Local",
    security(("bearer_auth" = [])),
    request_body = VerifyOrRestoreBackupRequest,
    responses(
        (status = 200, description = "Backup verified or restored", body = VerifyOrRestoreBackupResponse),
        (status = 400, description = "Invalid backup input", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden, wrong passphrase, or tampered archive", body = ErrorBody)
    )
)]
pub async fn verify_or_restore_backup(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<VerifyOrRestoreBackupRequest>,
) -> ApiResult<Json<VerifyOrRestoreBackupResponse>> {
    require_org_admin(&principal)?;

    let archive_bytes = match (&req.backup_filename, &req.archive_b64) {
        (Some(fname), None) => {
            let safe_name = validate_safe_filename(fname)?;
            let path = state.config.data_dir.join("backups").join(safe_name);
            fs::read(&path).map_err(|err| {
                if err.kind() == std::io::ErrorKind::NotFound {
                    AppError::NotFound(format!("backup file '{}' not found", path.display()))
                } else {
                    AppError::Internal(format!("failed reading backup file: {err}"))
                }
            })?
        }
        (None, Some(raw_b64)) => STANDARD
            .decode(raw_b64.trim())
            .map_err(|err| AppError::BadRequest(format!("invalid archive_b64: {err}")))?,
        _ => {
            return Err(AppError::BadRequest(
                "specify exactly one of 'backup_filename' or 'archive_b64'".into(),
            )
            .into());
        }
    };

    let decrypted = decrypt_and_verify_backup_bundle(&archive_bytes, &req.passphrase)?;

    let restore_receipt = match req.mode {
        BackupRestoreMode::VerifyOnly => None,
        BackupRestoreMode::Restore => {
            let subdir = match req.restore_subdir.as_deref() {
                Some(s) => validate_safe_filename(s)?,
                None => format!("restore-{}", Utc::now().format("%Y%m%dT%H%M%SZ")),
            };
            let restore_root = state.config.data_dir.join("restores").join(subdir);
            Some(restore_decrypted_bundle_to_dir(&decrypted, &restore_root)?)
        }
    };

    Ok(Json(VerifyOrRestoreBackupResponse {
        verified: true,
        mode: req.mode,
        manifest: decrypted.manifest,
        restore_receipt,
    }))
}

/// Pushes an encrypted backup archive from `<data_dir>/backups/` to a remote self-hosted `fdbased`
/// instance over HTTPS with strict SSRF, TLS, and org-admin permission checks.
#[utoipa::path(
    post,
    path = "/api/v1/local/backups/sync-remote",
    tag = "Local",
    security(("bearer_auth" = [])),
    request_body = SyncBackupToRemoteRequest,
    responses(
        (status = 200, description = "Encrypted backup synced to remote instance", body = RemoteSyncReceipt),
        (status = 400, description = "Invalid sync request", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden, SSRF blocked, or non-HTTPS remote rejected", body = ErrorBody)
    )
)]
pub async fn sync_backup_to_remote(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<SyncBackupToRemoteRequest>,
) -> ApiResult<Json<RemoteSyncReceipt>> {
    require_org_admin(&principal)?;
    let safe_name = validate_safe_filename(&req.backup_filename)?;
    let path = state.config.data_dir.join("backups").join(&safe_name);
    let archive_bytes = fs::read(&path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::NotFound(format!("backup file '{safe_name}' not found"))
        } else {
            AppError::Internal(format!("failed reading backup '{safe_name}': {err}"))
        }
    })?;
    let archive_sha256 = fdbase_updater::sha256_hex(&archive_bytes);

    let receipt = push_encrypted_backup_to_remote(
        &req.remote_url,
        &req.remote_bearer_token,
        archive_bytes,
        &archive_sha256,
        false,
    )
    .await?;

    info!(
        org_id = %principal.org_id,
        backup_filename = %safe_name,
        remote_url = %receipt.remote_url,
        status_code = receipt.status_code,
        "synced encrypted backup archive to remote fdbased instance"
    );

    Ok(Json(receipt))
}

/// Validates a single filename segment (no path separators, `..`, or control characters).
pub(crate) fn validate_safe_filename(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        return Err(AppError::BadRequest(format!(
            "invalid filename '{trimmed}': must be a single safe filename"
        )));
    }
    let path = Path::new(trimmed);
    let mut comps = path.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_string()),
        _ => Err(AppError::BadRequest(format!(
            "invalid filename '{trimmed}': traversal segments are forbidden"
        ))),
    }
}

/// Validates that an HTTP `Host` header strictly targets a loopback authority
/// (`127.0.0.1`, `127.0.0.1:<port>`, `[::1]`, `[::1]:<port>`, `localhost`, `localhost:<port>`).
pub(crate) fn is_loopback_host(raw_host: &str) -> bool {
    let host = raw_host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if host == "127.0.0.1" || host == "[::1]" || host == "localhost" {
        return true;
    }
    for prefix in ["127.0.0.1:", "[::1]:", "localhost:"] {
        if let Some(port_str) = host.strip_prefix(prefix) {
            return !port_str.is_empty() && port_str.parse::<u16>().is_ok();
        }
    }
    false
}

/// Constant-time byte slice equality check to prevent timing side-channels on token verification.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use fdbase_platform::PlatformConfig;
    use tower::ServiceExt;

    use super::*;
    use crate::build_router;

    #[test]
    fn safe_filename_rejects_traversal_and_separators() {
        assert!(validate_safe_filename("fdbase-backup-2026.fdbk").is_ok());
        for bad in [
            "",
            ".",
            "..",
            "../secret.fdbk",
            "a/b.fdbk",
            "a\\b.fdbk",
            "a\0b",
        ] {
            assert!(
                matches!(validate_safe_filename(bad), Err(AppError::BadRequest(_))),
                "expected '{bad}' to be rejected"
            );
        }
    }

    #[test]
    fn loopback_host_check_blocks_dns_rebinding_hosts() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.0.0.1:8080"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("[::1]:54321"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("localhost:3000"));
        assert!(is_loopback_host("LOCALHOST:8080"));

        assert!(!is_loopback_host(""));
        assert!(!is_loopback_host("evil.example"));
        assert!(!is_loopback_host("127.0.0.1.evil.example:8080"));
        assert!(!is_loopback_host("localhost.evil.example"));
        assert!(!is_loopback_host("192.168.1.10:8080"));
        assert!(!is_loopback_host("127.0.0.1:notaport"));
        assert!(!is_loopback_host("127.0.0.1:"));
    }

    #[test]
    fn constant_time_eq_compares_bytes_accurately() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
        assert!(constant_time_eq(b"", b""));
    }

    #[tokio::test]
    async fn bootstrap_endpoint_enforces_disabled_host_and_token_guards()
    -> Result<(), Box<dyn std::error::Error>> {
        let config = PlatformConfig::from_lookup(|_| None)?;

        // 1. Disabled by default (non-local mode) -> 404.
        let disabled_app = build_router(AppState::stateless(config.clone()));
        let resp = disabled_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "127.0.0.1:8080")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);

        // 2. Enabled in local mode -> non-loopback Host rejected with 403.
        let token = "a".repeat(64);
        let enabled_app =
            build_router(AppState::stateless(config).with_local_bootstrap_token(Some(token)));
        let bad_host = enabled_app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "rebind.evil.example:8080")
                    .header(BOOTSTRAP_TOKEN_HEADER, "a".repeat(64))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

        // 3. Valid loopback Host + wrong token -> 401.
        let bad_token = enabled_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "127.0.0.1:8080")
                    .header(BOOTSTRAP_TOKEN_HEADER, "b".repeat(64))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(bad_token.status(), StatusCode::UNAUTHORIZED);

        Ok(())
    }
}
