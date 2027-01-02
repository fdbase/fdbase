//! Continuous updater inspection, verification, progress, and safe apply routes.

use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use fdbase_proto::dto::updater::{DEPLOYMENT_MODE_DOCKER, UpdateCheckResponse, UpdateJobSummary};
use fdbase_proto::{AppError, ErrorBody, Principal, Role, UpdateJobStatus, UpdateMode};
use fdbase_updater::{
    ApplyUpdateOutcome, ReleaseArtifact, SignedReleaseManifest, UpdatePhase,
    UpdateProgressSnapshot, UpdateStatus, build_failed_event, classify_updater_error_code,
    current_host_platform, resolve_artifact_url_against_manifest,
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
    /// Optional artifact download URL; auto-resolved from cached release manifest when omitted.
    #[serde(default)]
    pub artifact_url: Option<String>,
    /// Optional expected SHA-256 hex digest; auto-resolved from cached release manifest when omitted.
    #[serde(default)]
    pub expected_sha256: Option<String>,
    /// Optional detached Ed25519 signature (base64); auto-resolved from cached release manifest when omitted.
    #[serde(default)]
    pub signature_b64: Option<String>,
    #[serde(default)]
    pub public_key_override: Option<String>,
    /// Target executable path to atomically swap (defaults to current running binary when omitted/blank; must not contain `..`).
    #[serde(default)]
    pub target_binary_path: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedApplyArtifact {
    artifact_url: String,
    expected_sha256: String,
    signature_b64: String,
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn validate_apply_deployment_mode(
    deployment_mode: &str,
    mode: Option<UpdateMode>,
) -> Result<(), AppError> {
    if deployment_mode == DEPLOYMENT_MODE_DOCKER && mode != Some(UpdateMode::Binary) {
        return Err(AppError::BadRequest(
            "In-place binary updates are disabled in Docker deployments; update via container image instead: docker compose pull && docker compose up -d".into(),
        ));
    }
    Ok(())
}

fn resolve_apply_artifact_fields(
    target_version: &str,
    req: &ApplyUpdateRequest,
    cached_artifact: Option<&ReleaseArtifact>,
    manifest_base_url: Option<&str>,
) -> Result<ResolvedApplyArtifact, AppError> {
    let (host_os, host_arch) = current_host_platform();
    let artifact_url_raw = non_empty_trimmed(req.artifact_url.as_deref())
        .or_else(|| cached_artifact.map(|a| a.url.trim()).filter(|s| !s.is_empty()))
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "artifact_url is required (no cached release artifact found for version '{target_version}' on {host_os}/{host_arch})"
            ))
        })?;
    let expected_sha256 = non_empty_trimmed(req.expected_sha256.as_deref())
        .or_else(|| {
            cached_artifact
                .map(|a| a.sha256.trim())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "expected_sha256 is required (no cached release artifact found for version '{target_version}' on {host_os}/{host_arch})"
            ))
        })?
        .to_string();
    let signature_b64 = non_empty_trimmed(req.signature_b64.as_deref())
        .or_else(|| {
            cached_artifact
                .map(|a| a.signature_b64.trim())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "signature_b64 is required (no cached release artifact found for version '{target_version}' on {host_os}/{host_arch})"
            ))
        })?
        .to_string();
    let artifact_url = resolve_artifact_url_against_manifest(artifact_url_raw, manifest_base_url);

    Ok(ResolvedApplyArtifact {
        artifact_url,
        expected_sha256,
        signature_b64,
    })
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

    let (channel_override, manifest_url_override) = match services
        .core
        .settings
        .get_settings(principal.org_id)
        .await
    {
        Ok(settings) => (
            Some(settings.update_channel).filter(|s| !s.trim().is_empty()),
            settings
                .update_manifest_url
                .filter(|s| !s.trim().is_empty()),
        ),
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                org_id = %principal.org_id,
                "failed reading system settings for updater check; falling back to service defaults"
            );
            (None, None)
        }
    };

    services.updater.state_machine().begin_check().await;
    match services
        .updater
        .check_for_updates_with_overrides(
            channel_override.as_deref(),
            manifest_url_override.as_deref(),
        )
        .await
    {
        Ok(resp) => {
            services
                .updater
                .state_machine()
                .mark_idle_after_check(resp.latest_version.clone())
                .await;
            Ok(Json(resp))
        }
        Err(err) => {
            services
                .updater
                .state_machine()
                .mark_idle_after_check(None)
                .await;
            Err(err.into())
        }
    }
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
    let services = state.require_services()?;

    let target_version = req.target_version.trim().to_string();
    if target_version.is_empty() {
        let err = AppError::BadRequest("target_version must not be empty".into());
        emit_preflight_failed(&services.updater, &err);
        return Err(err.into());
    }

    let deployment_mode = services.updater.deployment_mode();
    if let Err(err) = validate_apply_deployment_mode(&deployment_mode, req.mode) {
        emit_preflight_failed(&services.updater, &err);
        return Err(err.into());
    }

    let target_path = match resolve_target_binary_path(req.target_binary_path.as_deref()) {
        Ok(path) => path,
        Err(err) => {
            emit_preflight_failed(&services.updater, &err);
            return Err(err.into());
        }
    };

    let needs_cached_lookup = non_empty_trimmed(req.artifact_url.as_deref()).is_none()
        || non_empty_trimmed(req.expected_sha256.as_deref()).is_none()
        || non_empty_trimmed(req.signature_b64.as_deref()).is_none();

    let (cached_release, manifest_base_url) = if needs_cached_lookup {
        let cached = services
            .updater
            .get_cached_release_by_version(&target_version)
            .await?;
        let db_manifest_url = match services.core.settings.get_settings(principal.org_id).await {
            Ok(settings) => settings
                .update_manifest_url
                .filter(|s| !s.trim().is_empty()),
            Err(err) => {
                tracing::warn!(
                    error = format!("{err:#}"),
                    org_id = %principal.org_id,
                    "failed reading system settings while resolving artifact base URL"
                );
                None
            }
        };
        let effective_base =
            db_manifest_url.or_else(|| services.updater.manifest_url().map(str::to_string));
        (cached, effective_base)
    } else {
        (None, None)
    };

    let cached_artifact = cached_release
        .as_ref()
        .and_then(SignedReleaseManifest::find_artifact_for_current_host);
    let resolved = match resolve_apply_artifact_fields(
        &target_version,
        &req,
        cached_artifact,
        manifest_base_url.as_deref(),
    ) {
        Ok(resolved) => resolved,
        Err(err) => {
            emit_preflight_failed(&services.updater, &err);
            return Err(err.into());
        }
    };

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
            &target_version,
            mode,
            UpdateJobStatus::Applying,
            None,
            Some(principal.user_id),
        )
        .await
        .ok();
    let job_id_str = started_job.as_ref().map(|j| j.id.to_string());
    let expected_size_bytes = cached_artifact.map(|a| a.size_bytes).filter(|&n| n > 0);

    let apply_res = services
        .updater
        .download_and_apply_with_rollback_for_job(
            &target_version,
            &resolved.artifact_url,
            &resolved.expected_sha256,
            &resolved.signature_b64,
            req.public_key_override.as_deref(),
            &target_path,
            req.healthz_url.as_deref(),
            timeout,
            job_id_str.as_deref(),
            expected_size_bytes,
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
                if let Err(job_err) = services
                    .updater
                    .finish_update_job(job.id, UpdateJobStatus::Failed, None, Some(&err_text))
                    .await
                {
                    tracing::warn!(
                        error = format!("{job_err:#}"),
                        job_id = %job.id,
                        "failed marking update job as failed"
                    );
                }
            }
            Err(err.into())
        }
    }
}

