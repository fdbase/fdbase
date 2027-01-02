//! Thin `ChatService` facade coordinating [`crate::domain`], [`crate::repo`], and [`crate::react`].

use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_agent_zeroclaw::CompactionConfig;
use fdbase_platform::db::DbPool;
use fdbase_platform::memory::compaction::{
    CompactionDecision, CompactionMessage, TokenBudget, plan_compaction,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest, UpdateConversationRequest,
};
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, Principal, ProviderId, SpaceId,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatApprovalBridge, ChatCitationContext, ChatEventBridge, ChatHistoryMessage, ChatLlmBridge,
    ChatToolBridge,
};
use crate::domain::{
    clamp_message_limit, normalize_agent_color, normalize_agent_name, normalize_create_title,
    normalize_optional_str, resolve_updated_model_override, validate_message_content,
    validate_updated_title,
};
use crate::p02::{
    CompactionRecord, RichMessageContext, attachments_metadata_json, should_auto_title,
    suggest_conversation_title, validate_and_normalize_attachments, workspace_refs_metadata_json,
};
use crate::repo::ChatRepo;
use crate::zeroclaw::{ChatEngine, ZeroClawChatOptions};
pub use crate::zeroclaw_adapters::{
    PlanReadOnlyToolBridge, plan_builtin_tool_descriptors, prune_descriptors_for_plan_mode,
};

#[path = "comm_fusion.rs"]
pub(crate) mod comm_fusion;
#[path = "comm_service.rs"]
pub(crate) mod comm_service;
#[path = "plan_work.rs"]
pub mod plan_work;
#[path = "plan_work_repo.rs"]
pub mod plan_work_repo;
#[path = "plan_work_service.rs"]
mod plan_work_service;
#[path = "service_agent.rs"]
mod service_agent;
#[path = "service_finalize.rs"]
mod service_finalize;
#[path = "service_p02.rs"]
mod service_p02;
#[path = "work_capsule.rs"]
pub mod work_capsule;

pub use crate::domain::{
    ApprovalTrigger, ToolTraceStep, detect_approval_trigger, detect_tool_command, make_preview,
};
pub use plan_work::{
    APPROVAL_ACTION_PLAN_PROPOSE_START_WORK, ChatPlanVersion, MAX_PLAN_CONTENT_BYTES,
    MAX_PROPOSED_TASKS, PLAN_CONVERSATION_PREFIX, PLAN_TOOL_PROPOSE_START_WORK,
    PLAN_TOOL_SAVE_PLAN, PlanCommand, PlanStatus, PlanVersionLedger, ProposalStatus,
    ProposedWorkTask, SpawnedWorkTaskSpec, StoppedBy, TitleBy, WATCHDOG_APPROVAL_REMINDER_SECS,
    WATCHDOG_FAILING_THRESHOLD, WATCHDOG_INTERVAL_SECS, WATCHDOG_LOOPING_THRESHOLD,
    WATCHDOG_QUIET_SECS, WATCHDOG_SETTLE_DEADLINE_SECS, WatchdogAction, WatchdogSignals,
    WorkCapsuleSummary, WorkCompletionReport, WorkPhase, WorkTaskRecord, build_completion_report,
    build_plan_task_payload, collect_undelivered_reports, detect_plan_command, evaluate_watchdog,
    is_plan_conversation_title, schedule_runnable_tasks, should_archive_task,
    summarize_work_capsule, topo_sort_proposed_tasks, validate_plan_content,
    validate_proposed_tasks,
};
pub use service_agent::WorkerSettlementReport;

/// Fallback context window (tokens) used when the active model's window cannot be inferred.
pub const DEFAULT_FALLBACK_CONTEXT_WINDOW_TOKENS: usize = 64_000;
/// Minimum effective history compaction budget (tokens).
const MIN_DYNAMIC_HISTORY_TOKENS: usize = 8_000;
/// Maximum effective history compaction budget (tokens) to cap single-turn prompt size.
const MAX_DYNAMIC_HISTORY_TOKENS: usize = 180_000;

