//! Business service for `core.bots` (`fdbase-mod-bots`): Named Bots CRUD, Phase 3 Bot x Plugin
//! RBAC matrix, persistent threads with `?since_rev=` incremental sync, `@mention`/`@all`
//! concurrent fanout + deterministic final summarizer, and built-in `team` collaborative tasks.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::bots::{
    BotPluginAccessDecision, BotPluginBindingDto, BotSummary, BotTeamTaskDto, BotThreadMessageDto,
    BotThreadSummary, CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest,
    LocalHarnessBinding, PostBotThreadMessageRequest, PostBotThreadMessageResponse,
    SetBotPluginBindingsRequest, UpdateBotRequest, UpdateBotTeamTaskRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId};
use serde_json::{Value, json};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::domain::{
    LOCAL_HARNESS_BINDING_PLUGIN_ID, MAX_BINDINGS_PER_BOT, MAX_DESCRIPTION_CHARS,
    MAX_MESSAGE_CHARS, MAX_NAME_CHARS, MAX_RESULT_CHARS, MAX_SYSTEM_PROMPT_CHARS, MAX_TITLE_CHARS,
    evaluate_bot_plugin_access, extract_mentions, sanitize_capabilities, validate_bot_slug,
    validate_harness_engine, validate_local_harness_binding, validate_non_empty_text,
    validate_optional_text, validate_plugin_driver, validate_required_role,
    validate_team_task_transition,
};
use crate::repo::{
    BindingSpec, BotsRepo, InsertBotParams, InsertMessageParams, InsertTeamTaskParams,
    UpdateBotParams,
};

const MAX_RECENT_HISTORY_MESSAGES: usize = 20;

/// Boxed pinned future returned by [`BotReplyExecutor`] methods (avoids `async-trait`).
pub type BotReplyFuture<'a> = Pin<Box<dyn Future<Output = Result<String, AppError>> + Send + 'a>>;

/// Context passed to [`BotReplyExecutor::generate_bot_reply`] for a single targeted bot.
#[derive(Debug, Clone)]
pub struct BotReplyContext {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub thread_id: Uuid,
    pub bot: BotSummary,
    pub user_prompt: String,
    pub recent_history: Vec<BotThreadMessageDto>,
    pub allowed_plugins: Vec<BotPluginBindingDto>,
    pub reasoning_effort: Option<String>,
    pub sop_graph_json: Option<Value>,
}

/// Context passed to [`BotReplyExecutor::generate_summary`] when 2+ bots respond in a thread.
#[derive(Debug, Clone)]
pub struct BotSummaryContext {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub thread_id: Uuid,
    pub summarizer: BotSummary,
    pub user_prompt: String,
    pub bot_replies: Vec<(BotSummary, String)>,
    pub reasoning_effort: Option<String>,
}

/// Decoupled execution boundary for generating named bot replies and multi-bot summaries.
///
/// Implemented in `fdbase-server` to bridge to live org LLM providers while keeping
/// `fdbase-mod-bots` strictly isolated from `fdbase-core` (`no-cross-mod-dep`).
pub trait BotReplyExecutor: Send + Sync {
    fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a>;

    fn generate_summary<'a>(&'a self, ctx: BotSummaryContext) -> BotReplyFuture<'a>;
}

/// Clean deterministic fallback executor used when no live LLM provider is configured.
#[derive(Debug, Default, Clone, Copy)]
pub struct SyntheticBotReplyExecutor;

impl BotReplyExecutor for SyntheticBotReplyExecutor {
    fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
        Box::pin(async move { Ok(synthesize_bot_reply(&ctx.bot, &ctx.user_prompt)) })
    }

    fn generate_summary<'a>(&'a self, ctx: BotSummaryContext) -> BotReplyFuture<'a> {
        Box::pin(async move {
            Ok(synthesize_summary(
                &ctx.summarizer,
                &ctx.user_prompt,
                &ctx.bot_replies,
            ))
        })
    }
}

/// Production PG17 service for `core.bots`.
#[derive(Clone)]
pub struct BotsService {
    repo: BotsRepo,
    executor: Arc<dyn BotReplyExecutor>,
}

impl std::fmt::Debug for BotsService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BotsService")
            .field("repo", &self.repo)
            .finish_non_exhaustive()
    }
}

impl BotsService {
    #[must_use]
    pub fn new(db: DbPool) -> Self {
        Self::with_executor(db, Arc::new(SyntheticBotReplyExecutor))
    }

