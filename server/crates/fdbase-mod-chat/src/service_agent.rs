//! `ChatService` orchestration for ADR-0008 unified `core.agent` runtime:
//! - Space Supervisor get/create & worker listing
//! - Isomorphic worker creation & batch fan-in settlement reporting
//! - Mid-session executor hot-switch with deterministic bounded Handoff Recap
//! - Audit-preserving transactional rewind

use fdbase_proto::dto::agent::{
    RewindConversationResponse, SwitchExecutorRequest, SwitchExecutorResponse,
    WorkerConversationSummary,
};
use fdbase_proto::dto::chat::{
    ConversationSummary, ExecutorTargetDto, MessageView, WorkerConversationStatus,
};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, Principal, ProviderId, SpaceId,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::agent_hub::{
    MAX_HANDOFF_USER_LINES, build_handoff_recap, format_supervisor_batch_closure_report,
    validate_and_normalize_executor,
};
use crate::domain::{make_preview, normalize_agent_color, normalize_agent_name};
use crate::service::ChatService;

/// Result returned when settling a worker conversation, including any consolidated supervisor
/// batch closure message emitted when all batch siblings have settled.
#[derive(Debug, Clone)]
pub struct WorkerSettlementReport {
    pub worker: WorkerConversationSummary,
    pub parent_conversation_id: ConversationId,
    pub batch_id: Option<Uuid>,
    pub supervisor_report_message: Option<MessageView>,
    pub batch_had_blocked: bool,
}

