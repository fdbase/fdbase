//! PostgreSQL 17 repository methods for `bot_triggers` and `bot_trigger_runs`.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::bots::{BotTriggerDto, BotTriggerRunDto};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::repo::BotsRepo;
use crate::trigger_reliability::describe_trigger_schedule_zh;

const TRIGGER_COLS: &str = "id, org_id, space_id, bot_id, thread_id, name, kind, cron_expr, \
    event_type, prompt_template, sop_graph_json, enabled, require_hitl, time_zone, \
    quiet_pass_enabled, progress_note, setup_wait_reason, retry_attempt, retry_not_before, \
    last_run_at, next_run_at, last_status, created_by, created_at, updated_at";

const TRIGGER_RUN_COLS: &str = "id, org_id, space_id, trigger_id, bot_id, thread_id, status, \
    trigger_source, summary, output_message_id, error_message, acted, started_at, finished_at";

pub(crate) struct InsertTriggerParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub bot_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub name: String,
    pub kind: String,
    pub cron_expr: Option<String>,
    pub event_type: Option<String>,
    pub prompt_template: String,
    pub sop_graph_json: Option<Value>,
    pub enabled: bool,
    pub require_hitl: bool,
    pub time_zone: String,
    pub quiet_pass_enabled: bool,
    pub progress_note: String,
    pub next_run_at: Option<DateTime<Utc>>,
    pub created_by: UserId,
}

pub(crate) struct UpdateTriggerParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub name: String,
    pub cron_expr: Option<String>,
    pub event_type: Option<String>,
    pub prompt_template: String,
    pub sop_graph_json: Option<Value>,
    pub enabled: bool,
    pub require_hitl: bool,
    pub time_zone: String,
    pub quiet_pass_enabled: bool,
    pub progress_note: String,
    pub next_run_at: Option<DateTime<Utc>>,
}

pub(crate) struct UpdateTriggerRunStateParams<'a> {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub last_run_at: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub last_status: &'a str,
    pub setup_wait_reason: Option<&'a str>,
    pub retry_attempt: i16,
    pub retry_not_before: Option<DateTime<Utc>>,
}

pub(crate) struct InsertTriggerRunParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_id: Uuid,
    pub bot_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub trigger_source: String,
}

pub(crate) struct FinishTriggerRunParams<'a> {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub run_id: Uuid,
    pub status: &'a str,
    pub summary: &'a str,
    pub output_message_id: Option<Uuid>,
    pub error_message: Option<&'a str>,
    pub acted: bool,
}

