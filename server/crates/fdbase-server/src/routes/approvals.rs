//! Human-in-the-loop (HITL) approval workflow and Stored Actions routes.

#[path = "approvals_bots.rs"]
mod approvals_bots;
pub(crate) use approvals_bots::{approval_strips_allow_always, extract_approval_held_ceiling};
#[path = "approvals_plan.rs"]
mod approvals_plan;
#[path = "approvals_tables.rs"]
mod tables_exec;

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_ext::{ToolAccessLevel, ToolScopeCeiling};
use fdbase_mod_chat::APPROVAL_ACTION_PLAN_PROPOSE_START_WORK;
use fdbase_proto::dto::approvals::{
    ApprovalSummary, AwaitApprovalResponse, CreateApprovalRequest, DecideApprovalRequest,
    LOCAL_TOOL_TIMEOUT_SECS,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, plugin_id_for_module};
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ApprovalStatus, ConversationId, ErrorBody, Principal,
    SpaceId, SpaceRole, ToolExecutionOutput, WorkflowRunId, WorkflowStepRunId,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;
use uuid::Uuid;

use self::tables_exec::{
    emit_approved_table_tool_events, execute_approved_bot_table_action,
    persist_approval_execution_result,
};
use crate::auth::AuthPrincipal;
use crate::bot_tools::TOOL_NODE_RUN_TASK;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};
use crate::tools::tables::parse_table_id_arg;

