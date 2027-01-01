//! Thin `ChatService` facade coordinating [`crate::domain`], [`crate::repo`], and [`crate::react`].

use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::memory::compaction::{
    CompactionDecision, CompactionMessage, TokenBudget, plan_compaction,
};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest, TruncateMessagesResponse, UpdateConversationRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::ToolExecutionOutput;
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
    build_cancelled_metadata, build_completed_metadata, build_failed_metadata,
    build_suspended_metadata, clamp_message_limit, format_pending_approval_message,
    normalize_agent_color, normalize_agent_name, normalize_create_title, normalize_optional_str,
    resolve_preview, resolve_updated_model_override, validate_message_content,
    validate_updated_title,
};
use crate::p02::{
    CompactionRecord, RichMessageContext, SearchMessagesResult, attach_compaction_metadata,
    attachments_metadata_json, should_auto_title, suggest_conversation_title,
    validate_and_normalize_attachments, workspace_refs_metadata_json,
};
use crate::react::{self, ReactOutcome, ReactParams};
use crate::repo::ChatRepo;
use crate::zeroclaw::{self, ChatEngine, ZeroClawChatOptions};

pub use crate::domain::{
    ApprovalTrigger, ToolTraceStep, detect_approval_trigger, detect_tool_command, make_preview,
};
pub(crate) use crate::react::StreamDriveOutcome;
#[cfg(test)]
pub(crate) use crate::react::drive_llm_stream;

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

    /// Fetches a single message inside a conversation scoped to `principal.org_id`.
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

    /// Returns the most recent user message in a conversation, if any.
    pub async fn latest_user_message(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<Option<MessageView>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .find_last_user_message(principal.org_id, conversation_id)
            .await
    }

    /// Safely truncates conversation history starting from `message_id`.
    pub async fn truncate_history(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        message_id: MessageId,
        include_target: bool,
    ) -> Result<TruncateMessagesResponse, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        let anchor = self
            .repo
            .get_message_in_conversation(principal.org_id, conversation_id, message_id)
            .await?;
        let deleted_count = self
            .repo
            .truncate_messages_from(
                principal.org_id,
                conversation_id,
                anchor.created_at,
                message_id,
                include_target,
            )
            .await?;
        let latest = self
            .repo
            .refresh_conversation_preview(principal.org_id, conversation_id)
            .await?;
        Ok(TruncateMessagesResponse {
            conversation_id,
            target_message_id: message_id,
            include_target,
            deleted_count,
            remaining_last_message_id: latest.map(|m| m.id),
        })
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
        validate_message_content(&req.content)?;
        rich_context.attachments = validate_and_normalize_attachments(rich_context.attachments)?;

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

        // Auto-title placeholder conversations from the first user message.
        if should_auto_title(&conv.title) {
            let suggested = suggest_conversation_title(&req.content);
            if !suggested.is_empty()
                && suggested != conv.title
                && self
                    .repo
                    .update_conversation_title(principal.org_id, conversation_id, &suggested)
                    .await
                    .is_ok()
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

        self.run_assistant_turn_for_user_message(
            principal,
            &conv,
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

    /// Regenerates the assistant reply for the latest user message without duplicating it.
    #[allow(clippy::too_many_arguments)]
    // reason: regeneration shares streaming bridges and optional model overrides with send_message_stream
    pub async fn regenerate_last_message_stream(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        provider_id: Option<fdbase_proto::ProviderId>,
        model_override: Option<&str>,
        reasoning_effort: Option<&str>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        let conv = self.get_conversation(principal, conversation_id).await?;
        if let Some(pid) = provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, pid)
                .await?;
        }
        let last_user_msg = self
            .repo
            .find_last_user_message(principal.org_id, conversation_id)
            .await?
            .ok_or_else(|| {
                AppError::BadRequest("conversation has no user message to regenerate from".into())
            })?;
        let _ = self
            .repo
            .truncate_messages_from(
                principal.org_id,
                conversation_id,
                last_user_msg.created_at,
                last_user_msg.id,
                false,
            )
            .await?;
        self.repo
            .refresh_conversation_preview(principal.org_id, conversation_id)
            .await?;
        self.run_assistant_turn_for_user_message(
            principal,
            &conv,
            &last_user_msg.content,
            &[],
            &RichMessageContext::default(),
            provider_id,
            model_override,
            reasoning_effort,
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

    #[allow(clippy::too_many_arguments)]
    // reason: shared assistant turn pipeline for send_message_stream and regenerate_last_message_stream
    async fn run_assistant_turn_for_user_message(
        &self,
        principal: &Principal,
        conv: &ConversationSummary,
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

        self.drive_turn_for_existing_assistant(
            principal,
            conv,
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

    /// Transactionally edits an existing user message, truncates all subsequent turns in the
    /// conversation, increments the monotonic `rev` counter, and streams a fresh assistant reply.
    #[allow(clippy::too_many_arguments)] // reason: edit-and-resend orchestration mirrors streaming send with rich context and bridges
    pub async fn edit_message_and_resend(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        message_id: MessageId,
        new_content: String,
        provider_id: Option<ProviderId>,
        model_override: Option<String>,
        reasoning_effort: Option<String>,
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
        validate_message_content(&new_content)?;
        rich_context.attachments = validate_and_normalize_attachments(rich_context.attachments)?;

        let conv = self.get_conversation(principal, conversation_id).await?;
        if let Some(pid) = provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, pid)
                .await?;
        }

        let citation_dtos: Vec<_> = citations.iter().map(|c| c.citation.clone()).collect();
        let extra_user_metadata = build_user_message_metadata(&citation_dtos, &rich_context);

        let (updated_user_msg, assistant_msg, next_rev) = self
            .repo
            .truncate_for_edit_and_insert_assistant(
                principal.org_id,
                conversation_id,
                conv.space_id,
                message_id,
                &new_content,
                Some(&extra_user_metadata),
                &conv.agent_name,
            )
            .await?;

        let extra_assistant_meta = json!({
            "rev": next_rev,
            "edited_from_message_id": updated_user_msg.id,
        });

        self.drive_turn_for_existing_assistant(
            principal,
            &conv,
            &updated_user_msg.content,
            assistant_msg.id,
            &citations,
            &rich_context,
            provider_id,
            model_override.as_deref(),
            reasoning_effort.as_deref(),
            Some(extra_assistant_meta),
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

    /// Transactionally truncates from a target user or assistant message, increments the monotonic
    /// `rev` counter, and regenerates the assistant response from the preceding user turn.
    #[allow(clippy::too_many_arguments)] // reason: regenerate orchestration requires streaming bridges and model overrides
    pub async fn regenerate_message(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        target_message_id: MessageId,
        provider_id: Option<ProviderId>,
        model_override: Option<String>,
        reasoning_effort: Option<String>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
        compaction_tx: Option<mpsc::Sender<CompactionRecord>>,
    ) -> Result<MessageView, AppError> {
        let conv = self.get_conversation(principal, conversation_id).await?;
        if let Some(pid) = provider_id {
            self.repo
                .ensure_provider_in_org(principal.org_id, pid)
                .await?;
        }

        let (anchor_user_msg, assistant_msg, next_rev) = self
            .repo
            .truncate_for_regenerate_and_insert_assistant(
                principal.org_id,
                conversation_id,
                conv.space_id,
                target_message_id,
                &conv.agent_name,
            )
            .await?;

        let extra_assistant_meta = json!({
            "rev": next_rev,
            "regenerated": true,
            "regenerated_from_message_id": target_message_id,
        });

        self.drive_turn_for_existing_assistant(
            principal,
            &conv,
            &anchor_user_msg.content,
            assistant_msg.id,
            &[],
            &RichMessageContext::default(),
            provider_id,
            model_override.as_deref(),
            reasoning_effort.as_deref(),
            Some(extra_assistant_meta),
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

    /// Generates and persists a concise conversation title from the first user message.
    ///
    /// When `force` is `false`, preserves custom non-placeholder titles unchanged.
    pub async fn auto_title_conversation(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        force: bool,
    ) -> Result<ConversationSummary, AppError> {
        let conv = self.get_conversation(principal, conversation_id).await?;
        if !force && !should_auto_title(&conv.title) {
            return Ok(conv);
        }

        let Some(first_user_msg) = self
            .repo
            .get_first_user_message(principal.org_id, conversation_id)
            .await?
        else {
            return Ok(conv);
        };

        let suggested = suggest_conversation_title(&first_user_msg);
        if suggested.is_empty() || suggested == conv.title {
            return Ok(conv);
        }

        self.repo
            .update_conversation_title(principal.org_id, conversation_id, &suggested)
            .await?;
        self.get_conversation(principal, conversation_id).await
    }

    /// Full-text searches chat messages scoped strictly to `space_id` within `principal.org_id`.
    pub async fn search_messages(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        query: &str,
        conversation_id: Option<ConversationId>,
        limit: i64,
        offset: i64,
    ) -> Result<SearchMessagesResult, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err(AppError::BadRequest(
                "search query must not be empty".into(),
            ));
        }
        self.repo
            .search_messages(principal, space_id, trimmed, conversation_id, limit, offset)
            .await
    }

    /// Lists structured long-context compaction records persisted in a conversation's history.
    pub async fn list_compactions(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<Vec<CompactionRecord>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .list_compaction_records(principal.org_id, conversation_id, 100)
            .await
    }

    #[allow(clippy::too_many_arguments)] // reason: shared turn execution driver for send, edit-and-resend, and regenerate
    async fn drive_turn_for_existing_assistant(
        &self,
        principal: &Principal,
        conv: &ConversationSummary,
        user_content: &str,
        assistant_msg_id: MessageId,
        citations: &[ChatCitationContext],
        rich_context: &RichMessageContext,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        reasoning_effort: Option<&str>,
        extra_assistant_metadata: Option<Value>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
        compaction_tx: Option<mpsc::Sender<CompactionRecord>>,
    ) -> Result<MessageView, AppError> {
        let conversation_id = conv.id;
        let citation_dtos: Vec<_> = citations.iter().map(|c| c.citation.clone()).collect();
        let parsed_tool = detect_tool_command(user_content)?;

        let _ = stream_tx
            .send(ChatStreamEvent::MessageStarted {
                message_id: assistant_msg_id,
                conversation_id,
            })
            .await;

        if let Some(trigger) = detect_approval_trigger(user_content) {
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
                    conv,
                    assistant_msg_id,
                    approval_req,
                    |approval| {
                        let (text, mut metadata) =
                            build_standard_approval_message(approval, &citation_dtos);
                        merge_json_object(&mut metadata, extra_assistant_metadata.as_ref());
                        (text, metadata)
                    },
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
            conv,
            assistant_msg_id,
            citations,
            rich_context,
            provider_id: provider_id.or(conv.provider_id),
            model_override: normalize_optional_str(model_override)
                .or(conv.model_override.as_deref()),
            reasoning_effort: normalize_optional_str(reasoning_effort),
            cancel: &cancel,
            llm: &llm,
            tools: tools.as_ref(),
            stream_tx: &stream_tx,
            compaction_tx: compaction_tx.as_ref(),
        };
        let react_outcome = if let Some(invocation) = parsed_tool {
            match react::run_explicit_tool_command(params, invocation).await {
                Ok(outcome) => outcome,
                Err(err) => {
                    self.fail_assistant_message(principal, assistant_msg_id, &err, &[], &stream_tx)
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
            ReactOutcome::Stream(outcome, tool_outputs, tool_trace, compactions) => {
                self.finalize_stream_outcome(
                    principal,
                    conversation_id,
                    assistant_msg_id,
                    user_content,
                    &citation_dtos,
                    &tool_outputs,
                    &tool_trace,
                    &compactions,
                    extra_assistant_metadata.as_ref(),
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
                        conv,
                        assistant_msg_id,
                        susp.approval_req,
                        |approval| {
                            let text = format_pending_approval_message(&susp.descriptor.name);
                            let mut metadata = build_suspended_metadata(
                                approval,
                                &susp.descriptor,
                                &call,
                                &citation_dtos,
                                &susp.tool_outputs,
                                &trace_with_pending,
                            );
                            merge_json_object(&mut metadata, extra_assistant_metadata.as_ref());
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
                        conv,
                        assistant_msg_id,
                        susp.approval_req,
                        |approval| {
                            let (text, mut metadata) =
                                build_standard_approval_message(approval, &citation_dtos);
                            merge_json_object(&mut metadata, extra_assistant_metadata.as_ref());
                            (text, metadata)
                        },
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

    #[allow(clippy::too_many_arguments)] // reason: finalization consolidates stream metrics, tool traces, and compaction metadata
    async fn finalize_stream_outcome(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        assistant_msg_id: MessageId,
        user_content: &str,
        citation_dtos: &[DocumentCitation],
        tool_outputs: &[ToolExecutionOutput],
        tool_trace: &[ToolTraceStep],
        compactions: &[CompactionRecord],
        extra_metadata: Option<&Value>,
        outcome: StreamDriveOutcome,
        events: Arc<dyn ChatEventBridge>,
        stream_tx: &mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        let (status, content, mut metadata, attention_dot, usage_opt, err_to_return) = match outcome
        {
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

        merge_json_object(&mut metadata, extra_metadata);
        if let Some(latest) = compactions.last() {
            let mut anchored = latest.clone();
            anchored.anchor_message_id = Some(assistant_msg_id);
            attach_compaction_metadata(&mut metadata, &anchored);
        }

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
}

fn build_user_message_metadata(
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

fn merge_json_object(target: &mut Value, extra: Option<&Value>) {
    let (Some(target_map), Some(extra_map)) =
        (target.as_object_mut(), extra.and_then(Value::as_object))
    else {
        return;
    };
    for (k, v) in extra_map {
        target_map.insert(k.clone(), v.clone());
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
}