impl BotsRepo {
    pub(crate) async fn list_triggers(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        bot_id: Option<Uuid>,
    ) -> Result<Vec<BotTriggerDto>, AppError> {
        let sql = format!(
            "SELECT {TRIGGER_COLS} FROM bot_triggers \
             WHERE org_id = $1 AND space_id = $2 \
               AND ($3::UUID IS NULL OR bot_id = $3) \
             ORDER BY created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(bot_id)
            .fetch_all(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed listing bot triggers: {e}")))?;
        rows.iter().map(row_to_trigger).collect()
    }

    pub(crate) async fn get_trigger(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        trigger_id: Uuid,
    ) -> Result<BotTriggerDto, AppError> {
        let sql = format!(
            "SELECT {TRIGGER_COLS} FROM bot_triggers \
             WHERE id = $1 AND org_id = $2 AND space_id = $3"
        );
        let row = sqlx::query(&sql)
            .bind(trigger_id)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed fetching bot trigger: {e}")))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "bot trigger '{trigger_id}' not found"
                )))
            },
            row_to_trigger,
        )
    }

    pub(crate) async fn insert_trigger(
        &self,
        p: InsertTriggerParams,
    ) -> Result<BotTriggerDto, AppError> {
        let sql = format!(
            "INSERT INTO bot_triggers \
             (org_id, space_id, bot_id, thread_id, name, kind, cron_expr, event_type, \
              prompt_template, sop_graph_json, enabled, require_hitl, time_zone, \
              quiet_pass_enabled, progress_note, next_run_at, last_status, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'idle', $17) \
             RETURNING {TRIGGER_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.bot_id)
            .bind(p.thread_id)
            .bind(&p.name)
            .bind(&p.kind)
            .bind(&p.cron_expr)
            .bind(&p.event_type)
            .bind(&p.prompt_template)
            .bind(&p.sop_graph_json)
            .bind(p.enabled)
            .bind(p.require_hitl)
            .bind(&p.time_zone)
            .bind(p.quiet_pass_enabled)
            .bind(&p.progress_note)
            .bind(p.next_run_at)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed creating bot trigger: {e}")))?;
        row_to_trigger(&row)
    }

    pub(crate) async fn update_trigger(
        &self,
        p: UpdateTriggerParams,
    ) -> Result<BotTriggerDto, AppError> {
        let sql = format!(
            "UPDATE bot_triggers \
             SET thread_id = $1, name = $2, cron_expr = $3, event_type = $4, \
                 prompt_template = $5, sop_graph_json = $6, enabled = $7, require_hitl = $8, \
                 time_zone = $9, quiet_pass_enabled = $10, progress_note = $11, \
                 next_run_at = $12, updated_at = NOW() \
             WHERE id = $13 AND org_id = $14 AND space_id = $15 \
             RETURNING {TRIGGER_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.thread_id)
            .bind(&p.name)
            .bind(&p.cron_expr)
            .bind(&p.event_type)
            .bind(&p.prompt_template)
            .bind(&p.sop_graph_json)
            .bind(p.enabled)
            .bind(p.require_hitl)
            .bind(&p.time_zone)
            .bind(p.quiet_pass_enabled)
            .bind(&p.progress_note)
            .bind(p.next_run_at)
            .bind(p.trigger_id)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed updating bot trigger: {e}")))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "bot trigger '{}' not found",
                    p.trigger_id
                )))
            },
            row_to_trigger,
        )
    }

    pub(crate) async fn delete_trigger(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        trigger_id: Uuid,
    ) -> Result<(), AppError> {
        let res =
            sqlx::query("DELETE FROM bot_triggers WHERE id = $1 AND org_id = $2 AND space_id = $3")
                .bind(trigger_id)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(self.pool())
                .await
                .map_err(|e| AppError::Internal(format!("failed deleting bot trigger: {e}")))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "bot trigger '{trigger_id}' not found"
            )));
        }
        Ok(())
    }

    pub(crate) async fn update_trigger_run_state(
        &self,
        p: UpdateTriggerRunStateParams<'_>,
    ) -> Result<BotTriggerDto, AppError> {
        let sql = format!(
            "UPDATE bot_triggers \
             SET thread_id = $1, last_run_at = $2, next_run_at = $3, last_status = $4, \
                 setup_wait_reason = $5, retry_attempt = $6, retry_not_before = $7, \
                 updated_at = NOW() \
             WHERE id = $8 AND org_id = $9 AND space_id = $10 \
             RETURNING {TRIGGER_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.thread_id)
            .bind(p.last_run_at)
            .bind(p.next_run_at)
            .bind(p.last_status)
            .bind(p.setup_wait_reason)
            .bind(p.retry_attempt)
            .bind(p.retry_not_before)
            .bind(p.trigger_id)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed updating trigger run state: {e}")))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "bot trigger '{}' not found",
                    p.trigger_id
                )))
            },
            row_to_trigger,
        )
    }

    pub(crate) async fn list_enabled_event_triggers(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        event_type: &str,
    ) -> Result<Vec<BotTriggerDto>, AppError> {
        let sql = format!(
            "SELECT {TRIGGER_COLS} FROM bot_triggers \
             WHERE org_id = $1 AND space_id = $2 \
               AND enabled = TRUE AND kind = 'event' AND event_type = $3 \
               AND last_status <> 'setup_wait' \
             ORDER BY created_at ASC LIMIT 100"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(event_type)
            .fetch_all(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed listing event triggers: {e}")))?;
        rows.iter().map(row_to_trigger).collect()
    }

    pub(crate) async fn list_due_cron_triggers(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<BotTriggerDto>, AppError> {
        let sql = format!(
            "SELECT {TRIGGER_COLS} FROM bot_triggers \
             WHERE enabled = TRUE AND ( \
                 (kind = 'cron' AND next_run_at IS NOT NULL AND next_run_at <= $1) \
                 OR (retry_not_before IS NOT NULL AND retry_not_before <= $1) \
             ) \
             ORDER BY COALESCE(retry_not_before, next_run_at) ASC LIMIT 100"
        );
        let rows = sqlx::query(&sql)
            .bind(now)
            .fetch_all(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed listing due cron triggers: {e}")))?;
        rows.iter().map(row_to_trigger).collect()
    }

    pub(crate) async fn list_trigger_runs(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        trigger_id: Uuid,
        limit: i64,
    ) -> Result<Vec<BotTriggerRunDto>, AppError> {
        let sql = format!(
            "SELECT {TRIGGER_RUN_COLS} FROM bot_trigger_runs \
             WHERE org_id = $1 AND space_id = $2 AND trigger_id = $3 \
             ORDER BY started_at DESC LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(trigger_id)
            .bind(limit)
            .fetch_all(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed listing bot trigger runs: {e}")))?;
        rows.iter().map(row_to_trigger_run).collect()
    }

    pub(crate) async fn insert_trigger_run(
        &self,
        p: InsertTriggerRunParams,
    ) -> Result<BotTriggerRunDto, AppError> {
        let sql = format!(
            "INSERT INTO bot_trigger_runs \
             (org_id, space_id, trigger_id, bot_id, thread_id, status, trigger_source, summary, acted) \
             VALUES ($1, $2, $3, $4, $5, 'running', $6, '', FALSE) \
             RETURNING {TRIGGER_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.trigger_id)
            .bind(p.bot_id)
            .bind(p.thread_id)
            .bind(&p.trigger_source)
            .fetch_one(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed creating bot trigger run: {e}")))?;
        row_to_trigger_run(&row)
    }

    pub(crate) async fn finish_trigger_run(
        &self,
        p: FinishTriggerRunParams<'_>,
    ) -> Result<BotTriggerRunDto, AppError> {
        let sql = format!(
            "UPDATE bot_trigger_runs \
             SET status = $1, summary = $2, output_message_id = $3, error_message = $4, \
                 acted = $5, finished_at = NOW() \
             WHERE id = $6 AND org_id = $7 AND space_id = $8 \
             RETURNING {TRIGGER_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.status)
            .bind(p.summary)
            .bind(p.output_message_id)
            .bind(p.error_message)
            .bind(p.acted)
            .bind(p.run_id)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .fetch_optional(self.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed finishing bot trigger run: {e}")))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "bot trigger run '{}' not found",
                    p.run_id
                )))
            },
            row_to_trigger_run,
        )
    }
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_trigger(row: &PgRow) -> Result<BotTriggerDto, AppError> {
    let kind: String = col(row, "bot_triggers", "kind")?;
    let cron_expr: Option<String> = col(row, "bot_triggers", "cron_expr")?;
    let event_type: Option<String> = col(row, "bot_triggers", "event_type")?;
    let time_zone: String = col(row, "bot_triggers", "time_zone")?;
    let schedule_summary = describe_trigger_schedule_zh(
        &kind,
        cron_expr.as_deref(),
        event_type.as_deref(),
        &time_zone,
    );

    Ok(BotTriggerDto {
        id: col(row, "bot_triggers", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_triggers", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "bot_triggers", "space_id")?),
        bot_id: col(row, "bot_triggers", "bot_id")?,
        thread_id: col(row, "bot_triggers", "thread_id")?,
        name: col(row, "bot_triggers", "name")?,
        kind,
        cron_expr,
        event_type,
        prompt_template: col(row, "bot_triggers", "prompt_template")?,
        sop_graph_json: col::<Option<Value>>(row, "bot_triggers", "sop_graph_json")?,
        enabled: col(row, "bot_triggers", "enabled")?,
        require_hitl: col(row, "bot_triggers", "require_hitl")?,
        time_zone,
        schedule_summary,
        quiet_pass_enabled: col(row, "bot_triggers", "quiet_pass_enabled")?,
        progress_note: col(row, "bot_triggers", "progress_note")?,
        setup_wait_reason: col(row, "bot_triggers", "setup_wait_reason")?,
        retry_attempt: col(row, "bot_triggers", "retry_attempt")?,
        retry_not_before: col::<Option<DateTime<Utc>>>(row, "bot_triggers", "retry_not_before")?,
        last_run_at: col::<Option<DateTime<Utc>>>(row, "bot_triggers", "last_run_at")?,
        next_run_at: col::<Option<DateTime<Utc>>>(row, "bot_triggers", "next_run_at")?,
        last_status: col(row, "bot_triggers", "last_status")?,
        created_by: UserId::from_uuid(col(row, "bot_triggers", "created_by")?),
        created_at: col::<DateTime<Utc>>(row, "bot_triggers", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "bot_triggers", "updated_at")?,
    })
}

fn row_to_trigger_run(row: &PgRow) -> Result<BotTriggerRunDto, AppError> {
    Ok(BotTriggerRunDto {
        id: col(row, "bot_trigger_runs", "id")?,
        org_id: OrgId::from_uuid(col(row, "bot_trigger_runs", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "bot_trigger_runs", "space_id")?),
        trigger_id: col(row, "bot_trigger_runs", "trigger_id")?,
        bot_id: col(row, "bot_trigger_runs", "bot_id")?,
        thread_id: col(row, "bot_trigger_runs", "thread_id")?,
        status: col(row, "bot_trigger_runs", "status")?,
        trigger_source: col(row, "bot_trigger_runs", "trigger_source")?,
        summary: col(row, "bot_trigger_runs", "summary")?,
        output_message_id: col(row, "bot_trigger_runs", "output_message_id")?,
        error_message: col(row, "bot_trigger_runs", "error_message")?,
        acted: col(row, "bot_trigger_runs", "acted")?,
        started_at: col::<DateTime<Utc>>(row, "bot_trigger_runs", "started_at")?,
        finished_at: col::<Option<DateTime<Utc>>>(row, "bot_trigger_runs", "finished_at")?,
    })
}
