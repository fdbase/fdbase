//! Continuous updater inspection, verification, progress, and safe apply routes.
//!
//! Pending Wave 2 route mounts (do not modify `lib.rs` / `openapi.rs` in Wave 1):
//! - `POST /api/v1/updater/verify-manifest` -> `routes::updater::verify_manifest`
//! - `GET  /api/v1/updater/progress`        -> `routes::updater::get_update_progress`
//! - `POST /api/v1/updater/apply`           -> `routes::updater::apply_update`

use std::path::PathBuf;
use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use fdbase_proto::dto::updater::{UpdateCheckResponse, UpdateJobSummary};
use fdbase_proto::{AppError, ErrorBody, Principal, Role, UpdateJobStatus, UpdateMode};
use fdbase_updater::{
    ApplyUpdateOutcome, SignedReleaseManifest, UpdatePhase, UpdateProgressSnapshot, UpdateStatus,
};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_UPDATER_LIMIT: i64 = 20;
const DEFAULT_HEALTH_TIMEOUT_SECS: u64 = 15;

fn require_org_admin(principal: &Principal) -> Result<(), AppError> {
    if matches!(principal.role, Role::Owner | Role::Admin) {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "organization owner or admin role is required".into(),
        ))
    }
}

/// Query parameters for updater listing endpoints.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct UpdaterListQuery {
    /// Maximum number of records to return (1..=200, default 20).
    pub limit: Option<i64>,
}

/// Request payload for `POST /api/v1/updater/verify-manifest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VerifyManifestRequest {
    /// Base64-encoded raw manifest JSON bytes (verified BEFORE parsing).
    pub manifest_raw_b64: String,
    /// Detached Ed25519 signature encoded as standard base64.
    pub detached_signature_b64: String,
    /// Optional explicit Ed25519 public key (raw base64 or SPKI PEM) overriding server config.
    #[serde(default)]
    pub public_key_override: Option<String>,
    /// Whether `expires_at` must be present on the manifest.
    #[serde(default)]
    pub require_expires_at: bool,
}

/// Verification result returned by `POST /api/v1/updater/verify-manifest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VerifyManifestResponse {
    pub verified: bool,
    pub manifest: SignedReleaseManifest,
    pub evaluation: UpdateStatus,
}

/// Request payload for `POST /api/v1/updater/apply`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApplyUpdateRequest {
    pub target_version: String,
    pub artifact_url: String,
    pub expected_sha256: String,
    pub signature_b64: String,
    #[serde(default)]
    pub public_key_override: Option<String>,
    /// Target executable path to atomically swap (must not contain `..`).
    pub target_binary_path: String,
    /// Optional `/healthz` URL probed after swap; probe failure triggers automatic rollback.
    #[serde(default)]
    pub healthz_url: Option<String>,
    #[serde(default)]
    pub health_timeout_secs: Option<u64>,
    #[serde(default)]
    pub mode: Option<UpdateMode>,
}

/// Response returned by `POST /api/v1/updater/apply`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApplyUpdateResponse {
    pub outcome: ApplyUpdateOutcome,
    pub job: Option<UpdateJobSummary>,
}

/// Checks for newer signed releases against the configured manifest URL or local DB cache.
#[utoipa::path(
    get,
    path = "/api/v1/updater/check",
    tag = "Updater",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Update availability check result", body = UpdateCheckResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn check_updates(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<UpdateCheckResponse>> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;
    services.updater.state_machine().begin_check().await;
    let resp = services.updater.check_for_updates().await?;
    services
        .updater
        .state_machine()
        .mark_idle_after_check(resp.latest_version.clone())
        .await;
    Ok(Json(resp))
}

/// Verifies a raw release manifest and its detached Ed25519 signature before parsing, enforcing
/// anti-rollback `seq`, expiry, and SemVer compatibility against the running instance.
#[utoipa::path(
    post,
    path = "/api/v1/updater/verify-manifest",
    tag = "Updater",
    security(("bearer_auth" = [])),
    request_body = VerifyManifestRequest,
    responses(
        (status = 200, description = "Manifest cryptographically verified", body = VerifyManifestResponse),
        (status = 400, description = "Invalid manifest encoding", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Signature, expiry, or seq check failed", body = ErrorBody)
    )
)]
pub async fn verify_manifest(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<VerifyManifestRequest>,
) -> ApiResult<Json<VerifyManifestResponse>> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;
    let raw_bytes = STANDARD
        .decode(req.manifest_raw_b64.trim())
        .map_err(|err| AppError::BadRequest(format!("invalid manifest_raw_b64: {err}")))?;
    let manifest = services.updater.verify_signed_manifest_bytes(
        &raw_bytes,
        req.detached_signature_b64.trim(),
        req.public_key_override.as_deref(),
        req.require_expires_at,
    )?;
    let evaluation = manifest.evaluate_against(services.updater.current_version())?;
    Ok(Json(VerifyManifestResponse {
        verified: true,
        manifest,
        evaluation,
    }))
}

