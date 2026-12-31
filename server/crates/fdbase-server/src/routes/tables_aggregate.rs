//! Structured Multi-Dimensional Tables aggregation HTTP route.

use axum::Json;
use axum::extract::{Path, State};
use fdbase_proto::dto::tables::{TableAggregateRequest, TableAggregateResponse};
use fdbase_proto::{ErrorBody, SpaceRole, TableId};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::tables::authorize_table_access;
use crate::state::AppState;

/// Executes a multi-dimensional aggregation query (filters, group_by, metrics, sort, limit)
/// against a structured table with strict field whitelisting and Viewer+ RBAC.
#[utoipa::path(
    post,
    path = "/api/v1/tables/{id}/aggregate",
    tag = "Tables",
    security(("bearer_auth" = [])),
    params(("id" = TableId, Path, description = "Table ID")),
    request_body = TableAggregateRequest,
    responses(
        (status = 200, description = "Aggregated table metrics", body = TableAggregateResponse),
        (status = 400, description = "Invalid field, metric, or filter", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found", body = ErrorBody)
    )
)]
pub async fn aggregate_table(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<TableId>,
    Json(req): Json<TableAggregateRequest>,
) -> ApiResult<Json<TableAggregateResponse>> {
    let services = state.require_services()?;
    authorize_table_access(services, &principal, id, SpaceRole::Viewer).await?;

    let res = services.tables.aggregate_table(&principal, id, req).await?;
    Ok(Json(res))
}
