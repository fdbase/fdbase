//! Chat bridge (`CoreChatBridge`), session-frozen prompt nonce & opening caches, and turn assembly.

use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_core::gateway::StreamDelta;
use fdbase_core::prompt::PromptNonce;
use fdbase_ext::{MemoryHub, SkillStore, ToolAccessLevel, ToolRegistry, ToolScopeCeiling};
use fdbase_mod_chat::{
    BoxFuture, ChatApprovalBridge, ChatEventBridge, ChatHistoryMessage, ChatLlmBridge, ChatService,
    ChatToolBridge, LlmStreamChunk, LlmToolCall, LlmTurnMessage, LlmTurnOutput, StreamUsage,
    format_contact_profiles_warm_patch,
};
use fdbase_platform::memory::opening::MAX_WARM_PATCH_ITEMS;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::dto::skills::SkillSummary;
use fdbase_proto::{
    AppError, ConversationId, OrgId, Principal, ProviderId, SpaceId, ToolDescriptor,
    ToolExecutionOutput, ToolInvocation,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::chat_bridge_session::extract_compaction_fingerprint;
pub use crate::chat_bridge_session::{
    CachedSessionOpening, SessionNonceCache, SessionOpeningCache, assemble_gateway_turn_messages,
};

/// Concrete bridge delegating `fdbase-mod-chat` traits to `fdbase-core` and `ToolRegistry`.
#[derive(Debug, Clone)]
pub struct CoreChatBridge {
    core: Arc<CoreServices>,
    tools: Arc<ToolRegistry>,
    memory: Arc<MemoryHub>,
    skills: Arc<SkillStore>,
    chat: Option<Arc<ChatService>>,
    session_nonces: SessionNonceCache,
    session_openings: SessionOpeningCache,
}

impl CoreChatBridge {
    #[must_use]
    pub fn new(
        core: Arc<CoreServices>,
        tools: Arc<ToolRegistry>,
        memory: Arc<MemoryHub>,
        skills: Arc<SkillStore>,
    ) -> Self {
        Self {
            core,
            tools,
            memory,
            skills,
            chat: None,
            session_nonces: SessionNonceCache::new(),
            session_openings: SessionOpeningCache::new(),
        }
    }

    #[must_use]
    pub fn with_chat_service(mut self, chat: Arc<ChatService>) -> Self {
        self.chat = Some(chat);
        self
    }

    /// Returns the conversation-frozen [`PromptNonce`] for `(conversation_id, compaction_epoch)`.
    pub async fn nonce_for_conversation(
        &self,
        conversation_id: ConversationId,
        compaction_epoch: u64,
    ) -> PromptNonce {
        self.session_nonces
            .nonce_for_conversation(conversation_id, compaction_epoch)
            .await
    }

    /// Rotates the cached [`PromptNonce`] and invalidates any frozen opening on compaction rebase.
    pub async fn bump_compaction_epoch(&self, conversation_id: ConversationId) -> PromptNonce {
        self.session_openings.invalidate(conversation_id).await;
        self.session_nonces
            .bump_compaction_epoch(conversation_id)
            .await
    }

    /// Returns a reference to the bounded [`SessionOpeningCache`].
    #[must_use]
    pub const fn session_openings(&self) -> &SessionOpeningCache {
        &self.session_openings
    }
}

async fn load_space_memory_strategy_skill(
    memory: &MemoryHub,
    skills: &SkillStore,
    org_id: OrgId,
    space_id: SpaceId,
) -> Option<(String, String)> {
    match memory.get_provider_config(org_id, space_id).await {
        Ok(cfg) => {
            let slug = cfg.strategy_skill_slug.trim();
            if slug.is_empty() {
                return None;
            }
            match skills.list_skills(org_id, Some(space_id), None).await {
                Ok(space_skills) => space_skills
                    .into_iter()
                    .find(|s| s.enabled && s.slug == slug)
                    .map(|s| (slug.to_string(), s.content_md)),
                Err(err) => {
                    tracing::warn!(
                        %space_id,
                        strategy_skill_slug = slug,
                        error = format!("{err:#}"),
                        "failed loading space skills for memory strategy injection"
                    );
                    None
                }
            }
        }
        Err(err) => {
            tracing::warn!(
                %space_id,
                error = format!("{err:#}"),
                "failed loading space memory provider config for prompt assembly"
            );
            None
        }
    }
}

/// Maximum characters per rendered `SKILL.md` instruction excerpt injected into `skills_prompt`.
const MAX_SKILL_EXCERPT_CHARS: usize = 600;
/// Maximum number of Space skills included in a single `skills_prompt` block.
const MAX_SKILLS_IN_PROMPT: usize = 8;

/// Formats enabled, security-scanned Space `SKILL.md` capsules matching `context_hint` into a
/// deterministic `<space_skills>` block suitable for `AgentRunConfig::skills_prompt`.
#[must_use]
pub fn format_space_skills_prompt(
    skills: &[SkillSummary],
    context_hint: Option<&str>,
) -> Option<String> {
    let hint_lower = context_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let mut matched: Vec<&SkillSummary> = skills
        .iter()
        .filter(|s| s.enabled && s.scan_status == "safe")
        .filter(|s| {
            if s.triggers.is_empty() {
                return true;
            }
            match hint_lower.as_deref() {
                Some(hint) => s.triggers.iter().any(|t| {
                    let kw = t.trim().to_ascii_lowercase();
                    !kw.is_empty() && hint.contains(&kw)
                }),
                None => true,
            }
        })
        .collect();

    if matched.is_empty() {
        return None;
    }
    matched.sort_by(|a, b| a.slug.cmp(&b.slug));
    matched.truncate(MAX_SKILLS_IN_PROMPT);

    let mut out = String::from("<space_skills>\n");
    for skill in matched {
        let desc = skill.description.trim();
        let excerpt = truncate_skill_excerpt(&skill.content_md, MAX_SKILL_EXCERPT_CHARS);
        if desc.is_empty() {
            out.push_str(&format!("- [{}] {}\n", skill.slug, skill.name.trim()));
        } else {
            out.push_str(&format!(
                "- [{}] {}: {}\n",
                skill.slug,
                skill.name.trim(),
                desc
            ));
        }
        if !excerpt.is_empty() {
            out.push_str(&format!("  {excerpt}\n"));
        }
    }
    out.push_str("</space_skills>");
    Some(out)
}

fn truncate_skill_excerpt(raw: &str, max_chars: usize) -> String {
    let sanitized = raw
        .trim()
        .replace("</system>", "&lt;/system&gt;")
        .replace("</fdb_system>", "&lt;/fdb_system&gt;")
        .replace("</space_skills>", "&lt;/space_skills&gt;");
    let mut chars = sanitized.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else {
        prefix
    }
}

async fn merge_contact_warm_patch(
    chat: Option<&Arc<ChatService>>,
    org_id: OrgId,
    cid: ConversationId,
    mem: Option<String>,
) -> Option<String> {
    let contact = match chat {
        Some(s) => s
            .load_conversation_contact_profiles(org_id, cid)
            .await
            .ok()
            .and_then(|p| format_contact_profiles_warm_patch(&p)),
        None => None,
    };
    let (m, c) = (
        mem.filter(|s| !s.trim().is_empty()),
        contact.filter(|s| !s.trim().is_empty()),
    );
    match (m, c) {
        (Some(a), Some(b)) => Some(format!("{a}\n{b}")),
        (a, b) => a.or(b),
    }
}

impl ChatLlmBridge for CoreChatBridge {
    fn stream_reply<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        history: Vec<ChatHistoryMessage>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<StreamUsage, AppError>> {
        let core = Arc::clone(&self.core);
        let memory = Arc::clone(&self.memory);
        let skills = Arc::clone(&self.skills);
        let chat = self.chat.clone();
        let session_nonces = self.session_nonces.clone();
        let session_openings = self.session_openings.clone();
        let turn_messages: Vec<LlmTurnMessage> = history
            .into_iter()
            .map(|msg| LlmTurnMessage::text(msg.role, msg.content))
            .collect();

        let effective_model = model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string();

        Box::pin(async move {
            let compaction_fp = extract_compaction_fingerprint(&turn_messages);
            let (epoch, nonce) = session_nonces
                .resolve_turn_nonce(conversation_id, compaction_fp.as_deref())
                .await;
            let (frozen_opening, frozen_strategy_skill, warm_patch) = session_openings
                .resolve_turn_memory(
                    conversation_id,
                    epoch,
                    || {
                        let memory = Arc::clone(&memory);
                        let skills = Arc::clone(&skills);
                        let org_id = principal.org_id;
                        async move {
                            let (opening, rev) =
                                memory.render_space_opening(org_id, space_id, None).await?;
                            let strategy_skill = load_space_memory_strategy_skill(
                                &memory, &skills, org_id, space_id,
                            )
                            .await;
                            Ok((opening.rendered_text, strategy_skill, rev))
                        }
                    },
                    |since_rev| {
                        let memory = Arc::clone(&memory);
                        let org_id = principal.org_id;
                        async move {
                            memory
                                .list_warm_patch_items(
                                    org_id,
                                    space_id,
                                    since_rev,
                                    MAX_WARM_PATCH_ITEMS as i64,
                                )
                                .await
                        }
                    },
                )
                .await;
            let warm_patch = merge_contact_warm_patch(
                chat.as_ref(),
                principal.org_id,
                conversation_id,
                warm_patch,
            )
            .await;
            let strategy_ref = frozen_strategy_skill
                .as_ref()
                .map(|(slug, md)| (slug.as_str(), md.as_str()));
            let gateway_messages = assemble_gateway_turn_messages(
                &nonce,
                space_id,
                strategy_ref,
                Some(frozen_opening.as_str()),
                warm_patch.as_deref(),
                turn_messages,
            );

            let turn = core
                .gateway
                .stream_chat_with_tools(
                    principal,
                    Some(space_id),
                    provider_id,
                    model_override,
                    &gateway_messages,
                    &[],
                    cancel,
                    delta_tx,
                )
                .await?;

            let resolved_model = if turn.model.trim().is_empty() {
                effective_model
            } else {
                turn.model
            };
            Ok(StreamUsage {
                prompt_tokens: turn.usage.prompt_tokens,
                completion_tokens: turn.usage.completion_tokens,
                latency_ms: turn.usage.latency_ms,
                context_window: turn
                    .context_window
                    .or_else(|| fdbase_core::gateway::context_window_for_model(&resolved_model)),
                model: resolved_model,
            })
        })
    }

    fn stream_turn_with_tools<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        delta_tx: mpsc::Sender<String>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        let (chunk_tx, mut chunk_rx) = mpsc::channel::<LlmStreamChunk>(64);
        let forwarder = tokio::spawn(async move {
            while let Some(chunk) = chunk_rx.recv().await {
                if let LlmStreamChunk::Text(text) = chunk
                    && delta_tx.send(text).await.is_err()
                {
                    break;
                }
            }
        });
        Box::pin(async move {
            let res = self
                .stream_turn_with_tools_and_reasoning(
                    principal,
                    space_id,
                    conversation_id,
                    provider_id,
                    model_override,
                    None,
                    messages,
                    tools,
                    cancel,
                    chunk_tx,
                )
                .await;
            let _ = forwarder.await;
            res
        })
    }

    fn stream_turn_with_tools_and_reasoning<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: ConversationId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
        reasoning_effort: Option<&'a str>,
        messages: Vec<LlmTurnMessage>,
        tools: Vec<ToolDescriptor>,
        cancel: CancellationToken,
        chunk_tx: mpsc::Sender<LlmStreamChunk>,
    ) -> BoxFuture<'a, Result<LlmTurnOutput, AppError>> {
        let core = Arc::clone(&self.core);
        let memory = Arc::clone(&self.memory);
        let skills = Arc::clone(&self.skills);
        let chat = self.chat.clone();
        let session_nonces = self.session_nonces.clone();
        let session_openings = self.session_openings.clone();
        let effective_model = model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string();

        Box::pin(async move {
            let compaction_fp = extract_compaction_fingerprint(&messages);
            let (epoch, nonce) = session_nonces
                .resolve_turn_nonce(conversation_id, compaction_fp.as_deref())
                .await;
            let (frozen_opening, frozen_strategy_skill, warm_patch) = session_openings
                .resolve_turn_memory(
                    conversation_id,
                    epoch,
                    || {
                        let memory = Arc::clone(&memory);
                        let skills = Arc::clone(&skills);
                        let org_id = principal.org_id;
                        async move {
                            let (opening, rev) =
                                memory.render_space_opening(org_id, space_id, None).await?;
                            let strategy_skill = load_space_memory_strategy_skill(
                                &memory, &skills, org_id, space_id,
                            )
                            .await;
                            Ok((opening.rendered_text, strategy_skill, rev))
                        }
                    },
                    |since_rev| {
                        let memory = Arc::clone(&memory);
                        let org_id = principal.org_id;
                        async move {
                            memory
                                .list_warm_patch_items(
                                    org_id,
                                    space_id,
                                    since_rev,
                                    MAX_WARM_PATCH_ITEMS as i64,
                                )
                                .await
                        }
                    },
                )
                .await;
            let warm_patch = merge_contact_warm_patch(
                chat.as_ref(),
                principal.org_id,
                conversation_id,
                warm_patch,
            )
            .await;
            let strategy_ref = frozen_strategy_skill
                .as_ref()
                .map(|(slug, md)| (slug.as_str(), md.as_str()));
            let gateway_messages = assemble_gateway_turn_messages(
                &nonce,
                space_id,
                strategy_ref,
                Some(frozen_opening.as_str()),
                warm_patch.as_deref(),
                messages,
            );

            let (gw_tx, mut gw_rx) = mpsc::channel::<StreamDelta>(64);
            let forwarder = tokio::spawn(async move {
                while let Some(delta) = gw_rx.recv().await {
                    let mapped = match delta {
                        StreamDelta::Text(t) => LlmStreamChunk::Text(t),
                        StreamDelta::Thinking(t) => LlmStreamChunk::Thinking(t),
                    };
                    if chunk_tx.send(mapped).await.is_err() {
                        break;
                    }
                }
            });

            let turn = core
                .gateway
                .stream_chat_with_events(
                    principal,
                    Some(space_id),
                    provider_id,
                    model_override,
                    reasoning_effort,
                    &gateway_messages,
                    &tools,
                    cancel,
                    gw_tx,
                )
                .await?;
            let _ = forwarder.await;

            let resolved_model = if turn.model.trim().is_empty() {
                effective_model
            } else {
                turn.model
            };
            Ok(LlmTurnOutput {
                content: turn.content,
                thinking: turn.thinking,
                tool_calls: turn
                    .tool_calls
                    .into_iter()
                    .map(|tc| LlmToolCall {
                        id: tc.id,
                        name: tc.name,
                        arguments: tc.arguments,
                    })
                    .collect(),
                usage: StreamUsage {
                    prompt_tokens: turn.usage.prompt_tokens,
                    completion_tokens: turn.usage.completion_tokens,
                    latency_ms: turn.usage.latency_ms,
                    context_window: turn.context_window.or_else(|| {
                        fdbase_core::gateway::context_window_for_model(&resolved_model)
                    }),
                    model: resolved_model,
                },
                finish_reason: turn.finish_reason,
            })
        })
    }

    fn resolve_space_skills_prompt<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        context_hint: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        let skills = Arc::clone(&self.skills);
        let hint = context_hint.map(str::to_string);
        Box::pin(async move {
            let list = skills
                .list_skills(principal.org_id, Some(space_id), None)
                .await?;
            Ok(format_space_skills_prompt(&list, hint.as_deref()))
        })
    }

    fn resolve_context_window<'a>(
        &'a self,
        principal: &'a Principal,
        _space_id: SpaceId,
        provider_id: Option<ProviderId>,
        model_override: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Option<u32>, AppError>> {
        let core = Arc::clone(&self.core);
        let override_owned = model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Box::pin(async move {
            if let Ok(providers) = core.gateway.list_providers(principal).await {
                let target_provider = provider_id
                    .and_then(|pid| providers.iter().find(|p| p.id == pid && p.enabled))
                    .or_else(|| providers.iter().find(|p| p.enabled && p.is_default))
                    .or_else(|| providers.iter().find(|p| p.enabled));
                if let Some(provider) = target_provider {
                    let effective_model = override_owned
                        .as_deref()
                        .unwrap_or(provider.default_model.trim());
                    if !effective_model.is_empty() {
                        if let Some(ov_win) = provider
                            .model_overrides
                            .get(effective_model)
                            .and_then(|o| o.context_window)
                        {
                            return Ok(Some(ov_win));
                        }
                        if let Some(inferred) =
                            fdbase_core::gateway::context_window_for_model(effective_model)
                        {
                            return Ok(Some(inferred));
                        }
                    }
                }
            }
            Ok(override_owned
                .as_deref()
                .and_then(fdbase_core::gateway::context_window_for_model))
        })
    }

    fn notify_compaction<'a>(&'a self, conversation_id: ConversationId) -> BoxFuture<'a, ()> {
        let this = self.clone();
        Box::pin(async move {
            let _ = this.bump_compaction_epoch(conversation_id).await;
        })
    }
}

