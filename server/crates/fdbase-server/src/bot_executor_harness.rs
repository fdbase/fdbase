//! Local compute-node harness routing resolution and status formatting for `core.bots`.

use fdbase_proto::OrgId;
use fdbase_proto::dto::bots::LocalHarnessBinding;
use serde_json::json;

use crate::compat_state::CompatRuntimeState;

/// Real LLM Gateway executor for `core.bots` (`fdbase-mod-bots`).
///
/// Queries the org's configured default (or first enabled) LLM provider via `CoreServices::gateway`,
/// recalls read-only space-scoped memories via [`MemoryHub`] (gated by Space RBAC and authorized
/// plugin bindings) with nonce fencing, executes up to 4 ReAct tool-calling rounds scoped by the
/// bot's `allowed_plugins` RBAC matrix, streams throttled `BotReplyDelta` & `BotToolStep` SSE
/// events in real time, and prepends a structured `tool_trace` block whenever tools were invoked.
/// When no enabled LLM provider is available, gracefully falls back to [`SyntheticBotReplyExecutor`]
/// with zero crash.
/// Resolved runtime routing status for a named bot's optional [`LocalHarnessBinding`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalHarnessRoutingStatus {
    /// Bot has no local harness binding; runs purely on the cloud harness.
    CloudOnly,
    /// Bot has a local harness binding and its target compute node is online (or unbound default).
    LocalReady {
        harness: String,
        node_slug: Option<String>,
        workspace_dir: Option<String>,
        fallback_to_cloud: bool,
    },
    /// Target compute node is offline, but `fallback_to_cloud` is enabled.
    FallbackToCloud {
        harness: String,
        node_slug: String,
        workspace_dir: Option<String>,
        reason: String,
    },
    /// Target compute node is offline and `fallback_to_cloud` is disabled.
    LocalUnavailable {
        harness: String,
        node_slug: String,
        reason: String,
    },
}

impl LocalHarnessRoutingStatus {
    /// Canonical machine-readable routing mode label.
    #[must_use]
    pub const fn routing_mode(&self) -> &'static str {
        match self {
            Self::CloudOnly => "cloud_only",
            Self::LocalReady { .. } => "local_ready",
            Self::FallbackToCloud { .. } => "fallback_to_cloud",
            Self::LocalUnavailable { .. } => "local_unavailable",
        }
    }

    /// Whether the target compute node is currently online and connected over Reverse WS.
    #[must_use]
    pub const fn node_online(&self) -> bool {
        matches!(
            self,
            Self::LocalReady {
                node_slug: Some(_),
                ..
            }
        )
    }

    /// Human-readable status explanation suitable for API responses and chat notices.
    #[must_use]
    pub fn status_message(&self) -> String {
        match self {
            Self::CloudOnly => "未绑定本地算力节点，当前运行在云端默认 Harness。".to_string(),
            Self::LocalReady {
                harness,
                node_slug: Some(slug),
                ..
            } => format!(
                "本地算力节点「{slug}」在线，已就绪通过 node_run_task ({harness}) 经 L1 HITL 审批下发本地执行。"
            ),
            Self::LocalReady {
                harness,
                node_slug: None,
                ..
            } => format!(
                "已配置本地 Harness 偏好 ({harness})，调用 node_run_task 时将要求指定在线算力节点并经 L1 HITL 审批。"
            ),
            Self::FallbackToCloud {
                harness,
                node_slug,
                reason,
                ..
            } => format!(
                "本地算力节点「{node_slug}」({harness}) 当前离线（{reason}），已启用 fallback_to_cloud，自动降级为云端执行。"
            ),
            Self::LocalUnavailable {
                harness,
                node_slug,
                reason,
            } => format!(
                "本地算力节点「{node_slug}」({harness}) 当前离线（{reason}），且未开启 fallback_to_cloud，已暂停执行以避免静默降级。"
            ),
        }
    }
}

