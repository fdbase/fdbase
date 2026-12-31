//! Ontology schema & kinetic action execution HTTP routes (Object Types, Link Types, Action Types).

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_ontology::OntologyActionDispatch;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::ontology::{
    CreateOntologyActionTypeRequest, CreateOntologyLinkTypeRequest,
    CreateOntologyObjectTypeRequest, ExecuteOntologyActionRequest, OntologyActionRunSummary,
    OntologyActionTypeSummary, OntologyLinkTypeSummary, OntologyObjectTypeSummary,
    UpdateOntologyObjectTypeRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_ONTOLOGY;
use fdbase_proto::{
    ErrorBody, OntologyActionTypeId, OntologyLinkTypeId, OntologyObjectTypeId, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for space-scoped ontology schema endpoints.
#[derive(Debug, Deserialize, IntoParams)]
pub struct OntologySpaceQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

// ============================================================================
// Object Types
// ============================================================================

/// Lists ontology object types in a space.
#[utoipa::path(
    get,
    path = "/api/v1/ontology/object-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(OntologySpaceQuery),
    responses(
        (status = 200, description = "Ontology object types", body = [OntologyObjectTypeSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_object_types(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<OntologySpaceQuery>,
) -> ApiResult<Json<Vec<OntologyObjectTypeSummary>>> {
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
        .list_object_types(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new ontology object type with optional OSP/PSP security policies.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/object-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = CreateOntologyObjectTypeRequest,
    responses(
        (status = 201, description = "Ontology object type created", body = OntologyObjectTypeSummary),
        (status = 400, description = "Invalid schema definition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Duplicate api_name", body = ErrorBody)
    )
)]
pub async fn create_object_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOntologyObjectTypeRequest>,
) -> ApiResult<(StatusCode, Json<OntologyObjectTypeSummary>)> {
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

    let created = services
        .ontology
        .create_object_type(&principal, req)
        .await?;
    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "ontology.object_type.create",
            "ontology_object_type",
            Some(&target_id),
            json!({ "api_name": created.api_name, "display_name": created.display_name }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Fetches a single ontology object type by ID.
#[utoipa::path(
    get,
    path = "/api/v1/ontology/object-types/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectTypeId, Path, description = "Object Type ID")),
    responses(
        (status = 200, description = "Ontology object type", body = OntologyObjectTypeSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Object type not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_object_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectTypeId>,
) -> ApiResult<Json<OntologyObjectTypeSummary>> {
    let services = state.require_services()?;
    let item = services.ontology.get_object_type(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(item.space_id), CORE_PLUGIN_ONTOLOGY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, item.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(item))
}

/// Updates an ontology object type definition and its OSP/PSP policies.
#[utoipa::path(
    patch,
    path = "/api/v1/ontology/object-types/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectTypeId, Path, description = "Object Type ID")),
    request_body = UpdateOntologyObjectTypeRequest,
    responses(
        (status = 200, description = "Ontology object type updated", body = OntologyObjectTypeSummary),
        (status = 400, description = "Invalid schema update", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Object type not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_object_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectTypeId>,
    Json(req): Json<UpdateOntologyObjectTypeRequest>,
) -> ApiResult<Json<OntologyObjectTypeSummary>> {
    let services = state.require_services()?;
    let existing = services.ontology.get_object_type(&principal, id).await?;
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

    let updated = services
        .ontology
        .update_object_type(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes an ontology object type and its dependent instances.
#[utoipa::path(
    delete,
    path = "/api/v1/ontology/object-types/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyObjectTypeId, Path, description = "Object Type ID")),
    responses(
        (status = 204, description = "Ontology object type deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Object type not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_object_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyObjectTypeId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.ontology.get_object_type(&principal, id).await?;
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

    services.ontology.delete_object_type(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ============================================================================
// Link Types
// ============================================================================

/// Lists ontology link types in a space.
#[utoipa::path(
    get,
    path = "/api/v1/ontology/link-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(OntologySpaceQuery),
    responses(
        (status = 200, description = "Ontology link types", body = [OntologyLinkTypeSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_link_types(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<OntologySpaceQuery>,
) -> ApiResult<Json<Vec<OntologyLinkTypeSummary>>> {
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
        .list_link_types(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new ontology link type between two object types.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/link-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = CreateOntologyLinkTypeRequest,
    responses(
        (status = 201, description = "Ontology link type created", body = OntologyLinkTypeSummary),
        (status = 400, description = "Invalid link type definition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Duplicate api_name", body = ErrorBody)
    )
)]
pub async fn create_link_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOntologyLinkTypeRequest>,
) -> ApiResult<(StatusCode, Json<OntologyLinkTypeSummary>)> {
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

    let created = services.ontology.create_link_type(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Deletes an ontology link type by ID.
#[utoipa::path(
    delete,
    path = "/api/v1/ontology/link-types/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyLinkTypeId, Path, description = "Link Type ID")),
    responses(
        (status = 204, description = "Ontology link type deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Link type not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_link_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyLinkTypeId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_ONTOLOGY)
        .await?;
    services.ontology.delete_link_type(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ============================================================================
// Action Types & Kinetic Execution
// ============================================================================

/// Lists ontology kinetic action types in a space.
#[utoipa::path(
    get,
    path = "/api/v1/ontology/action-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(OntologySpaceQuery),
    responses(
        (status = 200, description = "Ontology action types", body = [OntologyActionTypeSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_action_types(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<OntologySpaceQuery>,
) -> ApiResult<Json<Vec<OntologyActionTypeSummary>>> {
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
        .list_action_types(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new kinetic action type targeting an ontology object type.
#[utoipa::path(
    post,
    path = "/api/v1/ontology/action-types",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    request_body = CreateOntologyActionTypeRequest,
    responses(
        (status = 201, description = "Ontology action type created", body = OntologyActionTypeSummary),
        (status = 400, description = "Invalid action type definition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Duplicate api_name", body = ErrorBody)
    )
)]
pub async fn create_action_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateOntologyActionTypeRequest>,
) -> ApiResult<(StatusCode, Json<OntologyActionTypeSummary>)> {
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

    let created = services
        .ontology
        .create_action_type(&principal, req)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Deletes an ontology kinetic action type by ID.
#[utoipa::path(
    delete,
    path = "/api/v1/ontology/action-types/{id}",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyActionTypeId, Path, description = "Action Type ID")),
    responses(
        (status = 204, description = "Ontology action type deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Action type not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_action_type(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyActionTypeId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_ONTOLOGY)
        .await?;
    services.ontology.delete_action_type(&principal, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Executes a kinetic ontology action (or opens a HITL approval gate when `requires_approval` is true).
#[utoipa::path(
    post,
    path = "/api/v1/ontology/action-types/{id}/execute",
    tag = "Ontology",
    security(("bearer_auth" = [])),
    params(("id" = OntologyActionTypeId, Path, description = "Action Type ID")),
    request_body = ExecuteOntologyActionRequest,
    responses(
        (status = 200, description = "Ontology action run summary", body = OntologyActionRunSummary),
        (status = 400, description = "Invalid action parameters", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Action type or target object not found", body = ErrorBody)
    )
)]
pub async fn execute_action(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<OntologyActionTypeId>,
    Json(req): Json<ExecuteOntologyActionRequest>,
) -> ApiResult<Json<OntologyActionRunSummary>> {
    let services = state.require_services()?;
    let target = services
        .ontology
        .get_object(&principal, req.target_object_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(target.space_id),
            CORE_PLUGIN_ONTOLOGY,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, target.space_id, SpaceRole::Viewer)
        .await?;

    let dispatch = services
        .ontology
        .request_action_execution(&principal, id, req)
        .await?;

    let run = match dispatch {
        OntologyActionDispatch::Completed(completed) => completed,
        OntologyActionDispatch::NeedsApproval {
            run,
            title,
            summary,
            risk_level,
            payload_json,
        } => {
            let approval = services
                .core
                .approvals
                .create_approval(
                    &principal,
                    CreateApprovalRequest {
                        space_id: run.space_id,
                        conversation_id: None,
                        action_kind: "ontology.action".to_string(),
                        title,
                        summary,
                        payload_json: Some(payload_json),
                        risk_level: Some(risk_level),
                        expires_at: None,
                    },
                )
                .await?;
            services
                .ontology
                .attach_action_approval(principal.org_id, run.id, approval.id)
                .await?
        }
    };

    let target_id = run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(run.space_id),
            Some(principal.user_id),
            "ontology.action.execute",
            "ontology_action_run",
            Some(&target_id),
            json!({
                "action_type_id": id,
                "target_object_id": run.target_object_id,
                "status": run.status,
                "approval_id": run.approval_id,
            }),
            None,
        )
        .await;

    Ok(Json(run))
}
