//! ZeroClaw [`AgentEventSink`] adapter for `core.bots` streaming deltas and tool step traces.

use std::sync::{Arc, Mutex};

use fdbase_agent_zeroclaw::{AgentBoxFuture, AgentEvent, AgentEventSink};
use fdbase_core::CoreServices;
use fdbase_core::events::EventBus;
use fdbase_mod_bots::BotReplyContext;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::sync::LockExt;
use serde_json::Value;
use uuid::Uuid;

use crate::bot_tools::{BotToolTraceEntry, running_summary_for_tool};

const BOT_DELTA_FLUSH_CHARS: usize = 24;

#[derive(Default)]
struct ThinkingStreamState {
    buffer: String,
    emitted: bool,
    closed: bool,
}

fn publish_thinking_event(
    events: &EventBus,
    ctx: &BotReplyContext,
    message_id: Uuid,
    delta: String,
    done: bool,
) {
    events.publish(SystemEvent::BotThinkingDelta {
        org_id: ctx.org_id,
        space_id: ctx.space_id,
        room_id: ctx.thread_id,
        bot_id: ctx.bot.id,
        message_id,
        delta,
        done,
        thread_id: Some(ctx.thread_id),
        bot_slug: Some(ctx.bot.slug.clone()),
    });
}

fn flush_thinking_buffer(
    events: &EventBus,
    ctx: &BotReplyContext,
    message_id: Uuid,
    thinking_state: &Mutex<ThinkingStreamState>,
    close: bool,
) {
    let (buffered, should_close) = {
        let mut guard = thinking_state.locked();
        if !guard.emitted || guard.closed {
            return;
        }
        let buf = std::mem::take(&mut guard.buffer);
        let closing = close && !guard.closed;
        if closing {
            guard.closed = true;
        }
        (buf, closing)
    };
    if !buffered.is_empty() {
        publish_thinking_event(events, ctx, message_id, buffered, false);
    }
    if should_close {
        publish_thinking_event(events, ctx, message_id, String::new(), true);
    }
}

/// Bridges ZeroClaw [`AgentEvent`]s onto real-time `SystemEvent::BotThinkingDelta`,
/// `SystemEvent::BotReplyDelta`, and `SystemEvent::BotToolStep` events and records structured
/// [`BotToolTraceEntry`] items.
pub(crate) struct BotStreamEventSink {
    events: EventBus,
    ctx: BotReplyContext,
    message_id: Uuid,
    delta_buffer: Arc<Mutex<String>>,
    thinking_state: Arc<Mutex<ThinkingStreamState>>,
    traces: Arc<Mutex<Vec<BotToolTraceEntry>>>,
}

impl BotStreamEventSink {
    pub(crate) fn new(core: Arc<CoreServices>, ctx: BotReplyContext) -> Self {
        Self::with_events(core.events.clone(), ctx)
    }