/// Returns the live download, verification, apply, and rollback state machine snapshot.
#[utoipa::path(
    get,
    path = "/api/v1/updater/progress",
    tag = "Updater",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Current update progress snapshot", body = UpdateProgressSnapshot),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_update_progress(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<UpdateProgressSnapshot>> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;
    Ok(Json(services.updater.progress_snapshot().await))
}

/// Downloads, cryptographically verifies (SHA-256 + Ed25519), and atomically applies a release
/// artifact with automatic rollback protection on post-swap `/healthz` failure.
#[utoipa::path(
    post,
    path = "/api/v1/updater/apply",
    tag = "Updater",
    security(("bearer_auth" = [])),
    request_body = ApplyUpdateRequest,
    responses(
        (status = 200, description = "Update applied or safely rolled back", body = ApplyUpdateResponse),
        (status = 400, description = "Invalid update request", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden or cryptographic verification failed", body = ErrorBody)
    )
)]
pub async fn apply_update(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ApplyUpdateRequest>,
) -> ApiResult<Json<ApplyUpdateResponse>> {
    require_org_admin(&principal)?;
    let target_path = validate_binary_path(&req.target_binary_path)?;
    let services = state.require_services()?;
    let mode = req.mode.unwrap_or(UpdateMode::Binary);
    let timeout = Duration::from_secs(
        req.health_timeout_secs
            .unwrap_or(DEFAULT_HEALTH_TIMEOUT_SECS)
            .clamp(1, 120),
    );

    let started_job = services
        .updater
        .record_update_job(
            services.updater.current_version(),
            &req.target_version,
            mode,
            UpdateJobStatus::Applying,
            None,
            Some(principal.user_id),
        )
        .await
        .ok();

    let apply_res = services
        .updater
        .download_and_apply_with_rollback(
            &req.target_version,
            &req.artifact_url,
            &req.expected_sha256,
            &req.signature_b64,
            req.public_key_override.as_deref(),
            &target_path,
            req.healthz_url.as_deref(),
            timeout,
        )
        .await;

    match apply_res {
        Ok(outcome) => {
            let final_status = match outcome.phase {
                UpdatePhase::RolledBack => UpdateJobStatus::RolledBack,
                _ => UpdateJobStatus::Succeeded,
            };
            let err_msg = outcome
                .rollback_performed
                .then_some(outcome.message.as_str());
            let finished_job = if let Some(ref job) = started_job {
                services
                    .updater
                    .finish_update_job(job.id, final_status, Some(&outcome.backup_path), err_msg)
                    .await
                    .ok()
            } else {
                None
            };
            Ok(Json(ApplyUpdateResponse {
                outcome,
                job: finished_job.or(started_job),
            }))
        }
        Err(err) => {
            if let Some(ref job) = started_job {
                let err_text = err.to_string();
                let _ = services
                    .updater
                    .finish_update_job(job.id, UpdateJobStatus::Failed, None, Some(&err_text))
                    .await;
            }
            Err(err.into())
        }
    }
}

fn validate_binary_path(raw: &str) -> Result<PathBuf, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "target_binary_path must not be empty".into(),
        ));
    }
    let path = PathBuf::from(trimmed);
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(AppError::BadRequest(
            "target_binary_path must not contain parent traversal ('..')".into(),
        ));
    }
    Ok(path)
}

/// Lists cached signed release manifests.
#[utoipa::path(
    get,
    path = "/api/v1/updater/releases",
    tag = "Updater",
    security(("bearer_auth" = [])),
    params(UpdaterListQuery),
    responses(
        (status = 200, description = "Cached release manifests", body = [SignedReleaseManifest]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_releases(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UpdaterListQuery>,
) -> ApiResult<Json<Vec<SignedReleaseManifest>>> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;
    let limit = query.limit.unwrap_or(DEFAULT_UPDATER_LIMIT);
    let releases = services.updater.list_releases(limit).await?;
    Ok(Json(releases))
}

/// Lists historical and in-progress update execution jobs.
#[utoipa::path(
    get,
    path = "/api/v1/updater/jobs",
    tag = "Updater",
    security(("bearer_auth" = [])),
    params(UpdaterListQuery),
    responses(
        (status = 200, description = "Update execution jobs", body = [UpdateJobSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_jobs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UpdaterListQuery>,
) -> ApiResult<Json<Vec<UpdateJobSummary>>> {
    require_org_admin(&principal)?;
    let services = state.require_services()?;
    let limit = query.limit.unwrap_or(DEFAULT_UPDATER_LIMIT);
    let jobs = services.updater.list_jobs(limit).await?;
    Ok(Json(jobs))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_path_validation_blocks_empty_and_traversal() {
        assert!(matches!(
            validate_binary_path(""),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_binary_path("/opt/fdbase/../bin/fdbased"),
            Err(AppError::BadRequest(_))
        ));
        assert!(validate_binary_path("/opt/fdbase/bin/fdbased").is_ok());
    }
}
