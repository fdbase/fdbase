//! Core Plugin registry HTTP routes (`GET /api/v1/plugins`, `PATCH /api/v1/plugins`).

use axum::Json;
use axum::extract::{Query, State};
use fdbase_proto::dto::plugins::{PluginListResponse, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::{ErrorBody, SpaceId};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/plugins`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListPluginsQuery {
    /// Optional space ID to evaluate per-space plugin overrides.
    pub space_id: Option<SpaceId>,
}

/// Lists built-in Core Plugins and their effective enabled state for the organization or a space.
#[utoipa::path(
    get,
    path = "/api/v1/plugins",
    tag = "Plugins",
    security(("bearer_auth" = [])),
    params(ListPluginsQuery),
    responses(
        (status = 200, description = "Effective Core Plugin states", body = PluginListResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn list_plugins(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListPluginsQuery>,
) -> ApiResult<Json<PluginListResponse>> {
    let services = state.require_services()?;
    let response = services
        .core
        .plugins
        .list_plugins(&principal, query.space_id)
        .await?;
    Ok(Json(response))
}

/// Updates an organization-level Core Plugin toggle or per-space override.
#[utoipa::path(
    patch,
    path = "/api/v1/plugins",
    tag = "Plugins",
    security(("bearer_auth" = [])),
    request_body = UpdatePluginStateRequest,
    responses(
        (status = 200, description = "Updated Core Plugin summary", body = PluginSummary),
        (status = 400, description = "Invalid plugin update request", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Unknown plugin or space not found", body = ErrorBody)
    )
)]
pub async fn update_plugin_state(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<UpdatePluginStateRequest>,
) -> ApiResult<Json<PluginSummary>> {
    let services = state.require_services()?;
    let summary = services
        .core
        .plugins
        .update_plugin_state(&principal, req)
        .await?;
    Ok(Json(summary))
}
