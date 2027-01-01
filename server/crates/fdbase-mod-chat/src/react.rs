//! Multi-step ReAct execution loop, cancellation-safe LLM stream drivers,
//! `RepeatToolGuard` enforcement, and HITL write-tool approval suspension/resumption orchestration.

use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary};
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation, ToolRiskLevel};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, Principal, ProviderId, SpaceId,
};
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{
    ChatCitationContext, ChatHistoryMessage, ChatLlmBridge, ChatToolBridge, LlmStreamChunk,
    LlmToolCall, LlmTurnMessage, LlmTurnOutput, StreamUsage,
};
use crate::domain::{
    ToolTraceStep, UsageAccumulator, build_citation_system_context, build_tool_system_context,
};
use crate::guard::{GuardDecision, MAX_REACT_STEPS, RepeatToolGuard};
use crate::p02::{
    CompactionRecord, RichMessageContext, build_attachments_system_context,
    build_workspace_refs_system_context,
};
use crate::repo::ChatRepo;
use crate::service::derive_history_token_budget;
use crate::zeroclaw::build_approval_request_for_suspended_tool;

#[path = "react_resume.rs"]
mod react_resume;

pub(crate) use react_resume::resume_after_approval;

/// Outcome of driving an LLM stream alongside a `CancellationToken`.
#[derive(Debug)]
pub(crate) enum StreamDriveOutcome {
    Completed {
        content: String,
        thinking: String,
        thinking_elapsed_ms: u64,
        usage: StreamUsage,
    },
    Cancelled {
        partial_content: String,
        partial_thinking: String,
        thinking_elapsed_ms: u64,
        usage: Option<StreamUsage>,
    },
    Failed {
        partial_content: String,
        partial_thinking: String,
        thinking_elapsed_ms: u64,
        usage: Option<StreamUsage>,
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
        Vec<CompactionRecord>,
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
    pub(crate) rich_context: &'a RichMessageContext,
    pub(crate) compaction_tx: Option<&'a mpsc::Sender<CompactionRecord>>,
    pub(crate) provider_id: Option<ProviderId>,
    pub(crate) model_override: Option<&'a str>,
    pub(crate) reasoning_effort: Option<&'a str>,
    pub(crate) cancel: &'a CancellationToken,
    pub(crate) llm: &'a Arc<dyn ChatLlmBridge>,
    pub(crate) tools: Option<&'a Arc<dyn ChatToolBridge>>,
    pub(crate) stream_tx: &'a mpsc::Sender<ChatStreamEvent>,
}

#[derive(Debug)]
enum PumpOutcome<T> {
    Completed {
        accumulated: String,
        accumulated_thinking: String,
        thinking_elapsed_ms: u64,
        result: T,
    },
    Cancelled {
        partial_content: String,
        partial_thinking: String,
        thinking_elapsed_ms: u64,
    },
    Failed {
        partial_content: String,
        partial_thinking: String,
        thinking_elapsed_ms: u64,
        error: AppError,
    },
}

async fn pump_llm_chunk_stream<T, F>(
    llm_fut: F,
    mut chunk_rx: mpsc::Receiver<LlmStreamChunk>,
    cancel: &CancellationToken,
    stream_tx: &mpsc::Sender<ChatStreamEvent>,
) -> PumpOutcome<T>
where
    F: Future<Output = Result<T, AppError>>,
{
    let mut accumulated = String::new();
    let mut accumulated_thinking = String::new();
    let mut thinking_started_at: Option<Instant> = None;
    let mut thinking_elapsed_ms: u64 = 0;

    if cancel.is_cancelled() {
        return PumpOutcome::Cancelled {
            partial_content: accumulated,
            partial_thinking: accumulated_thinking,
            thinking_elapsed_ms,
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
            maybe_chunk = chunk_rx.recv() => match maybe_chunk {
                Some(LlmStreamChunk::Thinking(delta)) => {
                    if !delta.is_empty() {
                        let started = thinking_started_at.get_or_insert_with(Instant::now);
                        thinking_elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                        accumulated_thinking.push_str(&delta);
                        let _ = stream_tx
                            .send(ChatStreamEvent::ThinkingDelta {
                                delta,
                                elapsed_ms: thinking_elapsed_ms,
                            })
                            .await;
                    }
                }
                Some(LlmStreamChunk::Text(chunk)) => {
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
                while let Ok(item) = chunk_rx.try_recv() {
                    match item {
                        LlmStreamChunk::Thinking(delta) if !delta.is_empty() => {
                            let started = thinking_started_at.get_or_insert_with(Instant::now);
                            thinking_elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                            accumulated_thinking.push_str(&delta);
                            let _ = stream_tx
                                .send(ChatStreamEvent::ThinkingDelta {
                                    delta,
                                    elapsed_ms: thinking_elapsed_ms,
                                })
                                .await;
                        }
                        LlmStreamChunk::Text(chunk) if !chunk.is_empty() => {
                            accumulated.push_str(&chunk);
                            let _ = stream_tx.send(ChatStreamEvent::Delta { text: chunk }).await;
                        }
                        _ => {}
                    }
                }
                break;
            }
        }
    }

    if was_cancelled || cancel.is_cancelled() {
        return PumpOutcome::Cancelled {
            partial_content: accumulated,
            partial_thinking: accumulated_thinking,
            thinking_elapsed_ms,
        };
    }
    match llm_result {
        Some(Ok(result)) => PumpOutcome::Completed {
            accumulated,
            accumulated_thinking,
            thinking_elapsed_ms,
            result,
        },
        Some(Err(error)) => PumpOutcome::Failed {
            partial_content: accumulated,
            partial_thinking: accumulated_thinking,
            thinking_elapsed_ms,
            error,
        },
        None => PumpOutcome::Failed {
            partial_content: accumulated,
            partial_thinking: accumulated_thinking,
            thinking_elapsed_ms,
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
    conversation_id: ConversationId,
    provider_id: Option<ProviderId>,
    model_override: Option<&str>,
    history: Vec<ChatHistoryMessage>,
    cancel: &CancellationToken,
    stream_tx: &mpsc::Sender<ChatStreamEvent>,
) -> StreamDriveOutcome {
    let (delta_tx, mut delta_rx) = mpsc::channel::<String>(64);
    let (chunk_tx, chunk_rx) = mpsc::channel::<LlmStreamChunk>(64);
    let forwarder = tokio::spawn(async move {
        while let Some(text) = delta_rx.recv().await {
            if chunk_tx.send(LlmStreamChunk::Text(text)).await.is_err() {
                break;
            }
        }
    });
    let llm_fut = llm.stream_reply(
        principal,
        space_id,
        conversation_id,
        provider_id,
        model_override,
        history,
        cancel.clone(),
        delta_tx,
    );
    let pumped = pump_llm_chunk_stream(llm_fut, chunk_rx, cancel, stream_tx).await;
    forwarder.abort();
    match pumped {
        PumpOutcome::Completed {
            accumulated,
            accumulated_thinking,
            thinking_elapsed_ms,
            result,
        } => StreamDriveOutcome::Completed {
            content: accumulated,
            thinking: accumulated_thinking,
            thinking_elapsed_ms,
            usage: result,
        },
        PumpOutcome::Cancelled {
            partial_content,
            partial_thinking,
            thinking_elapsed_ms,
        } => StreamDriveOutcome::Cancelled {
            partial_content,
            partial_thinking,
            thinking_elapsed_ms,
            usage: None,
        },
        PumpOutcome::Failed {
            partial_content,
            partial_thinking,
            thinking_elapsed_ms,
            error,
        } => StreamDriveOutcome::Failed {
            partial_content,
            partial_thinking,
            thinking_elapsed_ms,
            usage: None,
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
        .list_tools_for_space(params.principal, params.conv.space_id)
        .await?
        .into_iter()
        .find(|d| d.name == invocation.tool_name)
    else {
        return Err(AppError::NotFound(format!(
            "tool '{}' not found",
            invocation.tool_name
        )));
    };

    if descriptor.risk_level == ToolRiskLevel::WriteRequiresApproval {
        let approval_req = build_approval_request_for_suspended_tool(
            &params,
            &descriptor,
            None,
            &invocation.arguments,
        )
        .await?;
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

    let tool_name_for_err = invocation.tool_name.clone();
    let _ = params
        .stream_tx
        .send(ChatStreamEvent::ToolStarted {
            tool_name: invocation.tool_name.clone(),
            arguments: invocation.arguments.clone(),
        })
        .await;

    let started = Instant::now();
    let args_clone = invocation.arguments.clone();
    let output = match tool_bridge
        .invoke_tool_in_conversation(
            params.principal,
            params.conv.space_id,
            Some(params.conv.id),
            invocation,
        )
        .await
    {
        Ok(out) => out,
        Err(err) => {
            let err_msg = err.to_string();
            let failed_output = ToolExecutionOutput {
                tool_name: tool_name_for_err,
                ok: false,
                summary: err_msg.clone(),
                result_json: json!({ "ok": false, "error": err_msg }),
            };
            let _ = params
                .stream_tx
                .send(ChatStreamEvent::ToolCompleted {
                    output: failed_output,
                })
                .await;
            return Err(err);
        }
    };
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

    let context_window = params
        .llm
        .resolve_context_window(
            params.principal,
            params.conv.space_id,
            params.provider_id,
            params.model_override,
        )
        .await
        .ok()
        .flatten();
    let history_budget = derive_history_token_budget(context_window);
    let (mut history, history_compaction) = params
        .repo
        .load_history_for_llm_with_budget(
            params.principal.org_id,
            params.conv.id,
            Some(params.assistant_msg_id),
            &history_budget,
        )
        .await?;
    let mut compactions = Vec::new();
    if let Some(mut rec) = history_compaction {
        rec.anchor_message_id = Some(params.assistant_msg_id);
        params.llm.notify_compaction(params.conv.id).await;
        if let Some(c_tx) = params.compaction_tx {
            let _ = c_tx.send(rec.clone()).await;
        }
        compactions.push(rec);
    }
    history.insert(
        0,
        ChatHistoryMessage {
            role: MessageRole::System,
            content: build_tool_system_context(&tool_outputs),
        },
    );
    if !params.rich_context.attachments.is_empty() {
        history.insert(
            0,
            ChatHistoryMessage {
                role: MessageRole::System,
                content: build_attachments_system_context(&params.rich_context.attachments),
            },
        );
    }
    if !params.rich_context.workspace_refs.is_empty() {
        history.insert(
            0,
            ChatHistoryMessage {
                role: MessageRole::System,
                content: build_workspace_refs_system_context(&params.rich_context.workspace_refs),
            },
        );
    }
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
        params.conv.id,
        params.provider_id,
        params.model_override,
        history,
        params.cancel,
        params.stream_tx,
    )
    .await;

    Ok(ReactOutcome::Stream(
        outcome,
        tool_outputs,
        tool_trace,
        compactions,
    ))
}

/// Runs the multi-step ReAct loop with `RepeatToolGuard` and HITL write-tool suspension.
pub(crate) async fn run_react_loop(params: ReactParams<'_>) -> Result<ReactOutcome, AppError> {
    let context_window = params
        .llm
        .resolve_context_window(
            params.principal,
            params.conv.space_id,
            params.provider_id,
            params.model_override,
        )
        .await
        .ok()
        .flatten();
    let history_budget = derive_history_token_budget(context_window);
    let (history, history_compaction) = params
        .repo
        .load_history_for_llm_with_budget(
            params.principal.org_id,
            params.conv.id,
            Some(params.assistant_msg_id),
            &history_budget,
        )
        .await?;
    let mut compactions = Vec::new();
    if let Some(mut rec) = history_compaction {
        rec.anchor_message_id = Some(params.assistant_msg_id);
        params.llm.notify_compaction(params.conv.id).await;
        if let Some(c_tx) = params.compaction_tx {
            let _ = c_tx.send(rec.clone()).await;
        }
        compactions.push(rec);
    }

    let mut messages: Vec<LlmTurnMessage> = Vec::with_capacity(history.len() + 4);
    if !params.citations.is_empty() {
        messages.push(LlmTurnMessage::text(
            MessageRole::System,
            build_citation_system_context(params.citations),
        ));
    }
    if !params.rich_context.workspace_refs.is_empty() {
        messages.push(LlmTurnMessage::text(
            MessageRole::System,
            build_workspace_refs_system_context(&params.rich_context.workspace_refs),
        ));
    }
    if !params.rich_context.attachments.is_empty() {
        messages.push(LlmTurnMessage::text(
            MessageRole::System,
            build_attachments_system_context(&params.rich_context.attachments),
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
    let mut final_thinking = String::new();
    let mut total_thinking_elapsed_ms: u64 = 0;

    for step_idx in 0..=MAX_REACT_STEPS {
        if step_idx == MAX_REACT_STEPS {
            active_tools.clear();
        }

        let (chunk_tx, chunk_rx) = mpsc::channel::<LlmStreamChunk>(64);
        let llm_fut = params.llm.stream_turn_with_tools_and_reasoning(
            params.principal,
            params.conv.space_id,
            params.conv.id,
            params.provider_id,
            params.model_override,
            params.reasoning_effort,
            messages.clone(),
            active_tools.clone(),
            params.cancel.clone(),
            chunk_tx,
        );
        let turn: LlmTurnOutput =
            match pump_llm_chunk_stream(llm_fut, chunk_rx, params.cancel, params.stream_tx).await {
                PumpOutcome::Completed {
                    accumulated,
                    accumulated_thinking,
                    thinking_elapsed_ms,
                    mut result,
                } => {
                    if result.content.is_empty() && !accumulated.is_empty() {
                        result.content = accumulated;
                    }
                    let step_thinking = if !accumulated_thinking.is_empty() {
                        accumulated_thinking
                    } else {
                        result.thinking.clone()
                    };
                    if !step_thinking.is_empty() {
                        if !final_thinking.is_empty() {
                            final_thinking.push('\n');
                        }
                        final_thinking.push_str(&step_thinking);
                        total_thinking_elapsed_ms =
                            total_thinking_elapsed_ms.saturating_add(thinking_elapsed_ms);
                    }
                    result
                }
                PumpOutcome::Cancelled {
                    partial_content,
                    partial_thinking,
                    thinking_elapsed_ms,
                } => {
                    if !partial_thinking.is_empty() {
                        if !final_thinking.is_empty() {
                            final_thinking.push('\n');
                        }
                        final_thinking.push_str(&partial_thinking);
                        total_thinking_elapsed_ms =
                            total_thinking_elapsed_ms.saturating_add(thinking_elapsed_ms);
                    }
                    let partial_usage = (step_idx > 0).then(|| usage_acc.into_stream_usage());
                    return Ok(ReactOutcome::Stream(
                        StreamDriveOutcome::Cancelled {
                            partial_content,
                            partial_thinking: final_thinking,
                            thinking_elapsed_ms: total_thinking_elapsed_ms,
                            usage: partial_usage,
                        },
                        tool_outputs,
                        tool_trace,
                        compactions,
                    ));
                }
                PumpOutcome::Failed {
                    partial_content,
                    partial_thinking,
                    thinking_elapsed_ms,
                    error,
                } => {
                    if !partial_thinking.is_empty() {
                        if !final_thinking.is_empty() {
                            final_thinking.push('\n');
                        }
                        final_thinking.push_str(&partial_thinking);
                        total_thinking_elapsed_ms =
                            total_thinking_elapsed_ms.saturating_add(thinking_elapsed_ms);
                    }
                    let partial_usage = (step_idx > 0).then(|| usage_acc.into_stream_usage());
                    return Ok(ReactOutcome::Stream(
                        StreamDriveOutcome::Failed {
                            partial_content,
                            partial_thinking: final_thinking,
                            thinking_elapsed_ms: total_thinking_elapsed_ms,
                            usage: partial_usage,
                            error,
                        },
                        tool_outputs,
                        tool_trace,
                        compactions,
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
                let approval_req = build_approval_request_for_suspended_tool(
                    &params,
                    descriptor,
                    Some(&call.id),
                    &call.arguments,
                )
                .await?;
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
                Some(params.conv.id),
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
            thinking: final_thinking,
            thinking_elapsed_ms: total_thinking_elapsed_ms,
            usage: usage_acc.into_stream_usage(),
        },
        tool_outputs,
        tool_trace,
        compactions,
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
    conversation_id: Option<ConversationId>,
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
        .invoke_tool_in_conversation(principal, space_id, conversation_id, invocation)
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
            let failed_output = ToolExecutionOutput {
                tool_name: call.name.clone(),
                ok: false,
                summary: err_msg.clone(),
                result_json: err_json.clone(),
            };
            let _ = stream_tx
                .send(ChatStreamEvent::ToolCompleted {
                    output: failed_output,
                })
                .await;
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

#[cfg(test)]
mod tests {
    use fdbase_proto::{OrgId, Role, SessionId, UserId};

    use super::*;

    struct AlwaysFailToolBridge;

    impl ChatToolBridge for AlwaysFailToolBridge {
        fn list_tools(&self) -> Vec<ToolDescriptor> {
            Vec::new()
        }

        fn invoke_tool<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
            invocation: ToolInvocation,
        ) -> crate::bridge::BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            Box::pin(async move {
                Err(AppError::Internal(format!(
                    "tool '{}' failed",
                    invocation.tool_name
                )))
            })
        }
    }

    #[tokio::test]
    async fn execute_readonly_tool_call_emits_failed_tool_completed_event_on_error() {
        let principal = Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        };
        let space_id = SpaceId::new();
        let bridge = AlwaysFailToolBridge;
        let call = LlmToolCall {
            id: "call_err_1".to_string(),
            name: "kb_search".to_string(),
            arguments: json!({ "query": "broken" }),
        };
        let mut messages = Vec::new();
        let mut outputs = Vec::new();
        let mut trace = Vec::new();
        let (tx, mut rx) = mpsc::channel(8);

        execute_readonly_tool_call(
            &principal,
            space_id,
            None,
            &bridge,
            &call,
            &mut messages,
            &mut outputs,
            &mut trace,
            &tx,
        )
        .await;
        drop(tx);

        let mut events = Vec::new();
        while let Some(ev) = rx.recv().await {
            events.push(ev);
        }
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            ChatStreamEvent::ToolStarted { tool_name, .. } if tool_name == "kb_search"
        ));
        assert!(matches!(
            &events[1],
            ChatStreamEvent::ToolCompleted { output }
                if output.tool_name == "kb_search" && !output.ok
        ));
        assert_eq!(trace.len(), 1);
        assert_eq!(trace[0].status, "failed");
    }

    #[tokio::test]
    async fn pump_llm_chunk_stream_emits_thinking_delta_with_elapsed_ms_before_text() {
        let (chunk_tx, chunk_rx) = mpsc::channel::<LlmStreamChunk>(8);
        let (stream_tx, mut stream_rx) = mpsc::channel::<ChatStreamEvent>(16);
        let cancel = CancellationToken::new();

        let llm_fut = async move {
            let _ = chunk_tx
                .send(LlmStreamChunk::Thinking("Step 1: ".to_string()))
                .await;
            let _ = chunk_tx
                .send(LlmStreamChunk::Thinking("verify invariants".to_string()))
                .await;
            let _ = chunk_tx
                .send(LlmStreamChunk::Text("Ready.".to_string()))
                .await;
            Ok::<_, AppError>(StreamUsage {
                prompt_tokens: 12,
                completion_tokens: 6,
                latency_ms: 15,
                model: "claude-sonnet-4-5".to_string(),
                context_window: Some(200_000),
            })
        };

        let outcome = pump_llm_chunk_stream(llm_fut, chunk_rx, &cancel, &stream_tx).await;
        drop(stream_tx);

        let mut events = Vec::new();
        while let Some(ev) = stream_rx.recv().await {
            events.push(ev);
        }

        assert_eq!(events.len(), 3);
        assert!(matches!(
            &events[0],
            ChatStreamEvent::ThinkingDelta { delta, .. } if delta == "Step 1: "
        ));
        assert!(matches!(
            &events[1],
            ChatStreamEvent::ThinkingDelta { delta, .. } if delta == "verify invariants"
        ));
        assert!(matches!(
            &events[2],
            ChatStreamEvent::Delta { text } if text == "Ready."
        ));
        match outcome {
            PumpOutcome::Completed {
                accumulated,
                accumulated_thinking,
                result,
                ..
            } => {
                assert_eq!(accumulated, "Ready.");
                assert_eq!(accumulated_thinking, "Step 1: verify invariants");
                assert_eq!(result.context_window, Some(200_000));
            }
            other => panic!("expected Completed outcome, got {other:?}"),
        }
    }
}
