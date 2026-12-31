//! Real LLM Gateway executor for `core.bots` (`fdbase-mod-bots`).
//!
//! Bridges `fdbase-mod-bots::BotReplyExecutor` to `CoreServices::gateway` in `fdbase-server`
//! without introducing any cross-module dependency inside `fdbase-mod-bots`.

use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_core::gateway::GatewayChatMessage;
use fdbase_mod_bots::{
    BotReplyContext, BotReplyExecutor, BotReplyFuture, BotSummaryContext, SyntheticBotReplyExecutor,
};
use fdbase_proto::{OrgId, Principal, Role, SessionId, SpaceId, UserId};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Real LLM Gateway executor for `core.bots` (`fdbase-mod-bots`).
///
/// Queries the org's configured default (or first enabled) LLM provider via `CoreServices::gateway`
/// and executes a real chat completion using the bot's `system_prompt`, `model`, recent thread
/// history, and allowed plugin context. When the org has no configured LLM provider or the
/// provider is unavailable, gracefully falls back to [`SyntheticBotReplyExecutor`] with zero crash.
#[derive(Debug, Clone)]
pub struct GatewayBotReplyExecutor {
    core: Arc<CoreServices>,
}

impl GatewayBotReplyExecutor {
    #[must_use]
    pub const fn new(core: Arc<CoreServices>) -> Self {
        Self { core }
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

    async fn try_gateway_completion(
        core: &CoreServices,
        principal: &Principal,
        space_id: SpaceId,
        model_override: Option<&str>,
        messages: &[GatewayChatMessage],
    ) -> Option<String> {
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

        let provider = providers
            .iter()
            .find(|p| p.enabled && p.is_default)
            .or_else(|| providers.iter().find(|p| p.enabled))?;

        let (delta_tx, mut delta_rx) = mpsc::channel::<String>(128);
        let drain = async move {
            let mut streamed = String::new();
            while let Some(chunk) = delta_rx.recv().await {
                streamed.push_str(&chunk);
            }
            streamed
        };

        let (completion_res, streamed) = tokio::join!(
            core.gateway.stream_chat_with_tools(
                principal,
                Some(space_id),
                Some(provider.id),
                model_override,
                messages,
                &[],
                CancellationToken::new(),
                delta_tx,
            ),
            drain,
        );

        match completion_res {
            Ok(turn) => {
                let text = if !turn.content.trim().is_empty() {
                    turn.content
                } else {
                    streamed
                };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            Err(err) => {
                tracing::warn!(
                    org_id = %principal.org_id,
                    provider_id = %provider.id,
                    error = %err,
                    "bot LLM gateway completion failed; falling back to synthetic executor"
                );
                None
            }
        }
    }
}

impl BotReplyExecutor for GatewayBotReplyExecutor {
    fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
        let core = Arc::clone(&self.core);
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

            if let Some(reply) = Self::try_gateway_completion(
                &core,
                &principal,
                ctx.space_id,
                ctx.bot.model.as_deref(),
                &messages,
            )
            .await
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

            if let Some(summary) = Self::try_gateway_completion(
                &core,
                &principal,
                ctx.space_id,
                ctx.summarizer.model.as_deref(),
                &messages,
            )
            .await
            {
                return Ok(summary);
            }

            SyntheticBotReplyExecutor.generate_summary(ctx).await
        })
    }
}
