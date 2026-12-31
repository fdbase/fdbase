//! Multi-step ReAct execution loop, cancellation-safe LLM stream drivers,
//! `RepeatToolGuard` enforcement, and HITL write-tool approval suspension/resumption orchestration.

use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary, MessageView};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation, ToolRiskLevel};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, Principal, ProviderId, SpaceId,
};
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatCitationContext, ChatEventBridge, ChatHistoryMessage, ChatLlmBridge, ChatToolBridge,
    LlmToolCall, LlmTurnMessage, LlmTurnOutput, StreamUsage,
};
use crate::domain::{
    ToolTraceStep, UsageAccumulator, build_citation_system_context, build_resume_plan,
    build_resumed_metadata, build_tool_system_context, build_write_tool_approval_request,
    make_preview,
};
use crate::guard::{GuardDecision, MAX_REACT_STEPS, RepeatToolGuard};
use crate::repo::ChatRepo;

/// Outcome of driving an LLM stream alongside a `CancellationToken`.
#[derive(Debug)]
pub(crate) enum StreamDriveOutcome {
    Completed {
        content: String,
        usage: StreamUsage,
    },
    Cancelled {
        partial_content: String,
    },
    Failed {
        partial_content: String,
        error: AppError,
    },
}

/// Payload for a write-tool HITL approval suspension returned from [`run_react_loop`] or
/// [`run_explicit_tool_command`].
pub(crate) struct ApprovalSuspension {
    pub(crate) approval_req: CreateApprovalRequest,
    pub(crate) descriptor: ToolDescriptor,
    pub(crate) call: Option<LlmToolCall>,
    pub(crate) tool_outputs: Vec<ToolExecutionOutput>,
    pub(crate) tool_trace: Vec<ToolTraceStep>,
}

/// Terminal outcome of [`run_react_loop`] / [`run_explicit_tool_command`], handed back to
/// `ChatService` for persistence and SSE emission.
pub(crate) enum ReactOutcome {
    Stream(
        StreamDriveOutcome,
        Vec<ToolExecutionOutput>,
        Vec<ToolTraceStep>,
    ),
    SuspendForApproval(Box<ApprovalSuspension>),
}

/// Parameters for executing a multi-step ReAct loop.
pub(crate) struct ReactParams<'a> {
    pub(crate) repo: &'a ChatRepo,
    pub(crate) principal: &'a Principal,
    pub(crate) conv: &'a ConversationSummary,
    pub(crate) assistant_msg_id: MessageId,
    pub(crate) citations: &'a [ChatCitationContext],
    pub(crate) provider_id: Option<ProviderId>,
    pub(crate) model_override: Option<&'a str>,
    pub(crate) cancel: &'a CancellationToken,
    pub(crate) llm: &'a Arc<dyn ChatLlmBridge>,
    pub(crate) tools: Option<&'a Arc<dyn ChatToolBridge>>,
    pub(crate) stream_tx: &'a mpsc::Sender<ChatStreamEvent>,
}

#[derive(Debug)]
enum PumpOutcome<T> {
    Completed {
        accumulated: String,
        result: T,
    },
    Cancelled {
        partial_content: String,
    },
    Failed {
        partial_content: String,
        error: AppError,
    },
}

