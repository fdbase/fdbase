//! Business service for `core.bots` (`fdbase-mod-bots`): Named Bots CRUD, Phase 3 Bot x Plugin
//! RBAC matrix, persistent threads with `?since_rev=` incremental sync, `@mention`/`@all`
//! concurrent fanout + deterministic final summarizer, and built-in `team` collaborative tasks.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::bots::{
    BotPluginAccessDecision, BotPluginBindingDto, BotSummary, BotTeamTaskDto, BotThreadMessageDto,
    BotThreadSummary, CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest,
    PostBotThreadMessageRequest, PostBotThreadMessageResponse, SetBotPluginBindingsRequest,
    UpdateBotRequest, UpdateBotTeamTaskRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId};
use serde_json::{Value, json};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::domain::{
    DEFAULT_BOT_REPLY_TIMEOUT_SECS, GroupRoutingMode, MAX_BINDINGS_PER_BOT, MAX_DESCRIPTION_CHARS,
    MAX_MESSAGE_CHARS, MAX_NAME_CHARS, MAX_RESULT_CHARS, MAX_SYSTEM_PROMPT_CHARS, MAX_TITLE_CHARS,
    MentionPlan, PARALLEL_ANTI_ANCHORING_GUIDANCE, SINGLE_BOT_PLEASANTRY_GUIDANCE,
    evaluate_bot_plugin_access, find_last_speaker_bot_id, find_pending_approval_bot_id,
    is_pass_reply, plan_group_routing, sanitize_capabilities, synthesize_bot_reply,
    synthesize_summary, validate_bot_slug, validate_harness_engine, validate_non_empty_text,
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
    bot_reply_timeout: Duration,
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
        }
    }

    /// Returns a cloned service sharing the same repository but wired to a custom executor.
    #[must_use]
    pub fn with_executor_override(&self, executor: Arc<dyn BotReplyExecutor>) -> Self {
        Self {
            repo: self.repo.clone(),
            executor,
            bot_reply_timeout: self.bot_reply_timeout,
        }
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
        let harness_engine = validate_harness_engine(req.harness_engine)?;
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
                model,
                enabled,
            })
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

        let dispatch = execute_group_turn_dispatch(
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
            self.bot_reply_timeout,
        )
        .await?;

        // Bot replies are NEVER re-scanned for `@slug` mentions (zero secondary fanout).
        let mut batch = Vec::with_capacity(1 + dispatch.parallel_replies.len() + 1);
        batch.push(InsertMessageParams {
            org_id: principal.org_id,
            thread_id,
            sender_type: "user",
            sender_user_id: Some(principal.user_id),
            sender_bot_id: None,
            content,
            mentioned_bot_slugs: plan.mentioned_slugs,
            is_summary: false,
        });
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
        for (bot, reply_text) in dispatch.parallel_replies {
            batch.push(bot_msg(bot.id, reply_text, false));
        }
        let has_summary = dispatch.summary_reply.is_some();
        if let Some((summarizer, summary_text)) = dispatch.summary_reply {
            batch.push(bot_msg(summarizer.id, summary_text, true));
        }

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

