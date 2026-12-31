//! Real LLM Gateway ReAct executor for `core.bots` (`fdbase-mod-bots`).
//!
//! Bridges `fdbase-mod-bots::BotReplyExecutor` to `CoreServices::gateway`, `bot_tools`, and
//! `CoreServices::events` in `fdbase-server` without introducing any cross-module dependency
//! inside `fdbase-mod-bots`.

use std::sync::Arc;
use std::time::Duration;

use fdbase_core::CoreServices;
use fdbase_core::gateway::GatewayChatMessage;
use fdbase_mod_bots::{
    BotReplyContext, BotReplyExecutor, BotReplyFuture, BotSummaryContext, SyntheticBotReplyExecutor,
};
use fdbase_mod_kb::KbService;
use fdbase_mod_projects::ProjectsService;
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::{OrgId, Principal, Role, SessionId, SpaceId, UserId};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_tools::{
    BotToolServices, BotToolTraceEntry, build_bot_tool_descriptors, execute_bot_tool,
    running_summary_for_tool,
};

const MAX_REACT_ROUNDS: usize = 4;
const DELTA_FLUSH_CHARS: usize = 24;
const DELTA_FLUSH_INTERVAL_MS: u64 = 80;

/// Real LLM Gateway executor for `core.bots` (`fdbase-mod-bots`).
///
/// Queries the org's configured default (or first enabled) LLM provider via `CoreServices::gateway`,
/// executes up to 4 ReAct tool-calling rounds scoped by the bot's `allowed_plugins` RBAC matrix,
/// streams throttled `BotReplyDelta` & `BotToolStep` SSE events in real time, and prepends a
/// structured `tool_trace` block whenever tools were invoked. When no enabled LLM provider is
/// available, gracefully falls back to [`SyntheticBotReplyExecutor`] with zero crash.
#[derive(Debug, Clone)]
pub struct GatewayBotReplyExecutor {
    core: Arc<CoreServices>,
    tools: BotToolServices,
}

impl GatewayBotReplyExecutor {
    #[must_use]
    pub const fn new(
        core: Arc<CoreServices>,
        kb: Arc<KbService>,
        tables: Arc<TablesService>,
        projects: Arc<ProjectsService>,
    ) -> Self {
        Self {
            core,
            tools: BotToolServices::new(kb, tables, projects),
        }
    }

    fn service_principal(org_id: OrgId, user_id: UserId) -> Principal {
        Principal {
            user_id,
            org_id,
            role: Role::Member,
            email: String::new(),
            display_name: "bot-executor".to_string(),
            session_id: SessionId::new(),
        }
    }

    fn build_bot_system_prompt(ctx: &BotReplyContext) -> String {
        let mut prompt = format!(
            "You are named bot @{} ({}) running on harness '{}'.",
            ctx.bot.slug, ctx.bot.name, ctx.bot.harness_engine
        );
        let custom = ctx.bot.system_prompt.trim();
        if !custom.is_empty() {
            prompt.push_str("\n\nSystem instructions:\n");
            prompt.push_str(custom);
        }
        if !ctx.allowed_plugins.is_empty() {
            prompt.push_str("\n\nAuthorized plugin capabilities:\n");
            for binding in &ctx.allowed_plugins {
                let caps = if binding.allowed_capabilities.is_empty() {
                    "none".to_string()
                } else {
                    binding.allowed_capabilities.join(", ")
                };
                let hitl = if binding.hitl_required {
                    "HITL required"
                } else {
                    "auto-approved"
                };
                prompt.push_str(&format!(
                    "- {} ({}): [{}] (role >= {}, {})\n",
                    binding.plugin_id, binding.plugin_driver, caps, binding.required_role, hitl
                ));
            }
        }
        prompt
    }

    async fn resolve_enabled_provider(
        core: &CoreServices,
        principal: &Principal,
    ) -> Option<fdbase_proto::ProviderId> {
        let providers = match core.gateway.list_providers(principal).await {
            Ok(list) => list,
            Err(err) => {
                tracing::warn!(
                    org_id = %principal.org_id,
                    error = %err,
                    "failed listing LLM providers for bot execution; using synthetic fallback"
                );
                return None;
            }
        };

        providers
            .iter()
            .find(|p| p.enabled && p.is_default)
            .or_else(|| providers.iter().find(|p| p.enabled))
            .map(|p| p.id)
    }