async fn pump_llm_stream<T, F>(
    llm_fut: F,
    mut delta_rx: mpsc::Receiver<String>,
    cancel: &CancellationToken,
    stream_tx: &mpsc::Sender<ChatStreamEvent>,
) -> PumpOutcome<T>
where
    F: Future<Output = Result<T, AppError>>,
{
    let mut accumulated = String::new();
    if cancel.is_cancelled() {
        return PumpOutcome::Cancelled {
            partial_content: accumulated,
        };
    }

    tokio::pin!(llm_fut);
    let mut llm_result: Option<Result<T, AppError>> = None;
    let mut was_cancelled = false;

    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                was_cancelled = true;
                break;
            }
            maybe_chunk = delta_rx.recv() => match maybe_chunk {
                Some(chunk) => {
                    if !chunk.is_empty() {
                        accumulated.push_str(&chunk);
                        let _ = stream_tx.send(ChatStreamEvent::Delta { text: chunk }).await;
                    }
                }
                None => {
                    if llm_result.is_none() {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => { was_cancelled = true; }
                            res = &mut llm_fut => { llm_result = Some(res); }
                        }
                    }
                    break;
                }
            },
            res = &mut llm_fut, if llm_result.is_none() => {
                llm_result = Some(res);
                while let Ok(chunk) = delta_rx.try_recv() {
                    if !chunk.is_empty() {
                        accumulated.push_str(&chunk);
                        let _ = stream_tx.send(ChatStreamEvent::Delta { text: chunk }).await;
                    }
                }
                break;
            }
        }
    }

    if was_cancelled || cancel.is_cancelled() {
        return PumpOutcome::Cancelled {
            partial_content: accumulated,
        };
    }
    match llm_result {
        Some(Ok(result)) => PumpOutcome::Completed {
            accumulated,
            result,
        },
        Some(Err(error)) => PumpOutcome::Failed {
            partial_content: accumulated,
            error,
        },
        None => PumpOutcome::Failed {
            partial_content: accumulated,
            error: AppError::Internal("LLM stream terminated without returning a result".into()),
        },
    }
}

/// Drives an upstream `ChatLlmBridge::stream_reply` call while forwarding chunks as
/// `ChatStreamEvent::Delta` and honoring `cancel.cancelled()` immediately.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_llm_stream(
    llm: &dyn ChatLlmBridge,
    principal: &Principal,
    space_id: SpaceId,
    provider_id: Option<ProviderId>,
    model_override: Option<&str>,
    history: Vec<ChatHistoryMessage>,
    cancel: &CancellationToken,
    stream_tx: &mpsc::Sender<ChatStreamEvent>,
) -> StreamDriveOutcome {
    let (delta_tx, delta_rx) = mpsc::channel::<String>(64);
    let llm_fut = llm.stream_reply(
        principal,
        space_id,
        provider_id,
        model_override,
        history,
        cancel.clone(),
        delta_tx,
    );
    match pump_llm_stream(llm_fut, delta_rx, cancel, stream_tx).await {
        PumpOutcome::Completed {
            accumulated,
            result,
        } => StreamDriveOutcome::Completed {
            content: accumulated,
            usage: result,
        },
        PumpOutcome::Cancelled { partial_content } => {
            StreamDriveOutcome::Cancelled { partial_content }
        }
        PumpOutcome::Failed {
            partial_content,
            error,
        } => StreamDriveOutcome::Failed {
            partial_content,
            error,
        },
    }
}

