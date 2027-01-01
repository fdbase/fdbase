//! Business service for `core.bots` (`fdbase-mod-bots`): Named Bots CRUD, Phase 3 Bot x Plugin
//! RBAC matrix, persistent threads with `?since_rev=` incremental sync, `@mention`/`@all`
//! concurrent fanout + deterministic final summarizer, and built-in `team` collaborative tasks.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{
    BotMessageAttachmentDto, BotPluginAccessDecision, BotPluginBindingDto, BotSummary,
    BotThreadMessageDto, BotThreadSummary, CreateBotRequest, CreateBotThreadRequest,
    LocalHarnessBinding, PostBotThreadMessageRequest, PostBotThreadMessageResponse,
    SetBotPluginBindingsRequest, UpdateBotRequest,
};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, UserId};
use serde_json::Value;
use std::sync::Mutex;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::domain::{
    DEFAULT_BOT_REPLY_TIMEOUT_SECS, GroupRoutingMode, LOCAL_HARNESS_BINDING_PLUGIN_ID,
    MAX_BINDINGS_PER_BOT, MAX_DESCRIPTION_CHARS, MAX_MESSAGE_CHARS, MAX_NAME_CHARS,
    MAX_SYSTEM_PROMPT_CHARS, MAX_TITLE_CHARS, evaluate_bot_plugin_access, find_last_speaker_bot_id,
    find_pending_approval_bot_id, plan_group_routing, sanitize_capabilities, synthesize_bot_reply,
    synthesize_summary, validate_bot_slug, validate_harness_engine, validate_local_harness_binding,
    validate_non_empty_text, validate_optional_text, validate_plugin_driver,
    validate_required_role,
};
use crate::repo::{BindingSpec, BotsRepo, InsertBotParams, InsertMessageParams, UpdateBotParams};
pub use crate::service_dispatch::{
    execute_group_turn_dispatch, execute_group_turn_dispatch_with_ceiling,
};

pub(crate) const MAX_RECENT_HISTORY_MESSAGES: usize = 20;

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
    pub acting_user_id: Option<UserId>,
    pub model_override: Option<String>,
    pub attachments: Vec<BotMessageAttachmentDto>,
    pub cancel_token: CancellationToken,
    pub trust_ceiling: Option<TrustCeiling>,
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

/// Outcome of orchestrating a single group-chat user turn across targeted bots.
#[derive(Debug, Clone)]
pub struct GroupTurnDispatchResult {
    /// Parallel (or single-bot) replies in deterministic order.
    pub parallel_replies: Vec<(BotSummary, String)>,
    /// Optional final fusion summary reply from `summarizer_bot`.
    pub summary_reply: Option<(BotSummary, String)>,
    /// Slugs of parallel bots that timed out or failed without blocking summary.
    pub failed_bot_slugs: Vec<String>,
    /// True when an unmentioned turn cascaded `(pass)` across all candidate bots.
    pub all_passed: bool,
    /// True when the turn was cancelled mid-execution via `cancel_token`.
    pub cancelled: bool,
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

/// Active per-thread cancellation entry keyed by thread ID.
#[derive(Debug, Clone)]
struct ActiveThreadRun {
    run_id: Uuid,
    cancel_token: CancellationToken,
}

/// RAII guard that unregisters a thread's active cancellation token on completion or drop.
struct ActiveThreadRunGuard {
    active_runs: Arc<Mutex<HashMap<Uuid, ActiveThreadRun>>>,
    thread_id: Uuid,
    run_id: Uuid,
}

impl Drop for ActiveThreadRunGuard {
    fn drop(&mut self) {
        let mut guard = self.active_runs.locked();
        if guard
            .get(&self.thread_id)
            .is_some_and(|entry| entry.run_id == self.run_id)
        {
            guard.remove(&self.thread_id);
        }
    }
}

/// Production PG17 service for `core.bots`.
#[derive(Clone)]
pub struct BotsService {
    repo: BotsRepo,
    executor: Arc<dyn BotReplyExecutor>,
    bot_reply_timeout: Duration,
    active_runs: Arc<Mutex<HashMap<Uuid, ActiveThreadRun>>>,
}

impl std::fmt::Debug for BotsService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BotsService")
            .field("repo", &self.repo)
            .field("bot_reply_timeout", &self.bot_reply_timeout)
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
            bot_reply_timeout: Duration::from_secs(DEFAULT_BOT_REPLY_TIMEOUT_SECS),
            active_runs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns a cloned service sharing the same repository and active-run cancellation registry,
    /// wired to a custom executor.
    #[must_use]
    pub fn with_executor_override(&self, executor: Arc<dyn BotReplyExecutor>) -> Self {
        Self {
            repo: self.repo.clone(),
            executor,
            bot_reply_timeout: self.bot_reply_timeout,
            active_runs: Arc::clone(&self.active_runs),
        }
    }

