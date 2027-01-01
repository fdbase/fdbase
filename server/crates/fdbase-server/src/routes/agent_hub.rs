//! Unified `core.agent` Hub routes (ADR-0008 Slice 3 & Slice 4):
//! - `GET  /api/v1/spaces/{space_id}/agent/supervisor`
//! - `POST /api/v1/spaces/{space_id}/agent/supervisor/dispatch`
//! - `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor`
//! - `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/rewind`
//! - `GET  /api/v1/spaces/{space_id}/agent/needs-you`

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_mod_chat::{
    RichMessageContext, compute_dot_priority, make_preview, validate_dispatch_tasks,
};
use fdbase_proto::dto::agent::{
    AgentWorkCapsuleDto, DispatchSupervisorWorkersRequest, DispatchSupervisorWorkersResponse,
    NeedsYouApprovalItem, NeedsYouApprovalSource, NeedsYouResponse, NeedsYouWorkflowItem,
    RewindConversationRequest, RewindConversationResponse, SpaceSupervisorResponse,
    SwitchExecutorRequest, SwitchExecutorResponse, WorkerConversationSummary,
};
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::chat::{
    AgentDotPriority, ChatStreamEvent, ExecutorTargetDto, SendMessageRequest,
    WorkerConversationStatus,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_WORKFLOWS};
use fdbase_proto::{
    ApprovalStatus, ConversationId, ErrorBody, Principal, SpaceId, SpaceRole, WorkflowRunStatus,
};
use serde_json::json;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::approvals::{approval_strips_allow_always, extract_approval_held_ceiling};
use crate::state::{AppState, RuntimeServices};

const MAX_SUPERVISOR_WORKERS_LIST: i64 = 32;
const MAX_NEEDS_YOU_WORKERS: i64 = 50;
const MAX_NEEDS_YOU_WORKFLOW_RUNS: usize = 100;

/// Classifies the origin subsystem of a pending HITL approval for the unified Needs You inbox.
#[must_use]
pub fn classify_approval_source(approval: &ApprovalSummary) -> NeedsYouApprovalSource {
    if approval.action_kind == "workflow.step"
        || approval.action_kind.starts_with("workflow.")
        || approval.payload_json.get("run_id").is_some()
    {
        return NeedsYouApprovalSource::Workflows;
    }
    if approval.action_kind == fdbase_mod_chat::APPROVAL_ACTION_PLAN_PROPOSE_START_WORK
        || approval.action_kind.starts_with("plan.")
    {
        return NeedsYouApprovalSource::Plan;
    }
    if approval.action_kind.starts_with("bot.")
        || approval.payload_json.get("thread_id").is_some()
        || approval.payload_json.get("bot_id").is_some()
    {
        return NeedsYouApprovalSource::Bots;
    }
    if approval.conversation_id.is_some()
        || approval.action_kind.starts_with("chat.")
        || approval.action_kind.starts_with("tool.")
    {
        return NeedsYouApprovalSource::Chat;
    }
    NeedsYouApprovalSource::System
}