/// Executes an explicit `/tool <tool_name> [json_args]` command and finishes with a single
/// LLM synthesis turn.
pub(crate) async fn run_explicit_tool_command(
    params: ReactParams<'_>,
    invocation: ToolInvocation,
) -> Result<ReactOutcome, AppError> {
    let Some(tool_bridge) = params.tools else {
        return Err(AppError::BadRequest("agent tools are not enabled".into()));
    };
    let Some(descriptor) = tool_bridge
        .list_tools()
        .into_iter()
        .find(|d| d.name == invocation.tool_name)
    else {
        return Err(AppError::NotFound(format!(
            "tool '{}' not found",
            invocation.tool_name
        )));
    };

    if descriptor.risk_level == ToolRiskLevel::WriteRequiresApproval {
        let approval_req = build_write_tool_approval_request(
            params.conv,
            params.assistant_msg_id,
            &descriptor,
            None,
            &invocation.arguments,
        );
        return Ok(ReactOutcome::SuspendForApproval(Box::new(
            ApprovalSuspension {
                approval_req,
                descriptor,
                call: None,
                tool_outputs: Vec::new(),
                tool_trace: Vec::new(),
            },
        )));
    }

    let _ = params
        .stream_tx
        .send(ChatStreamEvent::ToolStarted {
            tool_name: invocation.tool_name.clone(),
            arguments: invocation.arguments.clone(),
        })
        .await;

    let started = Instant::now();
    let args_clone = invocation.arguments.clone();
    let output = tool_bridge
        .invoke_tool(params.principal, params.conv.space_id, invocation)
        .await?;
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(0);
    let _ = params
        .stream_tx
        .send(ChatStreamEvent::ToolCompleted {
            output: output.clone(),
        })
        .await;

    let tool_trace = vec![ToolTraceStep::from_output(
        None,
        args_clone,
        &output,
        duration_ms,
    )];
    let tool_outputs = vec![output];

    let mut history = params
        .repo
        .load_history_for_llm(
            params.principal.org_id,
            params.conv.id,
            Some(params.assistant_msg_id),
        )
        .await?;
    history.insert(
        0,
        ChatHistoryMessage {
            role: MessageRole::System,
            content: build_tool_system_context(&tool_outputs),
        },
    );
    if !params.citations.is_empty() {
        history.insert(
            0,
            ChatHistoryMessage {
                role: MessageRole::System,
                content: build_citation_system_context(params.citations),
            },
        );
    }

    let outcome = drive_llm_stream(
        params.llm.as_ref(),
        params.principal,
        params.conv.space_id,
        params.provider_id,
        params.model_override,
        history,
        params.cancel,
        params.stream_tx,
    )
    .await;

    Ok(ReactOutcome::Stream(outcome, tool_outputs, tool_trace))
}