    pub(crate) fn with_events(events: EventBus, ctx: BotReplyContext) -> Self {
        Self {
            events,
            ctx,
            message_id: Uuid::new_v4(),
            delta_buffer: Arc::new(Mutex::new(String::new())),
            thinking_state: Arc::new(Mutex::new(ThinkingStreamState::default())),
            traces: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(crate) fn flush_delta_buffer(&self) {
        let out = {
            let mut guard = self.delta_buffer.locked();
            if guard.is_empty() {
                return;
            }
            std::mem::take(&mut *guard)
        };
        self.events.publish(SystemEvent::BotReplyDelta {
            org_id: self.ctx.org_id,
            space_id: self.ctx.space_id,
            thread_id: self.ctx.thread_id,
            bot_id: self.ctx.bot.id,
            bot_slug: self.ctx.bot.slug.clone(),
            bot_name: self.ctx.bot.name.clone(),
            delta: out,
            done: false,
        });
    }

    pub(crate) fn emit_done(&self) {
        flush_thinking_buffer(
            &self.events,
            &self.ctx,
            self.message_id,
            &self.thinking_state,
            true,
        );
        self.flush_delta_buffer();
        self.events.publish(SystemEvent::BotReplyDelta {
            org_id: self.ctx.org_id,
            space_id: self.ctx.space_id,
            thread_id: self.ctx.thread_id,
            bot_id: self.ctx.bot.id,
            bot_slug: self.ctx.bot.slug.clone(),
            bot_name: self.ctx.bot.name.clone(),
            delta: String::new(),
            done: true,
        });
    }

    pub(crate) fn take_traces(&self) -> Vec<BotToolTraceEntry> {
        std::mem::take(&mut *self.traces.locked())
    }
}

impl AgentEventSink for BotStreamEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        let events = self.events.clone();
        let ctx = self.ctx.clone();
        let message_id = self.message_id;
        let delta_buffer = Arc::clone(&self.delta_buffer);
        let thinking_state = Arc::clone(&self.thinking_state);
        let traces = Arc::clone(&self.traces);

        Box::pin(async move {
            match event {
                AgentEvent::ThinkingDelta { text } => {
                    if text.is_empty() {
                        return;
                    }
                    let flush_chunk = {
                        let mut guard = thinking_state.locked();
                        guard.emitted = true;
                        guard.closed = false;
                        guard.buffer.push_str(&text);
                        if guard.buffer.chars().count() >= BOT_DELTA_FLUSH_CHARS {
                            Some(std::mem::take(&mut guard.buffer))
                        } else {
                            None
                        }
                    };
                    if let Some(delta) = flush_chunk {
                        publish_thinking_event(&events, &ctx, message_id, delta, false);
                    }
                }
                AgentEvent::TextDelta { text } => {
                    if text.is_empty() {
                        return;
                    }
                    flush_thinking_buffer(&events, &ctx, message_id, &thinking_state, true);
                    let flush_chunk = {
                        let mut guard = delta_buffer.locked();
                        guard.push_str(&text);
                        if guard.chars().count() >= BOT_DELTA_FLUSH_CHARS {
                            Some(std::mem::take(&mut *guard))
                        } else {
                            None
                        }
                    };
                    if let Some(delta) = flush_chunk {
                        events.publish(SystemEvent::BotReplyDelta {
                            org_id: ctx.org_id,
                            space_id: ctx.space_id,
                            thread_id: ctx.thread_id,
                            bot_id: ctx.bot.id,
                            bot_slug: ctx.bot.slug,
                            bot_name: ctx.bot.name,
                            delta,
                            done: false,
                        });
                    }
                }
                AgentEvent::ToolStarted {
                    tool_name,
                    arguments,
                    ..
                } => {
                    flush_thinking_buffer(&events, &ctx, message_id, &thinking_state, false);
                    let summary = running_summary_for_tool(&tool_name, &arguments);
                    events.publish(SystemEvent::BotToolStep {
                        org_id: ctx.org_id,
                        space_id: ctx.space_id,
                        thread_id: ctx.thread_id,
                        bot_id: ctx.bot.id,
                        bot_slug: ctx.bot.slug,
                        tool_name,
                        summary,
                        status: "running".to_string(),
                        approval_id: None,
                    });
                }
                AgentEvent::ToolCompleted { record } => {
                    let (status, summary, approval_id) = extract_bot_trace_fields(
                        &record.tool_name,
                        record.success,
                        &record.output,
                        record.metadata.as_ref(),
                    );
                    events.publish(SystemEvent::BotToolStep {
                        org_id: ctx.org_id,
                        space_id: ctx.space_id,
                        thread_id: ctx.thread_id,
                        bot_id: ctx.bot.id,
                        bot_slug: ctx.bot.slug,
                        tool_name: record.tool_name.clone(),
                        summary: summary.clone(),
                        status: status.clone(),
                        approval_id,
                    });
                    traces.locked().push(BotToolTraceEntry {
                        tool: record.tool_name,
                        summary,
                        status,
                        approval_id,
                    });
                }
                AgentEvent::CompactionNotice {
                    dropped_messages,
                    dropped_turns,
                    tokens_before,
                    tokens_after,
                    summarized,
                } => {
                    tracing::info!(
                        space_id = %ctx.space_id,
                        bot_slug = %ctx.bot.slug,
                        dropped_messages,
                        dropped_turns,
                        tokens_before,
                        tokens_after,
                        summarized,
                        "zeroclaw bot compaction triggered"
                    );
                }
                AgentEvent::ApprovalRequired { .. }
                | AgentEvent::LoopGuardNotice { .. }
                | AgentEvent::SopStepChanged { .. }
                | AgentEvent::Usage { .. }
                | AgentEvent::Finished { .. } => {}
            }
        })
    }
}

