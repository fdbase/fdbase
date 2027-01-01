//! PostgreSQL 17 repository for `core.bots` (`bots`, `bot_plugin_bindings`, `bot_threads`,
//! `bot_thread_messages`, and `bot_team_tasks`).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::bots::{
    BotPluginBindingDto, BotSummary, BotTeamTaskDto, BotThreadMessageDto, BotThreadSummary,
    LocalHarnessBinding,
};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::{
    LOCAL_HARNESS_BINDING_PLUGIN_ID, encode_local_harness_binding_json,
    parse_local_harness_binding_json,
};

const BOT_COLS: &str = "id, org_id, space_id, slug, name, description, avatar_emoji, \
    system_prompt, harness_engine, model, enabled, created_by, created_at, updated_at";

const BOT_COLS_JOINED: &str = "b.id, b.org_id, b.space_id, b.slug, b.name, b.description, \
    b.avatar_emoji, b.system_prompt, b.harness_engine, b.model, b.enabled, b.created_by, \
    b.created_at, b.updated_at, lhb.allowed_capabilities AS local_harness_binding_json";

const BINDING_COLS: &str = "id, org_id, bot_id, plugin_id, plugin_driver, allowed_capabilities, \
    required_role, hitl_required, enabled, created_at, updated_at";

const THREAD_COLS: &str = "id, org_id, space_id, title, participant_bot_ids, summarizer_bot_id, \
    rev, created_by, created_at, updated_at";

const MESSAGE_COLS: &str = "id, org_id, thread_id, sender_type, sender_user_id, sender_bot_id, \
    content, mentioned_bot_slugs, is_summary, rev, created_at";

const TASK_COLS: &str = "id, org_id, space_id, thread_id, from_bot_id, to_bot_id, title, \
    payload, status, result_text, created_by, created_at, updated_at";

pub(crate) struct InsertBotParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar_emoji: Option<String>,
    pub system_prompt: String,
    pub harness_engine: String,
    pub local_harness_binding: Option<LocalHarnessBinding>,
    pub model: Option<String>,
    pub enabled: bool,
    pub created_by: UserId,
}

pub(crate) struct UpdateBotParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub bot_id: Uuid,
    pub name: String,
    pub description: String,
    pub avatar_emoji: Option<String>,
    pub system_prompt: String,
    pub harness_engine: String,
    pub local_harness_binding: Option<LocalHarnessBinding>,
    pub update_local_harness_binding: bool,
    pub model: Option<String>,
    pub enabled: bool,
}

pub(crate) struct BindingSpec {
    pub plugin_id: String,
    pub plugin_driver: String,
    pub allowed_capabilities: Vec<String>,
    pub required_role: String,
    pub hitl_required: bool,
    pub enabled: bool,
}

pub(crate) struct InsertMessageParams {
    pub org_id: OrgId,
    pub thread_id: Uuid,
    pub sender_type: &'static str,
    pub sender_user_id: Option<UserId>,
    pub sender_bot_id: Option<Uuid>,
    pub content: String,
    pub mentioned_bot_slugs: Vec<String>,
    pub is_summary: bool,
}

pub(crate) struct InsertTeamTaskParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub thread_id: Option<Uuid>,
    pub from_bot_id: Option<Uuid>,
    pub to_bot_id: Uuid,
    pub title: String,
    pub payload: Value,
    pub created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct BotsRepo {
    db: DbPool,
}

