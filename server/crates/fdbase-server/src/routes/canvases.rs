//! Composable Widget Canvas HTTP routes (ADR-0004 Phase 1).

use axum::Json;
use axum::extract::{Path, Query, State};
use fdbase_proto::dto::canvases::{
    CanvasScopeType, CanvasSourcesResponse, CanvasSummary, ListCanvasesResponse,
    ResolveCanvasRequest, ResolveCanvasResponse, UpdateCanvasRequest,
};
use fdbase_proto::{ErrorBody, SpaceId, TableId};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/canvases`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListCanvasesQuery {
    /// Target space ID.
    pub space_id: SpaceId,
    /// Canvas scope (`home` or `table_view`, defaults to `home`).
    #[serde(default = "default_scope_home")]
    pub scope_type: CanvasScopeType,
    /// Optional table ID filter when `scope_type=table_view`.
    #[serde(default)]
    pub table_id: Option<TableId>,
}

const fn default_scope_home() -> CanvasScopeType {
    CanvasScopeType::Home
}

/// Query parameters for `GET /api/v1/canvases/sources`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct CanvasSourcesQuery {
    /// Target space ID.
    pub space_id: SpaceId,
}

/// Lists canvases for a space and scope, auto-synthesizing the default "我的桌面" Home canvas
/// on first access and preferring personal overrides over space baselines.
#[utoipa::path(
    get,
    path = "/api/v1/canvases",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(ListCanvasesQuery),
    responses(
        (status = 200, description = "Effective canvases list", body = ListCanvasesResponse),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_canvases(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListCanvasesQuery>,
) -> ApiResult<Json<ListCanvasesResponse>> {
    let services = state.require_services()?;
    let res = services
        .canvases
        .list_canvases(&principal, query.space_id, query.scope_type, query.table_id)
        .await?;
    Ok(Json(res))
}

/// Lists available widget sources (builtin primitives, plugin widgets, and space tables)
/// for composing a canvas in a space.
#[utoipa::path(
    get,
    path = "/api/v1/canvases/sources",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(CanvasSourcesQuery),
    responses(
        (status = 200, description = "Available widget sources", body = CanvasSourcesResponse),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_canvas_sources(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<CanvasSourcesQuery>,
) -> ApiResult<Json<CanvasSourcesResponse>> {
    let services = state.require_services()?;
    let res = services
        .canvases
        .list_sources(&principal, query.space_id)
        .await?;
    Ok(Json(res))
}

/// Fetches a single widget canvas by ID.
#[utoipa::path(
    get,
    path = "/api/v1/canvases/{canvas_id}",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(("canvas_id" = Uuid, Path, description = "Canvas ID")),
    responses(
        (status = 200, description = "Canvas detail", body = CanvasSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Canvas not found", body = ErrorBody)
    )
)]
pub async fn get_canvas(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(canvas_id): Path<Uuid>,
) -> ApiResult<Json<CanvasSummary>> {
    let services = state.require_services()?;
    let res = services.canvases.get_canvas(&principal, canvas_id).await?;
    Ok(Json(res))
}

/// Saves an updated canvas layout with strict validation, Copy-on-Write from space baseline
/// (unless `publish_space_default=true` as admin), automatic `previous_layout_json` snapshotting,
/// and optional optimistic revision locking.
#[utoipa::path(
    put,
    path = "/api/v1/canvases/{canvas_id}",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(("canvas_id" = Uuid, Path, description = "Canvas ID")),
    request_body = UpdateCanvasRequest,
    responses(
        (status = 200, description = "Updated canvas", body = CanvasSummary),
        (status = 400, description = "Invalid layout", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Canvas not found", body = ErrorBody),
        (status = 409, description = "Revision conflict", body = ErrorBody)
    )
)]
pub async fn update_canvas(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(canvas_id): Path<Uuid>,
    Json(req): Json<UpdateCanvasRequest>,
) -> ApiResult<Json<CanvasSummary>> {
    let services = state.require_services()?;
    let updated = services
        .canvases
        .update_canvas(&principal, canvas_id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "canvas.update",
            "widget_canvas",
            Some(&target_id),
            json!({
                "slug": updated.slug,
                "revision": updated.revision,
                "is_personal_override": updated.is_personal_override,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Rolls back a canvas to its `previous_layout_json` snapshot and increments `revision`.
#[utoipa::path(
    post,
    path = "/api/v1/canvases/{canvas_id}/undo",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(("canvas_id" = Uuid, Path, description = "Canvas ID")),
    responses(
        (status = 200, description = "Rolled back canvas", body = CanvasSummary),
        (status = 400, description = "No previous layout to undo", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Canvas not found", body = ErrorBody)
    )
)]
pub async fn undo_canvas(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(canvas_id): Path<Uuid>,
) -> ApiResult<Json<CanvasSummary>> {
    let services = state.require_services()?;
    let restored = services.canvases.undo_canvas(&principal, canvas_id).await?;
    Ok(Json(restored))
}

/// Resets the caller's personal override for a canvas back to the space baseline.
#[utoipa::path(
    post,
    path = "/api/v1/canvases/{canvas_id}/reset",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(("canvas_id" = Uuid, Path, description = "Canvas ID")),
    responses(
        (status = 200, description = "Space baseline canvas", body = CanvasSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Canvas not found", body = ErrorBody)
    )
)]
pub async fn reset_canvas(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(canvas_id): Path<Uuid>,
) -> ApiResult<Json<CanvasSummary>> {
    let services = state.require_services()?;
    let baseline = services
        .canvases
        .reset_canvas(&principal, canvas_id)
        .await?;
    Ok(Json(baseline))
}

/// Concurrently resolves live widget data for a canvas (or an optional preview layout),
/// isolating per-widget permissions, disabled plugins, and runtime errors.
#[utoipa::path(
    post,
    path = "/api/v1/canvases/{canvas_id}/resolve",
    tag = "Canvases",
    security(("bearer_auth" = [])),
    params(("canvas_id" = Uuid, Path, description = "Canvas ID")),
    request_body = ResolveCanvasRequest,
    responses(
        (status = 200, description = "Resolved widget payloads", body = ResolveCanvasResponse),
        (status = 400, description = "Invalid preview layout", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Canvas not found", body = ErrorBody)
    )
)]
pub async fn resolve_canvas(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(canvas_id): Path<Uuid>,
    body: Option<Json<ResolveCanvasRequest>>,
) -> ApiResult<Json<ResolveCanvasResponse>> {
    let services = state.require_services()?;
    let req = body.map(|Json(v)| v).unwrap_or_default();
    let resolved = services
        .canvases
        .resolve_canvas(&principal, canvas_id, req)
        .await?;
    Ok(Json(resolved))
}
