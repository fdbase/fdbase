//! Workflows (`core.workflows`) HTTP routes: DAG workflow CRUD, manual & webhook triggers,
//! run history inspection, and crash-resumable HITL approval continuation.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use fdbase_mod_workflows::WorkflowExecutionResult;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, ResumeWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary,
};
use fdbase_proto::{
    AppError, ApprovalRiskLevel, ErrorBody, Principal, SpaceId, SpaceRole, WorkflowId,
    WorkflowRunId, WorkflowTriggerKind,
};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::IntoParams;

use std::sync::Arc;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/workflows`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListWorkflowsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/workflows/runs`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListWorkflowRunsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Optional workflow definition ID filter.
    pub workflow_id: Option<WorkflowId>,
    /// Maximum number of runs to return (1..=200, default 50).
    pub limit: Option<usize>,
}

/// Persists a kernel HITL approval when a workflow execution suspends at an approval-gated step,
/// linking the created `ApprovalId` back to the suspended run and step run.
pub(crate) async fn handle_workflow_pending_approval(
    services: &RuntimeServices,
    principal: &Principal,
    exec: WorkflowExecutionResult,
) -> Result<WorkflowRunDetail, AppError> {
    let Some(pending) = exec.pending_approval else {
        return Ok(exec.detail);
    };

    let approval = services
        .core
        .approvals
        .create_approval(
            principal,
            CreateApprovalRequest {
                space_id: pending.space_id,
                conversation_id: None,
                action_kind: "workflow.step".to_string(),
                title: pending.title,
                summary: pending.summary,
                payload_json: Some(json!({
                    "workflow_id": pending.workflow_id,
                    "run_id": pending.run_id,
                    "step_run_id": pending.step_run_id,
                    "step_key": pending.step_key,
                    "step_payload": pending.payload_json,
                })),
                risk_level: Some(ApprovalRiskLevel::High),
                expires_at: None,
            },
        )
        .await?;

    services
        .workflows
        .attach_step_approval(
            principal.org_id,
            pending.run_id,
            pending.step_run_id,
            approval.id,
        )
        .await
}