    #[allow(clippy::too_many_arguments)]
    // reason: streams a single gateway turn while coalescing BotReplyDelta SSE events
    async fn stream_turn_with_sse(
        core: &CoreServices,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        bot_id: Uuid,
        bot_slug: &str,
        bot_name: &str,
        provider_id: fdbase_proto::ProviderId,
        model_override: Option<&str>,
        messages: &[GatewayChatMessage],
        tools: &[fdbase_proto::ToolDescriptor],
    ) -> Result<(fdbase_core::gateway::StreamTurnOutput, String), fdbase_proto::AppError> {
        let (delta_tx, mut delta_rx) = mpsc::channel::<String>(128);
        let events = core.events.clone();
        let org_id = principal.org_id;
        let slug = bot_slug.to_string();
        let name = bot_name.to_string();

        let drain = async move {
            let mut full_streamed = String::new();
            let mut buffered = String::new();
            let mut tick = tokio::time::interval(Duration::from_millis(DELTA_FLUSH_INTERVAL_MS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    maybe_chunk = delta_rx.recv() => {
                        match maybe_chunk {
                            Some(chunk) => {
                                if chunk.is_empty() {
                                    continue;
                                }
                                full_streamed.push_str(&chunk);
                                buffered.push_str(&chunk);
                                if buffered.chars().count() >= DELTA_FLUSH_CHARS {
                                    let out = std::mem::take(&mut buffered);
                                    events.publish(SystemEvent::BotReplyDelta {
                                        org_id,
                                        space_id,
                                        thread_id,
                                        bot_id,
                                        bot_slug: slug.clone(),
                                        bot_name: name.clone(),
                                        delta: out,
                                        done: false,
                                    });
                                }
                            }
                            None => {
                                if !buffered.is_empty() {
                                    let out = std::mem::take(&mut buffered);
                                    events.publish(SystemEvent::BotReplyDelta {
                                        org_id,
                                        space_id,
                                        thread_id,
                                        bot_id,
                                        bot_slug: slug.clone(),
                                        bot_name: name.clone(),
                                        delta: out,
                                        done: false,
                                    });
                                }
                                break;
                            }
                        }
                    }
                    _ = tick.tick() => {
                        if !buffered.is_empty() {
                            let out = std::mem::take(&mut buffered);
                            events.publish(SystemEvent::BotReplyDelta {
                                org_id,
                                space_id,
                                thread_id,
                                bot_id,
                                bot_slug: slug.clone(),
                                bot_name: name.clone(),
                                delta: out,
                                done: false,
                            });
                        }
                    }
                }
            }
            full_streamed
        };

        let (completion_res, streamed) = tokio::join!(
            core.gateway.stream_chat_with_tools(
                principal,
                Some(space_id),
                Some(provider_id),
                model_override,
                messages,
                tools,
                CancellationToken::new(),
                delta_tx,
            ),
            drain,
        );

        completion_res.map(|turn| (turn, streamed))
    }

