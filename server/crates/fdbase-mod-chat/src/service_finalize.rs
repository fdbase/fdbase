//! Stream & approval gate finalization helpers for [`super::ChatService`].

use std::sync::Arc;

use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary, MessageView};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::ToolExecutionOutput;
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{AppError, ConversationId, MessageId, MessageStatus, Principal, ProviderId};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatApprovalBridge, ChatCitationContext, ChatEventBridge, ChatLlmBridge, ChatToolBridge,
};
use crate::domain::{
    ToolTraceStep, build_cancelled_metadata, build_completed_metadata, build_failed_metadata,
    build_suspended_metadata, detect_approval_trigger, detect_tool_command,
    format_pending_approval_message, make_preview, normalize_optional_str, resolve_preview,
};
use crate::p02::{CompactionRecord, RichMessageContext, attach_compaction_metadata};
use crate::react::{self, ReactOutcome, ReactParams, StreamDriveOutcome};
use crate::zeroclaw::{self, ChatEngine};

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

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finalize_stream_outcome(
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

    #[allow(clippy::too_many_arguments)] // reason: shared turn execution driver for send, edit-and-resend, and regenerate
    pub(super) async fn drive_turn_for_existing_assistant(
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
        let effective_tools = self
            .resolve_plan_mode_tools(principal, conv, user_content, tools)
            .await;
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
            tools: effective_tools.as_ref(),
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
                self.finalize_stream_outcome_p02(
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

    #[allow(clippy::too_many_arguments)] // reason: finalization consolidates stream metrics, tool traces, and compaction metadata
    async fn finalize_stream_outcome_p02(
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
        if compactions.is_empty() && extra_metadata.is_none() {
            return self
                .finalize_stream_outcome(
                    principal,
                    conversation_id,
                    assistant_msg_id,
                    user_content,
                    citation_dtos,
                    tool_outputs,
                    tool_trace,
                    outcome,
                    events,
                    stream_tx,
                )
                .await;
        }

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