/// Idempotently retrieves or creates the Space's single pinned Super Agent conversation
/// (`conversation_kind: "supervisor"`), along with active worker counts, Work Capsule summary,
/// and canonical single-dot priority (`needs_you` > `failed` > `unread` > `null`).
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/agent/supervisor",
    tag = "Agent Hub",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Space Super Agent supervisor summary", body = SpaceSupervisorResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_space_supervisor(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<SpaceSupervisorResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let conversation = services
        .chat
        .get_or_create_supervisor(&principal, space_id)
        .await?;
    let workers = services
        .chat
        .list_worker_conversations(
            &principal,
            space_id,
            conversation.id,
            MAX_SUPERVISOR_WORKERS_LIST,
        )
        .await?;
    let pending_approvals = services
        .core
        .approvals
        .list_approvals(&principal, Some(space_id), Some(ApprovalStatus::Pending))
        .await?
        .len();
    let tasks = services
        .chat
        .list_active_work_tasks(&principal, space_id)
        .await?;
    let capsule = fdbase_mod_chat::service::summarize_work_capsule(&tasks, pending_approvals);

    let active_worker_count = workers
        .iter()
        .filter(|w| w.status == WorkerConversationStatus::Running)
        .count();
    let blocked_worker_count = workers
        .iter()
        .filter(|w| w.status == WorkerConversationStatus::Blocked)
        .count();
    let total_running = capsule.running_count.saturating_add(active_worker_count);
    let active_task_title = capsule.active_task_title.or_else(|| {
        workers
            .iter()
            .find(|w| w.status == WorkerConversationStatus::Running)
            .map(|w| w.conversation.title.clone())
    });
    let headline = if pending_approvals > 0 {
        format!("待审批 · {pending_approvals}")
    } else if blocked_worker_count > 0 {
        format!("已阻塞 · {blocked_worker_count} 项任务")
    } else if total_running > 0 {
        if let Some(ref title) = active_task_title {
            if total_running > 1 {
                format!("运行中 · {title} 等 {total_running} 项")
            } else {
                format!("运行中 · {title}")
            }
        } else {
            format!("运行中 · {total_running} 项任务")
        }
    } else {
        capsule.headline
    };

    let has_unread = conversation.attention_dot == Some(AgentDotPriority::Unread)
        || workers
            .iter()
            .any(|w| w.dot_priority == Some(AgentDotPriority::Unread));
    let dot_priority = compute_dot_priority(pending_approvals, blocked_worker_count, has_unread);

    Ok(Json(SpaceSupervisorResponse {
        space_id,
        conversation,
        active_worker_count,
        blocked_worker_count,
        workers,
        work_capsule: AgentWorkCapsuleDto {
            pending_approvals,
            running_count: total_running,
            queued_count: capsule.queued_count,
            undelivered_reports: capsule.undelivered_reports,
            active_task_title,
            headline,
        },
        dot_priority,
    }))
}

