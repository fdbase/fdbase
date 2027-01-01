//! PostgreSQL 17 repository for `core.bots` (`bots`, `bot_plugin_bindings`, `bot_threads`,
//! `bot_thread_messages`, and `bot_team_tasks`).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary, LocalHarnessBinding};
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
    pub(super) db: DbPool,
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
}

pub(super) fn db_err(op: &str, err: sqlx::Error) -> AppError {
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

pub(super) fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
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
