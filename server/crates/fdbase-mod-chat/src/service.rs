//! Thin `ChatService` facade coordinating [`crate::domain`], [`crate::repo`], and [`crate::react`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::memory::compaction::{
    CompactionDecision, CompactionMessage, TokenBudget, plan_compaction,
};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest, UpdateConversationRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::ToolExecutionOutput;
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, Principal, SpaceId,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bridge::{
    ChatApprovalBridge, ChatCitationContext, ChatEventBridge, ChatHistoryMessage, ChatLlmBridge,
    ChatToolBridge,
};
use crate::domain::{
    build_cancelled_metadata, build_completed_metadata, build_failed_metadata,
    build_plan_proposal_approval_request, build_suspended_metadata, clamp_message_limit,
    format_pending_approval_message, normalize_agent_color, normalize_agent_name,
    normalize_create_title, normalize_optional_str, resolve_preview,
    resolve_updated_model_override, validate_message_content, validate_updated_title,
};
use crate::react::{self, ReactOutcome, ReactParams};
use crate::repo::ChatRepo;
use crate::zeroclaw::{self, ChatEngine, ZeroClawChatOptions};
pub use crate::zeroclaw_adapters::{
    PlanReadOnlyToolBridge, plan_builtin_tool_descriptors, prune_descriptors_for_plan_mode,
};

#[path = "plan_work.rs"]
pub mod plan_work;
#[path = "plan_work_repo.rs"]
pub mod plan_work_repo;
#[path = "work_capsule.rs"]
pub mod work_capsule;

pub use crate::domain::{
    ApprovalTrigger, ToolTraceStep, detect_approval_trigger, detect_tool_command, make_preview,
};
pub(crate) use crate::react::StreamDriveOutcome;
#[cfg(test)]
pub(crate) use crate::react::drive_llm_stream;
pub use plan_work::{
    ChatPlanVersion, MAX_PLAN_CONTENT_BYTES, MAX_PROPOSED_TASKS, PLAN_CONVERSATION_PREFIX,
    PLAN_TOOL_PROPOSE_START_WORK, PLAN_TOOL_SAVE_PLAN, PlanCommand, PlanStatus, PlanVersionLedger,
    ProposalStatus, ProposedWorkTask, SpawnedWorkTaskSpec, StoppedBy, TitleBy,
    WATCHDOG_APPROVAL_REMINDER_SECS, WATCHDOG_FAILING_THRESHOLD, WATCHDOG_INTERVAL_SECS,
    WATCHDOG_LOOPING_THRESHOLD, WATCHDOG_QUIET_SECS, WATCHDOG_SETTLE_DEADLINE_SECS, WatchdogAction,
    WatchdogSignals, WorkCapsuleSummary, WorkCompletionReport, WorkPhase, WorkTaskRecord,
    build_completion_report, build_plan_task_payload, collect_undelivered_reports,
    detect_plan_command, evaluate_watchdog, is_plan_conversation_title, schedule_runnable_tasks,
    should_archive_task, summarize_work_capsule, validate_plan_content, validate_proposed_tasks,
};

/// Default token budget used when compacting conversation history for LLM turns.
pub const DEFAULT_HISTORY_TOKEN_BUDGET: TokenBudget = TokenBudget {
    max_context_tokens: 16_000,
    reserve_reply_tokens: 4_000,
    min_recent_messages: 12,
};

/// System preface marker prepended when older history turns are compacted.
pub const COMPACTED_HISTORY_PREFIX: &str = "[Compacted Conversation Summary]";

/// Compacts a chronological slice of chat history messages within `budget` using
/// [`plan_compaction`], prepending a secret-redacted summary preface whenever the prefix
/// overflows the available context budget.
#[must_use]
pub fn compact_history_for_llm(
    history: Vec<ChatHistoryMessage>,
    budget: &TokenBudget,
) -> Vec<ChatHistoryMessage> {
    if history.is_empty() {
        return history;
    }

    let compaction_input: Vec<CompactionMessage> = history
        .iter()
        .map(|msg| CompactionMessage {
            role: msg.role.as_str().to_string(),
            content: msg.content.clone(),
        })
        .collect();

    match plan_compaction(None, &compaction_input, budget) {
        CompactionDecision::KeepAll { .. } => history,
        CompactionDecision::CompactPrefix {
            compacted_count,
            kept_messages,
            summary_text,
            summary_tokens,
            kept_tokens,
            redaction_count,
        } => {
            tracing::debug!(
                compacted_count,
                kept_count = kept_messages.len(),
                summary_tokens,
                kept_tokens,
                redaction_count,
                "compacted chat history prefix within token budget"
            );
            let mut assembled = Vec::with_capacity(kept_messages.len() + 1);
            let trimmed_summary = summary_text.trim();
            if !trimmed_summary.is_empty() {
                assembled.push(ChatHistoryMessage {
                    role: MessageRole::System,
                    content: format!("{COMPACTED_HISTORY_PREFIX}\n{trimmed_summary}"),
                });
            }
            for msg in kept_messages {
                let role = msg.role.parse::<MessageRole>().unwrap_or(MessageRole::User);
                assembled.push(ChatHistoryMessage {
                    role,
                    content: msg.content,
                });
            }
            assembled
        }
    }
}