/// Spawns `1..=16` isolated isomorphic worker conversations (`conversation_kind: "worker"`)
/// under the Space's Super Agent supervisor and kicks off non-blocking background execution.
///
/// Enforces explicit `Completed`/`Blocked` closure reporting and a PG17 atomic batch fan-in
/// barrier so the supervisor is woken ONCE when all siblings sharing `batch_id` have settled.
/// Direct user messages into any worker conversation route straight to that worker via the
/// standard `/api/v1/conversations/{id}/messages/stream` endpoint.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/agent/supervisor/dispatch",
    tag = "Agent Hub",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = DispatchSupervisorWorkersRequest,
    responses(
        (status = 201, description = "Isolated worker conversations spawned and dispatched", body = DispatchSupervisorWorkersResponse),
        (status = 400, description = "Invalid dispatch task batch", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn dispatch_supervisor_workers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<DispatchSupervisorWorkersRequest>,
) -> ApiResult<(StatusCode, Json<DispatchSupervisorWorkersResponse>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;
    validate_dispatch_tasks(&req.tasks)?;

    let supervisor = services
        .chat
        .get_or_create_supervisor(&principal, space_id)
        .await?;
    let batch_id = req.batch_id.unwrap_or_else(Uuid::new_v4);
    let mut created_workers: Vec<WorkerConversationSummary> = Vec::with_capacity(req.tasks.len());

    for task in req.tasks {
        let mut agent_name: Option<String> = None;
        let mut role_prefix: Option<String> = None;
        let mut merged_exec = task.executor.clone().unwrap_or_default();

        if let Some(bot_id) = task.bot_id
            && let Ok(bot) = services.bots.get_bot(&principal, space_id, bot_id).await
        {
            agent_name = Some(bot.name.clone());
            if !bot.system_prompt.trim().is_empty() {
                role_prefix = Some(format!(
                    "[岗位预设 @{} ({})]\n{}\n\n",
                    bot.slug,
                    bot.name,
                    bot.system_prompt.trim()
                ));
            }
            if merged_exec.model.is_none() {
                merged_exec.model = bot.model.clone();
            }
            if merged_exec.engine.is_none() && !bot.harness_engine.trim().is_empty() {
                merged_exec.engine = Some(bot.harness_engine.clone());
            }
            if let Some(binding) = bot.local_harness_binding.as_ref() {
                if merged_exec.compute_node_id.is_none() {
                    merged_exec.compute_node_id = binding.compute_node_id.clone();
                }
                if merged_exec.project_root.is_none() {
                    merged_exec.project_root = binding.workspace_dir.clone();
                }
            }
        }

        let exec_opt = if merged_exec == ExecutorTargetDto::default() {
            None
        } else {
            Some(merged_exec.clone())
        };

        let worker = services
            .chat
            .create_worker_conversation(
                &principal,
                space_id,
                supervisor.id,
                batch_id,
                &task.title,
                agent_name.as_deref(),
                Some("#0ea5e9"),
                merged_exec.provider_id,
                merged_exec.model.as_deref(),
                task.bot_id,
                exec_opt.as_ref(),
            )
            .await?;

        let worker_prompt = match role_prefix {
            Some(prefix) => format!("{prefix}{}", task.prompt.trim()),
            None => task.prompt.trim().to_string(),
        };

        spawn_background_worker_turn(
            &state,
            Arc::clone(services),
            principal.clone(),
            space_id,
            worker.conversation.id,
            worker_prompt,
            merged_exec,
        );
        created_workers.push(worker);
    }

    Ok((
        StatusCode::CREATED,
        Json(DispatchSupervisorWorkersResponse {
            space_id,
            supervisor_conversation_id: supervisor.id,
            batch_id,
            workers: created_workers,
        }),
    ))
}

fn spawn_background_worker_turn(
    state: &AppState,
    services: Arc<RuntimeServices>,
    principal: Principal,
    space_id: SpaceId,
    worker_conv_id: ConversationId,
    prompt: String,
    executor: ExecutorTargetDto,
) {
    let task_state = state.clone();
    let cancel = state.shutdown.child_token();
    state.tracker.spawn(async move {
        let Some(_conv_lock) = task_state
            .acquire_conversation_stream_lock(worker_conv_id, &cancel)
            .await
        else {
            settle_and_broadcast_worker(
                &services,
                &principal,
                space_id,
                worker_conv_id,
                WorkerConversationStatus::Blocked,
                None,
                Some("后台任务在启动前被中断"),
            )
            .await;
            return;
        };

        let (tx, mut rx) = mpsc::channel::<ChatStreamEvent>(64);
        let observer = tokio::spawn(async move {
            let mut saw_approval = false;
            let mut approval_title: Option<String> = None;
            let mut final_content = String::new();
            let mut stream_err: Option<String> = None;
            while let Some(ev) = rx.recv().await {
                match ev {
                    ChatStreamEvent::ApprovalRequired { approval } => {
                        saw_approval = true;
                        approval_title = Some(approval.title);
                    }
                    ChatStreamEvent::Completed { message, .. } => {
                        final_content = message.content;
                    }
                    ChatStreamEvent::Error { message, .. } => {
                        stream_err = Some(message);
                    }
                    ChatStreamEvent::Cancelled if stream_err.is_none() => {
                        stream_err = Some("任务已取消".to_string());
                    }
                    _ => {}
                }
            }
            (saw_approval, approval_title, final_content, stream_err)
        });

        let bridge = Arc::clone(&services.chat_bridge);
        let send_res = services
            .chat
            .send_message_stream_with_rich_context(
                &principal,
                worker_conv_id,
                SendMessageRequest {
                    content: prompt,
                    reply_to_id: None,
                    provider_id: executor.provider_id,
                    model_override: executor.model,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: executor.reasoning_effort,
                },
                Vec::new(),
                RichMessageContext::default(),
                cancel,
                bridge.clone(),
                bridge.clone(),
                bridge.clone(),
                Some(bridge),
                tx,
                None,
            )
            .await;

        let (saw_approval, approval_title, observed_content, stream_err) =
            observer.await.unwrap_or((false, None, String::new(), None));

        let (status, closure_summary, blocked_reason) = if saw_approval {
            let reason = approval_title
                .map(|t| format!("等待人工审批：{t}"))
                .unwrap_or_else(|| "等待人工审批确认".to_string());
            (WorkerConversationStatus::Blocked, None, Some(reason))
        } else {
            match send_res {
                Ok(msg) => {
                    let body = if !msg.content.trim().is_empty() {
                        msg.content
                    } else {
                        observed_content
                    };
                    if let Some(err_msg) = stream_err {
                        (WorkerConversationStatus::Blocked, None, Some(err_msg))
                    } else {
                        (
                            WorkerConversationStatus::Completed,
                            Some(make_preview(&body)),
                            None,
                        )
                    }
                }
                Err(err) => (
                    WorkerConversationStatus::Blocked,
                    None,
                    Some(format!("执行受阻：{err}")),
                ),
            }
        };

        settle_and_broadcast_worker(
            &services,
            &principal,
            space_id,
            worker_conv_id,
            status,
            closure_summary.as_deref(),
            blocked_reason.as_deref(),
        )
        .await;
    });
}

/// Settles a worker conversation (`Completed`/`Blocked`), enforces the batch fan-in barrier,
/// and publishes `ConversationUpdated` SSE events for both worker and supervisor.
pub(crate) async fn settle_and_broadcast_worker(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    worker_conv_id: ConversationId,
    status: WorkerConversationStatus,
    closure_summary: Option<&str>,
    blocked_reason: Option<&str>,
) {
    match services
        .chat
        .settle_worker_conversation(
            principal,
            space_id,
            worker_conv_id,
            status,
            closure_summary,
            blocked_reason,
        )
        .await
    {
        Ok(report) => {
            let worker_dot = match status {
                WorkerConversationStatus::Blocked => AttentionDot::Failed,
                WorkerConversationStatus::Completed | WorkerConversationStatus::Running => {
                    AttentionDot::Unread
                }
            };
            services
                .core
                .events
                .publish(SystemEvent::ConversationUpdated {
                    conversation: report.worker.conversation,
                    attention_dot: worker_dot,
                });

            if report.supervisor_report_message.is_some()
                && let Ok(sup_conv) = services
                    .chat
                    .get_conversation(principal, report.parent_conversation_id)
                    .await
            {
                let sup_dot = if report.batch_had_blocked {
                    AttentionDot::Failed
                } else {
                    AttentionDot::Unread
                };
                services
                    .core
                    .events
                    .publish(SystemEvent::ConversationUpdated {
                        conversation: sup_conv,
                        attention_dot: sup_dot,
                    });
            }
        }
        Err(err) => {
            tracing::warn!(
                %worker_conv_id,
                error = format!("{err:#}"),
                "failed settling worker conversation closure report"
            );
        }
    }
}

/// Seamlessly switches the active executor (model / local compute node / engine / project_root)
/// within the SAME conversation, persisting metadata and generating a bounded deterministic
/// Handoff Recap for the incoming executor.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor",
    tag = "Agent Hub",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("id" = ConversationId, Path, description = "Conversation ID")
    ),
    request_body = SwitchExecutorRequest,
    responses(
        (status = 200, description = "Executor switched with deterministic Handoff Recap", body = SwitchExecutorResponse),
        (status = 400, description = "Invalid executor configuration", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn switch_conversation_executor(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, id)): Path<(SpaceId, ConversationId)>,
    Json(req): Json<SwitchExecutorRequest>,
) -> ApiResult<Json<SwitchExecutorResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let resp = services
        .chat
        .switch_executor(&principal, space_id, id, req)
        .await?;

    services
        .core
        .events
        .publish(SystemEvent::ConversationUpdated {
            conversation: resp.conversation.clone(),
            attention_dot: AttentionDot::None,
        });

    Ok(Json(resp))
}