    #[must_use]
    pub fn with_executor(db: DbPool, executor: Arc<dyn BotReplyExecutor>) -> Self {
        Self {
            repo: BotsRepo::new(db),
            executor,
        }
    }

    /// Returns a cloned service sharing the same repository but wired to a custom executor.
    #[must_use]
    pub fn with_executor_override(&self, executor: Arc<dyn BotReplyExecutor>) -> Self {
        Self {
            repo: self.repo.clone(),
            executor,
        }
    }

    #[must_use]
    pub(crate) const fn repo(&self) -> &BotsRepo {
        &self.repo
    }

    // ---- Named Bots CRUD ----

    pub async fn list_bots(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        enabled_only: bool,
    ) -> Result<Vec<BotSummary>, AppError> {
        self.repo
            .list_bots(principal.org_id, space_id, enabled_only)
            .await
    }

    pub async fn get_bot(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
    ) -> Result<BotSummary, AppError> {
        self.repo.get_bot(principal.org_id, space_id, bot_id).await
    }

    pub async fn create_bot(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: CreateBotRequest,
    ) -> Result<BotSummary, AppError> {
        let slug = validate_bot_slug(&req.slug)?;
        let name = validate_non_empty_text(&req.name, "name", MAX_NAME_CHARS)?;
        let description =
            validate_optional_text(req.description, "description", MAX_DESCRIPTION_CHARS)?
                .unwrap_or_default();
        let avatar_emoji = validate_optional_text(req.avatar_emoji, "avatar_emoji", 32)?;
        let system_prompt =
            validate_optional_text(req.system_prompt, "system_prompt", MAX_SYSTEM_PROMPT_CHARS)?
                .unwrap_or_default();
        let local_harness_binding = req
            .local_harness_binding
            .as_ref()
            .map(validate_local_harness_binding)
            .transpose()?;
        let harness_engine = match req.harness_engine {
            Some(raw) => validate_harness_engine(Some(raw))?,
            None => match local_harness_binding.as_ref() {
                Some(binding) => binding.harness.as_str().to_string(),
                None => validate_harness_engine(None)?,
            },
        };
        let model = validate_optional_text(req.model, "model", 128)?;
        let enabled = req.enabled.unwrap_or(true);

        self.repo
            .insert_bot(InsertBotParams {
                org_id: principal.org_id,
                space_id,
                slug,
                name,
                description,
                avatar_emoji,
                system_prompt,
                harness_engine,
                local_harness_binding,
                model,
                enabled,
                created_by: principal.user_id,
            })
            .await
    }

    pub async fn update_bot(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
        req: UpdateBotRequest,
    ) -> Result<BotSummary, AppError> {
        let existing = self
            .repo
            .get_bot(principal.org_id, space_id, bot_id)
            .await?;
        let name = match req.name {
            Some(v) => validate_non_empty_text(&v, "name", MAX_NAME_CHARS)?,
            None => existing.name,
        };
        let description = match req.description {
            Some(v) => validate_optional_text(Some(v), "description", MAX_DESCRIPTION_CHARS)?
                .unwrap_or_default(),
            None => existing.description,
        };
        let avatar_emoji = match req.avatar_emoji {
            Some(v) => validate_optional_text(Some(v), "avatar_emoji", 32)?,
            None => existing.avatar_emoji,
        };
        let system_prompt = match req.system_prompt {
            Some(v) => validate_optional_text(Some(v), "system_prompt", MAX_SYSTEM_PROMPT_CHARS)?
                .unwrap_or_default(),
            None => existing.system_prompt,
        };
        let (local_harness_binding, update_local_harness_binding) = match req.local_harness_binding
        {
            Some(raw) => (Some(validate_local_harness_binding(&raw)?), true),
            None => (existing.local_harness_binding, false),
        };
        let harness_engine = match req.harness_engine {
            Some(v) => validate_harness_engine(Some(v))?,
            None => existing.harness_engine,
        };
        let model = match req.model {
            Some(v) => validate_optional_text(Some(v), "model", 128)?,
            None => existing.model,
        };
        let enabled = req.enabled.unwrap_or(existing.enabled);

        self.repo
            .update_bot(UpdateBotParams {
                org_id: principal.org_id,
                space_id,
                bot_id,
                name,
                description,
                avatar_emoji,
                system_prompt,
                harness_engine,
                local_harness_binding,
                update_local_harness_binding,
                model,
                enabled,
            })
            .await
    }