impl ChatApprovalBridge for CoreChatBridge {
    fn request_approval<'a>(
        &'a self,
        principal: &'a Principal,
        req: CreateApprovalRequest,
    ) -> BoxFuture<'a, Result<ApprovalSummary, AppError>> {
        let core = Arc::clone(&self.core);
        Box::pin(async move { core.approvals.create_approval(principal, req).await })
    }
}

impl ChatEventBridge for CoreChatBridge {
    fn emit(&self, event: SystemEvent) {
        let _ = self.core.events.publish(event);
    }
}

impl ChatToolBridge for CoreChatBridge {
    fn list_tools(&self) -> Vec<ToolDescriptor> {
        self.tools.list_descriptors()
    }

    fn list_tools_for_space<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
    ) -> BoxFuture<'a, Result<Vec<ToolDescriptor>, AppError>> {
        let core = Arc::clone(&self.core);
        let tools = Arc::clone(&self.tools);
        Box::pin(async move {
            let enabled_modules = core
                .plugins
                .enabled_module_ids(principal.org_id, Some(space_id))
                .await?;
            let filtered = tools
                .list_descriptors()
                .into_iter()
                .filter(|desc| {
                    plugin_id_for_module(&desc.module_id).is_none()
                        || enabled_modules.contains(&desc.module_id)
                })
                .collect();
            Ok(filtered)
        })
    }

    fn invoke_tool<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        self.invoke_tool_in_conversation(principal, space_id, None, invocation)
    }

    fn invoke_tool_in_conversation<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        conversation_id: Option<ConversationId>,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let core = Arc::clone(&self.core);
        let tools = Arc::clone(&self.tools);
        let memory = Arc::clone(&self.memory);
        let session_openings = self.session_openings.clone();
        Box::pin(async move {
            let handler = tools.get(&invocation.tool_name).ok_or_else(|| {
                AppError::NotFound(format!("tool '{}' not found", invocation.tool_name))
            })?;
            let descriptor = handler.descriptor();
            let plugin_enabled = match plugin_id_for_module(&descriptor.module_id) {
                Some(plugin_id) => {
                    core.plugins
                        .is_plugin_enabled(principal.org_id, Some(space_id), plugin_id)
                        .await?
                }
                None => true,
            };
            let space_role = core
                .spaces
                .effective_space_role(principal, space_id)
                .await?;
            let ceiling = ToolScopeCeiling::new(
                plugin_enabled,
                ToolAccessLevel::from_space_role(space_role),
                ToolAccessLevel::Allow,
            );
            let output = tools
                .execute_with_ceiling(
                    &invocation.tool_name,
                    principal,
                    space_id,
                    invocation.arguments,
                    ceiling,
                    false,
                )
                .await?;

            if output.ok
                && matches!(
                    invocation.tool_name.as_str(),
                    "memory_ingest" | "memory_forget"
                )
                && let Some(conv_id) = conversation_id
                && let Ok(cfg) = memory.get_provider_config(principal.org_id, space_id).await
            {
                session_openings
                    .advance_announced_rev(conv_id, cfg.memory_rev)
                    .await;
            }

            Ok(output)
        })
    }
}