/// Lists workflow definitions in a space.
#[utoipa::path(
    get,
    path = "/api/v1/workflows",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(ListWorkflowsQuery),
    responses(
        (status = 200, description = "Workflow definitions in space", body = [WorkflowDefinitionSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_workflows(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListWorkflowsQuery>,
) -> ApiResult<Json<Vec<WorkflowDefinitionSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(query.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .workflows
        .list_workflows(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new DAG workflow definition in a space.
#[utoipa::path(
    post,
    path = "/api/v1/workflows",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    request_body = CreateWorkflowRequest,
    responses(
        (status = 201, description = "Workflow created", body = WorkflowDefinitionSummary),
        (status = 400, description = "Invalid workflow DAG or fields", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateWorkflowRequest>,
) -> ApiResult<(StatusCode, Json<WorkflowDefinitionSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services.workflows.create_workflow(&principal, req).await?;
    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workflows.create",
            "workflow",
            Some(&target_id),
            json!({
                "name": created.name,
                "trigger_kind": created.trigger_kind,
                "step_count": created.steps.len(),
                "has_webhook_secret": created.has_webhook_secret,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Fetches a single workflow definition by ID.
#[utoipa::path(
    get,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    responses(
        (status = 200, description = "Workflow definition", body = WorkflowDefinitionSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
) -> ApiResult<Json<WorkflowDefinitionSummary>> {
    let services = state.require_services()?;
    let wf = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, wf.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(wf))
}

/// Updates an existing workflow definition and bumps its version.
#[utoipa::path(
    patch,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    request_body = UpdateWorkflowRequest,
    responses(
        (status = 200, description = "Workflow updated", body = WorkflowDefinitionSummary),
        (status = 400, description = "Invalid workflow DAG or fields", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
    Json(req): Json<UpdateWorkflowRequest>,
) -> ApiResult<Json<WorkflowDefinitionSummary>> {
    let services = state.require_services()?;
    let existing = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .workflows
        .update_workflow(&principal, id, req)
        .await?;
    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "workflows.update",
            "workflow",
            Some(&target_id),
            json!({
                "name": updated.name,
                "version": updated.version,
                "enabled": updated.enabled,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a workflow definition, its run history, and any Vault webhook secret.
#[utoipa::path(
    delete,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    responses(
        (status = 204, description = "Workflow deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let space_id = services.workflows.delete_workflow(&principal, id).await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workflows.delete",
            "workflow",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Triggers a workflow manually and drives execution until completion or HITL pause.
#[utoipa::path(
    post,
    path = "/api/v1/workflows/{id}/trigger",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    request_body = TriggerWorkflowRequest,
    responses(
        (status = 200, description = "Workflow run detail", body = WorkflowRunDetail),
        (status = 400, description = "Workflow disabled or invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn trigger_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
    Json(req): Json<TriggerWorkflowRequest>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;
    let wf = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, wf.space_id, SpaceRole::Editor)
        .await?;

    let input_json = req.input_json.unwrap_or_else(|| json!({}));
    let exec = services
        .workflows
        .trigger_workflow(&principal, id, WorkflowTriggerKind::Manual, input_json)
        .await?;
    let detail = handle_workflow_pending_approval(services, &principal, exec).await?;

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(wf.space_id),
            Some(principal.user_id),
            "workflows.trigger",
            "workflow_run",
            Some(&target_id),
            json!({
                "workflow_id": id,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Triggers a workflow via webhook after constant-time `X-Webhook-Secret` verification.
#[utoipa::path(
    post,
    path = "/api/v1/workflows/{id}/webhook",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    request_body = Value,
    responses(
        (status = 200, description = "Workflow run detail", body = WorkflowRunDetail),
        (status = 401, description = "Invalid or missing X-Webhook-Secret header", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn webhook_trigger(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    headers: HeaderMap,
    Path(id): Path<WorkflowId>,
    Json(payload): Json<Value>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;
    let wf = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, wf.space_id, SpaceRole::Editor)
        .await?;

    let provided_secret = headers
        .get("X-Webhook-Secret")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Unauthorized("missing or invalid X-Webhook-Secret header".into())
        })?;

    let verified = services
        .workflows
        .verify_webhook_secret(principal.org_id, id, provided_secret)
        .await?;
    if !verified {
        return Err(AppError::Unauthorized("invalid X-Webhook-Secret header".into()).into());
    }

    let exec = services
        .workflows
        .trigger_workflow(&principal, id, WorkflowTriggerKind::Webhook, payload)
        .await?;
    let detail = handle_workflow_pending_approval(services, &principal, exec).await?;

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(wf.space_id),
            Some(principal.user_id),
            "workflows.webhook",
            "workflow_run",
            Some(&target_id),
            json!({
                "workflow_id": id,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
            }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        wf.space_id,
        "webhook.received",
        format!(
            "Workflow '{}' ({}) webhook received (run {})",
            wf.name, id, detail.run.id
        ),
    );

    Ok(Json(detail))
}

/// Lists workflow execution runs in a space.
#[utoipa::path(
    get,
    path = "/api/v1/workflows/runs",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(ListWorkflowRunsQuery),
    responses(
        (status = 200, description = "Workflow execution runs", body = [WorkflowRunSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListWorkflowRunsQuery>,
) -> ApiResult<Json<Vec<WorkflowRunSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(query.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let runs = services
        .workflows
        .list_runs(&principal, query.space_id, query.workflow_id, query.limit)
        .await?;
    Ok(Json(runs))
}

/// Fetches detailed execution state and per-step checkpoints for a workflow run.
#[utoipa::path(
    get,
    path = "/api/v1/workflows/runs/{run_id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("run_id" = WorkflowRunId, Path, description = "Workflow run ID")),
    responses(
        (status = 200, description = "Workflow run detail", body = WorkflowRunDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow run not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_run_detail(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(run_id): Path<WorkflowRunId>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;
    let detail = services
        .workflows
        .get_run_detail(&principal, run_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(detail.run.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, detail.run.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(detail))
}

/// Resumes a suspended `WaitingApproval` workflow run after explicit approval or rejection.
#[utoipa::path(
    post,
    path = "/api/v1/workflows/runs/{run_id}/resume",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("run_id" = WorkflowRunId, Path, description = "Workflow run ID")),
    request_body = ResumeWorkflowRequest,
    responses(
        (status = 200, description = "Resumed workflow run detail", body = WorkflowRunDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow run not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Workflow run is not waiting for approval", body = ErrorBody)
    )
)]
pub async fn resume_run(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(run_id): Path<WorkflowRunId>,
    Json(req): Json<ResumeWorkflowRequest>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;
    let existing = services
        .workflows
        .get_run_detail(&principal, run_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.run.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.run.space_id, SpaceRole::Editor)
        .await?;

    let approved = req.approved.unwrap_or(true);
    let exec = services
        .workflows
        .resume_after_approval(
            &principal,
            run_id,
            req.step_run_id,
            approved,
            req.note.as_deref(),
        )
        .await?;
    let detail = handle_workflow_pending_approval(services, &principal, exec).await?;

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.run.space_id),
            Some(principal.user_id),
            "workflows.resume",
            "workflow_run",
            Some(&target_id),
            json!({
                "approved": approved,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}
