//! Unified Knowledge Workspace (`core.workspace`) HTTP routes (ADR-0005 Phase 1).

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    UpdateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{ErrorBody, SpaceId, WorkspaceNodeId};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Lists all active workspace tree nodes in a space ordered by `position ASC`.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/workspace/nodes",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Ordered active workspace nodes", body = WorkspaceNodeListResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_workspace_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    let response = services
        .core
        .workspace
        .list_nodes(&principal, space_id)
        .await?;
    Ok(Json(response))
}

/// Creates a workspace tree node inside a space and emits a realtime SSE revision event.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/nodes",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = CreateWorkspaceNodeRequest,
    responses(
        (status = 201, description = "Workspace node created", body = WorkspaceNode),
        (status = 400, description = "Invalid node fields or parent_id", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.workspace plugin disabled", body = ErrorBody),
        (status = 409, description = "Active workspace node with the same target_uri already exists", body = ErrorBody)
    )
)]
pub async fn create_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<CreateWorkspaceNodeRequest>,
) -> ApiResult<(StatusCode, Json<WorkspaceNode>)> {
    let services = state.require_services()?;
    let node = services
        .core
        .workspace
        .create_node(&principal, space_id, req)
        .await?;
    Ok((StatusCode::CREATED, Json(node)))
}

/// Updates a workspace node's parent placement, position, cached title/icon, or pin state.
#[utoipa::path(
    patch,
    path = "/api/v1/workspace/nodes/{id}",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("id" = WorkspaceNodeId, Path, description = "Workspace node ID")),
    request_body = UpdateWorkspaceNodeRequest,
    responses(
        (status = 200, description = "Workspace node updated", body = WorkspaceNode),
        (status = 400, description = "Invalid update or hierarchy cycle detected", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkspaceNodeId>,
    Json(req): Json<UpdateWorkspaceNodeRequest>,
) -> ApiResult<Json<WorkspaceNode>> {
    let services = state.require_services()?;
    let updated = services
        .core
        .workspace
        .update_node(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Soft-archives a workspace node (`archived_at = now()`) and promotes active direct children.
#[utoipa::path(
    delete,
    path = "/api/v1/workspace/nodes/{id}",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("id" = WorkspaceNodeId, Path, description = "Workspace node ID")),
    responses(
        (status = 200, description = "Workspace node soft-archived", body = DeleteWorkspaceNodeResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkspaceNodeId>,
) -> ApiResult<Json<DeleteWorkspaceNodeResponse>> {
    let services = state.require_services()?;
    let resp = services.core.workspace.archive_node(&principal, id).await?;
    Ok(Json(resp))
}

/// Atomically reorders and/or reparents workspace nodes within a space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/nodes/reorder",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = ReorderWorkspaceNodesRequest,
    responses(
        (status = 200, description = "Updated ordered workspace nodes", body = WorkspaceNodeListResponse),
        (status = 400, description = "Invalid reorder payload or hierarchy cycle", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space/node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn reorder_workspace_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<ReorderWorkspaceNodesRequest>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    let response = services
        .core
        .workspace
        .reorder_nodes(&principal, space_id, req)
        .await?;
    Ok(Json(response))
}