/// Default token budget used when compacting conversation history for unrecognized models.
pub const DEFAULT_HISTORY_TOKEN_BUDGET: TokenBudget = TokenBudget {
    max_context_tokens: 48_000,
    reserve_reply_tokens: 9_600,
    min_recent_messages: 12,
};

/// Dynamically derives a [`TokenBudget`] from the effective model's `context_window`.
///
/// Allocates 75% of the model context window (clamped to `[8_000, 180_000]`) for conversation
/// history and reserves 20% of that budget (clamped to `[2_000, 16_000]`) for model replies.
/// Falls back to [`DEFAULT_HISTORY_TOKEN_BUDGET`] when `context_window` is `None` or tiny.
#[must_use]
pub fn derive_history_token_budget(context_window: Option<u32>) -> TokenBudget {
    let Some(window) = context_window.map(|w| w as usize).filter(|&w| w >= 4_096) else {
        return DEFAULT_HISTORY_TOKEN_BUDGET;
    };
    let max_context_tokens = window
        .saturating_mul(3)
        .saturating_div(4)
        .clamp(MIN_DYNAMIC_HISTORY_TOKENS, MAX_DYNAMIC_HISTORY_TOKENS);
    let reserve_reply_tokens = (max_context_tokens / 5).clamp(2_000, 16_000);
    TokenBudget {
        max_context_tokens,
        reserve_reply_tokens,
        min_recent_messages: 12,
    }
}

/// Derives an effective ZeroClaw [`CompactionConfig`] from `base` and the active model's
/// `context_window`. Preserves explicit non-default caller overrides (e.g. tight test budgets).
#[must_use]
pub fn derive_zeroclaw_compaction_config(
    base: &CompactionConfig,
    context_window: Option<u32>,
) -> CompactionConfig {
    let default_max = CompactionConfig::default().max_context_tokens;
    if base.max_context_tokens != default_max {
        return base.clone();
    }
    let Some(window) = context_window.map(|w| w as usize).filter(|&w| w >= 4_096) else {
        return base.clone();
    };
    let mut cfg = base.clone();
    cfg.max_context_tokens = window
        .saturating_mul(3)
        .saturating_div(4)
        .clamp(MIN_DYNAMIC_HISTORY_TOKENS, MAX_DYNAMIC_HISTORY_TOKENS);
    cfg
}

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
    compact_history_with_report(history, budget).0
}