    async fn try_react_completion(
        core: &CoreServices,
        tool_services: &BotToolServices,
        principal: &Principal,
        ctx: &BotReplyContext,
        mut messages: Vec<GatewayChatMessage>,
    ) -> Option<String> {
        let provider_id = Self::resolve_enabled_provider(core, principal).await?;
        let tool_descriptors = build_bot_tool_descriptors(&ctx.allowed_plugins);
        let mut trace_entries: Vec<BotToolTraceEntry> = Vec::new();
        let mut final_text = String::new();

        for round in 0..MAX_REACT_ROUNDS {
            let active_tools = if round + 1 < MAX_REACT_ROUNDS {
                tool_descriptors.as_slice()
            } else {
                &[]
            };

            let turn_res = Self::stream_turn_with_sse(
                core,
                principal,
                ctx.space_id,
                ctx.thread_id,
                ctx.bot.id,
                &ctx.bot.slug,
                &ctx.bot.name,
                provider_id,
                ctx.bot.model.as_deref(),
                &messages,
                active_tools,
            )
            .await;

            let (turn, streamed) = match turn_res {
                Ok(pair) => pair,
                Err(err) => {
                    tracing::warn!(
                        org_id = %principal.org_id,
                        provider_id = %provider_id,
                        round,
                        error = %err,
                        "bot LLM gateway ReAct turn failed"
                    );
                    if round == 0 && trace_entries.is_empty() {
                        return None;
                    }
                    break;
                }
            };

            let turn_text = if !turn.content.trim().is_empty() {
                turn.content.clone()
            } else {
                streamed
            };

            if turn.tool_calls.is_empty() || round + 1 >= MAX_REACT_ROUNDS {
                final_text = turn_text;
                break;
            }

            messages.push(GatewayChatMessage::assistant_tool_calls(
                turn_text,
                turn.tool_calls.clone(),
            ));

            for tc in &turn.tool_calls {
                let running_summary = running_summary_for_tool(&tc.name, &tc.arguments);
                core.events.publish(SystemEvent::BotToolStep {
                    org_id: ctx.org_id,
                    space_id: ctx.space_id,
                    thread_id: ctx.thread_id,
                    bot_id: ctx.bot.id,
                    bot_slug: ctx.bot.slug.clone(),
                    tool_name: tc.name.clone(),
                    summary: running_summary,
                    status: "running".to_string(),
                    approval_id: None,
                });

                let outcome = execute_bot_tool(
                    core,
                    tool_services,
                    principal,
                    ctx.space_id,
                    ctx.thread_id,
                    &ctx.bot,
                    &ctx.allowed_plugins,
                    &tc.name,
                    &tc.arguments,
                )
                .await;

                core.events.publish(SystemEvent::BotToolStep {
                    org_id: ctx.org_id,
                    space_id: ctx.space_id,
                    thread_id: ctx.thread_id,
                    bot_id: ctx.bot.id,
                    bot_slug: ctx.bot.slug.clone(),
                    tool_name: tc.name.clone(),
                    summary: outcome.summary.clone(),
                    status: outcome.status.to_string(),
                    approval_id: outcome.approval_id,
                });

                trace_entries.push(BotToolTraceEntry {
                    tool: tc.name.clone(),
                    summary: outcome.summary,
                    status: outcome.status.to_string(),
                    approval_id: outcome.approval_id,
                });

                let tool_payload = serde_json::to_string(&outcome.result_json)
                    .unwrap_or_else(|_| "{}".to_string());
                messages.push(GatewayChatMessage::tool_result(
                    tc.id.clone(),
                    tc.name.clone(),
                    tool_payload,
                ));
            }
        }

        core.events.publish(SystemEvent::BotReplyDelta {
            org_id: ctx.org_id,
            space_id: ctx.space_id,
            thread_id: ctx.thread_id,
            bot_id: ctx.bot.id,
            bot_slug: ctx.bot.slug.clone(),
            bot_name: ctx.bot.name.clone(),
            delta: String::new(),
            done: true,
        });

        let trimmed = final_text.trim();
        if trimmed.is_empty() && trace_entries.is_empty() {
            return None;
        }
        Some(format_reply_with_tool_trace(trimmed, &trace_entries))
    }
}

/// Prepends a structured ```tool_trace``` fenced JSON block when any tools were executed.
#[must_use]
pub fn format_reply_with_tool_trace(body: &str, traces: &[BotToolTraceEntry]) -> String {
    if traces.is_empty() {
        return body.to_string();
    }
    let json_block = serde_json::to_string(traces).unwrap_or_else(|_| "[]".to_string());
    if body.is_empty() {
        format!("```tool_trace\n{json_block}\n```")
    } else {
        format!("```tool_trace\n{json_block}\n```\n\n{body}")
    }
}