fn extract_bot_trace_fields(
    tool_name: &str,
    success: bool,
    output: &str,
    metadata: Option<&Value>,
) -> (String, String, Option<Uuid>) {
    let status = metadata
        .and_then(|m| m.get("status"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if success {
                "succeeded".to_string()
            } else {
                "failed".to_string()
            }
        });
    let summary = metadata
        .and_then(|m| m.get("summary"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if success {
                format!("已执行工具「{tool_name}」")
            } else {
                format!("执行工具 {tool_name} 失败：{output}")
            }
        });
    let approval_id = metadata
        .and_then(|m| m.get("approval_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    (status, summary, approval_id)
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::dto::bots::BotSummary;
    use fdbase_proto::{OrgId, SpaceId, UserId};
    use tokio_util::sync::CancellationToken;

    use super::*;

    fn sample_ctx() -> BotReplyContext {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let now = Utc::now();
        BotReplyContext {
            org_id,
            space_id,
            thread_id: Uuid::new_v4(),
            bot: BotSummary {
                id: Uuid::new_v4(),
                org_id,
                space_id,
                slug: "reasoner".to_string(),
                name: "Reasoner".to_string(),
                description: String::new(),
                avatar_emoji: None,
                system_prompt: String::new(),
                harness_engine: "zeroclaw".to_string(),
                local_harness_binding: None,
                model: None,
                enabled: true,
                created_by: UserId::new(),
                created_at: now,
                updated_at: now,
            },
            user_prompt: "Analyze carefully".to_string(),
            recent_history: Vec::new(),
            allowed_plugins: Vec::new(),
            reasoning_effort: Some("high".to_string()),
            sop_graph_json: None,
            acting_user_id: None,
            model_override: None,
            attachments: Vec::new(),
            cancel_token: CancellationToken::new(),
            trust_ceiling: None,
        }
    }

    #[tokio::test]
    async fn bot_stream_event_sink_publishes_thinking_deltas_and_closes_before_reply_text() {
        let events = EventBus::new();
        let mut rx = events.subscribe();
        let ctx = sample_ctx();
        let sink = BotStreamEventSink::with_events(events, ctx.clone());

        sink.emit(AgentEvent::ThinkingDelta {
            text: "Step 1: inspect architecture and invariants carefully. ".to_string(),
        })
        .await;
        sink.emit(AgentEvent::ThinkingDelta {
            text: "Step 2: conclude.".to_string(),
        })
        .await;
        sink.emit(AgentEvent::TextDelta {
            text: "Final answer ready.".to_string(),
        })
        .await;
        sink.emit_done();

        let mut received = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            received.push(ev.event);
        }

        let thinking_events: Vec<(&str, bool)> = received
            .iter()
            .filter_map(|ev| match ev {
                SystemEvent::BotThinkingDelta {
                    delta,
                    done,
                    thread_id,
                    bot_slug,
                    ..
                } => {
                    assert_eq!(*thread_id, Some(ctx.thread_id));
                    assert_eq!(bot_slug.as_deref(), Some("reasoner"));
                    Some((delta.as_str(), *done))
                }
                _ => None,
            })
            .collect();
        assert!(
            thinking_events.len() >= 3,
            "expected buffered thinking deltas plus done=true marker, got {thinking_events:?}"
        );
        let combined_thinking: String = thinking_events
            .iter()
            .filter(|(_, done)| !done)
            .map(|(d, _)| *d)
            .collect();
        assert_eq!(
            combined_thinking,
            "Step 1: inspect architecture and invariants carefully. Step 2: conclude."
        );
        assert_eq!(thinking_events.last(), Some(&("", true)));

        let first_reply_idx = received
            .iter()
            .position(|ev| matches!(ev, SystemEvent::BotReplyDelta { .. }))
            .unwrap_or(usize::MAX);
        let last_thinking_idx = received
            .iter()
            .rposition(|ev| matches!(ev, SystemEvent::BotThinkingDelta { .. }))
            .unwrap_or(0);
        assert!(
            last_thinking_idx < first_reply_idx,
            "thinking stream must close before reply text deltas begin"
        );
    }

    #[tokio::test]
    async fn bot_stream_event_sink_closes_thinking_on_emit_done_without_text() {
        let events = EventBus::new();
        let mut rx = events.subscribe();
        let sink = BotStreamEventSink::with_events(events, sample_ctx());

        sink.emit(AgentEvent::ThinkingDelta {
            text: "short thought".to_string(),
        })
        .await;
        sink.emit_done();

        let mut thinking = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let SystemEvent::BotThinkingDelta { delta, done, .. } = ev.event {
                thinking.push((delta, done));
            }
        }
        assert_eq!(
            thinking,
            vec![("short thought".to_string(), false), (String::new(), true),]
        );
    }
}