/// Compacts a chronological slice of chat history messages within `budget` and returns
/// an optional structured [`CompactionRecord`] whenever prefix compaction was triggered.
#[must_use]
pub fn compact_history_with_report(
    history: Vec<ChatHistoryMessage>,
    budget: &TokenBudget,
) -> (Vec<ChatHistoryMessage>, Option<CompactionRecord>) {
    if history.is_empty() {
        return (history, None);
    }

    let compaction_input: Vec<CompactionMessage> = history
        .iter()
        .map(|msg| CompactionMessage {
            role: msg.role.as_str().to_string(),
            content: msg.content.clone(),
        })
        .collect();

    match plan_compaction(None, &compaction_input, budget) {
        CompactionDecision::KeepAll { .. } => (history, None),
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
            let record = CompactionRecord {
                summary: trimmed_summary.to_string(),
                compacted_count,
                created_at: Utc::now(),
                tokens_before: None,
                tokens_after: Some(summary_tokens.saturating_add(kept_tokens)),
                redaction_count: Some(redaction_count),
                anchor_message_id: None,
            };
            (assembled, Some(record))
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

    /// Updates mutable fields (`title`, `provider_id`, `model_override`, `space_kind`,
    /// `topic_slug`, `pinned`, `muted_folded`) of a conversation.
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
        let new_space_kind = req.space_kind.unwrap_or(existing.space_kind);
        let requested_slug = match req.topic_slug {
            Some(raw) => Some(raw),
            None => existing.topic_slug,
        };
        let new_topic_slug =
            crate::comm::normalize_topic_slug(new_space_kind, requested_slug.as_deref())?;
        let new_pinned = req.pinned.unwrap_or(existing.pinned);
        let new_muted_folded = req.muted_folded.unwrap_or(existing.muted_folded);

        self.repo
            .update_conversation(
                principal.org_id,
                conversation_id,
                &new_title,
                new_provider_id,
                new_model_override.as_deref(),
                new_space_kind,
                new_topic_slug.as_deref(),
                new_pinned,
                new_muted_folded,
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

    /// Fetches a single active (non-rewound) message within a conversation.
    pub async fn get_message(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        message_id: MessageId,
    ) -> Result<MessageView, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .get_message_in_conversation(principal.org_id, conversation_id, message_id)
            .await
    }

    /// Finds the most recent active (non-rewound) user message in a conversation.
    pub async fn find_last_user_message(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<Option<MessageView>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .find_last_user_message(principal.org_id, conversation_id)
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
        self.send_message_stream_with_rich_context(
            principal,
            conversation_id,
            req,
            citations,
            RichMessageContext::default(),
            cancel,
            llm,
            approvals,
            events,
            tools,
            stream_tx,
            None,
        )
        .await
    }

    /// Streams a chat turn with full P0-2 rich context (`attachments` + `@` workspace refs),
    /// automatic first-turn conversation titling, and optional structured compaction event delivery.
    #[allow(clippy::too_many_arguments)] // reason: chat turn orchestration requires bridges, rich context, and stream channels
    pub async fn send_message_stream_with_rich_context(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        req: SendMessageRequest,
        citations: Vec<ChatCitationContext>,
        mut rich_context: RichMessageContext,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
        compaction_tx: Option<mpsc::Sender<CompactionRecord>>,
    ) -> Result<MessageView, AppError> {
        if cancel.is_cancelled() {
            let _ = stream_tx.send(ChatStreamEvent::Cancelled).await;
            return Err(AppError::BadRequest(
                "chat stream cancelled before start".into(),
            ));
        }

        let setup_res: Result<(ConversationSummary, MessageView), AppError> = async {
            validate_message_content(&req.content)?;
            let _ = detect_tool_command(&req.content)?;
            rich_context.attachments =
                validate_and_normalize_attachments(std::mem::take(&mut rich_context.attachments))?;

            let mut conv = self.get_conversation(principal, conversation_id).await?;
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

            // Atomically auto-title placeholder conversations from the first user message
            // without racing against or overwriting a manually renamed title.
            if should_auto_title(&conv.title) {
                let suggested = suggest_conversation_title(&req.content);
                if !suggested.is_empty()
                    && suggested != conv.title
                    && self
                        .repo
                        .update_conversation_title_if_placeholder(
                            principal.org_id,
                            conversation_id,
                            &suggested,
                        )
                        .await
                        .unwrap_or(false)
                {
                    conv.title = suggested;
                }
            }

            let citation_dtos: Vec<_> = citations.iter().map(|c| c.citation.clone()).collect();
            let user_metadata = build_user_message_metadata(&citation_dtos, &rich_context);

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
            Ok((conv, user_msg))
        }
        .await;

        let (conv, user_msg) = match setup_res {
            Ok(pair) => pair,
            Err(err) => {
                Self::emit_stream_error(&stream_tx, &err).await;
                return Err(err);
            }
        };

        self.run_assistant_turn_for_user_message(
            principal,
            &conv,
            Some(user_msg.id),
            &user_msg.content,
            &citations,
            &rich_context,
            req.provider_id,
            req.model_override.as_deref(),
            req.reasoning_effort.as_deref(),
            cancel,
            llm,
            approvals,
            events,
            tools,
            stream_tx,
            compaction_tx,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    // reason: shared assistant turn pipeline for send_message_stream and regenerate_last_message_stream
    pub(super) async fn run_assistant_turn_for_user_message(
        &self,
        principal: &Principal,
        conv: &ConversationSummary,
        user_message_id: Option<MessageId>,
        user_content: &str,
        citations: &[ChatCitationContext],
        rich_context: &RichMessageContext,
        req_provider_id: Option<ProviderId>,
        req_model_override: Option<&str>,
        req_reasoning_effort: Option<&str>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
        compaction_tx: Option<mpsc::Sender<CompactionRecord>>,
    ) -> Result<MessageView, AppError> {
        let conversation_id = conv.id;
        let assistant_msg = match self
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
            .await
        {
            Ok(msg) => msg,
            Err(err) => {
                Self::emit_stream_error(&stream_tx, &err).await;
                return Err(err);
            }
        };

        self.drive_turn_for_existing_assistant(
            principal,
            conv,
            user_message_id,
            user_content,
            assistant_msg.id,
            citations,
            rich_context,
            req_provider_id,
            req_model_override,
            req_reasoning_effort,
            None,
            cancel,
            llm,
            approvals,
            events,
            tools,
            stream_tx,
            compaction_tx,
        )
        .await
    }
}

pub(super) fn build_user_message_metadata(
    citation_dtos: &[DocumentCitation],
    rich_context: &RichMessageContext,
) -> Value {
    let mut map = serde_json::Map::new();
    if !citation_dtos.is_empty() {
        map.insert("citations".to_string(), json!(citation_dtos));
    }
    if !rich_context.attachments.is_empty() {
        map.insert(
            "attachments".to_string(),
            attachments_metadata_json(&rich_context.attachments),
        );
    }
    if !rich_context.workspace_refs.is_empty() {
        map.insert(
            "workspace_refs".to_string(),
            workspace_refs_metadata_json(&rich_context.workspace_refs),
        );
    }
    Value::Object(map)
}

#[cfg(test)]
pub(crate) use crate::react::{StreamDriveOutcome, drive_llm_stream};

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
        let (compacted, report) =
            compact_history_with_report(history.clone(), &DEFAULT_HISTORY_TOKEN_BUDGET);
        assert_eq!(compacted, history);
        assert!(report.is_none());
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

        let (compacted, report) = compact_history_with_report(history, &tight_budget);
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

        let record = report.expect("compaction should emit structured CompactionRecord");
        assert!(record.compacted_count >= 1);
        assert!(!record.summary.is_empty());
        assert!(record.redaction_count.unwrap_or(0) >= 2);
    }

    #[test]
    fn dynamic_context_budget_scales_with_model_window_and_falls_back_cleanly() {
        // Fallback when model window is unknown or unrecognised.
        assert_eq!(
            derive_history_token_budget(None),
            DEFAULT_HISTORY_TOKEN_BUDGET
        );
        assert_eq!(
            derive_history_token_budget(Some(1_024)),
            DEFAULT_HISTORY_TOKEN_BUDGET
        );

        // 128k GPT-4o window -> 96k history budget (not prematurely crushed to 16k).
        let b128 = derive_history_token_budget(Some(128_000));
        assert_eq!(b128.max_context_tokens, 96_000);
        assert_eq!(b128.reserve_reply_tokens, 16_000);

        // 200k Claude window -> 150k history budget.
        let b200 = derive_history_token_budget(Some(200_000));
        assert_eq!(b200.max_context_tokens, 150_000);

        // 1M Gemini window -> capped at 180k to prevent unbounded single-turn prompts.
        let b1m = derive_history_token_budget(Some(1_000_000));
        assert_eq!(b1m.max_context_tokens, 180_000);

        // ZeroClaw config scales default budget dynamically while respecting custom overrides.
        let default_zc = CompactionConfig::default();
        let scaled_zc = derive_zeroclaw_compaction_config(&default_zc, Some(200_000));
        assert_eq!(scaled_zc.max_context_tokens, 150_000);

        let custom_zc = CompactionConfig {
            max_context_tokens: 400,
            ..CompactionConfig::default()
        };
        assert_eq!(
            derive_zeroclaw_compaction_config(&custom_zc, Some(200_000)).max_context_tokens,
            400
        );
    }
}