/// Rewinds a user-writable conversation back to a target user message, marking it and all
/// subsequent messages as rewound in metadata/tombstone WITHOUT hard-deleting the audit trail,
/// and returning the recalled user message text for composer prefill.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/chat/conversations/{id}/rewind",
    tag = "Agent Hub",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("id" = ConversationId, Path, description = "Conversation ID")
    ),
    request_body = RewindConversationRequest,
    responses(
        (status = 200, description = "Conversation rewound with recalled message text", body = RewindConversationResponse),
        (status = 400, description = "Target message is not a valid user message", body = ErrorBody),
        (status = 403, description = "Conversation is read-only or access forbidden", body = ErrorBody),
        (status = 404, description = "Conversation or message not found", body = ErrorBody)
    )
)]
pub async fn rewind_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, id)): Path<(SpaceId, ConversationId)>,
    Json(req): Json<RewindConversationRequest>,
) -> ApiResult<Json<RewindConversationResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let _ = state.cancel_stream(id).await;
    let resp = services
        .chat
        .rewind_conversation(
            &principal,
            space_id,
            id,
            req.target_message_id,
            req.existing_draft.as_deref(),
        )
        .await?;

    let conv_id_str = id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "chat.conversation.rewound",
            "conversation",
            Some(&conv_id_str),
            json!({
                "target_message_id": resp.target_message_id,
                "rewound_count": resp.rewound_count,
                "remaining_message_count": resp.remaining_message_count,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            conversation_id = %id,
            error = format!("{err:#}"),
            "failed recording audit entry for conversation rewind"
        );
    }

    if let Ok(updated) = services.chat.get_conversation(&principal, id).await {
        services
            .core
            .events
            .publish(SystemEvent::ConversationUpdated {
                conversation: updated,
                attention_dot: AttentionDot::None,
            });
    }

    Ok(Json(resp))
}

