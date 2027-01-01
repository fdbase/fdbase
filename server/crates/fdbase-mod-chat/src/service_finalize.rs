//! Stream & approval gate finalization helpers for [`super::ChatService`].

use std::sync::Arc;

use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary, MessageView};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::ToolExecutionOutput;
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{AppError, ConversationId, MessageId, MessageStatus, Principal};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::bridge::{ChatApprovalBridge, ChatEventBridge};
use crate::domain::{
    ToolTraceStep, build_cancelled_metadata, build_completed_metadata, build_failed_metadata,
    make_preview, resolve_preview,
};
use crate::p02::{
    CompactionRecord, RichMessageContext, attach_compaction_metadata, attachments_metadata_json,
    workspace_refs_metadata_json,
};
use crate::react::StreamDriveOutcome;

use super::ChatService;

impl ChatService {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finalize_approval_gate<F>(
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
    pub(super) async fn finalize_stream_outcome(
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

    pub(super) async fn fail_assistant_message(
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

    pub(super) async fn emit_conversation_updated(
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

pub(super) fn merge_json_object(target: &mut Value, extra: Option<&Value>) {
    let (Some(target_map), Some(extra_map)) =
        (target.as_object_mut(), extra.and_then(Value::as_object))
    else {
        return;
    };
    for (k, v) in extra_map {
        target_map.insert(k.clone(), v.clone());
    }
}

pub(super) fn build_standard_approval_message(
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