impl BotsRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) fn pool(&self) -> &sqlx::PgPool {
        self.db.pool()
    }

    // ---- Bots ----

    pub(crate) async fn list_bots(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        enabled_only: bool,
    ) -> Result<Vec<BotSummary>, AppError> {
        let sql = format!(
            "SELECT {BOT_COLS_JOINED} FROM bots b \
             LEFT JOIN bot_plugin_bindings lhb \
               ON lhb.bot_id = b.id AND lhb.org_id = b.org_id AND lhb.plugin_id = $4 \
             WHERE b.org_id = $1 AND b.space_id = $2 AND ($3::BOOLEAN = FALSE OR b.enabled = TRUE) \
             ORDER BY b.slug ASC, b.created_at ASC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(enabled_only)
            .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing bots", e))?;
        rows.iter().map(row_to_bot_joined).collect()
    }

    pub(crate) async fn get_bot(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        bot_id: Uuid,
    ) -> Result<BotSummary, AppError> {
        let sql = format!(
            "SELECT {BOT_COLS_JOINED} FROM bots b \
             LEFT JOIN bot_plugin_bindings lhb \
               ON lhb.bot_id = b.id AND lhb.org_id = b.org_id AND lhb.plugin_id = $4 \
             WHERE b.id = $1 AND b.org_id = $2 AND b.space_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(bot_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching bot", e))?;
        row.as_ref().map_or_else(
            || Err(AppError::NotFound(format!("bot '{bot_id}' not found"))),
            row_to_bot_joined,
        )
    }

    pub(crate) async fn insert_bot(&self, p: InsertBotParams) -> Result<BotSummary, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting insert bot tx", e))?;

        let sql = format!(
            "INSERT INTO bots (org_id, space_id, slug, name, description, avatar_emoji, \
             system_prompt, harness_engine, model, enabled, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
             RETURNING {BOT_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.slug)
            .bind(&p.name)
            .bind(&p.description)
            .bind(&p.avatar_emoji)
            .bind(&p.system_prompt)
            .bind(&p.harness_engine)
            .bind(&p.model)
            .bind(p.enabled)
            .bind(p.created_by.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| map_unique_conflict(e, "bot slug already exists in this space"))?;
        let mut bot = row_to_bot(&row, None)?;

        if let Some(ref binding) = p.local_harness_binding {
            upsert_local_harness_binding_tx(&mut tx, p.org_id, bot.id, binding).await?;
            bot.local_harness_binding = Some(binding.clone());
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing insert bot tx", e))?;
        Ok(bot)
    }

    pub(crate) async fn update_bot(&self, p: UpdateBotParams) -> Result<BotSummary, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting update bot tx", e))?;

        let sql = format!(
            "UPDATE bots \
             SET name = $1, description = $2, avatar_emoji = $3, system_prompt = $4, \
                 harness_engine = $5, model = $6, enabled = $7, updated_at = NOW() \
             WHERE id = $8 AND org_id = $9 AND space_id = $10 \
             RETURNING {BOT_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(&p.name)
            .bind(&p.description)
            .bind(&p.avatar_emoji)
            .bind(&p.system_prompt)
            .bind(&p.harness_engine)
            .bind(&p.model)
            .bind(p.enabled)
            .bind(p.bot_id)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("updating bot", e))?;
        let Some(row) = row else {
            return Err(AppError::NotFound(format!("bot '{}' not found", p.bot_id)));
        };

        if p.update_local_harness_binding {
            match p.local_harness_binding.as_ref() {
                Some(binding) => {
                    upsert_local_harness_binding_tx(&mut tx, p.org_id, p.bot_id, binding).await?;
                }
                None => {
                    delete_local_harness_binding_tx(&mut tx, p.org_id, p.bot_id).await?;
                }
            }
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing update bot tx", e))?;
        row_to_bot(&row, p.local_harness_binding)
    }

    pub(crate) async fn set_local_harness_binding(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        bot_id: Uuid,
        binding: Option<&LocalHarnessBinding>,
        sync_harness_engine: Option<&str>,
    ) -> Result<BotSummary, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting local harness binding tx", e))?;

        let row = if let Some(engine) = sync_harness_engine {
            let sql = format!(
                "UPDATE bots SET harness_engine = $1, updated_at = NOW() \
                 WHERE id = $2 AND org_id = $3 AND space_id = $4 \
                 RETURNING {BOT_COLS}"
            );
            sqlx::query(&sql)
                .bind(engine)
                .bind(bot_id)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| db_err("updating bot harness_engine", e))?
        } else {
            let sql = format!(
                "UPDATE bots SET updated_at = NOW() \
                 WHERE id = $1 AND org_id = $2 AND space_id = $3 \
                 RETURNING {BOT_COLS}"
            );
            sqlx::query(&sql)
                .bind(bot_id)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| db_err("touching bot updated_at", e))?
        };
        let Some(row) = row else {
            return Err(AppError::NotFound(format!("bot '{bot_id}' not found")));
        };

        match binding {
            Some(b) => upsert_local_harness_binding_tx(&mut tx, org_id, bot_id, b).await?,
            None => delete_local_harness_binding_tx(&mut tx, org_id, bot_id).await?,
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing local harness binding tx", e))?;
        row_to_bot(&row, binding.cloned())
    }

    pub(crate) async fn delete_bot(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        bot_id: Uuid,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM bots WHERE id = $1 AND org_id = $2 AND space_id = $3")
            .bind(bot_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting bot", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!("bot '{bot_id}' not found")));
        }
        Ok(())
    }

    // ---- Bot x Plugin RBAC Bindings ----

    pub(crate) async fn list_plugin_bindings(
        &self,
        org_id: OrgId,
        bot_id: Uuid,
    ) -> Result<Vec<BotPluginBindingDto>, AppError> {
        let sql = format!(
            "SELECT {BINDING_COLS} FROM bot_plugin_bindings \
             WHERE org_id = $1 AND bot_id = $2 AND plugin_id <> $3 \
             ORDER BY plugin_id ASC"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(bot_id)
            .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing bot plugin bindings", e))?;
        rows.iter().map(row_to_binding).collect()
    }

    pub(crate) async fn replace_plugin_bindings(
        &self,
        org_id: OrgId,
        bot_id: Uuid,
        specs: &[BindingSpec],
    ) -> Result<Vec<BotPluginBindingDto>, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting plugin binding tx", e))?;

        sqlx::query(
            "DELETE FROM bot_plugin_bindings WHERE org_id = $1 AND bot_id = $2 AND plugin_id <> $3",
        )
        .bind(org_id.as_uuid())
        .bind(bot_id)
        .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("clearing old plugin bindings", e))?;

        let insert_sql = format!(
            "INSERT INTO bot_plugin_bindings \
             (org_id, bot_id, plugin_id, plugin_driver, allowed_capabilities, required_role, hitl_required, enabled) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             RETURNING {BINDING_COLS}"
        );

        let mut inserted = Vec::with_capacity(specs.len());
        for spec in specs {
            let caps_json = serde_json::to_value(&spec.allowed_capabilities).map_err(|e| {
                AppError::Internal(format!("failed serializing allowed_capabilities: {e}"))
            })?;
            let row = sqlx::query(&insert_sql)
                .bind(org_id.as_uuid())
                .bind(bot_id)
                .bind(&spec.plugin_id)
                .bind(&spec.plugin_driver)
                .bind(caps_json)
                .bind(&spec.required_role)
                .bind(spec.hitl_required)
                .bind(spec.enabled)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| {
                    map_unique_conflict(e, "duplicate plugin_id in bot plugin bindings")
                })?;
            inserted.push(row_to_binding(&row)?);
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing plugin bindings", e))?;

        inserted.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        Ok(inserted)
    }

    // ---- Threads ----

    pub(crate) async fn list_threads(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<BotThreadSummary>, AppError> {
        let sql = format!(
            "SELECT {THREAD_COLS} FROM bot_threads \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY updated_at DESC, created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing bot threads", e))?;
        rows.iter().map(row_to_thread).collect()
    }

    pub(crate) async fn get_thread(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: Uuid,
    ) -> Result<BotThreadSummary, AppError> {
        let sql = format!(
            "SELECT {THREAD_COLS} FROM bot_threads \
             WHERE id = $1 AND org_id = $2 AND space_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(thread_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching bot thread", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "bot thread '{thread_id}' not found"
                )))
            },
            row_to_thread,
        )
    }

    pub(crate) async fn insert_thread(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        title: &str,
        participant_bot_ids: &[Uuid],
        summarizer_bot_id: Option<Uuid>,
        created_by: UserId,
    ) -> Result<BotThreadSummary, AppError> {
        let participants_json = serde_json::to_value(participant_bot_ids).map_err(|e| {
            AppError::Internal(format!("failed serializing participant_bot_ids: {e}"))
        })?;
        let sql = format!(
            "INSERT INTO bot_threads \
             (org_id, space_id, title, participant_bot_ids, summarizer_bot_id, rev, created_by) \
             VALUES ($1, $2, $3, $4, $5, 1, $6) \
             RETURNING {THREAD_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(title)
            .bind(participants_json)
            .bind(summarizer_bot_id)
            .bind(created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("creating bot thread", e))?;
        row_to_thread(&row)
    }

    pub(crate) async fn delete_thread(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: Uuid,
    ) -> Result<(), AppError> {
        let res =
            sqlx::query("DELETE FROM bot_threads WHERE id = $1 AND org_id = $2 AND space_id = $3")
                .bind(thread_id)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|e| db_err("deleting bot thread", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "bot thread '{thread_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Messages ----

    pub(crate) async fn list_messages(
        &self,
        org_id: OrgId,
        thread_id: Uuid,
        since_rev: Option<i64>,
    ) -> Result<Vec<BotThreadMessageDto>, AppError> {
        let sql = format!(
            "SELECT {MESSAGE_COLS} FROM bot_thread_messages \
             WHERE org_id = $1 AND thread_id = $2 AND ($3::BIGINT IS NULL OR rev > $3) \
             ORDER BY rev ASC, created_at ASC LIMIT 500"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(thread_id)
            .bind(since_rev)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing bot thread messages", e))?;
        rows.iter().map(row_to_message).collect()
    }

    /// Atomically appends a batch of messages to a thread, assigning strictly monotonic `rev`
    /// numbers and updating `bot_threads.rev` + `updated_at`.
    pub(crate) async fn append_messages(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        thread_id: Uuid,
        messages: Vec<InsertMessageParams>,
    ) -> Result<(Vec<BotThreadMessageDto>, i64), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting append_messages tx", e))?;

        let cur_rev: Option<i64> = sqlx::query_scalar(
            "SELECT rev FROM bot_threads WHERE id = $1 AND org_id = $2 AND space_id = $3 FOR UPDATE",
        )
        .bind(thread_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_err("locking bot thread for message append", e))?;

        let Some(mut rev) = cur_rev else {
            return Err(AppError::NotFound(format!(
                "bot thread '{thread_id}' not found"
            )));
        };

        let insert_sql = format!(
            "INSERT INTO bot_thread_messages \
             (org_id, thread_id, sender_type, sender_user_id, sender_bot_id, content, \
              mentioned_bot_slugs, is_summary, rev) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
             RETURNING {MESSAGE_COLS}"
        );

        let mut inserted = Vec::with_capacity(messages.len());
        for msg in messages {
            rev += 1;
            let mentions_json = serde_json::to_value(&msg.mentioned_bot_slugs).map_err(|e| {
                AppError::Internal(format!("failed serializing mentioned_bot_slugs: {e}"))
            })?;
            let row = sqlx::query(&insert_sql)
                .bind(msg.org_id.as_uuid())
                .bind(msg.thread_id)
                .bind(msg.sender_type)
                .bind(msg.sender_user_id.map(|u| u.as_uuid()))
                .bind(msg.sender_bot_id)
                .bind(&msg.content)
                .bind(mentions_json)
                .bind(msg.is_summary)
                .bind(rev)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| db_err("inserting bot thread message", e))?;
            inserted.push(row_to_message(&row)?);
        }

        sqlx::query("UPDATE bot_threads SET rev = $1, updated_at = NOW() WHERE id = $2")
            .bind(rev)
            .bind(thread_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("updating bot thread rev", e))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing bot thread messages", e))?;

        Ok((inserted, rev))
    }

    // ---- Team Tasks ----

    pub(crate) async fn list_team_tasks(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        status: Option<&str>,
        to_bot_id: Option<Uuid>,
        thread_id: Option<Uuid>,
    ) -> Result<Vec<BotTeamTaskDto>, AppError> {
        let sql = format!(
            "SELECT {TASK_COLS} FROM bot_team_tasks \
             WHERE org_id = $1 AND space_id = $2 \
               AND ($3::TEXT IS NULL OR status = $3) \
               AND ($4::UUID IS NULL OR to_bot_id = $4) \
               AND ($5::UUID IS NULL OR thread_id = $5) \
             ORDER BY created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(status)
            .bind(to_bot_id)
            .bind(thread_id)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing bot team tasks", e))?;
        rows.iter().map(row_to_team_task).collect()
    }

    pub(crate) async fn get_team_task(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        task_id: Uuid,
    ) -> Result<BotTeamTaskDto, AppError> {
        let sql = format!(
            "SELECT {TASK_COLS} FROM bot_team_tasks \
             WHERE id = $1 AND org_id = $2 AND space_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(task_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching bot team task", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "team task '{task_id}' not found"
                )))
            },
            row_to_team_task,
        )
    }

    pub(crate) async fn insert_team_task(
        &self,
        p: InsertTeamTaskParams,
    ) -> Result<BotTeamTaskDto, AppError> {
        let sql = format!(
            "INSERT INTO bot_team_tasks \
             (org_id, space_id, thread_id, from_bot_id, to_bot_id, title, payload, status, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8) \
             RETURNING {TASK_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.thread_id)
            .bind(p.from_bot_id)
            .bind(p.to_bot_id)
            .bind(&p.title)
            .bind(&p.payload)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("creating bot team task", e))?;
        row_to_team_task(&row)
    }

    pub(crate) async fn update_team_task(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        task_id: Uuid,
        status: &str,
        result_text: Option<&str>,
    ) -> Result<BotTeamTaskDto, AppError> {
        let sql = format!(
            "UPDATE bot_team_tasks \
             SET status = $1, result_text = $2, updated_at = NOW() \
             WHERE id = $3 AND org_id = $4 AND space_id = $5 \
             RETURNING {TASK_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(status)
            .bind(result_text)
            .bind(task_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating bot team task", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "team task '{task_id}' not found"
                )))
            },
            row_to_team_task,
        )
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn map_unique_conflict(err: sqlx::Error, message: &str) -> AppError {
    if let sqlx::Error::Database(ref db_err) = err
        && db_err.code().as_deref() == Some("23505")
    {
        return AppError::Conflict(message.to_string());
    }
    AppError::Internal(format!("database error: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

async fn upsert_local_harness_binding_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    org_id: OrgId,
    bot_id: Uuid,
    binding: &LocalHarnessBinding,
) -> Result<(), AppError> {
    let payload = encode_local_harness_binding_json(binding)?;
    sqlx::query(
        "INSERT INTO bot_plugin_bindings \
         (org_id, bot_id, plugin_id, plugin_driver, allowed_capabilities, required_role, hitl_required, enabled) \
         VALUES ($1, $2, $3, 'core', $4, 'member', TRUE, TRUE) \
         ON CONFLICT (bot_id, plugin_id) \
         DO UPDATE SET allowed_capabilities = EXCLUDED.allowed_capabilities, updated_at = NOW()",
    )
    .bind(org_id.as_uuid())
    .bind(bot_id)
    .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
    .bind(payload)
    .execute(&mut **tx)
    .await
    .map_err(|e| db_err("upserting local harness binding", e))?;
    Ok(())
}

async fn delete_local_harness_binding_tx(
    tx: &mut sqlx::Transaction<'_, Postgres>,
    org_id: OrgId,
    bot_id: Uuid,
) -> Result<(), AppError> {
    sqlx::query(
        "DELETE FROM bot_plugin_bindings WHERE org_id = $1 AND bot_id = $2 AND plugin_id = $3",
    )
    .bind(org_id.as_uuid())
    .bind(bot_id)
    .bind(LOCAL_HARNESS_BINDING_PLUGIN_ID)
    .execute(&mut **tx)
    .await
    .map_err(|e| db_err("deleting local harness binding", e))?;
    Ok(())
}

fn row_to_bot_joined(row: &PgRow) -> Result<BotSummary, AppError> {
    let raw_binding: Option<Value> = col(row, "bots", "local_harness_binding_json")?;
    row_to_bot(row, parse_local_harness_binding_json(raw_binding))
}

fn row_to_bot(
    row: &PgRow,
    local_harness_binding: Option<LocalHarnessBinding>,
) -> Result<BotSummary, AppError> {
    Ok(BotSummary {
        id: col(row, "bots", "id")?,
        org_id: OrgId::from_uuid(col(row, "bots", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "bots", "space_id")?),
        slug: col(row, "bots", "slug")?,
        name: col(row, "bots", "name")?,
        description: col(row, "bots", "description")?,
        avatar_emoji: col(row, "bots", "avatar_emoji")?,
        system_prompt: col(row, "bots", "system_prompt")?,
        harness_engine: col(row, "bots", "harness_engine")?,
        local_harness_binding,
        model: col(row, "bots", "model")?,
        enabled: col(row, "bots", "enabled")?,
        created_by: UserId::from_uuid(col(row, "bots", "created_by")?),
        created_at: col::<DateTime<Utc>>(row, "bots", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "bots", "updated_at")?,
    })
}

fn row_to_binding(row: &PgRow) -> Result<BotPluginBindingDto, AppError> {
    let caps_val: Value = col(row, "bot_plugin_bindings", "allowed_capabilities")?;
    let allowed_capabilities: Vec<String> = serde_json::from_value(caps_val).map_err(|e| {
        AppError::Internal(format!(
            "invalid bot_plugin_bindings.allowed_capabilities: {e}"
        ))
    })?;
    Ok(BotPluginBindingDto {
        id: col(row, "bot_plugin_bindings", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_plugin_bindings", "org_id")?),
        bot_id: col(row, "bot_plugin_bindings", "bot_id")?,
        plugin_id: col(row, "bot_plugin_bindings", "plugin_id")?,
        plugin_driver: col(row, "bot_plugin_bindings", "plugin_driver")?,
        allowed_capabilities,
        required_role: col(row, "bot_plugin_bindings", "required_role")?,
        hitl_required: col(row, "bot_plugin_bindings", "hitl_required")?,
        enabled: col(row, "bot_plugin_bindings", "enabled")?,
        created_at: col::<DateTime<Utc>>(row, "bot_plugin_bindings", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "bot_plugin_bindings", "updated_at")?,
    })
}

fn row_to_thread(row: &PgRow) -> Result<BotThreadSummary, AppError> {
    let participants_val: Value = col(row, "bot_threads", "participant_bot_ids")?;
    let participant_bot_ids: Vec<Uuid> = serde_json::from_value(participants_val)
        .map_err(|e| AppError::Internal(format!("invalid bot_threads.participant_bot_ids: {e}")))?;
    Ok(BotThreadSummary {
        id: col(row, "bot_threads", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_threads", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "bot_threads", "space_id")?),
        title: col(row, "bot_threads", "title")?,
        participant_bot_ids,
        summarizer_bot_id: col(row, "bot_threads", "summarizer_bot_id")?,
        rev: col(row, "bot_threads", "rev")?,
        created_by: UserId::from_uuid(col(row, "bot_threads", "created_by")?),
        created_at: col::<DateTime<Utc>>(row, "bot_threads", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "bot_threads", "updated_at")?,
    })
}

fn row_to_message(row: &PgRow) -> Result<BotThreadMessageDto, AppError> {
    let mentions_val: Value = col(row, "bot_thread_messages", "mentioned_bot_slugs")?;
    let mentioned_bot_slugs: Vec<String> = serde_json::from_value(mentions_val).map_err(|e| {
        AppError::Internal(format!(
            "invalid bot_thread_messages.mentioned_bot_slugs: {e}"
        ))
    })?;
    Ok(BotThreadMessageDto {
        id: col(row, "bot_thread_messages", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_thread_messages", "org_id")?),
        thread_id: col(row, "bot_thread_messages", "thread_id")?,
        sender_type: col(row, "bot_thread_messages", "sender_type")?,
        sender_user_id: col::<Option<Uuid>>(row, "bot_thread_messages", "sender_user_id")?
            .map(UserId::from_uuid),
        sender_bot_id: col(row, "bot_thread_messages", "sender_bot_id")?,
        content: col(row, "bot_thread_messages", "content")?,
        mentioned_bot_slugs,
        is_summary: col(row, "bot_thread_messages", "is_summary")?,
        rev: col(row, "bot_thread_messages", "rev")?,
        created_at: col::<DateTime<Utc>>(row, "bot_thread_messages", "created_at")?,
    })
}

fn row_to_team_task(row: &PgRow) -> Result<BotTeamTaskDto, AppError> {
    Ok(BotTeamTaskDto {
        id: col(row, "bot_team_tasks", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_team_tasks", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "bot_team_tasks", "space_id")?),
        thread_id: col(row, "bot_team_tasks", "thread_id")?,
        from_bot_id: col(row, "bot_team_tasks", "from_bot_id")?,
        to_bot_id: col(row, "bot_team_tasks", "to_bot_id")?,
        title: col(row, "bot_team_tasks", "title")?,
        payload: col(row, "bot_team_tasks", "payload")?,
        status: col(row, "bot_team_tasks", "status")?,
        result_text: col(row, "bot_team_tasks", "result_text")?,
        created_by: UserId::from_uuid(col(row, "bot_team_tasks", "created_by")?),
        created_at: col::<DateTime<Utc>>(row, "bot_team_tasks", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "bot_team_tasks", "updated_at")?,
    })
}