impl ChatService {
    /// Idempotently gets or creates the Space's single pinned Super Agent conversation
    /// (`conversation_kind = "supervisor"`).
    pub async fn get_or_create_supervisor(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<ConversationSummary, AppError> {
        self.repo
            .get_or_create_supervisor_conversation(principal.org_id, space_id, principal.user_id)
            .await
    }

    /// Lists worker sub-conversations spawned under a parent supervisor conversation.
    pub async fn list_worker_conversations(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        parent_conversation_id: ConversationId,
        limit: i64,
    ) -> Result<Vec<WorkerConversationSummary>, AppError> {
        self.repo
            .list_worker_conversations_for_parent(
                principal.org_id,
                space_id,
                parent_conversation_id,
                limit,
            )
            .await
    }

    /// Lists all `blocked` worker conversations in a Space (for the Needs You aggregator).
    pub async fn list_blocked_workers(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<WorkerConversationSummary>, AppError> {
        self.repo
            .list_blocked_worker_conversations(principal.org_id, space_id, limit)
            .await
    }

    /// Creates an isolated isomorphic worker conversation (`conversation_kind = "worker"`).
    #[allow(clippy::too_many_arguments)]
    // reason: worker creation binds hierarchy, batch, optional bot preset, and executor target
    pub async fn create_worker_conversation(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        parent_conversation_id: ConversationId,
        batch_id: Uuid,
        title: &str,
        agent_name: Option<&str>,
        agent_color: Option<&str>,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        bot_id: Option<Uuid>,
        executor: Option<&ExecutorTargetDto>,
    ) -> Result<WorkerConversationSummary, AppError> {
        let trimmed_title = title.trim();
        if trimmed_title.is_empty() {
            return Err(AppError::BadRequest(
                "worker conversation title must not be empty".into(),
            ));
        }
        if let Some(pid) = provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, pid)
                .await?;
        }
        let normalized_exec = executor.map(validate_and_normalize_executor).transpose()?;
        let effective_provider =
            provider_id.or_else(|| normalized_exec.as_ref().and_then(|exec| exec.provider_id));
        let effective_model = model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                normalized_exec
                    .as_ref()
                    .and_then(|exec| exec.model.as_deref())
            });

        self.repo
            .insert_worker_conversation(
                principal.org_id,
                space_id,
                parent_conversation_id,
                batch_id,
                trimmed_title,
                normalize_agent_name(agent_name),
                normalize_agent_color(agent_color),
                effective_provider,
                effective_model,
                bot_id,
                normalized_exec.as_ref(),
                principal.user_id,
            )
            .await
    }

    /// Settles a worker conversation into `Completed` or `Blocked` and enforces the batch fan-in
    /// barrier: once all siblings sharing `batch_id` have settled, appends ONE consolidated
    /// closure summary message to the parent supervisor conversation.
    pub async fn settle_worker_conversation(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        worker_conversation_id: ConversationId,
        status: WorkerConversationStatus,
        closure_summary: Option<&str>,
        blocked_reason: Option<&str>,
    ) -> Result<WorkerSettlementReport, AppError> {
        let outcome = self
            .repo
            .settle_worker_and_check_batch_barrier(
                principal.org_id,
                worker_conversation_id,
                status,
                closure_summary,
                blocked_reason,
            )
            .await?;

        let mut supervisor_report_message = None;
        let mut batch_had_blocked = false;
        if let Some(batch_workers) = outcome.settled_batch_workers
            && let Some(batch_id) = outcome.batch_id
        {
            batch_had_blocked = batch_workers
                .iter()
                .any(|w| w.status == WorkerConversationStatus::Blocked);
            let report_body = format_supervisor_batch_closure_report(batch_id, &batch_workers);
            let report_meta = json!({
                "kind": "supervisor_batch_report",
                "batch_id": batch_id,
                "worker_count": batch_workers.len(),
                "blocked_count": batch_workers
                    .iter()
                    .filter(|w| w.status == WorkerConversationStatus::Blocked)
                    .count(),
                "workers": batch_workers.iter().map(|w| json!({
                    "conversation_id": w.conversation.id,
                    "title": w.conversation.title,
                    "status": w.status.as_str(),
                    "closure_summary": w.closure_summary,
                    "blocked_reason": w.blocked_reason,
                })).collect::<Vec<_>>(),
            });
            let msg = self
                .insert_system_or_assistant_notice(
                    principal,
                    space_id,
                    outcome.parent_conversation_id,
                    MessageRole::Assistant,
                    "总管",
                    &report_body,
                    report_meta,
                )
                .await?;
            supervisor_report_message = Some(msg);
        }

        Ok(WorkerSettlementReport {
            worker: outcome.worker,
            parent_conversation_id: outcome.parent_conversation_id,
            batch_id: outcome.batch_id,
            supervisor_report_message,
            batch_had_blocked,
        })
    }

    /// Inserts a persisted notice message (e.g. supervisor closure report or handoff recap) and
    /// refreshes the conversation preview snippet.
    #[allow(clippy::too_many_arguments)]
    // reason: inserts a structured notice message with explicit role, author, content, and metadata
    pub async fn insert_system_or_assistant_notice(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        role: MessageRole,
        author_name: &str,
        content: &str,
        metadata_json: Value,
    ) -> Result<MessageView, AppError> {
        let msg = self
            .repo
            .insert_message(
                conversation_id,
                principal.org_id,
                space_id,
                role,
                None,
                author_name,
                content,
                None,
                None,
                MessageStatus::Completed,
                metadata_json,
            )
            .await?;
        let preview = make_preview(content);
        self.repo
            .touch_conversation_preview(conversation_id, principal.org_id, &preview, msg.created_at)
            .await?;
        Ok(msg)
    }

    /// Seamlessly switches the active executor (engine / provider / model / compute node /
    /// project_root / reasoning effort / approval mode) within the SAME conversation, persists
    /// the new executor metadata, generates a bounded deterministic Handoff Recap, and records a
    /// structured system handoff entry in the conversation history.
    pub async fn switch_executor(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        req: SwitchExecutorRequest,
    ) -> Result<SwitchExecutorResponse, AppError> {
        let existing = self.get_conversation(principal, conversation_id).await?;
        if existing.space_id != space_id {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found in space '{space_id}'"
            )));
        }
        if let Some(pid) = req.provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, pid)
                .await?;
        }

        let requested = ExecutorTargetDto {
            engine: req.engine,
            provider_id: req.provider_id,
            model: req.model,
            compute_node_id: req.compute_node_id,
            project_root: req.project_root,
            reasoning_effort: req.reasoning_effort,
            approval_mode: req.approval_mode,
        };
        let normalized = validate_and_normalize_executor(&requested)?;

        let recent_users = self
            .repo
            .load_recent_user_messages(
                principal.org_id,
                conversation_id,
                MAX_HANDOFF_USER_LINES as i64,
            )
            .await?;

        let mut open_task_anchors: Vec<String> = Vec::new();
        if let Ok(tasks) = self.list_active_work_tasks(principal, space_id).await {
            for task in tasks
                .into_iter()
                .filter(|t| t.status != "completed")
                .take(4)
            {
                open_task_anchors.push(format!("[{}] {}", task.status, task.title));
            }
        }
        if let Ok(workers) = self
            .list_worker_conversations(principal, space_id, conversation_id, 6)
            .await
        {
            for worker in workers
                .into_iter()
                .filter(|w| w.status != WorkerConversationStatus::Completed)
                .take(4)
            {
                open_task_anchors.push(format!(
                    "[worker:{}] {}",
                    worker.status.as_str(),
                    worker.conversation.title
                ));
            }
        }
        if let Ok(Some(plan)) = self.get_latest_plan(principal, conversation_id).await
            && plan.plan_open
        {
            open_task_anchors.push(format!("[plan v{}] {}", plan.version, plan.topic));
        }

        let (previous_executor, updated_conv) = self
            .repo
            .update_conversation_executor_metadata(
                principal.org_id,
                conversation_id,
                &normalized,
                req.reason.as_deref(),
            )
            .await?;

        let handoff_recap = build_handoff_recap(
            space_id,
            previous_executor.as_ref(),
            &normalized,
            &recent_users,
            &open_task_anchors,
            req.reason.as_deref(),
        );

        let handoff_msg = self
            .repo
            .insert_message(
                conversation_id,
                principal.org_id,
                space_id,
                MessageRole::System,
                Some(principal.user_id),
                "System",
                &handoff_recap.summary_markdown,
                None,
                None,
                MessageStatus::Completed,
                json!({
                    "kind": "executor_handoff",
                    "previous_executor": previous_executor,
                    "active_executor": normalized,
                    "handoff_recap": handoff_recap,
                    "reason": req.reason,
                }),
            )
            .await?;

        Ok(SwitchExecutorResponse {
            conversation: updated_conv,
            previous_executor,
            active_executor: normalized,
            handoff_recap,
            handoff_message_id: handoff_msg.id,
        })
    }

    /// Rewinds a user-writable conversation back to `target_message_id` (a user message),
    /// soft-marking it and subsequent messages as rewound without hard-deleting audit rows, and
    /// returning the recalled user message text for composer prefill.
    pub async fn rewind_conversation(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        target_message_id: MessageId,
        existing_draft: Option<&str>,
    ) -> Result<RewindConversationResponse, AppError> {
        self.repo
            .rewind_conversation_to_message(
                principal.org_id,
                space_id,
                conversation_id,
                target_message_id,
                principal.user_id,
                existing_draft,
            )
            .await
    }
}