/// Runs the multi-step ReAct loop with `RepeatToolGuard` and HITL write-tool suspension.
pub(crate) async fn run_react_loop(params: ReactParams<'_>) -> Result<ReactOutcome, AppError> {
    let history = params
        .repo
        .load_history_for_llm(
            params.principal.org_id,
            params.conv.id,
            Some(params.assistant_msg_id),
        )
        .await?;

    let mut messages: Vec<LlmTurnMessage> = Vec::with_capacity(history.len() + 2);
    if !params.citations.is_empty() {
        messages.push(LlmTurnMessage::text(
            MessageRole::System,
            build_citation_system_context(params.citations),
        ));
    }
    messages.extend(
        history
            .into_iter()
            .map(|h| LlmTurnMessage::text(h.role, h.content)),
    );

    let available_descriptors: Vec<ToolDescriptor> = match params.tools {
        Some(tb) => {
            tb.list_tools_for_space(params.principal, params.conv.space_id)
                .await?
        }
        None => Vec::new(),
    };
    let mut active_tools = available_descriptors.clone();
    let mut repeat_guard = RepeatToolGuard::new();
    let mut usage_acc = UsageAccumulator::default();
    let mut tool_outputs: Vec<ToolExecutionOutput> = Vec::new();
    let mut tool_trace: Vec<ToolTraceStep> = Vec::new();
    let mut final_content = String::new();

    for step_idx in 0..=MAX_REACT_STEPS {
        if step_idx == MAX_REACT_STEPS {
            active_tools.clear();
        }

        let (delta_tx, delta_rx) = mpsc::channel::<String>(64);
        let llm_fut = params.llm.stream_turn_with_tools(
            params.principal,
            params.conv.space_id,
            params.provider_id,
            params.model_override,
            messages.clone(),
            active_tools.clone(),
            params.cancel.clone(),
            delta_tx,
        );
        let turn: LlmTurnOutput =
            match pump_llm_stream(llm_fut, delta_rx, params.cancel, params.stream_tx).await {
                PumpOutcome::Completed {
                    accumulated,
                    mut result,
                } => {
                    if result.content.is_empty() && !accumulated.is_empty() {
                        result.content = accumulated;
                    }
                    result
                }
                PumpOutcome::Cancelled { partial_content } => {
                    return Ok(ReactOutcome::Stream(
                        StreamDriveOutcome::Cancelled { partial_content },
                        tool_outputs,
                        tool_trace,
                    ));
                }
                PumpOutcome::Failed {
                    partial_content,
                    error,
                } => {
                    return Ok(ReactOutcome::Stream(
                        StreamDriveOutcome::Failed {
                            partial_content,
                            error,
                        },
                        tool_outputs,
                        tool_trace,
                    ));
                }
            };

        usage_acc.record(&turn.usage);

        let Some(tool_bridge) = params.tools.filter(|_| !turn.tool_calls.is_empty()) else {
            final_content = turn.content;
            break;
        };

        messages.push(LlmTurnMessage::assistant_tool_calls(
            turn.content.clone(),
            turn.tool_calls.clone(),
        ));

        let mut guard_tripped_reason: Option<String> = None;

        for call in &turn.tool_calls {
            if let Some(ref reason) = guard_tripped_reason {
                push_guard_trip_result(&mut messages, call, reason);
                continue;
            }

            if let GuardDecision::Trip { reason } =
                repeat_guard.check_and_record(&call.name, &call.arguments)
            {
                tool_trace.push(ToolTraceStep::failed(
                    Some(call.id.clone()),
                    &call.name,
                    call.arguments.clone(),
                    &reason,
                    0,
                    json!({ "error": "repeat_tool_guard_tripped", "message": reason }),
                ));
                push_guard_trip_result(&mut messages, call, &reason);
                active_tools.clear();
                guard_tripped_reason = Some(reason);
                continue;
            }

            let Some(descriptor) = available_descriptors.iter().find(|d| d.name == call.name)
            else {
                let msg = format!("tool '{}' not found or disabled in this space", call.name);
                let err_json = json!({ "ok": false, "error": msg });
                tool_trace.push(ToolTraceStep::failed(
                    Some(call.id.clone()),
                    &call.name,
                    call.arguments.clone(),
                    &msg,
                    0,
                    err_json.clone(),
                ));
                messages.push(LlmTurnMessage::tool_result(
                    &call.id,
                    &call.name,
                    err_json.to_string(),
                ));
                continue;
            };

            if descriptor.risk_level == ToolRiskLevel::WriteRequiresApproval {
                let approval_req = build_write_tool_approval_request(
                    params.conv,
                    params.assistant_msg_id,
                    descriptor,
                    Some(&call.id),
                    &call.arguments,
                );
                return Ok(ReactOutcome::SuspendForApproval(Box::new(
                    ApprovalSuspension {
                        approval_req,
                        descriptor: descriptor.clone(),
                        call: Some(call.clone()),
                        tool_outputs,
                        tool_trace,
                    },
                )));
            }

            execute_readonly_tool_call(
                params.principal,
                params.conv.space_id,
                tool_bridge.as_ref(),
                call,
                &mut messages,
                &mut tool_outputs,
                &mut tool_trace,
                params.stream_tx,
            )
            .await;
        }

        if let Some(reason) = guard_tripped_reason {
            messages.push(LlmTurnMessage::text(
                MessageRole::System,
                format!("[Repeat Tool Guard] {reason}"),
            ));
            active_tools.clear();
        }
    }

    Ok(ReactOutcome::Stream(
        StreamDriveOutcome::Completed {
            content: final_content,
            usage: usage_acc.into_stream_usage(),
        },
        tool_outputs,
        tool_trace,
    ))
}

fn push_guard_trip_result(messages: &mut Vec<LlmTurnMessage>, call: &LlmToolCall, reason: &str) {
    messages.push(LlmTurnMessage::tool_result(
        &call.id,
        &call.name,
        json!({ "ok": false, "error": "repeat_tool_guard_tripped", "message": reason }).to_string(),
    ));
}

