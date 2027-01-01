//! P0.2 `ChatService` orchestration: edit-and-resend, regenerate with rich-context restoration,
//! atomic auto-titling, full-text message search, and compaction divider listing.

use std::sync::Arc;

use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary, MessageView};
use fdbase_proto::{AppError, ConversationId, MessageId, Principal, ProviderId, SpaceId};
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatApprovalBridge, ChatCitationContext, ChatEventBridge, ChatLlmBridge, ChatToolBridge,
};
use crate::domain::{detect_tool_command, validate_message_content};
use crate::p02::{
    CompactionRecord, RichMessageContext, SearchMessagesResult, restore_rich_context_from_metadata,
    should_auto_title, suggest_conversation_title, validate_and_normalize_attachments,
};

use super::{ChatService, build_user_message_metadata};

impl ChatService {
    /// Regenerates the assistant reply for the latest user message without duplicating it,
    /// restoring citations, attachments, and workspace references from the anchored user message.
    #[allow(clippy::too_many_arguments)]
    // reason: regeneration shares streaming bridges and optional model overrides with send_message_stream
    pub async fn regenerate_last_message_stream(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        reasoning_effort: Option<&str>,
        cancel: CancellationToken,
        llm: Arc<dyn ChatLlmBridge>,
        approvals: Arc<dyn ChatApprovalBridge>,
        events: Arc<dyn ChatEventBridge>,
        tools: Option<Arc<dyn ChatToolBridge>>,
        stream_tx: mpsc::Sender<ChatStreamEvent>,
    ) -> Result<MessageView, AppError> {
        if cancel.is_cancelled() {
            let _ = stream_tx.send(ChatStreamEvent::Cancelled).await;
            return Err(AppError::BadRequest(
                "chat stream cancelled before start".into(),
            ));
        }

        let setup_res: Result<(ConversationSummary, MessageView), AppError> = async {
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
                    AppError::BadRequest(
                        "conversation has no user message to regenerate from".into(),
                    )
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
            Ok((conv, last_user_msg))
        }
        .await;

        let (conv, last_user_msg) = match setup_res {
            Ok(pair) => pair,
            Err(err) => {
                Self::emit_stream_error(&stream_tx, &err).await;
                return Err(err);
            }
        };

        let (restored_citations, restored_rich_context) =
            restore_rich_context_from_metadata(&last_user_msg.metadata_json, conv.space_id);

        self.run_assistant_turn_for_user_message(
            principal,
            &conv,
            Some(last_user_msg.id),
            &last_user_msg.content,
            &restored_citations,
            &restored_rich_context,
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
        if cancel.is_cancelled() {
            let _ = stream_tx.send(ChatStreamEvent::Cancelled).await;
            return Err(AppError::BadRequest(
                "chat stream cancelled before start".into(),
            ));
        }

        let setup_res: Result<(ConversationSummary, MessageView, MessageView, i64), AppError> =
            async {
                validate_message_content(&new_content)?;
                let _ = detect_tool_command(&new_content)?;
                rich_context.attachments = validate_and_normalize_attachments(std::mem::take(
                    &mut rich_context.attachments,
                ))?;

                let conv = self.get_conversation(principal, conversation_id).await?;
                if let Some(pid) = provider_id {
                    self.repo
                        .ensure_provider_in_org(principal.org_id, pid)
                        .await?;
                }

                let citation_dtos: Vec<_> = citations.iter().map(|c| c.citation.clone()).collect();
                let extra_user_metadata =
                    build_user_message_metadata(&citation_dtos, &rich_context);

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
                Ok((conv, updated_user_msg, assistant_msg, next_rev))
            }
            .await;

        let (conv, updated_user_msg, assistant_msg, next_rev) = match setup_res {
            Ok(tuple) => tuple,
            Err(err) => {
                Self::emit_stream_error(&stream_tx, &err).await;
                return Err(err);
            }
        };

        let extra_assistant_meta = json!({
            "rev": next_rev,
            "edited_from_message_id": updated_user_msg.id,
        });

        self.drive_turn_for_existing_assistant(
            principal,
            &conv,
            Some(updated_user_msg.id),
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
    /// `rev` counter, and regenerates the assistant response from the preceding user turn while
    /// restoring citations, attachments, and workspace references from the anchored user message.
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
        if cancel.is_cancelled() {
            let _ = stream_tx.send(ChatStreamEvent::Cancelled).await;
            return Err(AppError::BadRequest(
                "chat stream cancelled before start".into(),
            ));
        }

        let setup_res: Result<(ConversationSummary, MessageView, MessageView, i64), AppError> =
            async {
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
                Ok((conv, anchor_user_msg, assistant_msg, next_rev))
            }
            .await;

        let (conv, anchor_user_msg, assistant_msg, next_rev) = match setup_res {
            Ok(tuple) => tuple,
            Err(err) => {
                Self::emit_stream_error(&stream_tx, &err).await;
                return Err(err);
            }
        };

        let (restored_citations, restored_rich_context) =
            restore_rich_context_from_metadata(&anchor_user_msg.metadata_json, conv.space_id);

        let extra_assistant_meta = json!({
            "rev": next_rev,
            "regenerated": true,
            "regenerated_from_message_id": target_message_id,
        });

        self.drive_turn_for_existing_assistant(
            principal,
            &conv,
            Some(anchor_user_msg.id),
            &anchor_user_msg.content,
            assistant_msg.id,
            &restored_citations,
            &restored_rich_context,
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
    /// When `force` is `false`, atomically preserves custom non-placeholder titles unchanged.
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

        if force {
            self.repo
                .update_conversation_title(principal.org_id, conversation_id, &suggested)
                .await?;
        } else {
            let _ = self
                .repo
                .update_conversation_title_if_placeholder(
                    principal.org_id,
                    conversation_id,
                    &suggested,
                )
                .await?;
        }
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
        let effective_limit = limit.clamp(1, 100);
        let effective_offset = offset.max(0);
        self.repo
            .search_messages(
                principal,
                space_id,
                trimmed,
                conversation_id,
                effective_limit,
                effective_offset,
            )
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
}