/// Aggregates all items in a Space requiring human attention into one concise payload with
/// canonical single-dot priority (`needs_you` > `failed` > `unread` > `null`):
/// 1. Pending HITL approvals (chat + bots + workflows + plan) with `allow_always_stripped` / `held_ceiling`,
/// 2. Blocked worker conversations (`worker_status == "blocked"`),
/// 3. Waiting workflow runs (`status == "waiting_approval"`).
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/agent/needs-you",
    tag = "Agent Hub",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Unified Needs You aggregator response", body = NeedsYouResponse),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_space_needs_you(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<NeedsYouResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let raw_approvals = services
        .core
        .approvals
        .list_approvals(&principal, Some(space_id), Some(ApprovalStatus::Pending))
        .await?;
    let pending_approvals: Vec<NeedsYouApprovalItem> = raw_approvals
        .into_iter()
        .map(|approval| {
            let source = classify_approval_source(&approval);
            let allow_always_stripped = approval_strips_allow_always(&approval.payload_json);
            let held_ceiling = extract_approval_held_ceiling(&approval.payload_json);
            NeedsYouApprovalItem {
                approval,
                source,
                allow_always_stripped,
                held_ceiling,
            }
        })
        .collect();

    let blocked_workers = services
        .chat
        .list_blocked_workers(&principal, space_id, MAX_NEEDS_YOU_WORKERS)
        .await?;

    let workflows_enabled = services
        .core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
        .await
        .unwrap_or(false);
    let waiting_workflows = if workflows_enabled {
        match services
            .workflows
            .list_runs(
                &principal,
                space_id,
                None,
                Some(MAX_NEEDS_YOU_WORKFLOW_RUNS),
            )
            .await
        {
            Ok(runs) => runs
                .into_iter()
                .filter(|r| r.status == WorkflowRunStatus::WaitingApproval)
                .map(|r| NeedsYouWorkflowItem {
                    run_id: r.id,
                    workflow_id: r.workflow_id,
                    status: r.status,
                    trigger_source: r.trigger_kind.as_str().to_string(),
                    started_at: r.started_at,
                    pending_approval_id: r.waiting_approval_id,
                })
                .collect(),
            Err(err) => {
                tracing::warn!(
                    %space_id,
                    error = format!("{err:#}"),
                    "failed listing waiting workflow runs for needs-you aggregator"
                );
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };

    let needs_decision_count = pending_approvals
        .len()
        .saturating_add(waiting_workflows.len());
    let total_count = needs_decision_count.saturating_add(blocked_workers.len());
    let dot_priority = compute_dot_priority(needs_decision_count, blocked_workers.len(), false);

    Ok(Json(NeedsYouResponse {
        space_id,
        total_count,
        dot_priority,
        pending_approvals,
        blocked_workers,
        waiting_workflows,
    }))
}

/// Mounts all ADR-0008 unified `core.agent` Hub routes onto the server router.
pub fn router() -> axum::Router<AppState> {
    use axum::routing::{get, post};

    axum::Router::new()
        .route(
            "/api/v1/spaces/{space_id}/agent/supervisor",
            get(get_space_supervisor),
        )
        .route(
            "/api/v1/spaces/{space_id}/agent/supervisor/dispatch",
            post(dispatch_supervisor_workers),
        )
        .route(
            "/api/v1/spaces/{space_id}/agent/needs-you",
            get(get_space_needs_you),
        )
        .route(
            "/api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor",
            post(switch_conversation_executor),
        )
        .route(
            "/api/v1/spaces/{space_id}/chat/conversations/{id}/rewind",
            post(rewind_conversation),
        )
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{ApprovalId, ApprovalRiskLevel, OrgId};

    use super::*;

    fn mk_approval(
        action_kind: &str,
        conv_id: Option<ConversationId>,
        payload: serde_json::Value,
    ) -> ApprovalSummary {
        ApprovalSummary {
            id: ApprovalId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            conversation_id: conv_id,
            requested_by: None,
            action_kind: action_kind.to_string(),
            title: "Test".to_string(),
            summary: "Test summary".to_string(),
            payload_json: payload,
            risk_level: ApprovalRiskLevel::High,
            status: ApprovalStatus::Pending,
            decided_by: None,
            decision_note: None,
            decided_at: None,
            expires_at: None,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn classify_approval_source_distinguishes_chat_bots_workflows_and_plan() {
        assert_eq!(
            classify_approval_source(&mk_approval("workflow.step", None, json!({}))),
            NeedsYouApprovalSource::Workflows
        );
        assert_eq!(
            classify_approval_source(&mk_approval("plan.propose_start_work", None, json!({}))),
            NeedsYouApprovalSource::Plan
        );
        assert_eq!(
            classify_approval_source(&mk_approval(
                "tool.node_run_task",
                None,
                json!({ "thread_id": Uuid::new_v4() })
            )),
            NeedsYouApprovalSource::Bots
        );
        assert_eq!(
            classify_approval_source(&mk_approval(
                "tool.tables_create_record",
                Some(ConversationId::new()),
                json!({})
            )),
            NeedsYouApprovalSource::Chat
        );
        assert_eq!(
            classify_approval_source(&mk_approval("custom.action", None, json!({}))),
            NeedsYouApprovalSource::System
        );
    }

    #[test]
    fn migration_0048_agent_hub_conversations_is_expand_only_and_idempotent() {
        let sql = include_str!("../../../../migrations/0048_agent_hub_conversations.sql");
        for expected in [
            "ADD COLUMN IF NOT EXISTS conversation_kind",
            "ADD COLUMN IF NOT EXISTS parent_conversation_id",
            "ADD COLUMN IF NOT EXISTS metadata_json",
            "idx_conversations_single_supervisor_per_space",
            "GREATEST(current_schema_version, 48)",
        ] {
            assert!(
                sql.contains(expected),
                "0048_agent_hub_conversations.sql missing expected clause: {expected}"
            );
        }
        assert!(!sql.to_ascii_uppercase().contains("DROP "));
    }
}
