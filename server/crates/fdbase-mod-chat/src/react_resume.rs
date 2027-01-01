//! Post-approval HITL conversation resumption for the lightweight ReAct engine, with
//! concurrent Tokio channel draining to prevent >64 chunk bounded-channel deadlocks.

use std::sync::Arc;

use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::chat::MessageView;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::ToolExecutionOutput;
use fdbase_proto::{
    AppError, ConversationId, MessageRole, MessageStatus, Principal, ProviderId, SpaceId,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatEventBridge, ChatLlmBridge, ChatToolBridge, LlmTurnMessage, LlmTurnOutput,
};
use crate::domain::{build_resume_plan, build_resumed_metadata, make_preview};
use crate::repo::ChatRepo;
use crate::service::derive_history_token_budget;

/// Drives a single wrap-up LLM turn while concurrently draining the bounded 64-slot delta channel
/// so upstream streams emitting >64 chunks never deadlock waiting for a consumer.
#[allow(clippy::too_many_arguments)] // reason: forwards space/conversation/provider/model context to ChatLlmBridge::stream_turn_with_tools
pub(crate) async fn stream_resume_turn_with_concurrent_drain(
    llm: &dyn ChatLlmBridge,
    principal: &Principal,
    space_id: SpaceId,
    conversation_id: ConversationId,
    provider_id: Option<ProviderId>,
    model_override: Option<&str>,
    messages: Vec<LlmTurnMessage>,
) -> (Result<LlmTurnOutput, AppError>, String) {
    let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
    let drain_task = tokio::spawn(async move {
        let mut streamed = String::new();
        while let Some(chunk) = delta_rx.recv().await {
            streamed.push_str(&chunk);
        }
        streamed
    });

    let llm_res = llm
        .stream_turn_with_tools(
            principal,
            space_id,
            conversation_id,
            provider_id,
            model_override,
            messages,
            Vec::new(),
            CancellationToken::new(),
            delta_tx,
        )
        .await;

    let streamed = drain_task.await.unwrap_or_default();
    (llm_res, streamed)
}

/// Resumes a suspended HITL conversation turn after an approval decision (`Approved` or `Rejected`).
#[allow(clippy::too_many_arguments)] // reason: HITL resume orchestration mirrors zeroclaw::resume_after_approval
pub(crate) async fn resume_after_approval(
    repo: &ChatRepo,
    principal: &Principal,
    conversation_id: ConversationId,
    approval: &ApprovalSummary,
    tool_output: Option<&ToolExecutionOutput>,
    llm: Arc<dyn ChatLlmBridge>,
    _tools: Option<Arc<dyn ChatToolBridge>>,
    events: Arc<dyn ChatEventBridge>,
) -> Result<MessageView, AppError> {
    if approval.org_id != principal.org_id {
        return Err(AppError::Forbidden(format!(
            "approval '{}' does not belong to caller organization",
            approval.id
        )));
    }
    let conv = repo
        .get_conversation(principal.org_id, conversation_id)
        .await?;
    if conv.space_id != approval.space_id {
        return Err(AppError::Forbidden(format!(
            "conversation '{conversation_id}' belongs to space '{}', refusing to resume approval '{}' from space '{}'",
            conv.space_id, approval.id, approval.space_id
        )));
    }
    let context_window = llm
        .resolve_context_window(
            principal,
            conv.space_id,
            conv.provider_id,
            conv.model_override.as_deref(),
        )
        .await
        .ok()
        .flatten();
    let history_budget = derive_history_token_budget(context_window);
    let (history, _) = repo
        .load_history_for_llm_with_budget(principal.org_id, conversation_id, None, &history_budget)
        .await?;

    let mut messages: Vec<LlmTurnMessage> = history
        .into_iter()
        .map(|h| LlmTurnMessage::text(h.role, h.content))
        .collect();

    let (resume_prompt, fallback_text, trace_step) = build_resume_plan(approval, tool_output);
    messages.push(LlmTurnMessage::text(MessageRole::System, resume_prompt));

    let (llm_res, streamed) = stream_resume_turn_with_concurrent_drain(
        llm.as_ref(),
        principal,
        conv.space_id,
        conversation_id,
        conv.provider_id,
        conv.model_override.as_deref(),
        messages,
    )
    .await;

    let (content, usage_opt) = match llm_res {
        Ok(turn) => {
            let text = if !turn.content.trim().is_empty() {
                turn.content
            } else if !streamed.trim().is_empty() {
                streamed
            } else {
                fallback_text
            };
            (text, Some(turn.usage))
        }
        Err(err) => {
            tracing::warn!(
                approval_id = %approval.id,
                conversation_id = %conversation_id,
                error = %err,
                "LLM resume after approval failed; persisting deterministic fallback summary"
            );
            (fallback_text, None)
        }
    };

    let metadata = build_resumed_metadata(approval, &trace_step, tool_output, usage_opt.as_ref());
    let persisted = repo
        .insert_message(
            conversation_id,
            principal.org_id,
            conv.space_id,
            MessageRole::Assistant,
            None,
            &conv.agent_name,
            &content,
            None,
            Some(approval.id),
            MessageStatus::Completed,
            metadata,
        )
        .await?;

    let preview = make_preview(&content);
    repo.touch_conversation_preview(
        conversation_id,
        principal.org_id,
        &preview,
        persisted.created_at,
    )
    .await?;

    if let Ok(updated_conv) = repo
        .get_conversation(principal.org_id, conversation_id)
        .await
    {
        events.emit(SystemEvent::ConversationUpdated {
            conversation: updated_conv,
            attention_dot: AttentionDot::Unread,
        });
    }

    Ok(persisted)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use fdbase_proto::{OrgId, Role, SessionId, UserId};

    use super::*;
    use crate::bridge::MockChatBridges;

    #[tokio::test]
    async fn resume_turn_drains_over_64_chunks_concurrently_without_deadlock()
    -> Result<(), Box<dyn std::error::Error>> {
        let principal = Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        };
        let space_id = SpaceId::new();
        let chunks: Vec<String> = (0..128).map(|i| format!("chunk-{i};")).collect();
        let expected = chunks.concat();
        let mock = MockChatBridges::new().with_chunks(chunks);

        let (turn_res, streamed) = tokio::time::timeout(
            Duration::from_secs(3),
            stream_resume_turn_with_concurrent_drain(
                &mock,
                &principal,
                space_id,
                ConversationId::new(),
                None,
                None,
                vec![LlmTurnMessage::text(MessageRole::User, "Resume")],
            ),
        )
        .await?;

        let turn = turn_res?;
        assert_eq!(streamed, expected);
        assert_eq!(turn.content, expected);
        let calls = mock.recorded_turn_calls();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].1.is_empty());
        Ok(())
    }
}