#[allow(clippy::too_many_arguments)]
async fn execute_readonly_tool_call(
    principal: &Principal,
    space_id: SpaceId,
    tool_bridge: &dyn ChatToolBridge,
    call: &LlmToolCall,
    messages: &mut Vec<LlmTurnMessage>,
    tool_outputs: &mut Vec<ToolExecutionOutput>,
    tool_trace: &mut Vec<ToolTraceStep>,
    stream_tx: &mpsc::Sender<ChatStreamEvent>,
) {
    let _ = stream_tx
        .send(ChatStreamEvent::ToolStarted {
            tool_name: call.name.clone(),
            arguments: call.arguments.clone(),
        })
        .await;

    let started = Instant::now();
    let invocation = ToolInvocation {
        tool_name: call.name.clone(),
        arguments: call.arguments.clone(),
    };
    match tool_bridge
        .invoke_tool(principal, space_id, invocation)
        .await
    {
        Ok(output) => {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let _ = stream_tx
                .send(ChatStreamEvent::ToolCompleted {
                    output: output.clone(),
                })
                .await;
            tool_trace.push(ToolTraceStep::from_output(
                Some(call.id.clone()),
                call.arguments.clone(),
                &output,
                duration_ms,
            ));
            let tool_payload = serde_json::to_string(&json!({
                "ok": output.ok,
                "summary": output.summary,
                "result": output.result_json,
            }))
            .unwrap_or_else(|_| "{}".to_string());
            messages.push(LlmTurnMessage::tool_result(
                &call.id,
                &call.name,
                tool_payload,
            ));
            tool_outputs.push(output);
        }
        Err(err) => {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let err_msg = err.to_string();
            let err_json = json!({ "ok": false, "error": err_msg });
            tool_trace.push(ToolTraceStep::failed(
                Some(call.id.clone()),
                &call.name,
                call.arguments.clone(),
                &err_msg,
                duration_ms,
                err_json.clone(),
            ));
            messages.push(LlmTurnMessage::tool_result(
                &call.id,
                &call.name,
                err_json.to_string(),
            ));
        }
    }
}

/// Resumes a suspended HITL conversation turn after an approval decision (`Approved` or `Rejected`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resume_after_approval(
    repo: &ChatRepo,
    principal: &Principal,
    conversation_id: ConversationId,
    approval: &ApprovalSummary,
    tool_output: Option<&ToolExecutionOutput>,
    llm: Arc<dyn ChatLlmBridge>,
    tools: Option<Arc<dyn ChatToolBridge>>,
    events: Arc<dyn ChatEventBridge>,
) -> Result<MessageView, AppError> {
    let conv = repo
        .get_conversation(principal.org_id, conversation_id)
        .await?;
    let history = repo
        .load_history_for_llm(principal.org_id, conversation_id, None)
        .await?;

    let mut messages: Vec<LlmTurnMessage> = history
        .into_iter()
        .map(|h| LlmTurnMessage::text(h.role, h.content))
        .collect();

    let (resume_prompt, fallback_text, trace_step) = build_resume_plan(approval, tool_output);
    messages.push(LlmTurnMessage::text(MessageRole::System, resume_prompt));

    let readonly_tools: Vec<ToolDescriptor> = match tools.as_ref() {
        Some(tb) => tb
            .list_tools_for_space(principal, conv.space_id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|d| d.risk_level == ToolRiskLevel::ReadOnly)
            .collect(),
        None => Vec::new(),
    };

    let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
    let llm_res = llm
        .stream_turn_with_tools(
            principal,
            conv.space_id,
            conv.provider_id,
            conv.model_override.as_deref(),
            messages,
            readonly_tools,
            CancellationToken::new(),
            delta_tx,
        )
        .await;

    let mut streamed = String::new();
    while let Ok(chunk) = delta_rx.try_recv() {
        streamed.push_str(&chunk);
    }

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