fn extract_payload_conversation_id(payload: &serde_json::Value) -> Option<ConversationId> {
    payload
        .get("conversation_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| raw.parse::<ConversationId>().ok())
}

/// Verifies that `conversation_id` belongs to `expected_space_id` within `principal.org_id`
/// and that `principal` holds at least `required_role` on that space.
async fn verify_conversation_in_space_for_approval(
    services: &RuntimeServices,
    principal: &Principal,
    conversation_id: ConversationId,
    expected_space_id: SpaceId,
    required_role: SpaceRole,
) -> Result<(), AppError> {
    let conv = services
        .chat
        .get_conversation(principal, conversation_id)
        .await?;
    if conv.space_id != expected_space_id {
        return Err(AppError::Forbidden(format!(
            "conversation '{conversation_id}' does not belong to space '{expected_space_id}'"
        )));
    }
    services
        .core
        .spaces
        .require_space_access(principal, conv.space_id, required_role)
        .await?;
    Ok(())
}

/// Resolves and strictly authorizes the chat conversation to resume after an approval decision,
/// never blindly trusting `payload_json["conversation_id"]`.
async fn resolve_verified_resume_conversation(
    services: &RuntimeServices,
    principal: &Principal,
    existing: &ApprovalSummary,
    approval: &ApprovalSummary,
) -> Result<Option<ConversationId>, AppError> {
    let payload_conv_id = extract_payload_conversation_id(&approval.payload_json);
    if let (Some(explicit), Some(in_payload)) = (approval.conversation_id, payload_conv_id)
        && explicit != in_payload
    {
        return Err(AppError::Forbidden(format!(
            "approval '{}' conversation_id mismatch between column and payload",
            approval.id
        )));
    }
    let Some(conv_id) = approval.conversation_id.or(payload_conv_id) else {
        return Ok(None);
    };
    match services.chat.get_conversation(principal, conv_id).await {
        Ok(conv) => {
            if conv.space_id != existing.space_id {
                return Err(AppError::Forbidden(format!(
                    "conversation '{conv_id}' belongs to space '{}', refusing cross-space resume for approval '{}' in space '{}'",
                    conv.space_id, approval.id, existing.space_id
                )));
            }
            services
                .core
                .spaces
                .require_space_access(principal, conv.space_id, SpaceRole::Admin)
                .await?;
            Ok(Some(conv_id))
        }
        Err(AppError::NotFound(_)) => {
            tracing::warn!(
                approval_id = %approval.id,
                conversation_id = %conv_id,
                "linked conversation no longer exists; skipping post-approval chat resume"
            );
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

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
    if let Some(conv_id) = req.conversation_id {
        verify_conversation_in_space_for_approval(
            services,
            &principal,
            conv_id,
            req.space_id,
            SpaceRole::Editor,
        )
        .await?;
    }
    if let Some(payload) = req.payload_json.as_ref()
        && let Some(payload_conv_id) = extract_payload_conversation_id(payload)
    {
        if let Some(explicit) = req.conversation_id
            && explicit != payload_conv_id
        {
            return Err(AppError::Forbidden(format!(
                "payload_json.conversation_id '{payload_conv_id}' does not match conversation_id '{explicit}'"
            ))
            .into());
        }
        verify_conversation_in_space_for_approval(
            services,
            &principal,
            payload_conv_id,
            req.space_id,
            SpaceRole::Editor,
        )
        .await?;
    }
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
    let is_bot_table_action = matches!(
        existing.action_kind.as_str(),
        "bot.tables_create_row"
            | "bot.tables_update_row"
            | "bot.tables_delete_row"
            | "bot.tables_create_table"
    );

    if is_approve && is_bot_table_action {
        services
            .core
            .plugins
            .require_plugin_enabled(
                principal.org_id,
                Some(existing.space_id),
                CORE_PLUGIN_TABLES,
            )
            .await?;
        if existing.action_kind != "bot.tables_create_table" {
            let tid = parse_table_id_arg(&existing.payload_json, &existing.action_kind)?;
            let summary = services.tables.get_table_summary(&principal, tid).await?;
            if summary.space_id != existing.space_id {
                return Err(AppError::Forbidden(format!(
                    "table '{tid}' does not belong to approval space '{}'",
                    existing.space_id
                ))
                .into());
            }
        }
    }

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

    let prepared_plan_start_work = if existing.action_kind
        == APPROVAL_ACTION_PLAN_PROPOSE_START_WORK
    {
        Some(
            approvals_plan::prepare_plan_start_work(services, &principal, &existing, is_approve)
                .await?,
        )
    } else {
        None
    };
    let should_resume_chat = existing.action_kind.starts_with("tool.")
        || existing
            .payload_json
            .get("react_suspended")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);

    // Pre-verify any linked chat conversation BEFORE committing the approval status transition
    // so cross-space IDOR attempts via `conversation_id` or `payload_json["conversation_id"]`
    // are rejected with 403 Forbidden without mutating approval state or executing tools.
    if should_resume_chat {
        let _ = resolve_verified_resume_conversation(services, &principal, &existing, &existing)
            .await?;
    }

    let mut approval = services
        .core
        .approvals
        .decide_approval(&principal, id, req)
        .await?;

    let (bot_thread_id, bot_sender_id) =
        extract_bot_approval_thread_context(&approval.payload_json);

    let resume_conversation_id = if should_resume_chat {
        resolve_verified_resume_conversation(services, &principal, &existing, &approval).await?
    } else {
        None
    };

    if let Some(prepared) = prepared_plan_start_work {
        match approval.status {
            ApprovalStatus::Approved => {
                approvals_plan::execute_plan_start_work_approval(
                    services, &principal, &approval, prepared,
                )
                .await?;
            }
            ApprovalStatus::Rejected => {
                approvals_plan::execute_plan_start_work_rejection(
                    services, &principal, &approval, prepared,
                )
                .await?;
            }
            ApprovalStatus::Pending | ApprovalStatus::Expired => {}
        }
    } else if approval.status == ApprovalStatus::Approved
        && let Some((tool_name, arguments, ceiling)) = prepared_tool
    {
        if tool_name == TOOL_NODE_RUN_TASK
            && let Some(thread_id) = bot_thread_id
        {
            approvals_bots::spawn_bot_node_run_task_approval(
                &state,
                services,
                &principal,
                &approval,
                tool_name,
                arguments,
                ceiling,
                thread_id,
                bot_sender_id,
            )
            .await;
        } else {
            let timeout = Duration::from_secs(LOCAL_TOOL_TIMEOUT_SECS);
            let output = match tokio::time::timeout(
                timeout,
                services.tools.execute_with_ceiling(
                    &tool_name,
                    &principal,
                    approval.space_id,
                    arguments,
                    ceiling,
                    true,
                ),
            )
            .await
            {
                Ok(Ok(out)) => out,
                Ok(Err(err @ AppError::Forbidden(_))) => return Err(err.into()),
                Ok(Err(err)) => {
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
                Err(_) => {
                    tracing::warn!(
                        approval_id = %approval.id,
                        tool_name = %tool_name,
                        timeout_secs = LOCAL_TOOL_TIMEOUT_SECS,
                        "approved local tool execution exceeded 270s Stored Actions timeout"
                    );
                    ToolExecutionOutput {
                        tool_name: tool_name.clone(),
                        ok: false,
                        summary: format!(
                            "工具 `{tool_name}` 执行超时（>{LOCAL_TOOL_TIMEOUT_SECS}s）"
                        ),
                        result_json: serde_json::json!({
                            "error": "local_tool_timeout",
                            "timeout_secs": LOCAL_TOOL_TIMEOUT_SECS,
                        }),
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

            if output.ok {
                emit_approved_table_tool_events(
                    services,
                    &principal,
                    approval.space_id,
                    &tool_name,
                    &output.result_json,
                );
            }

            if let Some(thread_id) = bot_thread_id {
                approvals_bots::append_bot_tool_approval_callback(
                    services,
                    &principal,
                    &approval,
                    &tool_name,
                    &output,
                    thread_id,
                    bot_sender_id,
                )
                .await;
            }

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
        }
    } else if approval.status == ApprovalStatus::Rejected {
        if let Some(thread_id) = bot_thread_id {
            approvals_bots::append_bot_rejection_callback(
                services,
                &principal,
                &approval,
                thread_id,
                bot_sender_id,
            )
            .await;
        }
        if should_resume_chat && let Some(conv_id) = resume_conversation_id {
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
    }

    if approval.status == ApprovalStatus::Approved && is_bot_table_action {
        let exec_result = execute_approved_bot_table_action(services, &principal, &approval).await;
        persist_approval_execution_result(services, &principal, &mut approval, &exec_result)
            .await?;
        let approval_id_str = approval.id.to_string();
        let _ = services
            .core
            .audit
            .record(
                principal.org_id,
                Some(approval.space_id),
                Some(principal.user_id),
                "bot_tool.executed_after_approval",
                "approval",
                Some(&approval_id_str),
                json!({
                    "approval_id": approval.id,
                    "action_kind": approval.action_kind,
                    "execution_result": exec_result,
                }),
                None,
            )
            .await?;
        if let Some(thread_id) = bot_thread_id {
            approvals_bots::append_bot_table_action_callback(
                services,
                &principal,
                &approval,
                &exec_result,
                thread_id,
                bot_sender_id,
            )
            .await;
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
        match services
            .workflows
            .resume_after_approval(
                &principal,
                run_id,
                step_run_id,
                approval.status == ApprovalStatus::Approved,
                approval.decision_note.as_deref(),
            )
            .await
        {
            Ok(exec) => {
                let detail = crate::routes::workflows::handle_workflow_pending_approval(
                    services, &principal, exec,
                )
                .await?;
                crate::routes::workflows::publish_workflow_run_event(services, &detail);
            }
            Err(AppError::Conflict(reason)) => {
                tracing::info!(
                    approval_id = %approval.id,
                    %run_id,
                    %reason,
                    "workflow run was already resumed or terminal; keeping approval decision idempotent"
                );
            }
            Err(AppError::NotFound(reason)) => {
                tracing::warn!(
                    approval_id = %approval.id,
                    %run_id,
                    %reason,
                    "workflow run not found while resuming after approval decision"
                );
            }
            Err(err) => return Err(err.into()),
        }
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

/// Query parameters for read-only `GET /api/v1/approvals/by-call/{call_id}/await`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct AwaitApprovalQuery {
    /// Optional wait budget in seconds (clamped to `1..=270` so it never exceeds upstream 300s MCP timeout).
    pub timeout_secs: Option<u64>,
}

/// Extracts optional `(thread_id, bot_id)` callback metadata from a `core.bots` approval payload.
#[must_use]
pub fn extract_bot_approval_thread_context(
    payload_json: &serde_json::Value,
) -> (Option<Uuid>, Option<Uuid>) {
    let thread_id = payload_json
        .get("thread_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| raw.parse::<Uuid>().ok());
    let bot_id = payload_json
        .get("bot_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| raw.parse::<Uuid>().ok());
    (thread_id, bot_id)
}

/// Clamps an await timeout to `[1, LOCAL_TOOL_TIMEOUT_SECS]` (`270s`).
#[must_use]
pub fn clamp_await_timeout_secs(requested: Option<u64>) -> u64 {
    requested
        .unwrap_or(LOCAL_TOOL_TIMEOUT_SECS)
        .clamp(1, LOCAL_TOOL_TIMEOUT_SECS)
}

/// Strictly read-only await endpoint for a Stored Action keyed by `call_id`.
///
/// Reconnecting clients poll/await this endpoint without ever re-running permission gates.
#[utoipa::path(
    get,
    path = "/api/v1/approvals/by-call/{call_id}/await",
    tag = "Approvals",
    security(("bearer_auth" = [])),
    params(
        ("call_id" = String, Path, description = "Idempotent Stored Action call_id"),
        AwaitApprovalQuery
    ),
    responses(
        (status = 200, description = "Current or terminal Stored Action state", body = AwaitApprovalResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Approval not found", body = ErrorBody)
    )
)]
pub async fn await_approval_by_call(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(call_id): Path<String>,
    Query(query): Query<AwaitApprovalQuery>,
) -> ApiResult<Json<AwaitApprovalResponse>> {
    let services = state.require_services()?;
    let initial = services
        .core
        .approvals
        .get_stored_action_by_call_id(&principal, &call_id)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, initial.space_id, SpaceRole::Viewer)
        .await?;

    if initial.status.is_terminal() {
        return Ok(Json(AwaitApprovalResponse {
            approval: initial,
            terminal: true,
            timed_out: false,
        }));
    }

    let deadline = tokio::time::Instant::now()
        + Duration::from_secs(clamp_await_timeout_secs(query.timeout_secs));
    let mut current = initial;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Ok(Json(AwaitApprovalResponse {
                approval: current,
                terminal: false,
                timed_out: true,
            }));
        }
        tokio::time::sleep_until(deadline.min(now + Duration::from_millis(250))).await;
        current = services
            .core
            .approvals
            .get_stored_action_by_call_id(&principal, &call_id)
            .await?;
        if current.status.is_terminal() {
            return Ok(Json(AwaitApprovalResponse {
                approval: current,
                terminal: true,
                timed_out: false,
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::dto::approvals::UPSTREAM_MCP_TIMEOUT_SECS;

    use super::*;

    #[test]
    fn await_timeout_is_strictly_bounded_below_upstream_mcp_timeout() {
        const {
            assert!(LOCAL_TOOL_TIMEOUT_SECS == 270);
            assert!(LOCAL_TOOL_TIMEOUT_SECS < UPSTREAM_MCP_TIMEOUT_SECS);
        }
        assert_eq!(clamp_await_timeout_secs(None), 270);
        assert_eq!(clamp_await_timeout_secs(Some(0)), 1);
        assert_eq!(clamp_await_timeout_secs(Some(45)), 45);
        assert_eq!(clamp_await_timeout_secs(Some(600)), 270);
    }

    #[test]
    fn extract_bot_approval_thread_context_parses_valid_uuids_and_ignores_invalid() {
        let tid = Uuid::new_v4();
        let bid = Uuid::new_v4();
        let payload = serde_json::json!({
            "thread_id": tid.to_string(),
            "bot_id": bid.to_string(),
        });
        assert_eq!(
            extract_bot_approval_thread_context(&payload),
            (Some(tid), Some(bid))
        );

        let missing = serde_json::json!({ "conversation_id": "abc" });
        assert_eq!(extract_bot_approval_thread_context(&missing), (None, None));

        let malformed = serde_json::json!({ "thread_id": "not-a-uuid", "bot_id": 123 });
        assert_eq!(
            extract_bot_approval_thread_context(&malformed),
            (None, None)
        );
    }

    #[test]
    fn extract_payload_conversation_id_parses_uuid_and_rejects_malformed_values() {
        let conv_id = ConversationId::new();
        assert_eq!(
            extract_payload_conversation_id(&serde_json::json!({ "conversation_id": conv_id })),
            Some(conv_id)
        );
        assert_eq!(
            extract_payload_conversation_id(
                &serde_json::json!({ "conversation_id": "not-a-uuid" })
            ),
            None
        );
        assert_eq!(
            extract_payload_conversation_id(&serde_json::json!({})),
            None
        );
    }
}