/// Evaluates a bot's [`LocalHarnessBinding`] against live Reverse WebSocket node presence.
pub async fn resolve_local_harness_routing(
    binding: Option<&LocalHarnessBinding>,
    compat: Option<&CompatRuntimeState>,
    org_id: OrgId,
) -> LocalHarnessRoutingStatus {
    let Some(binding) = binding else {
        return LocalHarnessRoutingStatus::CloudOnly;
    };
    let harness = binding.harness.as_str().to_string();
    let Some(node_slug) = binding.compute_node_id.clone() else {
        return LocalHarnessRoutingStatus::LocalReady {
            harness,
            node_slug: None,
            workspace_dir: binding.workspace_dir.clone(),
            fallback_to_cloud: binding.fallback_to_cloud,
        };
    };

    let online = match compat {
        Some(c) => c.is_node_ws_connected(org_id, &node_slug).await,
        None => false,
    };
    if online {
        return LocalHarnessRoutingStatus::LocalReady {
            harness,
            node_slug: Some(node_slug),
            workspace_dir: binding.workspace_dir.clone(),
            fallback_to_cloud: binding.fallback_to_cloud,
        };
    }

    let reason = "未检测到在线 Reverse WebSocket 连接".to_string();
    if binding.fallback_to_cloud {
        LocalHarnessRoutingStatus::FallbackToCloud {
            harness,
            node_slug,
            workspace_dir: binding.workspace_dir.clone(),
            reason,
        }
    } else {
        LocalHarnessRoutingStatus::LocalUnavailable {
            harness,
            node_slug,
            reason,
        }
    }
}

/// Formats a structured status notice block when a bot's local compute node is offline.
#[must_use]
pub fn format_local_harness_status_notice(status: &LocalHarnessRoutingStatus) -> Option<String> {
    match status {
        LocalHarnessRoutingStatus::CloudOnly | LocalHarnessRoutingStatus::LocalReady { .. } => None,
        LocalHarnessRoutingStatus::FallbackToCloud {
            harness, node_slug, ..
        } => {
            let payload = json!({
                "routing_mode": status.routing_mode(),
                "harness": harness,
                "compute_node_id": node_slug,
                "node_online": false,
                "fallback_to_cloud": true,
                "message": status.status_message(),
            });
            Some(format!(
                "```harness_status\n{payload}\n```\n\n> {}",
                status.status_message()
            ))
        }
        LocalHarnessRoutingStatus::LocalUnavailable {
            harness, node_slug, ..
        } => {
            let payload = json!({
                "routing_mode": status.routing_mode(),
                "harness": harness,
                "compute_node_id": node_slug,
                "node_online": false,
                "fallback_to_cloud": false,
                "message": status.status_message(),
            });
            Some(format!(
                "```harness_status\n{payload}\n```\n\n{}",
                status.status_message()
            ))
        }
    }
}

/// Publishes SSE events for an offline local compute node (`LocalUnavailable`) and returns the notice.
pub fn publish_local_harness_unavailable(
    events: &fdbase_core::events::EventBus,
    ctx: &fdbase_mod_bots::BotReplyContext,
    status: &LocalHarnessRoutingStatus,
) -> String {
    let notice =
        format_local_harness_status_notice(status).unwrap_or_else(|| status.status_message());
    events.publish(fdbase_proto::dto::events::SystemEvent::BotReplyDelta {
        org_id: ctx.org_id,
        space_id: ctx.space_id,
        thread_id: ctx.thread_id,
        bot_id: ctx.bot.id,
        bot_slug: ctx.bot.slug.clone(),
        bot_name: ctx.bot.name.clone(),
        delta: notice.clone(),
        done: false,
    });
    events.publish(fdbase_proto::dto::events::SystemEvent::BotReplyDelta {
        org_id: ctx.org_id,
        space_id: ctx.space_id,
        thread_id: ctx.thread_id,
        bot_id: ctx.bot.id,
        bot_slug: ctx.bot.slug.clone(),
        bot_name: ctx.bot.name.clone(),
        delta: String::new(),
        done: true,
    });
    notice
}

