//! ZeroClaw [`AgentEventSink`] adapter for `core.bots` streaming deltas and tool step traces.

use std::sync::{Arc, Mutex};

use fdbase_agent_zeroclaw::{AgentBoxFuture, AgentEvent, AgentEventSink};
use fdbase_core::CoreServices;
use fdbase_mod_bots::BotReplyContext;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::sync::LockExt;
use serde_json::Value;
use uuid::Uuid;

use crate::bot_tools::{BotToolTraceEntry, running_summary_for_tool};

const BOT_DELTA_FLUSH_CHARS: usize = 24;

/// Bridges ZeroClaw [`AgentEvent`]s onto real-time `SystemEvent::BotReplyDelta` and
/// `SystemEvent::BotToolStep` events and records structured [`BotToolTraceEntry`] items.
pub(crate) struct BotStreamEventSink {
    core: Arc<CoreServices>,
    ctx: BotReplyContext,
    delta_buffer: Arc<Mutex<String>>,
    traces: Arc<Mutex<Vec<BotToolTraceEntry>>>,
}

impl BotStreamEventSink {
    pub(crate) fn new(core: Arc<CoreServices>, ctx: BotReplyContext) -> Self {
        Self {
            core,
            ctx,
            delta_buffer: Arc::new(Mutex::new(String::new())),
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
        self.core.events.publish(SystemEvent::BotReplyDelta {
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
        self.flush_delta_buffer();
        self.core.events.publish(SystemEvent::BotReplyDelta {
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
        let core = Arc::clone(&self.core);
        let ctx = self.ctx.clone();
        let delta_buffer = Arc::clone(&self.delta_buffer);
        let traces = Arc::clone(&self.traces);

        Box::pin(async move {
            match event {
                AgentEvent::TextDelta { text } => {
                    if text.is_empty() {
                        return;
                    }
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
                        core.events.publish(SystemEvent::BotReplyDelta {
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
                    let summary = running_summary_for_tool(&tool_name, &arguments);
                    core.events.publish(SystemEvent::BotToolStep {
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
                    core.events.publish(SystemEvent::BotToolStep {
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
                AgentEvent::ThinkingDelta { .. }
                | AgentEvent::ApprovalRequired { .. }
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