fn emit_preflight_failed(updater: &fdbase_updater::UpdaterService, err: &AppError) {
    updater.events().emit(build_failed_event(
        None,
        "preflight",
        classify_updater_error_code(err),
        &err.to_string(),
    ));
}

fn resolve_target_binary_path(raw: Option<&str>) -> Result<PathBuf, AppError> {
    let path = match non_empty_trimmed(raw) {
        Some(explicit) => PathBuf::from(explicit),
        None => std::env::current_exe().map_err(|err| {
            AppError::Internal(format!(
                "failed to resolve current executable path for update target: {err}"
            ))
        })?,
    };
    validate_binary_path(&path)?;
    Ok(path)
}

fn validate_binary_path(path: &Path) -> Result<(), AppError> {
    if path.as_os_str().is_empty() {
        return Err(AppError::BadRequest(
            "target_binary_path must not be empty".into(),
        ));
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(AppError::BadRequest(
            "target_binary_path must not contain parent traversal ('..')".into(),
        ));
    }
    Ok(())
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
    use fdbase_proto::dto::updater::DEPLOYMENT_MODE_BINARY;

    use super::*;

    #[test]
    fn binary_path_resolution_defaults_to_current_exe_and_blocks_traversal()
    -> Result<(), Box<dyn std::error::Error>> {
        let current = std::env::current_exe()?;
        assert_eq!(resolve_target_binary_path(None)?, current);
        assert_eq!(resolve_target_binary_path(Some("   "))?, current);

        assert!(matches!(
            resolve_target_binary_path(Some("/opt/fdbase/../bin/fdbased")),
            Err(AppError::BadRequest(_))
        ));
        assert_eq!(
            resolve_target_binary_path(Some("/opt/fdbase/bin/fdbased"))?,
            PathBuf::from("/opt/fdbase/bin/fdbased")
        );
        Ok(())
    }

    #[test]
    fn docker_deployment_guard_guides_container_upgrade_unless_explicit_binary_mode() {
        let err_default = validate_apply_deployment_mode(DEPLOYMENT_MODE_DOCKER, None);
        assert!(matches!(
            err_default,
            Err(AppError::BadRequest(ref msg)) if msg.contains("docker compose pull && docker compose up -d")
        ));

        let err_docker_mode =
            validate_apply_deployment_mode(DEPLOYMENT_MODE_DOCKER, Some(UpdateMode::Docker));
        assert!(matches!(err_docker_mode, Err(AppError::BadRequest(_))));

        assert!(
            validate_apply_deployment_mode(DEPLOYMENT_MODE_DOCKER, Some(UpdateMode::Binary))
                .is_ok()
        );
        assert!(validate_apply_deployment_mode(DEPLOYMENT_MODE_BINARY, None).is_ok());
    }

    #[test]
    fn apply_request_supports_minimal_payload_and_cached_artifact_fallback()
    -> Result<(), Box<dyn std::error::Error>> {
        let minimal: ApplyUpdateRequest =
            serde_json::from_value(serde_json::json!({ "target_version": "1.1.0" }))?;
        assert_eq!(minimal.target_version, "1.1.0");
        assert!(minimal.artifact_url.is_none());
        assert!(minimal.expected_sha256.is_none());
        assert!(minimal.signature_b64.is_none());
        assert!(minimal.target_binary_path.is_none());

        let (os, arch) = current_host_platform();
        let cached = ReleaseArtifact {
            os: os.to_string(),
            arch: arch.to_string(),
            url: "/releases/v1.1.0/fdbase.tar.gz".to_string(),
            sha256: "a".repeat(64),
            signature_b64: "c2ln".to_string(),
            size_bytes: 42,
        };
        let resolved = resolve_apply_artifact_fields(
            "1.1.0",
            &minimal,
            Some(&cached),
            Some("https://fdbase.com/releases/manifest.json"),
        )?;
        assert_eq!(
            resolved.artifact_url,
            "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz"
        );
        assert_eq!(resolved.expected_sha256, "a".repeat(64));
        assert_eq!(resolved.signature_b64, "c2ln");

        // Missing cached artifact fails cleanly with BadRequest.
        assert!(matches!(
            resolve_apply_artifact_fields("1.1.0", &minimal, None, None),
            Err(AppError::BadRequest(_))
        ));

        // Explicit fields override cached metadata.
        let explicit = ApplyUpdateRequest {
            target_version: "1.1.0".to_string(),
            artifact_url: Some("https://mirror.example.com/fdbased".to_string()),
            expected_sha256: Some("b".repeat(64)),
            signature_b64: Some("ZXhwbGljaXQ=".to_string()),
            public_key_override: None,
            target_binary_path: Some("/opt/fdbase/bin/fdbased".to_string()),
            healthz_url: None,
            health_timeout_secs: None,
            mode: Some(UpdateMode::Binary),
        };
        let resolved_explicit =
            resolve_apply_artifact_fields("1.1.0", &explicit, Some(&cached), None)?;
        assert_eq!(
            resolved_explicit.artifact_url,
            "https://mirror.example.com/fdbased"
        );
        assert_eq!(resolved_explicit.expected_sha256, "b".repeat(64));
        assert_eq!(resolved_explicit.signature_b64, "ZXhwbGljaXQ=");
        Ok(())
    }
}
