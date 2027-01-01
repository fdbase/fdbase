//! PostgreSQL 17 repository methods for `core.bots` threads, messages, and team tasks.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::bots::{BotTeamTaskDto, BotThreadMessageDto, BotThreadSummary};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::repo::{BotsRepo, InsertMessageParams, InsertTeamTaskParams, col, db_err};

const THREAD_COLS: &str = "id, org_id, space_id, title, participant_bot_ids, summarizer_bot_id, \
    rev, created_by, created_at, updated_at";

const MESSAGE_COLS: &str = "id, org_id, thread_id, sender_type, sender_user_id, sender_bot_id, \
    content, mentioned_bot_slugs, is_summary, rev, created_at";

const TASK_COLS: &str = "id, org_id, space_id, thread_id, from_bot_id, to_bot_id, title, \
    payload, status, result_text, created_by, created_at, updated_at";

impl BotsRepo {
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

    /// Atomically claims the oldest eligible pending team task (`pending -> in_progress`) using
    /// PostgreSQL 17 `FOR UPDATE SKIP LOCKED`, skipping tasks whose `payload->>'paused_reason'`
    /// is non-empty.
    pub(crate) async fn claim_next_pending_team_task(
        &self,
    ) -> Result<Option<BotTeamTaskDto>, AppError> {
        let sql = "WITH next_task AS ( \
                SELECT id FROM bot_team_tasks \
                WHERE status = 'pending' \
                  AND COALESCE(NULLIF(BTRIM(payload->>'paused_reason'), ''), '') = '' \
                ORDER BY created_at ASC \
                LIMIT 1 \
                FOR UPDATE SKIP LOCKED \
             ) \
             UPDATE bot_team_tasks t \
             SET status = 'in_progress', updated_at = NOW() \
             FROM next_task \
             WHERE t.id = next_task.id \
             RETURNING t.id, t.org_id, t.space_id, t.thread_id, t.from_bot_id, t.to_bot_id, \
                       t.title, t.payload, t.status, t.result_text, t.created_by, t.created_at, \
                       t.updated_at";
        let row = sqlx::query(sql)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("claiming next pending bot team task", e))?;
        row.as_ref().map(row_to_team_task).transpose()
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
