//! Internal streaming step driver and single-tool execution helper for [`super::engine::FdbZeroClawEngine`].

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::upstream::tool_call_parser::{
    StreamTerminalMarkerStripper, StreamTextGuard, StreamThinkTagStripper,
};

use super::error::{AgentError, AgentResult};
use super::traits::{AgentEventSink, AgentModelProvider, AgentToolRegistry};
use super::types::{
    AgentEvent, AgentToolCall, AgentToolExecutionRecord, AgentToolRiskLevel, ModelStreamChunk,
    ModelTurnRequest, ModelTurnResponse,
};

/// Drives one streaming inference step through ZeroClaw's `<think>` splitter,
/// terminal-marker stripper, and protocol-fragment guard while honoring
/// `cancel` and optional `step_timeout`.
pub(crate) async fn drive_model_step(
    model: &Arc<dyn AgentModelProvider>,
    request: ModelTurnRequest,
    step_timeout: Option<Duration>,
    events: &Arc<dyn AgentEventSink>,
    cancel: &CancellationToken,
) -> AgentResult<ModelTurnResponse> {
    let (chunk_tx, mut chunk_rx) = mpsc::channel::<ModelStreamChunk>(64);
    let events_fwd = Arc::clone(events);
    let cancel_fwd = cancel.clone();

    let stream_pump = tokio::spawn(async move {
        let mut think_stripper = StreamThinkTagStripper::new();
        let mut eom_stripper = StreamTerminalMarkerStripper::new();
        let mut text_guard = StreamTextGuard::new();

        loop {
            tokio::select! {
                biased;
                () = cancel_fwd.cancelled() => break,
                maybe_chunk = chunk_rx.recv() => match maybe_chunk {
                    Some(ModelStreamChunk::ThinkingDelta(t)) => {
                        if !t.is_empty() {
                            events_fwd.emit(AgentEvent::ThinkingDelta { text: t }).await;
                        }
                    }
                    Some(ModelStreamChunk::TextDelta(raw)) => {
                        let split = think_stripper.push(&raw);
                        if !split.thinking.is_empty() {
                            events_fwd
                                .emit(AgentEvent::ThinkingDelta { text: split.thinking })
                                .await;
                        }
                        if !split.visible.is_empty() {
                            let no_eom = eom_stripper.push(&split.visible);
                            let safe = text_guard.push(&no_eom);
                            if !safe.is_empty() {
                                events_fwd.emit(AgentEvent::TextDelta { text: safe }).await;
                            }
                        }
                    }
                    None => {
                        let tail_think = think_stripper.finish();
                        if !tail_think.thinking.is_empty() {
                            events_fwd
                                .emit(AgentEvent::ThinkingDelta {
                                    text: tail_think.thinking,
                                })
                                .await;
                        }
                        let tail_visible = eom_stripper.push(&tail_think.visible);
                        let mut combined_tail = text_guard.push(&tail_visible);
                        let eom_tail = eom_stripper.finish();
                        combined_tail.push_str(&text_guard.push(&eom_tail));
                        combined_tail.push_str(&text_guard.finish());
                        if !combined_tail.is_empty() {
                            events_fwd
                                .emit(AgentEvent::TextDelta {
                                    text: combined_tail,
                                })
                                .await;
                        }
                        break;
                    }
                }
            }
        }
    });

    let model_fut = model.stream_turn(request, chunk_tx, cancel.clone());
    let result = match step_timeout {
        Some(dur) => {
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err(AgentError::Cancelled),
                res = tokio::time::timeout(dur, model_fut) => match res {
                    Ok(inner) => inner,
                    Err(_) => Err(AgentError::StepTimeout {
                        timeout_ms: dur.as_millis() as u64,
                    }),
                }
            }
        }
        None => {
            tokio::select! {
                biased;
                () = cancel.cancelled() => Err(AgentError::Cancelled),
                res = model_fut => res,
            }
        }
    };

    let _ = stream_pump.await;
    result
}

/// Executes one authorized tool call and emits `ToolStarted` / `ToolCompleted`.
pub(crate) async fn execute_one_tool(
    tools: &Arc<dyn AgentToolRegistry>,
    events: &Arc<dyn AgentEventSink>,
    call: AgentToolCall,
    risk_level: AgentToolRiskLevel,
    approved: bool,
    cancel: CancellationToken,
) -> AgentToolExecutionRecord {
    events
        .emit(AgentEvent::ToolStarted {
            call_id: call.id.clone(),
            tool_name: call.name.clone(),
            arguments: call.arguments.clone(),
            risk_level,
        })
        .await;

    let started = Instant::now();
    let result = tools.execute(call.clone(), cancel).await;
    let duration_ms = started.elapsed().as_millis() as u64;

    let record = match result {
        Ok(res) => AgentToolExecutionRecord {
            call_id: call.id,
            tool_name: call.name,
            arguments: call.arguments,
            output: res.output,
            success: res.success,
            duration_ms,
            metadata: res.metadata,
            approved,
        },
        Err(err) => AgentToolExecutionRecord {
            call_id: call.id,
            tool_name: call.name,
            arguments: call.arguments,
            output: format!("Tool execution error: {err}"),
            success: false,
            duration_ms,
            metadata: None,
            approved,
        },
    };

    events
        .emit(AgentEvent::ToolCompleted {
            record: record.clone(),
        })
        .await;
    record
}

/// Ensures every tool call has a non-empty correlation ID.
pub(crate) fn normalize_call_ids(calls: Vec<AgentToolCall>) -> Vec<AgentToolCall> {
    calls
        .into_iter()
        .map(|mut c| {
            if c.id.trim().is_empty() {
                c.id = format!("zc_call_{}", Uuid::new_v4().simple());
            }
            c
        })
        .collect()
}

/// Combines native provider thinking and inline `<think>` blocks cleanly.
pub(crate) fn merge_thinking(native: Option<String>, inline: Option<String>) -> Option<String> {
    match (
        native.filter(|s| !s.trim().is_empty()),
        inline.filter(|s| !s.trim().is_empty()),
    ) {
        (Some(a), Some(b)) => Some(format!("{a}\n\n{b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}
