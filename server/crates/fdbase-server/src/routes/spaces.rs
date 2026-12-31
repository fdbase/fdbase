//! Multi-space workspace CRUD and membership routes.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpdateSpaceRequest,
    UpsertSpaceMemberRequest,
};
use fdbase_proto::{ErrorBody, SpaceId, UserId};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Lists spaces visible to the authenticated user.
#[utoipa::path(
    get,
    path = "/api/v1/spaces",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Visible spaces", body = [SpaceSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_spaces(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<SpaceSummary>>> {
    let services = state.require_services()?;
    let spaces = services.core.spaces.list_spaces(&principal).await?;
    Ok(Json(spaces))
}

/// Creates a new workspace space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    request_body = CreateSpaceRequest,
    responses(
        (status = 201, description = "Space created", body = SpaceSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 409, description = "Duplicate space slug", body = ErrorBody)
    )
)]
pub async fn create_space(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateSpaceRequest>,
) -> ApiResult<(StatusCode, Json<SpaceSummary>)> {
    let services = state.require_services()?;
    let space = services.core.spaces.create_space(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(space)))
}

/// Updates space metadata.
#[utoipa::path(
    patch,
    path = "/api/v1/spaces/{id}",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    params(("id" = SpaceId, Path, description = "Space ID")),
    request_body = UpdateSpaceRequest,
    responses(
        (status = 200, description = "Space updated", body = SpaceSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn update_space(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<SpaceId>,
    Json(req): Json<UpdateSpaceRequest>,
) -> ApiResult<Json<SpaceSummary>> {
    let services = state.require_services()?;
    let space = services
        .core
        .spaces
        .update_space(&principal, id, req)
        .await?;
    Ok(Json(space))
}

/// Deletes a non-default space.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{id}",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    params(("id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 204, description = "Space deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Default space cannot be deleted", body = ErrorBody)
    )
)]
pub async fn delete_space(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<SpaceId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services.core.spaces.delete_space(&principal, id).await?;
    services
        .projects
        .delete_space_projects(principal.org_id, id)
        .await?;
    services
        .collab
        .delete_space_collab(principal.org_id, id)
        .await?;
    services
        .refinery
        .delete_space_refinery(principal.org_id, id)
        .await?;
    services.rag.delete_space_rag(principal.org_id, id).await?;
    services
        .gitkb
        .delete_space_gitkb(principal.org_id, id)
        .await?;
    services
        .workflows
        .delete_space_workflows(principal.org_id, id)
        .await?;
    services
        .ontology
        .delete_space_ontology(principal.org_id, id)
        .await?;
    services
        .connectors
        .delete_space_connectors(principal.org_id, id)
        .await?;
    services
        .channels
        .delete_space_channels(principal.org_id, id)
        .await?;
    services
        .devstudio
        .delete_space_devstudio(principal.org_id, id)
        .await?;
    services
        .fitout
        .delete_space_fitouts(principal.org_id, id)
        .await?;
    services
        .modules
        .run_space_delete_hooks_lifo(&principal, id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists members assigned to a space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{id}/members",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    params(("id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Space members", body = [SpaceMemberSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_space_members(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<SpaceId>,
) -> ApiResult<Json<Vec<SpaceMemberSummary>>> {
    let services = state.require_services()?;
    let members = services.core.spaces.list_members(&principal, id).await?;
    Ok(Json(members))
}

/// Adds or updates a member's role in a space.
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{id}/members",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    params(("id" = SpaceId, Path, description = "Space ID")),
    request_body = UpsertSpaceMemberRequest,
    responses(
        (status = 200, description = "Space member updated", body = SpaceMemberSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "User or space not found", body = ErrorBody)
    )
)]
pub async fn upsert_space_member(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<SpaceId>,
    Json(req): Json<UpsertSpaceMemberRequest>,
) -> ApiResult<Json<SpaceMemberSummary>> {
    let services = state.require_services()?;
    let member = services
        .core
        .spaces
        .upsert_member(&principal, id, req)
        .await?;
    Ok(Json(member))
}

/// Removes a member from a space.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{id}/members/{user_id}",
    tag = "Spaces",
    security(("bearer_auth" = [])),
    params(
        ("id" = SpaceId, Path, description = "Space ID"),
        ("user_id" = UserId, Path, description = "User ID")
    ),
    responses(
        (status = 204, description = "Member removed"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Membership not found", body = ErrorBody)
    )
)]
pub async fn remove_space_member(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, user_id)): Path<(SpaceId, UserId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .remove_member(&principal, id, user_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