    /// Sets or clears a bot's local compute-node harness binding, synchronizing `harness_engine`
    /// when a binding is configured.
    pub async fn update_local_harness_binding(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
        binding: Option<LocalHarnessBinding>,
    ) -> Result<BotSummary, AppError> {
        let validated = binding
            .as_ref()
            .map(validate_local_harness_binding)
            .transpose()?;
        let sync_engine = validated.as_ref().map(|b| b.harness.as_str());
        self.repo
            .set_local_harness_binding(
                principal.org_id,
                space_id,
                bot_id,
                validated.as_ref(),
                sync_engine,
            )
            .await
    }

    pub async fn delete_bot(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
    ) -> Result<(), AppError> {
        self.repo
            .delete_bot(principal.org_id, space_id, bot_id)
            .await
    }

    // ---- Phase 3 Bot x Plugin RBAC Matrix ----

    pub async fn list_plugin_bindings(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
    ) -> Result<Vec<BotPluginBindingDto>, AppError> {
        let _ = self
            .repo
            .get_bot(principal.org_id, space_id, bot_id)
            .await?;
        self.repo
            .list_plugin_bindings(principal.org_id, bot_id)
            .await
    }

    pub async fn set_plugin_bindings(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
        req: SetBotPluginBindingsRequest,
    ) -> Result<Vec<BotPluginBindingDto>, AppError> {
        let _ = self
            .repo
            .get_bot(principal.org_id, space_id, bot_id)
            .await?;
        if req.bindings.len() > MAX_BINDINGS_PER_BOT {
            return Err(AppError::BadRequest(format!(
                "a bot cannot have more than {MAX_BINDINGS_PER_BOT} plugin bindings"
            )));
        }

        let mut seen_plugins = HashSet::with_capacity(req.bindings.len());
        let mut specs = Vec::with_capacity(req.bindings.len());
        for item in req.bindings {
            let plugin_id = validate_non_empty_text(&item.plugin_id, "plugin_id", 128)?;
            if plugin_id == LOCAL_HARNESS_BINDING_PLUGIN_ID {
                return Err(AppError::BadRequest(
                    "plugin_id '__local_harness_binding__' is reserved for internal harness metadata"
                        .into(),
                ));
            }
            if !seen_plugins.insert(plugin_id.clone()) {
                return Err(AppError::BadRequest(format!(
                    "duplicate plugin_id '{plugin_id}' in bindings request"
                )));
            }
            let plugin_driver = validate_plugin_driver(&item.plugin_driver)?;
            let allowed_capabilities = sanitize_capabilities(&item.allowed_capabilities)?;
            let required_role = validate_required_role(item.required_role)?;
            specs.push(BindingSpec {
                plugin_id,
                plugin_driver,
                allowed_capabilities,
                required_role,
                hitl_required: item.hitl_required.unwrap_or(true),
                enabled: item.enabled.unwrap_or(true),
            });
        }

        self.repo
            .replace_plugin_bindings(principal.org_id, bot_id, &specs)
            .await
    }

    pub async fn evaluate_plugin_access(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        bot_id: Uuid,
        plugin_id: &str,
        capability: &str,
    ) -> Result<BotPluginAccessDecision, AppError> {
        let _ = self
            .repo
            .get_bot(principal.org_id, space_id, bot_id)
            .await?;
        let bindings = self
            .repo
            .list_plugin_bindings(principal.org_id, bot_id)
            .await?;
        Ok(evaluate_bot_plugin_access(
            &bindings,
            principal.role,
            plugin_id,
            capability,
        ))
    }

    // ---- Persistent Threads & Messages (?since_rev=) ----

    pub async fn list_threads(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<BotThreadSummary>, AppError> {
        self.repo.list_threads(principal.org_id, space_id).await
    }

    pub async fn get_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
    ) -> Result<BotThreadSummary, AppError> {
        self.repo
            .get_thread(principal.org_id, space_id, thread_id)
            .await
    }

