//! Workflows (`core.workflows`) run lifecycle routes (`list_runs`, `get_run_detail`,
//! `resume_run`, `cancel_run`, `retry_run`), HITL approval synchronization, and SSE broadcasts.

use axum::Json;
use axum::extract::{Path, Query, State};
use fdbase_core::approvals::ApprovalService;
use fdbase_core::events::EventBus;
use fdbase_mod_workflows::{WorkflowExecutionResult, WorkflowService};
use fdbase_proto::dto::approvals::{CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::dto::workflows::{
    CancelWorkflowRunRequest, ResumeWorkflowRequest, RetryWorkflowRunRequest, WorkflowRunDetail,
    WorkflowRunSummary,
};
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ApprovalRiskLevel, ErrorBody, Principal, SpaceId,
    SpaceRole, WorkflowId, WorkflowRunId, WorkflowRunStatus,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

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
pub(crate) async fn handle_workflow_pending_approval_with(
    approvals: &ApprovalService,
    workflows: &WorkflowService,
    principal: &Principal,
    exec: WorkflowExecutionResult,
) -> Result<WorkflowRunDetail, AppError> {
    let Some(pending) = exec.pending_approval else {
        return Ok(exec.detail);
    };

    let approval = approvals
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

    workflows
        .attach_step_approval(
            principal.org_id,
            pending.run_id,
            pending.step_run_id,
            approval.id,
        )
        .await
}

/// Convenience wrapper around [`handle_workflow_pending_approval_with`] using [`RuntimeServices`].
pub(crate) async fn handle_workflow_pending_approval(
    services: &RuntimeServices,
    principal: &Principal,
    exec: WorkflowExecutionResult,
) -> Result<WorkflowRunDetail, AppError> {
    handle_workflow_pending_approval_with(
        &services.core.approvals,
        &services.workflows,
        principal,
        exec,
    )
    .await
}

/// Broadcasts a real-time SSE event reflecting the workflow run's current status.
pub(crate) fn publish_workflow_run_event_with(events: &EventBus, detail: &WorkflowRunDetail) {
    let (action, attention_dot) = match detail.run.status {
        WorkflowRunStatus::Pending => ("workflow.run.pending", AttentionDot::None),
        WorkflowRunStatus::Running => ("workflow.run.running", AttentionDot::None),
        WorkflowRunStatus::WaitingApproval => (
            "workflow.run.waiting_approval",
            AttentionDot::PendingApproval,
        ),
        WorkflowRunStatus::Succeeded => ("workflow.run.succeeded", AttentionDot::Unread),
        WorkflowRunStatus::Failed => ("workflow.run.failed", AttentionDot::Failed),
        WorkflowRunStatus::Cancelled => ("workflow.run.cancelled", AttentionDot::None),
    };
    let summary = format!(
        "Workflow run {} {}",
        detail.run.id,
        detail.run.status.as_str()
    );
    let _ = events.publish(SystemEvent::BotActivity {
        org_id: detail.run.org_id,
        space_id: detail.run.space_id,
        thread_id: None,
        bot_id: None,
        action: action.to_string(),
        summary,
        attention_dot,
    });
}

/// Convenience wrapper around [`publish_workflow_run_event_with`] using [`RuntimeServices`].
pub(crate) fn publish_workflow_run_event(services: &RuntimeServices, detail: &WorkflowRunDetail) {
    publish_workflow_run_event_with(&services.core.events, detail);
}

/// Synchronously closes a linked kernel `approvals` record when a workflow run is resumed or
/// cancelled directly via `/api/v1/workflows/runs/{run_id}/{resume,cancel}`, eliminating ghost
/// `pending` approvals in Approvals Center.
async fn sync_close_linked_approval(
    services: &RuntimeServices,
    principal: &Principal,
    approval_id: ApprovalId,
    decision: ApprovalDecision,
    note: Option<String>,
) {
    match services
        .core
        .approvals
        .decide_approval(
            principal,
            approval_id,
            DecideApprovalRequest { decision, note },
        )
        .await
    {
        Ok(_) => {}
        Err(AppError::Conflict(_) | AppError::NotFound(_)) => {}
        Err(err) => {
            tracing::warn!(
                %approval_id,
                error = format!("{err:#}"),
                "failed synchronizing linked kernel approval state after workflow transition"
            );
        }
    }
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

/// Resumes a suspended `WaitingApproval` workflow run after explicit approval or rejection,
/// synchronously closing any linked kernel `approvals` record so no ghost approval remains.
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

    if let Some(approval_id) = existing.run.waiting_approval_id {
        sync_close_linked_approval(
            services,
            &principal,
            approval_id,
            if approved {
                ApprovalDecision::Approve
            } else {
                ApprovalDecision::Reject
            },
            req.note.clone(),
        )
        .await;
    }

    let detail = handle_workflow_pending_approval(services, &principal, exec).await?;
    publish_workflow_run_event(services, &detail);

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

/// Cancels an active (`pending`, `running`, or `waiting_approval`) workflow run and closes any
/// linked pending kernel approval.
#[utoipa::path(
    post,
    path = "/api/v1/workflows/runs/{run_id}/cancel",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("run_id" = WorkflowRunId, Path, description = "Workflow run ID")),
    request_body = CancelWorkflowRunRequest,
    responses(
        (status = 200, description = "Cancelled workflow run detail", body = WorkflowRunDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow run not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Workflow run is already terminal", body = ErrorBody)
    )
)]
pub async fn cancel_run(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(run_id): Path<WorkflowRunId>,
    body: Option<Json<CancelWorkflowRunRequest>>,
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

    let req = body.map(|Json(v)| v).unwrap_or_default();
    let detail = services
        .workflows
        .cancel_run(&principal, run_id, req.reason.as_deref())
        .await?;

    if let Some(approval_id) = existing.run.waiting_approval_id {
        let note = req
            .reason
            .clone()
            .or_else(|| Some("workflow run cancelled".to_string()));
        sync_close_linked_approval(
            services,
            &principal,
            approval_id,
            ApprovalDecision::Reject,
            note,
        )
        .await;
    }

    publish_workflow_run_event(services, &detail);

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.run.space_id),
            Some(principal.user_id),
            "workflows.cancel",
            "workflow_run",
            Some(&target_id),
            json!({
                "reason": req.reason,
                "status": detail.run.status,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Retries a `failed` or `cancelled` workflow run from the failed step (`from_scratch = false`)
/// or from the beginning (`from_scratch = true`).
#[utoipa::path(
    post,
    path = "/api/v1/workflows/runs/{run_id}/retry",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("run_id" = WorkflowRunId, Path, description = "Workflow run ID")),
    request_body = RetryWorkflowRunRequest,
    responses(
        (status = 200, description = "Retried workflow run detail", body = WorkflowRunDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow run not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Workflow run is not in a retryable state", body = ErrorBody)
    )
)]
pub async fn retry_run(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(run_id): Path<WorkflowRunId>,
    body: Option<Json<RetryWorkflowRunRequest>>,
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

    let req = body.map(|Json(v)| v).unwrap_or_default();
    let exec = services
        .workflows
        .retry_run(&principal, run_id, req.from_scratch)
        .await?;
    let detail = handle_workflow_pending_approval(services, &principal, exec).await?;
    publish_workflow_run_event(services, &detail);

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.run.space_id),
            Some(principal.user_id),
            "workflows.retry",
            "workflow_run",
            Some(&target_id),
            json!({
                "from_scratch": req.from_scratch,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}