/// Orchestrates a single group-chat user turn:
/// - `ExplicitMention` (2+ bots): runs `N-1` `target_bots` in blind parallel (`JoinSet` with
///   per-bot timeout; timeouts/errors mark failed without blocking summary) + anti-anchoring rules,
///   then invokes `summarizer_bot` once to fuse its own view.
/// - `UnmentionedFallback`: cascades `fallback_chain` with pleasantry rule until first non-`(pass)`.
/// - Bot reply bodies are NEVER re-parsed for `@slug` mentions (zero secondary fanout).
#[allow(clippy::too_many_arguments)]
// reason: pure orchestration boundary decoupled from PG17 repository for deterministic unit testing
pub async fn execute_group_turn_dispatch(
    executor: Arc<dyn BotReplyExecutor>,
    plan: &MentionPlan,
    org_id: OrgId,
    space_id: SpaceId,
    thread_id: Uuid,
    user_prompt: &str,
    recent_history: &[BotThreadMessageDto],
    allowed_plugins_by_bot: &HashMap<Uuid, Vec<BotPluginBindingDto>>,
    reasoning_effort: Option<String>,
    sop_graph_json: Option<Value>,
    reply_timeout: Duration,
) -> Result<GroupTurnDispatchResult, AppError> {
    let empty = GroupTurnDispatchResult {
        parallel_replies: Vec::new(),
        summary_reply: None,
        failed_bot_slugs: Vec::new(),
        all_passed: false,
    };
    let make_ctx = |bot: &BotSummary, prompt: String| BotReplyContext {
        org_id,
        space_id,
        thread_id,
        bot: bot.clone(),
        user_prompt: prompt,
        recent_history: recent_history.to_vec(),
        allowed_plugins: allowed_plugins_by_bot
            .get(&bot.id)
            .cloned()
            .unwrap_or_default(),
        reasoning_effort: reasoning_effort.clone(),
        sop_graph_json: sop_graph_json.clone(),
    };
    match plan.routing_mode {
        GroupRoutingMode::None => Ok(empty),
        GroupRoutingMode::UnmentionedFallback => {
            let guided = format!("{SINGLE_BOT_PLEASANTRY_GUIDANCE}\n\n{user_prompt}");
            for bot in &plan.fallback_chain {
                let ctx = make_ctx(bot, guided.clone());
                let (reply, failed) =
                    run_bot_reply_bounded(&*executor, ctx, reply_timeout, false).await;
                if !failed && is_pass_reply(&reply) {
                    continue;
                }
                return Ok(GroupTurnDispatchResult {
                    parallel_replies: vec![(bot.clone(), reply)],
                    failed_bot_slugs: failed.then(|| bot.slug.clone()).into_iter().collect(),
                    ..empty
                });
            }
            let quiet = plan
                .fallback_chain
                .first()
                .cloned()
                .map(|b| vec![(b, "(pass) 本轮群内机器人均无补充。".to_string())])
                .unwrap_or_default();
            Ok(GroupTurnDispatchResult {
                parallel_replies: quiet,
                all_passed: true,
                ..empty
            })
        }
        GroupRoutingMode::ExplicitMention => {
            let prompt_for_parallel = if plan.summarizer_bot.is_some() {
                format!("{PARALLEL_ANTI_ANCHORING_GUIDANCE}\n\n{user_prompt}")
            } else {
                user_prompt.to_string()
            };
            let mut join_set: JoinSet<(usize, BotSummary, String, bool)> = JoinSet::new();
            for (idx, bot) in plan.target_bots.iter().cloned().enumerate() {
                let exec = Arc::clone(&executor);
                let ctx = make_ctx(&bot, prompt_for_parallel.clone());
                join_set.spawn(async move {
                    let (reply, failed) =
                        run_bot_reply_bounded(&*exec, ctx, reply_timeout, true).await;
                    (idx, bot, reply, failed)
                });
            }
            let mut ordered = Vec::with_capacity(plan.target_bots.len());
            while let Some(joined) = join_set.join_next().await {
                ordered.push(joined.map_err(|e| {
                    AppError::Internal(format!("concurrent bot dispatch task failed: {e}"))
                })?);
            }
            ordered.sort_by_key(|(idx, _, _, _)| *idx);
            let mut parallel_replies = Vec::with_capacity(ordered.len());
            let mut failed_bot_slugs = Vec::new();
            for (_, bot, reply, failed) in ordered {
                if failed {
                    failed_bot_slugs.push(bot.slug.clone());
                }
                parallel_replies.push((bot, reply));
            }
            let summary_reply = if let Some(summarizer) = plan.summarizer_bot.as_ref() {
                let sum_ctx = BotSummaryContext {
                    org_id,
                    space_id,
                    thread_id,
                    summarizer: summarizer.clone(),
                    user_prompt: user_prompt.to_string(),
                    bot_replies: parallel_replies.clone(),
                    reasoning_effort,
                };
                let text =
                    match tokio::time::timeout(reply_timeout, executor.generate_summary(sum_ctx))
                        .await
                    {
                        Ok(Ok(t)) => t,
                        Ok(Err(e)) => format!("[汇总失败] @{} 汇总失败：{e}", summarizer.slug),
                        Err(_) => format!(
                            "[汇总超时] @{} 超过 {}s 未完成汇总。",
                            summarizer.slug,
                            reply_timeout.as_secs()
                        ),
                    };
                Some((summarizer.clone(), text))
            } else {
                None
            };
            Ok(GroupTurnDispatchResult {
                parallel_replies,
                summary_reply,
                failed_bot_slugs,
                all_passed: false,
            })
        }
    }
}

async fn run_bot_reply_bounded(
    executor: &dyn BotReplyExecutor,
    ctx: BotReplyContext,
    timeout: Duration,
    continue_summary: bool,
) -> (String, bool) {
    let slug = ctx.bot.slug.clone();
    let tail = if continue_summary {
        "并继续汇总。"
    } else {
        "。"
    };
    match tokio::time::timeout(timeout, executor.generate_bot_reply(ctx)).await {
        Ok(Ok(reply)) => (reply, false),
        Ok(Err(err)) => (
            format!("[响应失败] @{slug} 执行失败：{err}，已跳过{tail}"),
            true,
        ),
        Err(_) => (
            format!(
                "[响应超时] @{slug} 超过 {}s 未响应，已标记失败{tail}",
                timeout.as_secs()
            ),
            true,
        ),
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

    struct ScriptedGroupExecutor {
        replies: HashMap<String, (Duration, String)>,
        summary_reply: String,
        reply_calls: std::sync::Mutex<Vec<(String, String)>>,
        summary_calls: std::sync::Mutex<Vec<String>>,
    }

    impl BotReplyExecutor for ScriptedGroupExecutor {
        fn generate_bot_reply<'a>(&'a self, ctx: BotReplyContext) -> BotReplyFuture<'a> {
            let entry = self.replies.get(&ctx.bot.slug).cloned();
            if let Ok(mut guard) = self.reply_calls.lock() {
                guard.push((ctx.bot.slug.clone(), ctx.user_prompt.clone()));
            }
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
            if let Ok(mut guard) = self.summary_calls.lock() {
                guard.push(ctx.summarizer.slug.clone());
            }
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

        let reply_calls = exec
            .reply_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        assert_eq!(reply_calls.len(), 2);
        assert!(reply_calls.iter().all(|(slug, _)| slug != "gamma"));
        assert!(
            reply_calls
                .iter()
                .all(|(_, prompt)| prompt.contains("Lead with unique facts"))
        );
        let sum_calls = exec
            .summary_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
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
            Duration::from_secs(5),
        )
        .await;
        assert!(res.is_ok());
        let Ok(out) = res else {
            return;
        };
        assert_eq!(out.parallel_replies.len(), 1);
        assert!(out.summary_reply.is_none());
        let calls = exec
            .reply_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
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
        let calls = exec
            .reply_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].1.contains("NEVER output `(pass)`"));
    }
}