/// Builds initial ZeroClaw `AgentMessage` history for a bot reply turn.
#[must_use]
pub fn build_zeroclaw_initial_messages(
    system_prompt: String,
    ctx: &fdbase_mod_bots::BotReplyContext,
    user_turn_prompt: String,
) -> Vec<fdbase_agent_zeroclaw::AgentMessage> {
    let mut messages = Vec::with_capacity(ctx.recent_history.len() + 2);
    messages.push(fdbase_agent_zeroclaw::AgentMessage::system(system_prompt));
    for msg in &ctx.recent_history {
        if msg.sender_type == "user" {
            messages.push(fdbase_agent_zeroclaw::AgentMessage::user(
                msg.content.clone(),
            ));
        } else {
            messages.push(fdbase_agent_zeroclaw::AgentMessage::assistant(
                msg.content.clone(),
            ));
        }
    }
    messages.push(fdbase_agent_zeroclaw::AgentMessage::user(user_turn_prompt));
    messages
}

/// Builds initial Gateway `GatewayChatMessage` history for a ReAct bot reply turn.
#[must_use]
pub fn build_react_initial_messages(
    system_prompt: String,
    ctx: &fdbase_mod_bots::BotReplyContext,
    user_turn_prompt: String,
) -> Vec<fdbase_core::gateway::GatewayChatMessage> {
    let mut messages = Vec::with_capacity(ctx.recent_history.len() + 2);
    messages.push(fdbase_core::gateway::GatewayChatMessage::text(
        "system",
        system_prompt,
    ));
    for msg in &ctx.recent_history {
        let role = if msg.sender_type == "user" {
            "user"
        } else {
            "assistant"
        };
        messages.push(fdbase_core::gateway::GatewayChatMessage::text(
            role,
            msg.content.clone(),
        ));
    }
    messages.push(fdbase_core::gateway::GatewayChatMessage::text(
        "user",
        user_turn_prompt,
    ));
    messages
}

/// Builds the system and user messages for a multi-bot summary turn with nonce sanitization
/// and `SUMMARIZER_FUSION_GUIDANCE`.
#[must_use]
pub fn build_bot_summary_messages(
    ctx: &fdbase_mod_bots::BotSummaryContext,
    nonce_salt: &[u8; 32],
) -> Vec<fdbase_core::gateway::GatewayChatMessage> {
    use fdbase_core::prompt::{PromptNonce, sanitize_untrusted_data};

    let nonce = PromptNonce::for_conversation(
        &format!(
            "bot:{}:{}:{}:{}",
            ctx.org_id, ctx.space_id, ctx.thread_id, ctx.summarizer.id
        ),
        0,
        nonce_salt,
    );
    let mut system_prompt = format!(
        "You are @{} ({}), acting as the final summarizer for a multi-bot thread. {}",
        sanitize_untrusted_data(&ctx.summarizer.slug, None),
        sanitize_untrusted_data(&ctx.summarizer.name, None),
        fdbase_mod_bots::domain::SUMMARIZER_FUSION_GUIDANCE,
    );
    let custom = ctx.summarizer.system_prompt.trim();
    if !custom.is_empty() {
        system_prompt.push_str("\n\nAdditional instructions:\n");
        system_prompt.push_str(&sanitize_untrusted_data(custom, None));
    }

    let mut body = format!(
        "User request:\n{}\n\nParallel bot responses:\n",
        sanitize_untrusted_data(&ctx.user_prompt, Some(nonce.as_str()))
    );
    for (bot, reply) in &ctx.bot_replies {
        body.push_str(&format!(
            "- @{} ({}): {}\n",
            sanitize_untrusted_data(&bot.slug, None),
            sanitize_untrusted_data(&bot.name, None),
            sanitize_untrusted_data(reply, Some(nonce.as_str())),
        ));
    }

    vec![
        fdbase_core::gateway::GatewayChatMessage::text("system", system_prompt),
        fdbase_core::gateway::GatewayChatMessage::text("user", body),
    ]
}
