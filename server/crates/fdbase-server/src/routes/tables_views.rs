//! Structured Multi-Dimensional Tables saved views & space-scoped listing HTTP routes.

use axum::Json;
use axum::extract::{Path, State};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::dto::tables::{TableSummary, UpdateTableViewsRequest, UpdateTableViewsResponse};
use fdbase_proto::{ErrorBody, SpaceId, SpaceRole, TableId};
use serde_json::json;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::tables::{authorize_table_access, publish_table_updated};
use crate::state::AppState;

/// Lists all structured tables within a specific space (including `views` and `views_json`).
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/tables",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Structured tables list for space", body = [TableSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.tables plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_space_tables(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<Vec<TableSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;
    let tables = services
        .tables
        .list_tables(&principal, Some(space_id))
        .await?;
    Ok(Json(tables))
}

/// Persists saved view configurations (`views_json` array, up to 50 entries) on a structured table.
///
/// Validates W21 recursive `filter_group`, multi-level `sorts`, and `group_by` persistence
/// structures while remaining 100% backward compatible with legacy flat `filters` arrays.
#[utoipa::path(
    patch,
    path = "/api/v1/tables/{id}/views",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = UpdateTableViewsRequest,
    responses(
        (status = 200, description = "Table saved views updated", body = UpdateTableViewsResponse),
        (status = 400, description = "Invalid views payload, filter_group, sorts, group_by, or exceeds 50 views", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found or core.tables plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_table_views(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<UpdateTableViewsRequest>,
) -> ApiResult<Json<UpdateTableViewsResponse>> {
    let services = state.require_services()?;
    let existing = authorize_table_access(services, &principal, id, SpaceRole::Editor).await?;

    let updated = services
        .tables
        .update_table_views(&principal, id, req.views)
        .await?;
    publish_table_updated(
        services,
        &principal,
        existing.space_id,
        id,
        "views_updated",
        None,
        None,
    );

    let view_count = updated.views.as_array().map_or(0, Vec::len);
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "tables.views.update",
            "data_table",
            Some(&target_id),
            json!({ "view_count": view_count }),
            None,
        )
        .await;

    Ok(Json(updated))
}