impl BotReplyExecutor for GatewayBotReplyExecutor {
    fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
        let core = Arc::clone(&self.core);
        let tools = self.tools.clone();
        Box::pin(async move {
            let principal = Self::service_principal(ctx.org_id, ctx.bot.created_by);
            let mut messages = Vec::with_capacity(ctx.recent_history.len() + 2);
            messages.push(GatewayChatMessage::text(
                "system",
                Self::build_bot_system_prompt(&ctx),
            ));
            for msg in &ctx.recent_history {
                let role = if msg.sender_type == "user" {
                    "user"
                } else {
                    "assistant"
                };
                messages.push(GatewayChatMessage::text(role, msg.content.clone()));
            }
            messages.push(GatewayChatMessage::text("user", ctx.user_prompt.clone()));

            if let Some(reply) =
                Self::try_react_completion(&core, &tools, &principal, &ctx, messages).await
            {
                return Ok(reply);
            }

            SyntheticBotReplyExecutor.generate_bot_reply(ctx).await
        })
    }

    fn generate_summary<'a>(&'a self, ctx: BotSummaryContext) -> BotReplyFuture<'a> {
        let core = Arc::clone(&self.core);
        Box::pin(async move {
            let principal = Self::service_principal(ctx.org_id, ctx.summarizer.created_by);
            let mut system_prompt = format!(
                "You are @{} ({}), acting as the final summarizer for a multi-bot thread. Consolidate the responses concisely without inventing facts.",
                ctx.summarizer.slug, ctx.summarizer.name
            );
            let custom = ctx.summarizer.system_prompt.trim();
            if !custom.is_empty() {
                system_prompt.push_str("\n\nAdditional instructions:\n");
                system_prompt.push_str(custom);
            }

            let mut body = format!("User request:\n{}\n\nBot responses:\n", ctx.user_prompt);
            for (bot, reply) in &ctx.bot_replies {
                body.push_str(&format!("- @{} ({}): {}\n", bot.slug, bot.name, reply));
            }

            let messages = vec![
                GatewayChatMessage::text("system", system_prompt),
                GatewayChatMessage::text("user", body),
            ];

            if let Some(provider_id) = Self::resolve_enabled_provider(&core, &principal).await
                && let Ok((turn, streamed)) = Self::stream_turn_with_sse(
                    &core,
                    &principal,
                    ctx.space_id,
                    ctx.thread_id,
                    ctx.summarizer.id,
                    &ctx.summarizer.slug,
                    &ctx.summarizer.name,
                    provider_id,
                    ctx.summarizer.model.as_deref(),
                    &messages,
                    &[],
                )
                .await
            {
                core.events.publish(SystemEvent::BotReplyDelta {
                    org_id: ctx.org_id,
                    space_id: ctx.space_id,
                    thread_id: ctx.thread_id,
                    bot_id: ctx.summarizer.id,
                    bot_slug: ctx.summarizer.slug.clone(),
                    bot_name: ctx.summarizer.name.clone(),
                    delta: String::new(),
                    done: true,
                });
                let text = if !turn.content.trim().is_empty() {
                    turn.content
                } else {
                    streamed
                };
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_string());
                }
            }

            SyntheticBotReplyExecutor.generate_summary(ctx).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_reply_with_tool_trace_prepends_structured_block_only_when_non_empty() {
        assert_eq!(
            format_reply_with_tool_trace("纯文本回复", &[]),
            "纯文本回复"
        );

        let approval_id = Uuid::new_v4();
        let traces = vec![
            BotToolTraceEntry {
                tool: "kb_search_documents".to_string(),
                summary: "检索空间知识库，命中 3 篇文档".to_string(),
                status: "succeeded".to_string(),
                approval_id: None,
            },
            BotToolTraceEntry {
                tool: "tables_create_row".to_string(),
                summary: "创建多维表记录已提交人工审批".to_string(),
                status: "pending_approval".to_string(),
                approval_id: Some(approval_id),
            },
        ];
        let rendered = format_reply_with_tool_trace("已完成汇总。", &traces);
        assert!(rendered.starts_with("```tool_trace\n["));
        assert!(rendered.contains("\"tool\":\"kb_search_documents\""));
        assert!(rendered.contains("\"approval_id\":null"));
        assert!(rendered.contains(&format!("\"approval_id\":\"{approval_id}\"")));
        assert!(rendered.ends_with("```\n\n已完成汇总。"));
    }
}
