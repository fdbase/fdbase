//! Ontology instance & audit HTTP routes (OSP/PSP-enforced Objects, Links, Action Runs).

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::ontology::{
    CreateOntologyLinkRequest, CreateOntologyObjectRequest, OntologyActionRunSummary,
    OntologyLinkSummary, OntologyObjectSummary, QueryOntologyObjectsRequest,
    QueryOntologyObjectsResponse, UpdateOntologyObjectRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_ONTOLOGY;
use fdbase_proto::{ErrorBody, OntologyLinkId, OntologyObjectId, SpaceId, SpaceRole};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/ontology/links`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListOntologyLinksQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Optional object ID filter (matches either source or target).
    pub object_id: Option<OntologyObjectId>,
}

/// Query parameters for `GET /api/v1/ontology/action-runs`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListOntologyActionRunsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Maximum number of action runs to return (1..=200, default 50).
    pub limit: Option<usize>,
}

// ============================================================================
// Object Instances (OSP + PSP Enforced)
// ============================================================================

/// Queries ontology objects in a space with OSP row filtering and PSP property masking.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/objects/query",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = QueryOntologyObjectsRequest,
    responses(
        (status = 200, description = "Policy-projected ontology objects", body = QueryOntologyObjectsResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn query_objects(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<QueryOntologyObjectsRequest>,
) -> ApiResult<Json<QueryOntologyObjectsResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Viewer)
        .await?;

    let response = services.ontology.query_objects(&principal, req).await?;
    Ok(Json(response))
}

/// Creates a new ontology object instance.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/objects",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = CreateOntologyObjectRequest,
    responses(
        (status = 201, description = "Ontology object created", body = OntologyObjectSummary),
        (status = 400, description = "Invalid object payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space or object type not found", body = ErrorBody)
    )
)]
pub async fn create_object(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOntologyObjectRequest>,
) -> ApiResult<(StatusCode, Json<OntologyObjectSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services.ontology.create_object(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Fetches a single policy-projected ontology object (fail-closed 404 when denied by OSP).
#[utoipa::path(
    get,
    path = "/api/v1/ontology/objects/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectId, Path, description = "Object ID")),
    responses(
        (status = 200, description = "Policy-projected ontology object", body = OntologyObjectSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Object not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_object(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectId>,
) -> ApiResult<Json<OntologyObjectSummary>> {
    let services = state.require_services()?;
    let obj = services.ontology.get_object(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(obj.space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, obj.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(obj))
}

/// Updates an ontology object while enforcing OSP visibility and PSP write protection.
#[utoipa::path(
    patch,
    path = "/api/v1/ontology/objects/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectId, Path, description = "Object ID")),
    request_body = UpdateOntologyObjectRequest,
    responses(
        (status = 200, description = "Ontology object updated", body = OntologyObjectSummary),
        (status = 400, description = "Invalid update payload", body = ErrorBody),
        (status = 403, description = "Forbidden or PSP write blocked", body = ErrorBody),
        (status = 404, description = "Object not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_object(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectId>,
    Json(req): Json<UpdateOntologyObjectRequest>,
) -> ApiResult<Json<OntologyObjectSummary>> {
    let services = state.require_services()?;
    let existing = services.ontology.get_object(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_ONTOLOGY,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services.ontology.update_object(&principal, id, req).await?;
    Ok(Json(updated))
}

/// Deletes an ontology object instance.
#[utoipa::path(
    delete,
    path = "/api/v1/ontology/objects/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectId, Path, description = "Object ID")),
    responses(
        (status = 204, description = "Ontology object deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Object not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_object(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.ontology.get_object(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_ONTOLOGY,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    services.ontology.delete_object(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ============================================================================
// Links & Action Runs
// ============================================================================

/// Lists visible ontology links in a space (OSP enforced on both endpoints).
#[utoipa::path(
    get,
    path = "/api/v1/ontology/links",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(ListOntologyLinksQuery),
    responses(
        (status = 200, description = "Visible ontology links", body = [OntologyLinkSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_links(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListOntologyLinksQuery>,
) -> ApiResult<Json<Vec<OntologyLinkSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .ontology
        .list_links(&principal, query.space_id, query.object_id)
        .await?;
    Ok(Json(items))
}

/// Creates a typed link instance between two visible ontology objects.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/links",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = CreateOntologyLinkRequest,
    responses(
        (status = 201, description = "Ontology link created", body = OntologyLinkSummary),
        (status = 400, description = "Invalid link payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Source or target object not found", body = ErrorBody)
    )
)]
pub async fn create_link(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOntologyLinkRequest>,
) -> ApiResult<(StatusCode, Json<OntologyLinkSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services.ontology.create_link(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Deletes an ontology link instance by ID.
#[utoipa::path(
    delete,
    path = "/api/v1/ontology/links/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyLinkId, Path, description = "Link ID")),
    responses(
        (status = 204, description = "Ontology link deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Link not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_link(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyLinkId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_ONTOLOGY)
        .await?;
    services.ontology.delete_link(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists recent kinetic ontology action runs in a space.
#[utoipa::path(
    get,
    path = "/api/v1/ontology/action-runs",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(ListOntologyActionRunsQuery),
    responses(
        (status = 200, description = "Ontology action runs", body = [OntologyActionRunSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_action_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListOntologyActionRunsQuery>,
) -> ApiResult<Json<Vec<OntologyActionRunSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let runs = services
        .ontology
        .list_action_runs(&principal, query.space_id, query.limit)
        .await?;
    Ok(Json(runs))
}
