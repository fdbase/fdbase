//! Human-in-the-loop (HITL) approval workflow routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_ext::{ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ApprovalStatus, ConnectorSyncRunId, ErrorBody,
    OntologyActionRunId, SpaceId, SpaceRole, ToolExecutionOutput, WorkflowRunId, WorkflowStepRunId,
};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/approvals`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListApprovalsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional approval status filter (`pending`, `approved`, `rejected`, `expired`).
    pub status: Option<ApprovalStatus>,
}

/// Lists HITL approval requests in the caller's organization.
#[utoipa::path(
    get,
    path = "/api/v1/approvals",
    tag = "Approvals",
    security(("bearer_auth" = [])),
    params(ListApprovalsQuery),
    responses(
        (status = 200, description = "Approval requests", body = [ApprovalSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_approvals(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListApprovalsQuery>,
) -> ApiResult<Json<Vec<ApprovalSummary>>> {
    let services = state.require_services()?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let items = services
        .core
        .approvals
        .list_approvals(&principal, query.space_id, query.status)
        .await?;
    Ok(Json(items))
}

/// Creates a new pending HITL approval request.
#[utoipa::path(
    post,
    path = "/api/v1/approvals",
    tag = "Approvals",
    security(("bearer_auth" = [])),
    request_body = CreateApprovalRequest,
    responses(
        (status = 201, description = "Approval created", body = ApprovalSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn create_approval(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateApprovalRequest>,
) -> ApiResult<(StatusCode, Json<ApprovalSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;
    let approval = services
        .core
        .approvals
        .create_approval(&principal, req)
        .await?;
    Ok((StatusCode::CREATED, Json(approval)))
}

/// Fetches a single HITL approval request by ID.
#[utoipa::path(
    get,
    path = "/api/v1/approvals/{id}",
    tag = "Approvals",
    security(("bearer_auth" = [])),
    params(("id" = ApprovalId, Path, description = "Approval ID")),
    responses(
        (status = 200, description = "Approval details", body = ApprovalSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Approval not found", body = ErrorBody)
    )
)]
pub async fn get_approval(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ApprovalId>,
) -> ApiResult<Json<ApprovalSummary>> {
    let services = state.require_services()?;
    let approval = services.core.approvals.get_approval(&principal, id).await?;
    services
        .core
        .spaces
        .require_space_access(&principal, approval.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(approval))
}

/// Submits an approve or reject decision on a pending approval (idempotency-guarded),
/// executing approved tool actions and resuming any linked suspended chat conversation.
#[utoipa::path(
    post,
    path = "/api/v1/approvals/{id}/decide",
    tag = "Approvals",
    security(("bearer_auth" = [])),
    params(("id" = ApprovalId, Path, description = "Approval ID")),
    request_body = DecideApprovalRequest,
    responses(
        (status = 200, description = "Approval decided", body = ApprovalSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Approval not found", body = ErrorBody),
        (status = 409, description = "Approval already decided", body = ErrorBody)
    )
)]
pub async fn decide_approval(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ApprovalId>,
    Json(req): Json<DecideApprovalRequest>,
) -> ApiResult<Json<ApprovalSummary>> {
    let services = state.require_services()?;
    let existing = services.core.approvals.get_approval(&principal, id).await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Admin)
        .await?;
    let is_approve = req.decision == ApprovalDecision::Approve;

    // Pre-validate plugin enablement and ToolScopeCeiling BEFORE committing the approval status
    // transition so a disabled plugin or denied ceiling leaves the approval pending instead of
    // corrupting it to `approved` without execution.
    let prepared_tool = if is_approve && existing.action_kind.starts_with("tool.") {
        let tool_name = existing
            .payload_json
            .get("tool_name")
            .and_then(serde_json::Value::as_str)
            .or_else(|| existing.action_kind.strip_prefix("tool."))
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "approval '{}' is missing tool_name for action '{}'",
                    existing.id, existing.action_kind
                ))
            })?
            .to_string();
        let arguments = existing
            .payload_json
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));

        let handler = services
            .tools
            .get(&tool_name)
            .ok_or_else(|| AppError::NotFound(format!("tool '{tool_name}' not found")))?;
        let descriptor = handler.descriptor();
        let plugin_enabled = match plugin_id_for_module(&descriptor.module_id) {
            Some(plugin_id) => {
                services
                    .core
                    .plugins
                    .is_plugin_enabled(principal.org_id, Some(existing.space_id), plugin_id)
                    .await?
            }
            None => true,
        };
        let space_role = services
            .core
            .spaces
            .effective_space_role(&principal, existing.space_id)
            .await?;
        let ceiling = ToolScopeCeiling::new(
            plugin_enabled,
            ToolAccessLevel::from_space_role(space_role),
            ToolAccessLevel::Allow,
        );
        ceiling.authorize(&descriptor, true)?;
        Some((tool_name, arguments, ceiling))
    } else {
        None
    };

    let approval = services
        .core
        .approvals
        .decide_approval(&principal, id, req)
        .await?;

    let resume_conversation_id = approval.conversation_id.or_else(|| {
        approval
            .payload_json
            .get("conversation_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse::<fdbase_proto::ConversationId>().ok())
    });
    let should_resume_chat = existing.action_kind.starts_with("tool.")
        || existing
            .payload_json
            .get("react_suspended")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);

    if approval.status == ApprovalStatus::Approved
        && let Some((tool_name, arguments, ceiling)) = prepared_tool
    {
        let output = match services
            .tools
            .execute_with_ceiling(
                &tool_name,
                &principal,
                approval.space_id,
                arguments,
                ceiling,
                true,
            )
            .await
        {
            Ok(out) => out,
            Err(err @ AppError::Forbidden(_)) => return Err(err.into()),
            Err(err) => {
                tracing::warn!(
                    approval_id = %approval.id,
                    tool_name = %tool_name,
                    error = %err,
                    "approved tool execution failed with runtime/parameter error; wrapping as failed ToolExecutionOutput for chat resumption"
                );
                ToolExecutionOutput {
                    tool_name: tool_name.clone(),
                    ok: false,
                    summary: format!("工具 `{tool_name}` 执行失败：{err}"),
                    result_json: serde_json::json!({ "error": err.to_string() }),
                }
            }
        };

        let approval_id_str = approval.id.to_string();
        let _ = services
            .core
            .audit
            .record(
                principal.org_id,
                Some(approval.space_id),
                Some(principal.user_id),
                "tool.executed_after_approval",
                "approval",
                Some(&approval_id_str),
                serde_json::json!({
                    "approval_id": approval.id,
                    "tool_name": tool_name,
                    "output": output,
                }),
                None,
            )
            .await?;

        if should_resume_chat && let Some(conv_id) = resume_conversation_id {
            let bridge = std::sync::Arc::clone(&services.chat_bridge);
            if let Err(err) = services
                .chat
                .resume_after_approval(
                    &principal,
                    conv_id,
                    &approval,
                    Some(&output),
                    bridge.clone(),
                    Some(bridge.clone()),
                    bridge,
                )
                .await
            {
                tracing::warn!(
                    approval_id = %approval.id,
                    conversation_id = %conv_id,
                    error = %err,
                    "failed resuming chat conversation after approved tool execution"
                );
            }
        }
    } else if approval.status == ApprovalStatus::Rejected
        && should_resume_chat
        && let Some(conv_id) = resume_conversation_id
    {
        let bridge = std::sync::Arc::clone(&services.chat_bridge);
        if let Err(err) = services
            .chat
            .resume_after_approval(
                &principal,
                conv_id,
                &approval,
                None,
                bridge.clone(),
                Some(bridge.clone()),
                bridge,
            )
            .await
        {
            tracing::warn!(
                approval_id = %approval.id,
                conversation_id = %conv_id,
                error = %err,
                "failed resuming chat conversation after rejected approval"
            );
        }
    }

    if existing.action_kind == "workflow.step"
        && matches!(
            approval.status,
            ApprovalStatus::Approved | ApprovalStatus::Rejected
        )
        && let Some(run_id) = approval
            .payload_json
            .get("run_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse::<WorkflowRunId>().ok())
    {
        let step_run_id = approval
            .payload_json
            .get("step_run_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse::<WorkflowStepRunId>().ok());
        let exec = services
            .workflows
            .resume_after_approval(
                &principal,
                run_id,
                step_run_id,
                approval.status == ApprovalStatus::Approved,
                approval.decision_note.as_deref(),
            )
            .await?;
        crate::routes::workflows::handle_workflow_pending_approval(services, &principal, exec)
            .await?;
    } else if existing.action_kind == "ontology.action"
        && matches!(
            approval.status,
            ApprovalStatus::Approved | ApprovalStatus::Rejected
        )
        && let Some(action_run_id) = approval
            .payload_json
            .get("action_run_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse::<OntologyActionRunId>().ok())
    {
        let _ = services
            .ontology
            .complete_action_approval(
                &principal,
                action_run_id,
                approval.status == ApprovalStatus::Approved,
                approval.decision_note.as_deref(),
            )
            .await?;
    } else if existing.action_kind == "connector.writeback"
        && matches!(
            approval.status,
            ApprovalStatus::Approved | ApprovalStatus::Rejected
        )
        && let Some(run_id) = approval
            .payload_json
            .get("run_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| raw.parse::<ConnectorSyncRunId>().ok())
    {
        let _ = services
            .connectors
            .complete_writeback_approval(
                principal.org_id,
                run_id,
                approval.status == ApprovalStatus::Approved,
                approval.decision_note.as_deref(),
            )
            .await?;
    } else if existing.action_kind == fdbase_core::approvals::APPROVAL_ACTION_MEMORY_DREAM_BATCH
        && matches!(
            approval.status,
            ApprovalStatus::Approved | ApprovalStatus::Rejected
        )
    {
        crate::routes::memory_evolution::apply_dream_batch_decision_from_approval(
            services, &principal, &approval,
        )
        .await?;
    }

    Ok(Json(approval))
}