    pub async fn create_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: CreateBotThreadRequest,
    ) -> Result<BotThreadSummary, AppError> {
        let title = validate_non_empty_text(&req.title, "title", MAX_TITLE_CHARS)?;

        // Deduplicate participants and validate all referenced bots belong to this space.
        let space_bots = self
            .repo
            .list_bots(principal.org_id, space_id, false)
            .await?;
        let valid_ids: HashSet<Uuid> = space_bots.iter().map(|b| b.id).collect();

        let mut seen = HashSet::new();
        let mut participants = Vec::new();
        for bot_id in req.participant_bot_ids {
            if !valid_ids.contains(&bot_id) {
                return Err(AppError::BadRequest(format!(
                    "participant bot '{bot_id}' does not exist in space '{space_id}'"
                )));
            }
            if seen.insert(bot_id) {
                participants.push(bot_id);
            }
        }

        if let Some(sum_id) = req.summarizer_bot_id
            && !valid_ids.contains(&sum_id)
        {
            return Err(AppError::BadRequest(format!(
                "summarizer bot '{sum_id}' does not exist in space '{space_id}'"
            )));
        }

        self.repo
            .insert_thread(
                principal.org_id,
                space_id,
                &title,
                &participants,
                req.summarizer_bot_id,
                principal.user_id,
            )
            .await
    }

    pub async fn delete_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
    ) -> Result<(), AppError> {
        self.repo
            .delete_thread(principal.org_id, space_id, thread_id)
            .await
    }

    pub async fn list_thread_messages(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        since_rev: Option<i64>,
    ) -> Result<Vec<BotThreadMessageDto>, AppError> {
        let _ = self
            .repo
            .get_thread(principal.org_id, space_id, thread_id)
            .await?;
        self.repo
            .list_messages(principal.org_id, thread_id, since_rev)
            .await
    }

    /// Posts a user message to a thread, fans out `@mention` / `@all` replies concurrently,
    /// appends a deterministic final summarizer message when 2+ bots respond, and returns all
    /// newly persisted messages with the updated monotonic `rev`.
    pub async fn post_thread_message(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        req: PostBotThreadMessageRequest,
    ) -> Result<PostBotThreadMessageResponse, AppError> {
        self.post_thread_message_with_sop(principal, space_id, thread_id, req, None)
            .await
    }

    pub(crate) async fn post_thread_message_with_sop(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        req: PostBotThreadMessageRequest,
        sop_graph_json: Option<Value>,
    ) -> Result<PostBotThreadMessageResponse, AppError> {
        let content = validate_non_empty_text(&req.content, "content", MAX_MESSAGE_CHARS)?;
        let reasoning_effort = req
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let thread = self
            .repo
            .get_thread(principal.org_id, space_id, thread_id)
            .await?;

        let enabled_bots = self
            .repo
            .list_bots(principal.org_id, space_id, true)
            .await?;
        // If the thread defines explicit participants, scope @all / mentions to those participants
        // (while still allowing any enabled bot in the space if participant_bot_ids is empty).
        let candidate_bots: Vec<BotSummary> = if thread.participant_bot_ids.is_empty() {
            enabled_bots
        } else {
            let allowed: HashSet<Uuid> = thread.participant_bot_ids.iter().copied().collect();
            enabled_bots
                .into_iter()
                .filter(|b| allowed.contains(&b.id))
                .collect()
        };

        let plan = extract_mentions(&content, &candidate_bots, thread.summarizer_bot_id);

        let mut recent_history = self
            .repo
            .list_messages(principal.org_id, thread_id, None)
            .await?;
        if recent_history.len() > MAX_RECENT_HISTORY_MESSAGES {
            let drain_count = recent_history
                .len()
                .saturating_sub(MAX_RECENT_HISTORY_MESSAGES);
            recent_history.drain(..drain_count);
        }

        // Concurrent reply generation across all targeted bots, preserving deterministic order.
        let mut join_set: JoinSet<Result<(usize, BotSummary, String), AppError>> = JoinSet::new();
        for (idx, bot) in plan.target_bots.iter().cloned().enumerate() {
            let repo = self.repo.clone();
            let executor = Arc::clone(&self.executor);
            let org_id = principal.org_id;
            let prompt_content = content.clone();
            let history_snapshot = recent_history.clone();
            let effort_snapshot = reasoning_effort.clone();
            let sop_snapshot = sop_graph_json.clone();
            join_set.spawn(async move {
                let allowed_plugins = repo
                    .list_plugin_bindings(org_id, bot.id)
                    .await?
                    .into_iter()
                    .filter(|b| b.enabled)
                    .collect();
                let reply = executor
                    .generate_bot_reply(BotReplyContext {
                        org_id,
                        space_id,
                        thread_id,
                        bot: bot.clone(),
                        user_prompt: prompt_content,
                        recent_history: history_snapshot,
                        allowed_plugins,
                        reasoning_effort: effort_snapshot,
                        sop_graph_json: sop_snapshot,
                    })
                    .await?;
                Ok((idx, bot, reply))
            });
        }

        let mut ordered_replies: Vec<(usize, BotSummary, String)> =
            Vec::with_capacity(plan.target_bots.len());
        while let Some(res) = join_set.join_next().await {
            let item = res.map_err(|err| {
                AppError::Internal(format!("concurrent bot dispatch task failed: {err}"))
            })??;
            ordered_replies.push(item);
        }
        ordered_replies.sort_by_key(|(idx, _, _)| *idx);

        let mut batch = Vec::with_capacity(1 + ordered_replies.len() + 1);
        batch.push(InsertMessageParams {
            org_id: principal.org_id,
            thread_id,
            sender_type: "user",
            sender_user_id: Some(principal.user_id),
            sender_bot_id: None,
            content: content.clone(),
            mentioned_bot_slugs: plan.mentioned_slugs.clone(),
            is_summary: false,
        });

        for (_, bot, reply_text) in &ordered_replies {
            batch.push(InsertMessageParams {
                org_id: principal.org_id,
                thread_id,
                sender_type: "bot",
                sender_user_id: None,
                sender_bot_id: Some(bot.id),
                content: reply_text.clone(),
                mentioned_bot_slugs: Vec::new(),
                is_summary: false,
            });
        }

        let has_summary = if let Some(summarizer) = plan.summarizer_bot.as_ref() {
            let bot_replies: Vec<(BotSummary, String)> = ordered_replies
                .iter()
                .map(|(_, bot, reply)| (bot.clone(), reply.clone()))
                .collect();
            let summary_text = self
                .executor
                .generate_summary(BotSummaryContext {
                    org_id: principal.org_id,
                    space_id,
                    thread_id,
                    summarizer: summarizer.clone(),
                    user_prompt: content.clone(),
                    bot_replies,
                    reasoning_effort: reasoning_effort.clone(),
                })
                .await?;
            batch.push(InsertMessageParams {
                org_id: principal.org_id,
                thread_id,
                sender_type: "bot",
                sender_user_id: None,
                sender_bot_id: Some(summarizer.id),
                content: summary_text,
                mentioned_bot_slugs: Vec::new(),
                is_summary: true,
            });
            true
        } else {
            false
        };

        let (mut inserted, final_rev) = self
            .repo
            .append_messages(principal.org_id, space_id, thread_id, batch)
            .await?;

        let summary_message = if has_summary { inserted.pop() } else { None };
        if inserted.is_empty() {
            return Err(AppError::Internal(
                "append_messages returned empty batch unexpectedly".into(),
            ));
        }
        let user_message = inserted.remove(0);
        let dispatched_bot_replies = inserted;

        Ok(PostBotThreadMessageResponse {
            user_message,
            dispatched_bot_replies,
            summary_message,
            rev: final_rev,
        })
    }

    // ---- Built-in `team` MCP Tasks ----

    pub async fn list_team_tasks(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        status: Option<&str>,
        to_bot_id: Option<Uuid>,
        thread_id: Option<Uuid>,
    ) -> Result<Vec<BotTeamTaskDto>, AppError> {
        let normalized_status = match status {
            Some(s) if !s.trim().is_empty() => Some(validate_team_task_transition(s, s)?),
            _ => None,
        };
        self.repo
            .list_team_tasks(
                principal.org_id,
                space_id,
                normalized_status.as_deref(),
                to_bot_id,
                thread_id,
            )
            .await
    }

    pub async fn create_team_task(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: CreateBotTeamTaskRequest,
    ) -> Result<BotTeamTaskDto, AppError> {
        let title = validate_non_empty_text(&req.title, "title", MAX_TITLE_CHARS)?;

        // Verify target bot (and optional source bot / thread) belong to the same space.
        let _ = self
            .repo
            .get_bot(principal.org_id, space_id, req.to_bot_id)
            .await?;
        if let Some(from_id) = req.from_bot_id {
            let _ = self
                .repo
                .get_bot(principal.org_id, space_id, from_id)
                .await?;
        }
        if let Some(tid) = req.thread_id {
            let _ = self
                .repo
                .get_thread(principal.org_id, space_id, tid)
                .await?;
        }

        let payload = req.payload.unwrap_or_else(|| json!({}));
        if !payload.is_object() {
            return Err(AppError::BadRequest(
                "team task payload must be a JSON object".into(),
            ));
        }

        self.repo
            .insert_team_task(InsertTeamTaskParams {
                org_id: principal.org_id,
                space_id,
                thread_id: req.thread_id,
                from_bot_id: req.from_bot_id,
                to_bot_id: req.to_bot_id,
                title,
                payload,
                created_by: principal.user_id,
            })
            .await
    }

    pub async fn update_team_task(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        task_id: Uuid,
        req: UpdateBotTeamTaskRequest,
    ) -> Result<BotTeamTaskDto, AppError> {
        let existing = self
            .repo
            .get_team_task(principal.org_id, space_id, task_id)
            .await?;

        let next_status = match req.status {
            Some(ref target) => validate_team_task_transition(&existing.status, target)?,
            None => existing.status,
        };
        let next_result = match req.result_text {
            Some(v) => validate_optional_text(Some(v), "result_text", MAX_RESULT_CHARS)?,
            None => existing.result_text,
        };

        self.repo
            .update_team_task(
                principal.org_id,
                space_id,
                task_id,
                &next_status,
                next_result.as_deref(),
            )
            .await
    }
}

