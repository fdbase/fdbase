//! Connectors (`core.connectors`) HTTP routes: external connector CRUD, rate-limited
//! antiloop-guarded inbound sync, HITL-gated outbound writebacks, and sync run history.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest, UpdateConnectorRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CONNECTORS;
use fdbase_proto::{ApprovalRiskLevel, ConnectorId, ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/connectors`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListConnectorsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/connectors/{id}/runs`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListConnectorRunsQuery {
    /// Maximum number of sync runs to return (1..=200, default 50).
    pub limit: Option<usize>,
}

/// Lists external connectors in a space.
#[utoipa::path(
    get,
    path = "/api/v1/connectors",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(ListConnectorsQuery),
    responses(
        (status = 200, description = "Connectors in space", body = [ConnectorSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_connectors(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListConnectorsQuery>,
) -> ApiResult<Json<Vec<ConnectorSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(query.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .connectors
        .list_connectors(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new external connector in a space.
#[utoipa::path(
    post,
    path = "/api/v1/connectors",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    request_body = CreateConnectorRequest,
    responses(
        (status = 201, description = "Connector created", body = ConnectorSummary),
        (status = 400, description = "Invalid connector fields", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_connector(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateConnectorRequest>,
) -> ApiResult<(StatusCode, Json<ConnectorSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CONNECTORS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services
        .connectors
        .create_connector(&principal, req)
        .await?;
    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "connectors.create",
            "connector",
            Some(&target_id),
            json!({
                "name": created.name,
                "connector_kind": created.connector_kind,
                "plugin_id": created.plugin_id,
                "rate_limit_rpm": created.rate_limit_rpm,
                "require_writeback_approval": created.require_writeback_approval,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Fetches a single external connector by ID.
#[utoipa::path(
    get,
    path = "/api/v1/connectors/{id}",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(("id" = ConnectorId, Path, description = "Connector ID")),
    responses(
        (status = 200, description = "Connector summary", body = ConnectorSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_connector(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
) -> ApiResult<Json<ConnectorSummary>> {
    let services = state.require_services()?;
    let connector = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(connector.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, connector.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(connector))
}

/// Updates an external connector's metadata, status, rate limit, or cursor.
#[utoipa::path(
    patch,
    path = "/api/v1/connectors/{id}",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(("id" = ConnectorId, Path, description = "Connector ID")),
    request_body = UpdateConnectorRequest,
    responses(
        (status = 200, description = "Connector updated", body = ConnectorSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_connector(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
    Json(req): Json<UpdateConnectorRequest>,
) -> ApiResult<Json<ConnectorSummary>> {
    let services = state.require_services()?;
    let existing = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .connectors
        .update_connector(&principal, id, req)
        .await?;
    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "connectors.update",
            "connector",
            Some(&target_id),
            json!({
                "name": updated.name,
                "status": updated.status,
                "rate_limit_rpm": updated.rate_limit_rpm,
                "require_writeback_approval": updated.require_writeback_approval,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes an external connector and its sync runs.
#[utoipa::path(
    delete,
    path = "/api/v1/connectors/{id}",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(("id" = ConnectorId, Path, description = "Connector ID")),
    responses(
        (status = 204, description = "Connector deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_connector(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let _ = services.connectors.delete_connector(&principal, id).await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "connectors.delete",
            "connector",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Lists recent inbound and outbound sync runs for a connector.
#[utoipa::path(
    get,
    path = "/api/v1/connectors/{id}/runs",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConnectorId, Path, description = "Connector ID"),
        ListConnectorRunsQuery
    ),
    responses(
        (status = 200, description = "Connector sync runs", body = [ConnectorSyncRunSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
    Query(query): Query<ListConnectorRunsQuery>,
) -> ApiResult<Json<Vec<ConnectorSyncRunSummary>>> {
    let services = state.require_services()?;
    let existing = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let runs = services
        .connectors
        .list_sync_runs(&principal, id, query.limit)
        .await?;
    Ok(Json(runs))
}

/// Processes an inbound sync batch with rate-limit enforcement and antiloop protection.
#[utoipa::path(
    post,
    path = "/api/v1/connectors/{id}/inbound",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(("id" = ConnectorId, Path, description = "Connector ID")),
    request_body = ConnectorInboundSyncRequest,
    responses(
        (status = 200, description = "Inbound sync result", body = ConnectorSyncResult),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Connector paused", body = ErrorBody)
    )
)]
pub async fn process_inbound(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
    Json(req): Json<ConnectorInboundSyncRequest>,
) -> ApiResult<Json<ConnectorSyncResult>> {
    let services = state.require_services()?;
    let existing = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let result = services
        .connectors
        .process_inbound_sync(&principal, id, req)
        .await?;

    let target_id = result.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "connectors.inbound",
            "connector_sync_run",
            Some(&target_id),
            json!({
                "connector_id": id,
                "status": result.run.status,
                "antiloop_blocked": result.antiloop_blocked,
                "rate_limited": result.rate_limited,
                "records_processed": result.run.records_processed,
            }),
            None,
        )
        .await;

    Ok(Json(result))
}

/// Requests an outbound writeback through a connector, creating a kernel L1 HITL approval
/// when `require_writeback_approval` is enabled.
#[utoipa::path(
    post,
    path = "/api/v1/connectors/{id}/writeback",
    tag = "Connectors",
    security(("bearer_auth" = [])),
    params(("id" = ConnectorId, Path, description = "Connector ID")),
    request_body = ConnectorWritebackRequest,
    responses(
        (status = 200, description = "Outbound writeback result", body = ConnectorSyncResult),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Connector not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Connector paused", body = ErrorBody)
    )
)]
pub async fn request_writeback(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConnectorId>,
    Json(req): Json<ConnectorWritebackRequest>,
) -> ApiResult<Json<ConnectorSyncResult>> {
    let services = state.require_services()?;
    let existing = services.connectors.get_connector(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CONNECTORS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let target_external_id = req.target_external_id.clone();
    let mut res = services
        .connectors
        .request_writeback(&principal, id, req)
        .await?;

    if res.requires_approval {
        let approval = services
            .core
            .approvals
            .create_approval(
                &principal,
                CreateApprovalRequest {
                    space_id: existing.space_id,
                    conversation_id: None,
                    action_kind: "connector.writeback".to_string(),
                    title: format!("Connector writeback: {}", existing.name),
                    summary: format!(
                        "Approve outbound writeback to '{}' via connector '{}' ({})",
                        target_external_id, existing.name, existing.connector_kind
                    ),
                    payload_json: Some(json!({
                        "connector_id": id,
                        "run_id": res.run.id,
                    })),
                    risk_level: Some(ApprovalRiskLevel::High),
                    expires_at: None,
                },
            )
            .await?;

        let updated_run = services
            .connectors
            .attach_writeback_approval(principal.org_id, res.run.id, approval.id)
            .await?;
        res.approval_id = Some(approval.id);
        res.run = updated_run;
    }

    let target_id = res.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "connectors.writeback",
            "connector_sync_run",
            Some(&target_id),
            json!({
                "connector_id": id,
                "status": res.run.status,
                "requires_approval": res.requires_approval,
                "approval_id": res.approval_id,
                "rate_limited": res.rate_limited,
            }),
            None,
        )
        .await;

    Ok(Json(res))
}