    /// Returns a reference to the configured [`BotReplyExecutor`].
    #[must_use]
    pub fn executor(&self) -> Arc<dyn BotReplyExecutor> {
        Arc::clone(&self.executor)
    }

    /// Overrides the per-bot reply timeout used during concurrent group fanout (default: 90s).
    #[must_use]
    pub const fn with_reply_timeout(mut self, timeout: Duration) -> Self {
        self.bot_reply_timeout = timeout;
        self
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

    /// Sets or clears a bot's local compute-node harness binding, synchronizing `harness_engine`.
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

    /// Cancels any active bot execution run for `thread_id`. Returns `true` if a run was active.
    pub async fn cancel_thread_run(&self, thread_id: Uuid) -> bool {
        let removed = self.active_runs.locked().remove(&thread_id);
        if let Some(entry) = removed {
            entry.cancel_token.cancel();
            true
        } else {
            false
        }
    }

    /// Cancels all active bot execution runs across all threads (invoked during graceful shutdown).
    pub async fn cancel_all_runs(&self) {
        let entries: Vec<ActiveThreadRun> = self
            .active_runs
            .locked()
            .drain()
            .map(|(_, entry)| entry)
            .collect();
        for entry in entries {
            entry.cancel_token.cancel();
        }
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
        self.post_thread_message_with_sop_and_ceiling(
            principal,
            space_id,
            thread_id,
            req,
            sop_graph_json,
            None,
        )
        .await
    }

    pub(crate) async fn post_thread_message_with_sop_and_ceiling(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        thread_id: Uuid,
        req: PostBotThreadMessageRequest,
        sop_graph_json: Option<Value>,
        trust_ceiling: Option<TrustCeiling>,
    ) -> Result<PostBotThreadMessageResponse, AppError> {
        let content = validate_non_empty_text(&req.content, "content", MAX_MESSAGE_CHARS)?;
        let reasoning_effort = req
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let model_override = req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let attachments = req.attachments;
        let thread = self
            .repo
            .get_thread(principal.org_id, space_id, thread_id)
            .await?;

        let enabled_bots = self
            .repo
            .list_bots(principal.org_id, space_id, true)
            .await?;
        let candidate_bots: Vec<BotSummary> = if thread.participant_bot_ids.is_empty() {
            let mut sorted = enabled_bots;
            sorted.sort_by(|a, b| a.slug.cmp(&b.slug).then_with(|| a.id.cmp(&b.id)));
            sorted
        } else {
            let by_id: HashMap<Uuid, BotSummary> =
                enabled_bots.into_iter().map(|b| (b.id, b)).collect();
            thread
                .participant_bot_ids
                .iter()
                .filter_map(|id| by_id.get(id).cloned())
                .collect()
        };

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

        let pending_approval_bot_id =
            find_pending_approval_bot_id(&recent_history, &candidate_bots);
        let last_speaker_bot_id = find_last_speaker_bot_id(&recent_history, &candidate_bots);
        let plan = plan_group_routing(
            &content,
            &candidate_bots,
            thread.summarizer_bot_id,
            pending_approval_bot_id,
            last_speaker_bot_id,
        );

        let mut plugins_by_bot: HashMap<Uuid, Vec<BotPluginBindingDto>> = HashMap::new();
        let bots_to_load = if plan.routing_mode == GroupRoutingMode::UnmentionedFallback {
            &plan.fallback_chain
        } else {
            &plan.target_bots
        };
        for bot in bots_to_load {
            let allowed_plugins = self
                .repo
                .list_plugin_bindings(principal.org_id, bot.id)
                .await?
                .into_iter()
                .filter(|b| b.enabled)
                .collect();
            plugins_by_bot.insert(bot.id, allowed_plugins);
        }

        // Persist the user message FIRST before dispatching bots so refreshing mid-stream
        // or cancelling execution never loses the user's message.
        let (mut user_inserted, user_rev) = self
            .repo
            .append_messages(
                principal.org_id,
                space_id,
                thread_id,
                vec![InsertMessageParams {
                    org_id: principal.org_id,
                    thread_id,
                    sender_type: "user",
                    sender_user_id: Some(principal.user_id),
                    sender_bot_id: None,
                    content: content.clone(),
                    mentioned_bot_slugs: plan.mentioned_slugs.clone(),
                    is_summary: false,
                }],
            )
            .await?;
        let user_message = user_inserted.pop().ok_or_else(|| {
            AppError::Internal("append_messages returned empty batch for user message".into())
        })?;

        let run_id = Uuid::new_v4();
        let cancel_token = CancellationToken::new();
        {
            let mut guard = self.active_runs.locked();
            if let Some(prev) = guard.insert(
                thread_id,
                ActiveThreadRun {
                    run_id,
                    cancel_token: cancel_token.clone(),
                },
            ) {
                prev.cancel_token.cancel();
            }
        }
        let _run_guard = ActiveThreadRunGuard {
            active_runs: Arc::clone(&self.active_runs),
            thread_id,
            run_id,
        };

        let dispatch = execute_group_turn_dispatch_with_ceiling(
            Arc::clone(&self.executor),
            &plan,
            principal.org_id,
            space_id,
            thread_id,
            &content,
            &recent_history,
            &plugins_by_bot,
            reasoning_effort,
            sop_graph_json,
            Some(principal.user_id),
            model_override,
            attachments,
            cancel_token,
            self.bot_reply_timeout,
            trust_ceiling,
        )
        .await?;

        // Bot replies are NEVER re-scanned for `@slug` mentions (zero secondary fanout).
        let bot_msg = |bot_id, text, is_summary| InsertMessageParams {
            org_id: principal.org_id,
            thread_id,
            sender_type: "bot",
            sender_user_id: None,
            sender_bot_id: Some(bot_id),
            content: text,
            mentioned_bot_slugs: Vec::new(),
            is_summary,
        };
        let mut bot_batch = Vec::with_capacity(dispatch.parallel_replies.len() + 1);
        for (bot, reply_text) in dispatch.parallel_replies {
            bot_batch.push(bot_msg(bot.id, reply_text, false));
        }
        let has_summary = dispatch.summary_reply.is_some();
        if let Some((summarizer, summary_text)) = dispatch.summary_reply {
            bot_batch.push(bot_msg(summarizer.id, summary_text, true));
        }

        if bot_batch.is_empty() {
            return Ok(PostBotThreadMessageResponse {
                user_message,
                dispatched_bot_replies: Vec::new(),
                summary_message: None,
                rev: user_rev,
            });
        }

        let (mut inserted_bots, final_rev) = self
            .repo
            .append_messages(principal.org_id, space_id, thread_id, bot_batch)
            .await?;

        let summary_message = if has_summary {
            inserted_bots.pop()
        } else {
            None
        };

        Ok(PostBotThreadMessageResponse {
            user_message,
            dispatched_bot_replies: inserted_bots,
            summary_message,
            rev: final_rev,
        })
    }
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
                acting_user_id: None,
                model_override: None,
                attachments: Vec::new(),
                cancel_token: CancellationToken::new(),
                trust_ceiling: None,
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

    struct ScriptedGroupExecutor {
        replies: HashMap<String, (Duration, String)>,
        summary_reply: String,
        reply_calls: std::sync::Mutex<Vec<(String, String)>>,
        summary_calls: std::sync::Mutex<Vec<String>>,
    }

    impl BotReplyExecutor for ScriptedGroupExecutor {
        fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
            use fdbase_proto::sync::LockExt;
            let entry = self.replies.get(&ctx.bot.slug).cloned();
            self.reply_calls
                .locked()
                .push((ctx.bot.slug.clone(), ctx.user_prompt.clone()));
            Box::pin(async move {
                if let Some((delay, text)) = entry {
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    return Ok(text);
                }
                Ok(format!("reply from @{}", ctx.bot.slug))
            })
        }

        fn generate_summary<'a>(&'a self, ctx: BotSummaryContext) -> BotReplyFuture<'a> {
            use fdbase_proto::sync::LockExt;
            self.summary_calls
                .locked()
                .push(ctx.summarizer.slug.clone());
            let out = self.summary_reply.clone();
            Box::pin(async move { Ok(out) })
        }
    }

    #[tokio::test]
    async fn three_bot_group_chat_emits_three_messages_and_timeout_does_not_block_summary() {
        let a = sample_bot("alpha", "Alpha", "");
        let b = sample_bot("beta", "Beta", "");
        let c = sample_bot("gamma", "Gamma", "");
        let bots = vec![a.clone(), b.clone(), c.clone()];

        let plan = plan_group_routing("@alpha @beta @gamma 请评审方案", &bots, None, None, None);
        assert_eq!(plan.target_bots.len(), 2);
        assert_eq!(
            plan.summarizer_bot.as_ref().map(|x| x.slug.as_str()),
            Some("gamma")
        );

        let mut replies = HashMap::new();
        replies.insert(
            "alpha".to_string(),
            (Duration::from_millis(5), "Alpha view".to_string()),
        );
        replies.insert(
            "beta".to_string(),
            (Duration::from_secs(5), "Too late".to_string()),
        );

        let exec = Arc::new(ScriptedGroupExecutor {
            replies,
            summary_reply: "Gamma fused conclusion".to_string(),
            reply_calls: std::sync::Mutex::new(Vec::new()),
            summary_calls: std::sync::Mutex::new(Vec::new()),
        });

        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            a.org_id,
            a.space_id,
            Uuid::new_v4(),
            "@alpha @beta @gamma 请评审方案",
            &[],
            &HashMap::new(),
            None,
            None,
            None,
            None,
            Vec::new(),
            CancellationToken::new(),
            Duration::from_millis(40),
        )
        .await;
        assert!(res.is_ok());
        let Ok(out) = res else {
            return;
        };

        // Total bot messages = 2 parallel + 1 summary = 3 (not 4)
        assert_eq!(out.parallel_replies.len(), 2);
        assert!(out.summary_reply.is_some());
        assert_eq!(out.failed_bot_slugs, vec!["beta"]);
        assert!(out.parallel_replies[1].1.contains("响应超时"));
        assert_eq!(
            out.summary_reply.as_ref().map(|(bot, _)| bot.slug.as_str()),
            Some("gamma")
        );

        use fdbase_proto::sync::LockExt;
        let reply_calls = exec.reply_calls.locked().clone();
        assert_eq!(reply_calls.len(), 2);
        assert!(reply_calls.iter().all(|(slug, _)| slug != "gamma"));
        assert!(
            reply_calls
                .iter()
                .all(|(_, prompt)| prompt.contains("Lead with unique facts"))
        );
        let sum_calls = exec.summary_calls.locked().clone();
        assert_eq!(sum_calls, vec!["gamma"]);
    }

    #[tokio::test]
    async fn bot_reply_containing_at_other_never_triggers_secondary_fanout() {
        let a = sample_bot("alpha", "Alpha", "");
        let b = sample_bot("beta", "Beta", "");
        let bots = vec![a.clone(), b.clone()];

        let plan = plan_group_routing("@alpha check this", &bots, None, None, None);
        let mut replies = HashMap::new();
        replies.insert(
            "alpha".to_string(),
            (
                Duration::ZERO,
                "I think @beta and @all should look at this later.".to_string(),
            ),
        );
        let exec = Arc::new(ScriptedGroupExecutor {
            replies,
            summary_reply: String::new(),
            reply_calls: std::sync::Mutex::new(Vec::new()),
            summary_calls: std::sync::Mutex::new(Vec::new()),
        });

        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            a.org_id,
            a.space_id,
            Uuid::new_v4(),
            "@alpha check this",
            &[],
            &HashMap::new(),
            None,
            None,
            None,
            None,
            Vec::new(),
            CancellationToken::new(),
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());
        let Ok(out) = res else {
            return;
        };
        assert_eq!(out.parallel_replies.len(), 1);
        assert!(out.summary_reply.is_none());
        use fdbase_proto::sync::LockExt;
        let calls = exec.reply_calls.locked().clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "alpha");
    }

    #[tokio::test]
    async fn unmentioned_turn_cascades_pass_to_next_bot_with_pleasantry_rule() {
        let a = sample_bot("alpha", "Alpha", "");
        let b = sample_bot("beta", "Beta", "");
        let bots = vec![a.clone(), b.clone()];

        let plan = plan_group_routing("帮我看看数据库锁", &bots, None, None, None);
        let mut replies = HashMap::new();
        replies.insert("alpha".to_string(), (Duration::ZERO, "(pass)".to_string()));
        replies.insert(
            "beta".to_string(),
            (Duration::ZERO, "Beta handling DB lock.".to_string()),
        );
        let exec = Arc::new(ScriptedGroupExecutor {
            replies,
            summary_reply: String::new(),
            reply_calls: std::sync::Mutex::new(Vec::new()),
            summary_calls: std::sync::Mutex::new(Vec::new()),
        });

        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            a.org_id,
            a.space_id,
            Uuid::new_v4(),
            "帮我看看数据库锁",
            &[],
            &HashMap::new(),
            None,
            None,
            None,
            None,
            Vec::new(),
            CancellationToken::new(),
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());
        let Ok(out) = res else {
            return;
        };
        assert!(!out.all_passed);
        assert_eq!(out.parallel_replies.len(), 1);
        assert_eq!(out.parallel_replies[0].0.slug, "beta");
        assert_eq!(out.parallel_replies[0].1, "Beta handling DB lock.");
        use fdbase_proto::sync::LockExt;
        let calls = exec.reply_calls.locked().clone();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].1.contains("NEVER output `(pass)`"));
    }

    #[tokio::test]
    async fn dispatch_cancellation_aborts_in_flight_bots_and_skips_summary() {
        let a = sample_bot("alpha", "Alpha", "");
        let b = sample_bot("beta", "Beta", "");
        let bots = vec![a.clone(), b.clone()];
        let plan = plan_group_routing("@alpha @beta slow task", &bots, None, None, None);

        let mut replies = HashMap::new();
        replies.insert(
            "alpha".to_string(),
            (Duration::from_secs(5), "Slow alpha".to_string()),
        );
        let exec = Arc::new(ScriptedGroupExecutor {
            replies,
            summary_reply: "Should not run".to_string(),
            reply_calls: std::sync::Mutex::new(Vec::new()),
            summary_calls: std::sync::Mutex::new(Vec::new()),
        });

        let cancel_token = CancellationToken::new();
        let cancel_trigger = cancel_token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel_trigger.cancel();
        });

        let started = std::time::Instant::now();
        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            a.org_id,
            a.space_id,
            Uuid::new_v4(),
            "@alpha @beta slow task",
            &[],
            &HashMap::new(),
            None,
            None,
            Some(UserId::new()),
            Some("gpt-4.1".to_string()),
            Vec::new(),
            cancel_token,
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "cancellation must abort promptly instead of waiting 5s"
        );
        if let Ok(out) = res {
            assert!(out.cancelled);
            assert!(out.summary_reply.is_none());
            assert!(exec.summary_calls.locked().is_empty());
        }
    }

    #[tokio::test]
    async fn dispatch_forwards_acting_user_model_override_and_attachments() {
        struct CapturingExecutor {
            captured: std::sync::Mutex<Option<BotReplyContext>>,
        }

        impl BotReplyExecutor for CapturingExecutor {
            fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
                *self.captured.locked() = Some(ctx);
                Box::pin(async move { Ok("captured".to_string()) })
            }

            fn generate_summary<'a>(&'a self, _ctx: BotSummaryContext) -> BotReplyFuture<'a> {
                Box::pin(async move { Ok(String::new()) })
            }
        }

        let bot = sample_bot("alpha", "Alpha", "");
        let plan = plan_group_routing(
            "@alpha inspect file",
            std::slice::from_ref(&bot),
            None,
            None,
            None,
        );
        let exec = Arc::new(CapturingExecutor {
            captured: std::sync::Mutex::new(None),
        });
        let acting_user = UserId::new();
        let attachments = vec![BotMessageAttachmentDto {
            name: "design.md".to_string(),
            mime_type: "text/markdown".to_string(),
            size_bytes: 256,
            excerpt: Some("# Design".to_string()),
            blob_id: Some("blob-123".to_string()),
        }];

        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            bot.org_id,
            bot.space_id,
            Uuid::new_v4(),
            "@alpha inspect file",
            &[],
            &HashMap::new(),
            Some("high".to_string()),
            None,
            Some(acting_user),
            Some("claude-sonnet-4".to_string()),
            attachments.clone(),
            CancellationToken::new(),
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());

        let captured = exec.captured.locked().clone();
        assert!(captured.is_some());
        if let Some(ctx) = captured {
            assert_eq!(ctx.acting_user_id, Some(acting_user));
            assert_eq!(ctx.model_override.as_deref(), Some("claude-sonnet-4"));
            assert_eq!(ctx.attachments, attachments);
            assert_eq!(ctx.reasoning_effort.as_deref(), Some("high"));
        }
    }

    #[tokio::test]
    async fn dispatch_cancellation_unmentioned_fallback_stops_without_cascading() {
        let a = sample_bot("alpha", "Alpha", "");
        let b = sample_bot("beta", "Beta", "");
        let bots = vec![a.clone(), b.clone()];
        let plan = plan_group_routing("帮我查一下日志", &bots, None, None, None);

        let mut replies = HashMap::new();
        replies.insert(
            "alpha".to_string(),
            (Duration::from_secs(5), "Too slow".to_string()),
        );
        let exec = Arc::new(ScriptedGroupExecutor {
            replies,
            summary_reply: String::new(),
            reply_calls: std::sync::Mutex::new(Vec::new()),
            summary_calls: std::sync::Mutex::new(Vec::new()),
        });

        let cancel_token = CancellationToken::new();
        let trigger = cancel_token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            trigger.cancel();
        });

        let res = execute_group_turn_dispatch(
            Arc::clone(&exec) as Arc<dyn BotReplyExecutor>,
            &plan,
            a.org_id,
            a.space_id,
            Uuid::new_v4(),
            "帮我查一下日志",
            &[],
            &HashMap::new(),
            None,
            None,
            None,
            None,
            Vec::new(),
            cancel_token,
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());
        if let Ok(out) = res {
            assert!(out.cancelled);
            assert!(out.parallel_replies.is_empty());
            assert!(!out.all_passed);
            let calls = exec.reply_calls.locked().clone();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0, "alpha");
        }
    }
}