fn synthesize_bot_reply(bot: &BotSummary, user_content: &str) -> String {
    let model_label = bot.model.as_deref().unwrap_or("default");
    let preview: String = user_content.chars().take(160).collect();
    if bot.system_prompt.is_empty() {
        format!(
            "[@{} · {} / {}] Acknowledged request: \"{}\"",
            bot.slug, bot.harness_engine, model_label, preview
        )
    } else {
        let role_hint: String = bot.system_prompt.chars().take(80).collect();
        format!(
            "[@{} · {} / {}] ({}) Acknowledged request: \"{}\"",
            bot.slug, bot.harness_engine, model_label, role_hint, preview
        )
    }
}

fn synthesize_summary(
    summarizer: &BotSummary,
    user_content: &str,
    replies: &[(BotSummary, String)],
) -> String {
    let responders: Vec<String> = replies
        .iter()
        .map(|(bot, _)| format!("@{}", bot.slug))
        .collect();
    let preview: String = user_content.chars().take(120).collect();
    format!(
        "[Summary by @{}] Consolidated {} bot response(s) ({}) for: \"{}\"",
        summarizer.slug,
        replies.len(),
        responders.join(", "),
        preview
    )
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::UserId;

    use super::*;

    fn sample_bot(slug: &str, name: &str, prompt: &str) -> BotSummary {
        let now = Utc::now();
        BotSummary {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            slug: slug.to_string(),
            name: name.to_string(),
            description: String::new(),
            avatar_emoji: None,
            system_prompt: prompt.to_string(),
            harness_engine: "react".to_string(),
            local_harness_binding: None,
            model: Some("gpt-4o-mini".to_string()),
            enabled: true,
            created_by: UserId::new(),
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn synthetic_executor_produces_deterministic_reply_and_summary() {
        let executor = SyntheticBotReplyExecutor;
        let arch = sample_bot("architect", "Architect", "Design clean Rust systems");
        let rev = sample_bot("reviewer", "Reviewer", "");

        let thread_id = Uuid::new_v4();
        let reply = executor
            .generate_bot_reply(BotReplyContext {
                org_id: arch.org_id,
                space_id: arch.space_id,
                thread_id,
                bot: arch.clone(),
                user_prompt: "@all review architecture".to_string(),
                recent_history: Vec::new(),
                allowed_plugins: Vec::new(),
                reasoning_effort: None,
                sop_graph_json: None,
            })
            .await;
        assert!(reply.is_ok());
        let reply_text = reply.unwrap_or_default();
        assert!(reply_text.contains("@architect"));
        assert!(reply_text.contains("Design clean Rust systems"));

        let summary = executor
            .generate_summary(BotSummaryContext {
                org_id: arch.org_id,
                space_id: arch.space_id,
                thread_id,
                summarizer: rev.clone(),
                user_prompt: "@all review architecture".to_string(),
                bot_replies: vec![(arch, reply_text), (rev, "Looks solid".to_string())],
                reasoning_effort: None,
            })
            .await;
        assert!(summary.is_ok());
        let summary_text = summary.unwrap_or_default();
        assert!(summary_text.contains("[Summary by @reviewer]"));
        assert!(summary_text.contains("@architect, @reviewer"));
    }
}
