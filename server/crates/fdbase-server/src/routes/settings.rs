//! Organization system settings routes.

use axum::Json;
use axum::extract::State;
use fdbase_proto::ErrorBody;
use fdbase_proto::dto::settings::{SystemSettingsView, UpdateSystemSettingsRequest};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Retrieves effective system settings for the caller's organization.
#[utoipa::path(
    get,
    path = "/api/v1/settings",
    tag = "Settings",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "System settings", body = SystemSettingsView),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn get_settings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<SystemSettingsView>> {
    let services = state.require_services()?;
    let settings = services
        .core
        .settings
        .get_settings(principal.org_id)
        .await?;
    Ok(Json(settings))
}

/// Updates system settings for the caller's organization (owner/admin only).
#[utoipa::path(
    patch,
    path = "/api/v1/settings",
    tag = "Settings",
    security(("bearer_auth" = [])),
    request_body = UpdateSystemSettingsRequest,
    responses(
        (status = 200, description = "Updated system settings", body = SystemSettingsView),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn update_settings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<UpdateSystemSettingsRequest>,
) -> ApiResult<Json<SystemSettingsView>> {
    let services = state.require_services()?;
    let settings = services
        .core
        .settings
        .update_settings(&principal, req)
        .await?;
    Ok(Json(settings))
}
