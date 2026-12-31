//! Continuous updater inspection routes.

use axum::Json;
use axum::extract::{Query, State};
use fdbase_proto::dto::updater::{UpdateCheckResponse, UpdateJobSummary};
use fdbase_proto::{AppError, ErrorBody, Principal, Role};
use fdbase_updater::SignedReleaseManifest;
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_UPDATER_LIMIT: i64 = 20;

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
    let resp = services.updater.check_for_updates().await?;
    Ok(Json(resp))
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