/// PostgreSQL 17-backed chat service for multi-space conversations and streaming messages.
#[derive(Debug, Clone)]
pub struct ChatService {
    repo: ChatRepo,
    engine_override: Option<ChatEngine>,
    zeroclaw_options: Option<ZeroClawChatOptions>,
}

impl ChatService {
    /// Creates a new `ChatService` backed by the provided PG17 connection pool.
    ///
    /// Defaults to [`ChatEngine::ZeroClaw`] unless overridden via `FDBASE_CHAT_ENGINE=react`
    /// or [`Self::with_engine`].
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: ChatRepo::new(db),
            engine_override: None,
            zeroclaw_options: None,
        }
    }

    /// Overrides the execution engine (`ZeroClaw` default or `React` lightweight fallback).
    #[must_use]
    pub const fn with_engine(mut self, engine: ChatEngine) -> Self {
        self.engine_override = Some(engine);
        self
    }

    /// Customizes ZeroClaw runtime options (step budget, compaction budget, parse retries).
    #[must_use]
    pub fn with_zeroclaw_options(mut self, options: ZeroClawChatOptions) -> Self {
        self.zeroclaw_options = Some(options);
        self
    }

    /// Returns the effective execution engine for this service instance.
    #[must_use]
    pub fn effective_engine(&self) -> ChatEngine {
        self.engine_override.unwrap_or_else(ChatEngine::from_env)
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    /// Lists conversations scoped to `principal.org_id` (and optionally `space_id` and `search`),
    /// aggregated with pending HITL approval counts and the latest pending approval title.
    pub async fn list_conversations(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        search: Option<&str>,
    ) -> Result<Vec<ConversationSummary>, AppError> {
        let search_filter = normalize_optional_str(search);
        self.repo
            .list_conversations(principal, space_id, search_filter)
            .await
    }

    /// Fetches a single conversation scoped to `principal.org_id`, including pending approvals.
    pub async fn get_conversation(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<ConversationSummary, AppError> {
        self.repo
            .get_conversation(principal.org_id, conversation_id)
            .await
    }

    /// Creates a new conversation inside a space belonging to `principal.org_id`.
    pub async fn create_conversation(
        &self,
        principal: &Principal,
        req: CreateConversationRequest,
    ) -> Result<ConversationSummary, AppError> {
        self.repo
            .ensure_space_in_org(principal.org_id, req.space_id)
            .await?;
        if let Some(provider_id) = req.provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, provider_id)
                .await?;
        }

        let title = normalize_create_title(req.title.as_deref());
        let agent_name = normalize_agent_name(req.agent_name.as_deref());
        let agent_color = normalize_agent_color(req.agent_color.as_deref());
        let model_override = normalize_optional_str(req.model_override.as_deref());

        self.repo
            .insert_conversation(
                principal.org_id,
                req.space_id,
                title,
                agent_name,
                agent_color,
                req.provider_id,
                model_override,
                principal.user_id,
            )
            .await
    }

    /// Updates mutable fields (`title`, `provider_id`, `model_override`) of a conversation.
    pub async fn update_conversation(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        req: UpdateConversationRequest,
    ) -> Result<ConversationSummary, AppError> {
        let existing = self.get_conversation(principal, conversation_id).await?;
        let new_title = validate_updated_title(req.title, existing.title)?;

        let new_provider_id = match req.provider_id {
            Some(pid) => {
                self.repo
                    .ensure_provider_in_org(principal.org_id, pid)
                    .await?;
                Some(pid)
            }
            None => existing.provider_id,
        };
        let new_model_override =
            resolve_updated_model_override(req.model_override, existing.model_override);

        self.repo
            .update_conversation(
                principal.org_id,
                conversation_id,
                &new_title,
                new_provider_id,
                new_model_override.as_deref(),
            )
            .await?;

        self.get_conversation(principal, conversation_id).await
    }

    /// Deletes a conversation (and cascades its messages) scoped to `principal.org_id`.
    pub async fn delete_conversation(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<(), AppError> {
        self.repo
            .delete_conversation(principal.org_id, conversation_id)
            .await
    }

    /// Lists messages in a conversation in chronological order (`created_at ASC`), supporting
    /// cursor pagination via `before` and enriching `metadata_json` with an optional
    /// `reply_to_preview` when `reply_to_id` is set.
    pub async fn list_messages(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        limit: i64,
        before: Option<DateTime<Utc>>,
    ) -> Result<Vec<MessageView>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        let effective_limit = clamp_message_limit(limit);
        self.repo
            .list_messages(principal.org_id, conversation_id, effective_limit, before)
            .await
    }

    /// Persists a user message, creates a streaming assistant message, and either triggers a HITL
    /// approval gate or streams the LLM response with immediate `CancellationToken` responsiveness.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_message_stream(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        req: SendMessageRequest,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        self.send_message_stream_with_citations(
            principal,
            conversation_id,
            req,
            Vec::new(),
            cancel,
            llm,
            approvals,
            events,
            stream_tx,
        )
        .await
    }

    /// Streams a chat turn with optional resolved knowledge base `@` citations injected into both
    /// the LLM system context and persisted message `metadata_json`.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_message_stream_with_citations(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        req: SendMessageRequest,
        citations: Vec<ChatCitationContext>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        self.send_message_stream_with_citations_and_tools(
            principal,
            conversation_id,
            req,
            citations,
            cancel,
            llm,
            approvals,
            events,
            None,
            stream_tx,
        )
        .await
    }

    /// Streams a chat turn with optional resolved knowledge base `@` citations and an optional
    /// `ChatToolBridge` supporting both `/tool <tool_name> [json_args]` shortcuts and multi-step
    /// LLM ReAct loops with `RepeatToolGuard` and HITL approval suspension for write tools.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_message_stream_with_citations_and_tools(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        req: SendMessageRequest,
        citations: Vec<ChatCitationContext>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        validate_message_content(&req.content)?;

        let conv = self.get_conversation(principal, conversation_id).await?;
        if let Some(reply_to_id) = req.reply_to_id {
            self.repo
                .ensure_message_in_conversation(principal.org_id, conversation_id, reply_to_id)
                .await?;
        }
        if let Some(provider_id) = req.provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, provider_id)
                .await?;
        }

        let parsed_tool = detect_tool_command(&req.content)?;
        let plan_cmd = detect_plan_command(&req.content);
        let is_plan_thread = plan_cmd.is_some()
            || is_plan_conversation_title(&conv.title)
            || self
                .repo
                .plan_work()
                .is_plan_conversation(principal.org_id, conversation_id)
                .await
                .unwrap_or(false);

        if is_plan_thread {
            let _ = self
                .repo
                .plan_work()
                .invalidate_pending_proposals(
                    principal.org_id,
                    conversation_id,
                    "invalidated_by_followup_message",
                )
                .await;
        }

        let effective_tools: Option<Arc<dyn ChatToolBridge>> = if is_plan_thread {
            let topic = plan_cmd
                .as_ref()
                .map(|c| c.topic.clone())
                .unwrap_or_else(|| conv.title.clone());
            let ledger = Arc::new(Mutex::new(PlanVersionLedger::new(
                principal.org_id,
                conv.space_id,
                conversation_id,
                None,
                topic,
            )));
            Some(Arc::new(PlanReadOnlyToolBridge::new(tools, ledger)))
        } else {
            tools
        };

        let citation_dtos: Vec<_> = citations.iter().map(|c| c.citation.clone()).collect();
        let user_metadata = if citation_dtos.is_empty() {
            json!({})
        } else {
            json!({ "citations": &citation_dtos })
        };

        let user_msg = self
            .repo
            .insert_message(
                conversation_id,
                principal.org_id,
                conv.space_id,
                MessageRole::User,
                Some(principal.user_id),
                &principal.display_name,
                &req.content,
                req.reply_to_id,
                None,
                MessageStatus::Completed,
                user_metadata,
            )
            .await?;

        let assistant_msg = self
            .repo
            .insert_message(
                conversation_id,
                principal.org_id,
                conv.space_id,
                MessageRole::Assistant,
                None,
                &conv.agent_name,
                "",
                None,
                None,
                MessageStatus::Streaming,
                json!({}),
            )
            .await?;

        let _ = stream_tx
            .send(ChatStreamEvent::MessageStarted {
                message_id: assistant_msg.id,
                conversation_id,
            })
            .await;

        if let Some(trigger) = detect_approval_trigger(&req.content) {
            let approval_req = CreateApprovalRequest {
                space_id: conv.space_id,
                conversation_id: Some(conv.id),
                action_kind: trigger.action_kind,
                title: trigger.title,
                summary: trigger.summary,
                payload_json: Some(trigger.payload_json),
                risk_level: Some(trigger.risk_level),
                expires_at: None,
            };
            return self
                .finalize_approval_gate(
                    principal,
                    &conv,
                    assistant_msg.id,
                    approval_req,
                    |approval| build_standard_approval_message(approval, &citation_dtos),
                    &[],
                    approvals,
                    events,
                    &stream_tx,
                )
                .await;
        }

        let params = ReactParams {
            repo: &self.repo,
            principal,
            conv: &conv,
            assistant_msg_id: assistant_msg.id,
            citations: &citations,
            provider_id: req.provider_id.or(conv.provider_id),
            model_override: normalize_optional_str(req.model_override.as_deref())
                .or(conv.model_override.as_deref()),
            reasoning_effort: normalize_optional_str(req.reasoning_effort.as_deref()),
            cancel: &cancel,
            llm: &llm,
            tools: effective_tools.as_ref(),
            stream_tx: &stream_tx,
        };

        let react_outcome = if let Some(invocation) = parsed_tool {
            match react::run_explicit_tool_command(params, invocation).await {
                Ok(outcome) => outcome,
                Err(err) => {
                    self.fail_assistant_message(principal, assistant_msg.id, &err, &[], &stream_tx)
                        .await;
                    return Err(err);
                }
            }
        } else {
            match self.effective_engine() {
                ChatEngine::ZeroClaw => {
                    let options = self.zeroclaw_options.clone().unwrap_or_default();
                    zeroclaw::run_zeroclaw_loop(params, &options).await?
                }
                ChatEngine::React => react::run_react_loop(params).await?,
            }
        };

        match react_outcome {
            ReactOutcome::Stream(outcome, tool_outputs, tool_trace) => {
                self.finalize_stream_outcome(
                    principal,
                    conversation_id,
                    assistant_msg.id,
                    &user_msg.content,
                    &citation_dtos,
                    &tool_outputs,
                    &tool_trace,
                    outcome,
                    events,
                    &stream_tx,
                )
                .await
            }
            ReactOutcome::SuspendForApproval(susp) => match susp.call {
                Some(call) => {
                    let mut trace_with_pending = susp.tool_trace.clone();
                    trace_with_pending.push(ToolTraceStep::pending_approval(
                        call.id.clone(),
                        &susp.descriptor.name,
                        call.arguments.clone(),
                    ));
                    self.finalize_approval_gate(
                        principal,
                        &conv,
                        assistant_msg.id,
                        susp.approval_req,
                        |approval| {
                            let text = format_pending_approval_message(&susp.descriptor.name);
                            let metadata = build_suspended_metadata(
                                approval,
                                &susp.descriptor,
                                &call,
                                &citation_dtos,
                                &susp.tool_outputs,
                                &trace_with_pending,
                            );
                            (text, metadata)
                        },
                        &susp.tool_trace,
                        approvals,
                        events,
                        &stream_tx,
                    )
                    .await
                }
                None => {
                    self.finalize_approval_gate(
                        principal,
                        &conv,
                        assistant_msg.id,
                        susp.approval_req,
                        |approval| build_standard_approval_message(approval, &citation_dtos),
                        &[],
                        approvals,
                        events,
                        &stream_tx,
                    )
                    .await
                }
            },
        }
    }

    /// Resumes a suspended HITL conversation turn after an approval decision (`Approved` or `Rejected`).
    ///
    /// - When approved with `tool_output`, injects the executed write tool result into the LLM context
    ///   and persists a final assistant wrap-up message.
    /// - When rejected (`approval.status == ApprovalStatus::Rejected`), never executes the write tool;
    ///   feeds the rejection decision and optional `decision_note` back to the LLM to generate a polite
    ///   wrap-up message persisted to PG17.
    /// - If the upstream LLM call fails during resumption, logs a warning and falls back to persisting
    ///   a clear deterministic summary message so the already-committed approval and tool execution
    ///   remain idempotent and visible to the user.
    #[allow(clippy::too_many_arguments)] // reason: HITL approval resume orchestration requires bridges and approval context
    pub async fn resume_after_approval(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        approval: &ApprovalSummary,
        tool_output: Option<&ToolExecutionOutput>,
        llm: Arc<dyn ChatLlmBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        events: Arc<dyn ChatEventBridge>,
    ) -> Result<MessageView, AppError> {
        match self.effective_engine() {
            ChatEngine::ZeroClaw => {
                let options = self.zeroclaw_options.clone().unwrap_or_default();
                zeroclaw::resume_after_approval(
                    &self.repo,
                    principal,
                    conversation_id,
                    approval,
                    tool_output,
                    llm,
                    tools,
                    events,
                    &options,
                )
                .await
            }
            ChatEngine::React => {
                react::resume_after_approval(
                    &self.repo,
                    principal,
                    conversation_id,
                    approval,
                    tool_output,
                    llm,
                    tools,
                    events,
                )
                .await
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn finalize_approval_gate<F>(
        &self,
        principal: &Principal,
        conv: &ConversationSummary,
        assistant_msg_id: MessageId,
        approval_req: CreateApprovalRequest,
        build_message: F,
        failure_trace: &[ToolTraceStep],
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        stream_tx: &mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError>
    where
        F: FnOnce(&ApprovalSummary) -> (String, Value),
    {
        let approval = match approvals.request_approval(principal, approval_req).await {
            Ok(summary) => summary,
            Err(err) => {
                self.fail_assistant_message(
                    principal,
                    assistant_msg_id,
                    &err,
                    failure_trace,
                    stream_tx,
                )
                .await;
                return Err(err);
            }
        };

        let (assistant_text, metadata) = build_message(&approval);
        let finalized = self
            .repo
            .finalize_assistant_message(
                assistant_msg_id,
                principal.org_id,
                &assistant_text,
                Some(approval.id),
                MessageStatus::Completed,
                metadata,
            )
            .await?;

        let preview = make_preview(&assistant_text);
        self.repo
            .touch_conversation_preview(conv.id, principal.org_id, &preview, finalized.created_at)
            .await?;

        let _ = stream_tx
            .send(ChatStreamEvent::ApprovalRequired { approval })
            .await;
        let _ = stream_tx
            .send(ChatStreamEvent::Completed {
                message: finalized.clone(),
                usage: None,
            })
            .await;
        self.emit_conversation_updated(principal, conv.id, AttentionDot::PendingApproval, &events)
            .await;

        Ok(finalized)
    }

    #[allow(clippy::too_many_arguments)]
    async fn finalize_stream_outcome(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        assistant_msg_id: MessageId,
        user_content: &str,
        citation_dtos: &[DocumentCitation],
        tool_outputs: &[ToolExecutionOutput],
        tool_trace: &[ToolTraceStep],
        outcome: StreamDriveOutcome,
        events: Arc<dyn ChatEventBridge>,
        stream_tx: &mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        let (status, content, metadata, attention_dot, usage_opt, err_to_return) = match outcome {
            StreamDriveOutcome::Completed {
                content,
                thinking,
                thinking_elapsed_ms,
                usage,
            } => {
                let token_usage = usage.to_token_usage();
                let metadata = build_completed_metadata(
                    &usage,
                    &token_usage,
                    &thinking,
                    thinking_elapsed_ms,
                    citation_dtos,
                    tool_outputs,
                    tool_trace,
                );
                (
                    MessageStatus::Completed,
                    content,
                    metadata,
                    AttentionDot::Unread,
                    Some(token_usage),
                    None,
                )
            }
            StreamDriveOutcome::Cancelled { partial_content } => (
                MessageStatus::Cancelled,
                partial_content,
                build_cancelled_metadata(citation_dtos, tool_outputs, tool_trace),
                AttentionDot::None,
                None,
                None,
            ),
            StreamDriveOutcome::Failed {
                partial_content,
                error,
            } => (
                MessageStatus::Failed,
                partial_content,
                build_failed_metadata(&error, tool_trace),
                AttentionDot::Failed,
                None,
                Some(error),
            ),
        };

        if let Some(error) = err_to_return {
            let _ = self
                .repo
                .finalize_assistant_message(
                    assistant_msg_id,
                    principal.org_id,
                    &content,
                    None,
                    status,
                    metadata,
                )
                .await;
            let _ = stream_tx
                .send(ChatStreamEvent::Error {
                    code: error.error_code().to_string(),
                    message: error.to_string(),
                })
                .await;
            self.emit_conversation_updated(principal, conversation_id, attention_dot, &events)
                .await;
            return Err(error);
        }

        let finalized = self
            .repo
            .finalize_assistant_message(
                assistant_msg_id,
                principal.org_id,
                &content,
                None,
                status,
                metadata,
            )
            .await?;
        let preview = resolve_preview(&content, user_content);
        self.repo
            .touch_conversation_preview(
                conversation_id,
                principal.org_id,
                &preview,
                finalized.created_at,
            )
            .await?;

        let event = if status == MessageStatus::Cancelled {
            ChatStreamEvent::Cancelled
        } else {
            ChatStreamEvent::Completed {
                message: finalized.clone(),
                usage: usage_opt,
            }
        };
        let _ = stream_tx.send(event).await;
        self.emit_conversation_updated(principal, conversation_id, attention_dot, &events)
            .await;
        Ok(finalized)
    }

    async fn fail_assistant_message(
        &self,
        principal: &Principal,
        assistant_msg_id: MessageId,
        err: &AppError,
        tool_trace: &[ToolTraceStep],
        stream_tx: &mpsc::Sender<ChatStreamEvent>,
    ) {
        let metadata = build_failed_metadata(err, tool_trace);
        let _ = self
            .repo
            .finalize_assistant_message(
                assistant_msg_id,
                principal.org_id,
                "",
                None,
                MessageStatus::Failed,
                metadata,
            )
            .await;
        let _ = stream_tx
            .send(ChatStreamEvent::Error {
                code: err.error_code().to_string(),
                message: err.to_string(),
            })
            .await;
    }

    async fn emit_conversation_updated(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        attention_dot: AttentionDot,
        events: &Arc<dyn ChatEventBridge>,
    ) {
        if let Ok(updated_conv) = self.get_conversation(principal, conversation_id).await {
            events.emit(SystemEvent::ConversationUpdated {
                conversation: updated_conv,
                attention_dot,
            });
        }
    }

    /// Opens a read-only `/plan <topic>` sub-thread immediately without occupying a work seat.
    pub async fn open_plan_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        parent_conversation_id: Option<ConversationId>,
        topic: &str,
        initial_outline: Option<&str>,
    ) -> Result<(ConversationSummary, ChatPlanVersion), AppError> {
        self.repo
            .ensure_space_in_org(principal.org_id, space_id)
            .await?;
        let clean_topic = normalize_optional_str(Some(topic)).unwrap_or("未命名规划");
        let thread_title = format!("{PLAN_CONVERSATION_PREFIX}{clean_topic}");
        let conv = self
            .repo
            .insert_conversation(
                principal.org_id,
                space_id,
                &thread_title,
                "Plan Architect",
                "#0ea5e9",
                None,
                None,
                principal.user_id,
            )
            .await?;
        let seed_content = normalize_optional_str(initial_outline)
            .map(str::to_string)
            .unwrap_or_else(|| format!("# Plan: {clean_topic}\n\n- 状态：只读调研中\n"));
        let plan = self
            .repo
            .plan_work()
            .save_plan_version(
                principal.org_id,
                space_id,
                conv.id,
                parent_conversation_id,
                clean_topic,
                &seed_content,
                Some(principal.user_id),
            )
            .await?;
        Ok((conv, plan))
    }

    /// Persists a new plan version (`vN`) and automatically invalidates prior pending proposals.
    pub async fn save_plan_version(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        content: &str,
    ) -> Result<ChatPlanVersion, AppError> {
        let conv = self.get_conversation(principal, conversation_id).await?;
        let latest = self
            .repo
            .plan_work()
            .get_latest_plan(principal.org_id, conversation_id)
            .await?;
        let topic = latest.as_ref().map(|p| p.topic.clone()).unwrap_or_else(|| {
            conv.title
                .strip_prefix(PLAN_CONVERSATION_PREFIX)
                .unwrap_or(&conv.title)
                .to_string()
        });
        let parent_id = latest.and_then(|p| p.parent_conversation_id);
        self.repo
            .plan_work()
            .save_plan_version(
                principal.org_id,
                conv.space_id,
                conversation_id,
                parent_id,
                &topic,
                content,
                Some(principal.user_id),
            )
            .await
    }

    /// Creates an L1 HITL `propose_start_work` approval card bound to the latest plan version.
    pub async fn propose_start_work(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        tasks: Vec<ProposedWorkTask>,
        approvals: Arc<dyn ChatApprovalBridge>,
    ) -> Result<(ChatPlanVersion, ApprovalSummary), AppError> {
        validate_proposed_tasks(&tasks)?;
        let conv = self.get_conversation(principal, conversation_id).await?;
        let latest = self
            .repo
            .plan_work()
            .get_latest_plan(principal.org_id, conversation_id)
            .await?
            .ok_or_else(|| {
                AppError::BadRequest("save_plan must be called before propose_start_work".into())
            })?;
        let proposal_id = Uuid::new_v4();
        let tasks_json = serde_json::to_value(&tasks).map_err(|err| {
            AppError::Internal(format!("failed serializing proposed tasks: {err}"))
        })?;
        let approval_req = build_plan_proposal_approval_request(
            &conv,
            latest.id,
            latest.version,
            proposal_id,
            &latest.topic,
            tasks_json,
        );
        let approval = approvals.request_approval(principal, approval_req).await?;
        let updated = self
            .repo
            .plan_work()
            .record_plan_proposal(principal.org_id, conversation_id, proposal_id, &tasks)
            .await?;
        Ok((updated, approval))
    }

    /// Confirms an active L1 HITL plan proposal and derives 1..=N execution work tasks seeded
    /// strictly with the finalized plan text.
    pub async fn confirm_plan_start_work(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        to_bot_id: Uuid,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .plan_work()
            .approve_plan_and_spawn_tasks(
                principal.org_id,
                conversation_id,
                proposal_id,
                to_bot_id,
                principal.user_id,
            )
            .await
    }

    /// Returns the 1-line Work Capsule summary for the active space.
    pub async fn get_work_capsule(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        pending_approvals: usize,
    ) -> Result<WorkCapsuleSummary, AppError> {
        let tasks = self
            .repo
            .plan_work()
            .list_active_work_tasks(principal.org_id, space_id)
            .await?;
        Ok(summarize_work_capsule(&tasks, pending_approvals))
    }

    /// Delivers completion reports for finished background work tasks (including restart catch-up)
    /// and stamps `report_delivered_at` in PG17.
    pub async fn deliver_pending_work_reports(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        events: &Arc<dyn ChatEventBridge>,
    ) -> Result<Vec<WorkCompletionReport>, AppError> {
        let repo = self.repo.plan_work();
        let undelivered = repo
            .list_undelivered_reports(principal.org_id, space_id)
            .await?;
        let reports = collect_undelivered_reports(&undelivered);
        for report in &reports {
            let dot = if report.status == "failed" {
                AttentionDot::Failed
            } else {
                AttentionDot::Unread
            };
            events.emit(SystemEvent::BotActivity {
                org_id: principal.org_id,
                space_id: report.space_id,
                thread_id: report.thread_id,
                bot_id: Some(report.bot_id),
                action: "work_task_report_delivered".to_string(),
                summary: format!("{}：{}", report.title, report.summary),
                attention_dot: dot,
            });
            repo.mark_report_delivered(principal.org_id, report.task_id)
                .await?;
        }
        let _ = repo.archive_stale_tasks(principal.org_id, space_id).await;
        Ok(reports)
    }

    /// Runs a 5-minute Watchdog sweep across active work tasks in a space, failing tasks whose
    /// `Settling` phase exceeds 15 minutes (`NoReport`) and returning per-task actions.
    pub async fn run_work_watchdog_sweep(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        signals_by_task: &HashMap<Uuid, WatchdogSignals>,
    ) -> Result<Vec<(Uuid, WatchdogAction)>, AppError> {
        let repo = self.repo.plan_work();
        let tasks = repo
            .list_active_work_tasks(principal.org_id, space_id)
            .await?;
        let mut actions = Vec::new();
        for task in tasks {
            if task.status != "running" {
                continue;
            }
            let signals = signals_by_task.get(&task.id).copied().unwrap_or_default();
            let action = evaluate_watchdog(task.phase, signals);
            if action == WatchdogAction::FailNoReport {
                repo.update_work_task_phase(
                    principal.org_id,
                    task.id,
                    WorkPhase::Settling,
                    Some("failed"),
                    Some(StoppedBy::Watchdog),
                    Some("Watchdog timeout: task failed to deliver final report within 15 minutes (NoReport)"),
                )
                .await?;
            }
            actions.push((task.id, action));
        }
        Ok(actions)
    }
}

fn build_standard_approval_message(
    approval: &ApprovalSummary,
    citation_dtos: &[DocumentCitation],
) -> (String, Value) {
    let mut metadata = json!({
        "approval_id": approval.id,
        "action_kind": approval.action_kind,
        "risk_level": approval.risk_level,
    });
    if !citation_dtos.is_empty()
        && let Some(obj) = metadata.as_object_mut()
    {
        obj.insert("citations".to_string(), json!(citation_dtos));
    }
    (format!("Approval required: {}", approval.title), metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history_msg(role: MessageRole, content: impl Into<String>) -> ChatHistoryMessage {
        ChatHistoryMessage {
            role,
            content: content.into(),
        }
    }

    #[test]
    fn compact_history_for_llm_keeps_short_history_intact() {
        let history = vec![
            history_msg(MessageRole::User, "Hello"),
            history_msg(MessageRole::Assistant, "Hi there!"),
        ];
        let compacted = compact_history_for_llm(history.clone(), &DEFAULT_HISTORY_TOKEN_BUDGET);
        assert_eq!(compacted, history);
    }

    #[test]
    fn compact_history_for_llm_compacts_overflowing_prefix_and_redacts_secrets() {
        let openai_secret = concat!("sk-proj-", "ChatCompactionSecret1234567890abcdef");
        let aws_secret = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let mut history = vec![
            history_msg(
                MessageRole::User,
                format!(
                    "Earlier credentials: {openai_secret} and {aws_secret} {}",
                    "historical context ".repeat(40)
                ),
            ),
            history_msg(
                MessageRole::Assistant,
                "Acknowledged early setup details. ".repeat(40),
            ),
            history_msg(
                MessageRole::User,
                "Additional background notes. ".repeat(40),
            ),
        ];
        history.push(history_msg(MessageRole::Assistant, "Recent assistant turn"));
        history.push(history_msg(MessageRole::User, "Latest user question"));

        let tight_budget = TokenBudget {
            max_context_tokens: 320,
            reserve_reply_tokens: 80,
            min_recent_messages: 2,
        };

        let compacted = compact_history_for_llm(history, &tight_budget);
        assert!(compacted.len() >= 3);
        assert_eq!(compacted[0].role, MessageRole::System);
        assert!(compacted[0].content.starts_with(COMPACTED_HISTORY_PREFIX));
        assert!(!compacted[0].content.contains(openai_secret));
        assert!(!compacted[0].content.contains(aws_secret));
        assert!(compacted[0].content.contains("[REDACTED:openai_api_key]"));
        assert!(compacted[0].content.contains("[REDACTED:aws_access_key]"));
        assert_eq!(
            compacted.last().map(|m| m.content.as_str()),
            Some("Latest user question")
        );
    }

    #[test]
    fn save_plan_v3_auto_invalidates_v2_proposal_and_derives_finalized_only_tasks()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut ledger = PlanVersionLedger::new(
            fdbase_proto::OrgId::new(),
            SpaceId::new(),
            ConversationId::new(),
            None,
            "迁移 PG17 工作箱",
        );
        let v1 = ledger.save_plan("# v1 草案\n初步调研", None)?;
        assert_eq!(v1.version, 1);

        let v2 = ledger.save_plan("# v2 方案\n增加异步队列", None)?;
        assert_eq!(v2.version, 2);

        let (v2_proposal_id, proposed_v2) = ledger.propose_start_work(vec![
            ProposedWorkTask {
                task_key: "migration".to_string(),
                title: "编写 0032 迁移".to_string(),
                after_task_key: None,
                worktree_branch: Some("feat/c9-migration".to_string()),
            },
            ProposedWorkTask {
                task_key: "runtime".to_string(),
                title: "落地 Event Box 调度".to_string(),
                after_task_key: Some("migration".to_string()),
                worktree_branch: Some("feat/c9-runtime".to_string()),
            },
        ])?;
        assert_eq!(proposed_v2.proposal_status, ProposalStatus::Pending);

        // Saving v3 MUST automatically invalidate v2's pending proposal card.
        let v3 = ledger.save_plan("# v3 定稿\n含 5m Watchdog 与重启补发简报", None)?;
        assert_eq!(v3.version, 3);
        assert_eq!(
            ledger.versions[1].proposal_status,
            ProposalStatus::Invalidated
        );
        assert_eq!(
            ledger.versions[1].invalidated_reason.as_deref(),
            Some("superseded_by_plan_v3")
        );
        assert!(
            ledger.confirm_start_work(v2_proposal_id).is_err(),
            "stale v2 proposal MUST be rejected after save_plan v3"
        );

        // Follow-up user message ALSO invalidates a pending v3 proposal.
        let (v3_first_proposal, _) = ledger.propose_start_work(vec![ProposedWorkTask {
            task_key: "t1".to_string(),
            title: "执行定稿".to_string(),
            after_task_key: None,
            worktree_branch: None,
        }])?;
        assert_eq!(
            ledger.invalidate_pending_proposals("invalidated_by_followup_message"),
            1
        );
        assert!(ledger.confirm_start_work(v3_first_proposal).is_err());

        // Cyclic dependency is deterministically rejected.
        let cycle_err = ledger.propose_start_work(vec![
            ProposedWorkTask {
                task_key: "a".to_string(),
                title: "A".to_string(),
                after_task_key: Some("b".to_string()),
                worktree_branch: None,
            },
            ProposedWorkTask {
                task_key: "b".to_string(),
                title: "B".to_string(),
                after_task_key: Some("a".to_string()),
                worktree_branch: None,
            },
        ]);
        assert!(cycle_err.is_err());

        // Re-propose on v3 and confirm -> spawns tasks containing ONLY v3 finalized text.
        let (v3_final_proposal, _) = ledger.propose_start_work(vec![ProposedWorkTask {
            task_key: "impl".to_string(),
            title: "执行 v3 定稿".to_string(),
            after_task_key: None,
            worktree_branch: Some("feat/c9-final".to_string()),
        }])?;
        let spawned = ledger.confirm_start_work(v3_final_proposal)?;
        assert_eq!(spawned.len(), 1);
        assert_eq!(spawned[0].source_plan_version, 3);
        assert_eq!(
            spawned[0].finalized_plan_text,
            "# v3 定稿\n含 5m Watchdog 与重启补发简报"
        );
        assert!(!ledger.versions[2].plan_open);
        Ok(())
    }

    #[test]
    fn background_work_task_completion_report_watchdog_and_capsule_behave_deterministically() {
        let org_id = fdbase_proto::OrgId::new();
        let space_id = SpaceId::new();
        let bot_id = Uuid::new_v4();
        let now = Utc::now();

        let mk_task = |title: &str,
                       status: &str,
                       phase: WorkPhase,
                       after: Option<Uuid>,
                       stopped_by: Option<StoppedBy>,
                       result: Option<&str>,
                       delivered: Option<DateTime<Utc>>| WorkTaskRecord {
            id: Uuid::new_v4(),
            org_id,
            space_id,
            thread_id: Some(Uuid::new_v4()),
            from_bot_id: None,
            to_bot_id: bot_id,
            title: title.to_string(),
            title_by: TitleBy::Bot,
            payload: json!({}),
            status: status.to_string(),
            phase,
            after_task_id: after,
            worktree_branch: Some("feat/c9-bg".to_string()),
            stopped_by,
            source_plan_id: None,
            result_text: result.map(str::to_string),
            report_delivered_at: delivered,
            archived_at: None,
            last_activity_at: now,
            created_at: now,
            updated_at: now,
        };

        // Completed task with report_delivered_at = None MUST be collected (including restart catch-up).
        let completed_undelivered = mk_task(
            "编译并跑单测",
            "completed",
            WorkPhase::Settling,
            None,
            None,
            Some("全部 42 个单测通过"),
            None,
        );
        let running_external = mk_task(
            "等待外部 Webhook",
            "running",
            WorkPhase::AwaitingExternal,
            None,
            None,
            None,
            None,
        );
        let pending_dep = mk_task(
            "打包发布",
            "pending",
            WorkPhase::Turn,
            Some(completed_undelivered.id),
            None,
            None,
            None,
        );
        let user_stopped = mk_task(
            "用户手动停止的任务",
            "pending",
            WorkPhase::Turn,
            None,
            Some(StoppedBy::User),
            None,
            None,
        );

        let all = vec![
            completed_undelivered.clone(),
            running_external,
            pending_dep.clone(),
            user_stopped,
        ];

        // AwaitingExternal yields seat, so cap=1 still allows pending_dep (whose dep is completed),
        // while user_stopped MUST NOT be scheduled by bot.
        let runnable = schedule_runnable_tasks(&all, 1);
        assert_eq!(runnable, vec![pending_dep.id]);

        // Automatic completion report delivery picks up undelivered completed tasks.
        let reports = collect_undelivered_reports(&all);
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].task_id, completed_undelivered.id);
        assert_eq!(reports[0].summary, "全部 42 个单测通过");

        // 1-line Work Capsule summary prioritizes pending approvals > running > queued.
        let capsule_running = summarize_work_capsule(&all, 0);
        assert_eq!(capsule_running.running_count, 1);
        assert_eq!(capsule_running.undelivered_reports, 1);
        assert!(capsule_running.headline.contains("运行中"));
        let capsule_approval = summarize_work_capsule(&all, 2);
        assert_eq!(capsule_approval.headline, "待审批 · 2");

        // 5m Watchdog four-state rules.
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Turn,
                WatchdogSignals {
                    repeated_same_tool_outputs: WATCHDOG_LOOPING_THRESHOLD,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::WarnLooping
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Background,
                WatchdogSignals {
                    active_quiet_secs: WATCHDOG_QUIET_SECS * 2,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::Healthy
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::AwaitingUser,
                WatchdogSignals {
                    awaiting_user_secs: WATCHDOG_APPROVAL_REMINDER_SECS,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::RemindPendingApproval
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Settling,
                WatchdogSignals {
                    settling_secs: WATCHDOG_SETTLE_DEADLINE_SECS,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::FailNoReport
        );
    }
}
