//! Thread append helpers and built-in `team` MCP collaborative tasks methods on [`BotsService`].

use fdbase_proto::dto::bots::{
    BotPluginBindingDto, BotSummary, BotTeamTaskDto, BotThreadMessageDto, CreateBotTeamTaskRequest,
    UpdateBotTeamTaskRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, UserId};
use serde_json::json;
use uuid::Uuid;

use crate::domain::{
    MAX_MESSAGE_CHARS, MAX_RESULT_CHARS, MAX_TITLE_CHARS, TEAM_TASK_STATUS_IN_PROGRESS,
    validate_non_empty_text, validate_optional_text, validate_team_task_transition,
};
use crate::repo::{InsertMessageParams, InsertTeamTaskParams};
use crate::service::{BotsService, MAX_RECENT_HISTORY_MESSAGES};

impl BotsService {
    /// Appends a single message to an existing thread and atomically bumps `bot_threads.rev`.
    #[allow(clippy::too_many_arguments)]
    // reason: typed parameters for cross-module thread appends (approvals, team task callbacks)
    pub async fn append_thread_message(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: Uuid,
        sender_type: &'static str,
        sender_user_id: Option<UserId>,
        sender_bot_id: Option<Uuid>,
        content: String,
        is_summary: bool,
    ) -> Result<(BotThreadMessageDto, i64), AppError> {
        let normalized = validate_non_empty_text(&content, "content", MAX_MESSAGE_CHARS)?;
        let (mut inserted, rev) = self
            .repo()
            .append_messages(
                org_id,
                space_id,
                thread_id,
                vec![InsertMessageParams {
                    org_id,
                    thread_id,
                    sender_type,
                    sender_user_id,
                    sender_bot_id,
                    content: normalized,
                    mentioned_bot_slugs: Vec::new(),
                    is_summary,
                }],
            )
            .await?;
        let msg = inserted.pop().ok_or_else(|| {
            AppError::Internal("append_messages returned empty batch unexpectedly".into())
        })?;
        Ok((msg, rev))
    }

    /// Appends a system/callback status message to a thread and bumps monotonic `rev`.
    pub async fn append_bot_system_message(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: Uuid,
        sender_bot_id: Option<Uuid>,
        content: String,
    ) -> Result<(BotThreadMessageDto, i64), AppError> {
        let sender_type = if sender_bot_id.is_some() {
            "bot"
        } else {
            "system"
        };
        self.append_thread_message(
            org_id,
            space_id,
            thread_id,
            sender_type,
            None,
            sender_bot_id,
            content,
            false,
        )
        .await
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
        self.repo()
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
        let _ = self
            .repo()
            .get_bot(principal.org_id, space_id, req.to_bot_id)
            .await?;
        if let Some(from_id) = req.from_bot_id {
            let _ = self
                .repo()
                .get_bot(principal.org_id, space_id, from_id)
                .await?;
        }
        if let Some(tid) = req.thread_id {
            let _ = self
                .repo()
                .get_thread(principal.org_id, space_id, tid)
                .await?;
        }
        let payload = req.payload.unwrap_or_else(|| json!({}));
        if !payload.is_object() {
            return Err(AppError::BadRequest(
                "team task payload must be a JSON object".into(),
            ));
        }
        self.repo()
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
            .repo()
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
        self.repo()
            .update_team_task(
                principal.org_id,
                space_id,
                task_id,
                &next_status,
                next_result.as_deref(),
            )
            .await
    }

    /// Atomically claims the oldest eligible pending team task (`pending -> in_progress`) via
    /// PG17 `FOR UPDATE SKIP LOCKED`, skipping tasks with a non-empty `payload->>'paused_reason'`.
    pub async fn claim_next_pending_team_task(&self) -> Result<Option<BotTeamTaskDto>, AppError> {
        self.repo().claim_next_pending_team_task().await
    }

    /// Transitions a claimed (`in_progress`) team task to its terminal status (`completed`/`failed`)
    /// with bounded `result_text`.
    pub async fn complete_claimed_team_task(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        task_id: Uuid,
        target_status: &str,
        result_text: Option<String>,
    ) -> Result<BotTeamTaskDto, AppError> {
        let next_status =
            validate_team_task_transition(TEAM_TASK_STATUS_IN_PROGRESS, target_status)?;
        let bounded_result = result_text.map(|raw| {
            let trimmed = raw.trim();
            if trimmed.chars().count() <= MAX_RESULT_CHARS {
                trimmed.to_string()
            } else {
                let prefix: String = trimmed.chars().take(MAX_RESULT_CHARS).collect();
                format!("{prefix}…")
            }
        });
        let next_result = bounded_result.filter(|s| !s.is_empty());
        self.repo()
            .update_team_task(
                org_id,
                space_id,
                task_id,
                &next_status,
                next_result.as_deref(),
            )
            .await
    }

    /// Loads target bot metadata, enabled plugin bindings, and bounded recent thread history
    /// for executing a background team task.
    pub async fn load_bot_execution_context_for_task(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        bot_id: Uuid,
        thread_id: Option<Uuid>,
    ) -> Result<
        (
            BotSummary,
            Vec<BotPluginBindingDto>,
            Vec<BotThreadMessageDto>,
        ),
        AppError,
    > {
        let bot = self.repo().get_bot(org_id, space_id, bot_id).await?;
        let allowed_plugins = self
            .repo()
            .list_plugin_bindings(org_id, bot_id)
            .await?
            .into_iter()
            .filter(|b| b.enabled)
            .collect();
        let mut recent_history = match thread_id {
            Some(tid) => self.repo().list_messages(org_id, tid, None).await?,
            None => Vec::new(),
        };
        if recent_history.len() > MAX_RECENT_HISTORY_MESSAGES {
            let drain_count = recent_history
                .len()
                .saturating_sub(MAX_RECENT_HISTORY_MESSAGES);
            recent_history.drain(..drain_count);
        }
        Ok((bot, allowed_plugins, recent_history))
    }
}
