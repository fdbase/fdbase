//! PostgreSQL 17 repository queries and row mappers for `collab_threads`,
//! `collab_comments`, and `collab_presence`.
//!
//! Only touches Collaboration tables plus read-only kernel `spaces` / `space_members` checks.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::collab::{
    CollabAnchor, CollabCommentView, CollabPresenceMember, CollabThreadSummary,
};
use fdbase_proto::{
    AppError, CollabCommentId, CollabThreadId, CollabThreadStatus, OrgId, SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::PRESENCE_TTL_SECS;
use crate::service::{AccessScope, AddCommentParams, InsertThreadParams, UpsertPresenceParams};

const THREAD_COLS: &str = "t.id, t.org_id, t.space_id, t.target_uri, t.status, t.anchor_json, \
    t.created_by, t.created_by_name, t.resolved_by, t.resolved_at, t.created_at, t.updated_at, \
    (SELECT COUNT(*)::BIGINT FROM collab_comments c WHERE c.thread_id = t.id) AS comment_count";

const COMMENT_COLS: &str = "id, thread_id, org_id, space_id, author_user_id, author_name, \
    body, mentions_json, created_at, updated_at";

/// PostgreSQL 17 repository for collaboration threads, comments, and presence.
#[derive(Debug, Clone)]
pub(crate) struct CollabRepo {
    db: DbPool,
}

impl CollabRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let sql = "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
                   AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = s.id AND sm.user_id = $4)))";
        let exists: bool = sqlx::query_scalar(sql)
            .bind(space_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    // ---- Threads & Comments ----

    pub(crate) async fn list_threads(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        target_uri: Option<&str>,
        status: Option<CollabThreadStatus>,
    ) -> Result<Vec<CollabThreadSummary>, AppError> {
        let sql = format!(
            "SELECT {THREAD_COLS} FROM collab_threads t \
             WHERE t.org_id = $1 AND t.space_id = $2 \
               AND ($3::TEXT IS NULL OR t.target_uri = $3) \
               AND ($4::TEXT IS NULL OR t.status = $4) \
             ORDER BY t.updated_at DESC, t.created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(target_uri)
            .bind(status.map(|s| s.as_str()))
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing collab threads", e))?;

        let mut threads: Vec<CollabThreadSummary> = rows
            .iter()
            .map(row_to_thread_summary)
            .collect::<Result<Vec<_>, _>>()?;

        if threads.is_empty() {
            return Ok(threads);
        }

        let thread_ids: Vec<Uuid> = threads.iter().map(|t| t.id.as_uuid()).collect();
        let comment_sql = format!(
            "SELECT {COMMENT_COLS} FROM collab_comments \
             WHERE org_id = $1 AND space_id = $2 AND thread_id = ANY($3) \
             ORDER BY created_at ASC LIMIT 500"
        );
        let comment_rows = sqlx::query(&comment_sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(&thread_ids)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing collab thread comments", e))?;

        let mut comments_by_thread: HashMap<CollabThreadId, Vec<CollabCommentView>> =
            HashMap::new();
        for row in &comment_rows {
            let comment = row_to_comment_view(row)?;
            comments_by_thread
                .entry(comment.thread_id)
                .or_default()
                .push(comment);
        }

        for thread in &mut threads {
            if let Some(comments) = comments_by_thread.remove(&thread.id) {
                thread.comments = comments;
            }
        }

        Ok(threads)
    }

    pub(crate) async fn get_thread(
        &self,
        scope: AccessScope,
        thread_id: CollabThreadId,
    ) -> Result<CollabThreadSummary, AppError> {
        let sql = format!(
            "SELECT {THREAD_COLS} FROM collab_threads t \
             WHERE t.id = $1 AND t.org_id = $2 \
               AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = t.space_id AND sm.user_id = $4))"
        );
        let row = sqlx::query(&sql)
            .bind(thread_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching collab thread", e))?;

        let Some(row) = row else {
            return Err(AppError::NotFound(format!(
                "collab thread '{thread_id}' not found"
            )));
        };

        let mut thread = row_to_thread_summary(&row)?;
        let comment_sql = format!(
            "SELECT {COMMENT_COLS} FROM collab_comments \
             WHERE thread_id = $1 AND org_id = $2 AND space_id = $3 \
             ORDER BY created_at ASC LIMIT 500"
        );
        let comment_rows = sqlx::query(&comment_sql)
            .bind(thread.id.as_uuid())
            .bind(thread.org_id.as_uuid())
            .bind(thread.space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("fetching collab thread comments", e))?;

        thread.comments = comment_rows
            .iter()
            .map(row_to_comment_view)
            .collect::<Result<Vec<_>, _>>()?;

        Ok(thread)
    }

    pub(crate) async fn insert_thread_with_opening_comment(
        &self,
        p: InsertThreadParams,
    ) -> Result<CollabThreadSummary, AppError> {
        let anchor_json = serde_json::to_value(&p.anchor)
            .map_err(|e| AppError::Internal(format!("failed serializing anchor: {e}")))?;
        let mentions_json = serde_json::to_value(&p.mentions)
            .map_err(|e| AppError::Internal(format!("failed serializing mentions: {e}")))?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting collab thread tx", e))?;

        let thread_id = CollabThreadId::new();
        let comment_id = CollabCommentId::new();

        let thread_sql = "INSERT INTO collab_threads \
                          (id, org_id, space_id, target_uri, status, anchor_json, created_by, created_by_name) \
                          VALUES ($1, $2, $3, $4, 'open', $5, $6, $7) \
                          RETURNING id, org_id, space_id, target_uri, status, anchor_json, \
                          created_by, created_by_name, resolved_by, resolved_at, created_at, updated_at, \
                          1::BIGINT AS comment_count";
        let thread_row = sqlx::query(thread_sql)
            .bind(thread_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.target_uri)
            .bind(anchor_json)
            .bind(p.created_by.as_uuid())
            .bind(&p.created_by_name)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("inserting collab thread", e))?;

        let comment_sql = format!(
            "INSERT INTO collab_comments \
             (id, thread_id, org_id, space_id, author_user_id, author_name, body, mentions_json) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             RETURNING {COMMENT_COLS}"
        );
        let comment_row = sqlx::query(&comment_sql)
            .bind(comment_id.as_uuid())
            .bind(thread_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.created_by.as_uuid())
            .bind(&p.created_by_name)
            .bind(&p.body)
            .bind(mentions_json)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("inserting opening collab comment", e))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing collab thread creation", e))?;

        let mut summary = row_to_thread_summary(&thread_row)?;
        summary.comments = vec![row_to_comment_view(&comment_row)?];
        Ok(summary)
    }

    pub(crate) async fn add_comment(
        &self,
        p: AddCommentParams,
    ) -> Result<(CollabCommentView, String), AppError> {
        let mentions_json = serde_json::to_value(&p.mentions)
            .map_err(|e| AppError::Internal(format!("failed serializing mentions: {e}")))?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting collab comment tx", e))?;

        let bump_sql = "UPDATE collab_threads SET updated_at = now() \
                        WHERE id = $1 AND org_id = $2 \
                          AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                              WHERE sm.space_id = collab_threads.space_id AND sm.user_id = $4)) \
                        RETURNING space_id, target_uri";
        let thread_row = sqlx::query(bump_sql)
            .bind(p.thread_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("bumping collab thread updated_at", e))?;

        let Some(thread_row) = thread_row else {
            return Err(AppError::NotFound(format!(
                "collab thread '{}' not found",
                p.thread_id
            )));
        };

        let space_id = SpaceId::from_uuid(col(&thread_row, "collab_threads", "space_id")?);
        let target_uri: String = col(&thread_row, "collab_threads", "target_uri")?;
        let comment_id = CollabCommentId::new();

        let insert_sql = format!(
            "INSERT INTO collab_comments \
             (id, thread_id, org_id, space_id, author_user_id, author_name, body, mentions_json) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             RETURNING {COMMENT_COLS}"
        );
        let comment_row = sqlx::query(&insert_sql)
            .bind(comment_id.as_uuid())
            .bind(p.thread_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(p.scope.user_id.as_uuid())
            .bind(&p.author_name)
            .bind(&p.body)
            .bind(mentions_json)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("inserting collab comment", e))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing collab comment", e))?;

        Ok((row_to_comment_view(&comment_row)?, target_uri))
    }

    pub(crate) async fn update_thread_status(
        &self,
        scope: AccessScope,
        thread_id: CollabThreadId,
        status: CollabThreadStatus,
    ) -> Result<CollabThreadSummary, AppError> {
        let resolved_by: Option<Uuid> = match status {
            CollabThreadStatus::Resolved => Some(scope.user_id.as_uuid()),
            CollabThreadStatus::Open => None,
        };
        let sql = "UPDATE collab_threads \
                   SET status = $1, \
                       resolved_by = $2, \
                       resolved_at = CASE WHEN $1 = 'resolved' THEN now() ELSE NULL END, \
                       updated_at = now() \
                   WHERE id = $3 AND org_id = $4 \
                     AND ($5::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = collab_threads.space_id AND sm.user_id = $6))";
        let res = sqlx::query(sql)
            .bind(status.as_str())
            .bind(resolved_by)
            .bind(thread_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("updating collab thread status", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "collab thread '{thread_id}' not found"
            )));
        }
        self.get_thread(scope, thread_id).await
    }

    pub(crate) async fn delete_thread(
        &self,
        scope: AccessScope,
        thread_id: CollabThreadId,
    ) -> Result<(SpaceId, String), AppError> {
        let sql = "DELETE FROM collab_threads \
                   WHERE id = $1 AND org_id = $2 \
                     AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = collab_threads.space_id AND sm.user_id = $4)) \
                   RETURNING space_id, target_uri";
        let row = sqlx::query(sql)
            .bind(thread_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting collab thread", e))?;
        let Some(row) = row else {
            return Err(AppError::NotFound(format!(
                "collab thread '{thread_id}' not found"
            )));
        };
        let space_id = SpaceId::from_uuid(col(&row, "collab_threads", "space_id")?);
        let target_uri: String = col(&row, "collab_threads", "target_uri")?;
        Ok((space_id, target_uri))
    }

    // ---- Presence ----

    pub(crate) async fn heartbeat_presence(
        &self,
        p: UpsertPresenceParams,
    ) -> Result<Vec<CollabPresenceMember>, AppError> {
        let upsert_sql = "INSERT INTO collab_presence \
                          (org_id, space_id, user_id, display_name, target_uri, cursor_label, last_seen_at) \
                          VALUES ($1, $2, $3, $4, $5, $6, now()) \
                          ON CONFLICT (space_id, user_id, target_uri) \
                          DO UPDATE SET org_id = EXCLUDED.org_id, \
                                        display_name = EXCLUDED.display_name, \
                                        cursor_label = EXCLUDED.cursor_label, \
                                        last_seen_at = now()";
        sqlx::query(upsert_sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.user_id.as_uuid())
            .bind(&p.display_name)
            .bind(&p.target_uri)
            .bind(&p.cursor_label)
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("upserting collab presence", e))?;

        let prune_secs = (PRESENCE_TTL_SECS * 4) as f64;
        sqlx::query(
            "DELETE FROM collab_presence \
             WHERE org_id = $1 AND space_id = $2 \
               AND last_seen_at < now() - make_interval(secs => $3)",
        )
        .bind(p.org_id.as_uuid())
        .bind(p.space_id.as_uuid())
        .bind(prune_secs)
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("pruning stale collab presence", e))?;

        self.list_presence(p.org_id, p.space_id, Some(&p.target_uri))
            .await
    }

    pub(crate) async fn list_presence(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        target_uri: Option<&str>,
    ) -> Result<Vec<CollabPresenceMember>, AppError> {
        let ttl_secs = PRESENCE_TTL_SECS as f64;
        let sql = "SELECT user_id, display_name, target_uri, cursor_label, last_seen_at \
                   FROM collab_presence \
                   WHERE org_id = $1 AND space_id = $2 \
                     AND ($3::TEXT IS NULL OR target_uri = $3) \
                     AND last_seen_at >= now() - make_interval(secs => $4) \
                   ORDER BY last_seen_at DESC LIMIT 100";
        let rows = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(target_uri)
            .bind(ttl_secs)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing collab presence", e))?;
        rows.iter().map(row_to_presence_member).collect()
    }

    // ---- Space Cleanup ----

    pub(crate) async fn delete_space_collab(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting delete_space_collab tx", e))?;

        let threads_res =
            sqlx::query("DELETE FROM collab_threads WHERE org_id = $1 AND space_id = $2")
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(|e| db_err("deleting space collab threads", e))?;

        let presence_res =
            sqlx::query("DELETE FROM collab_presence WHERE org_id = $1 AND space_id = $2")
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(|e| db_err("deleting space collab presence", e))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing delete_space_collab", e))?;

        Ok(threads_res.rows_affected() + presence_res.rows_affected())
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_thread_summary(row: &PgRow) -> Result<CollabThreadSummary, AppError> {
    let status_raw: String = col(row, "collab_threads", "status")?;
    let anchor_val: serde_json::Value = col(row, "collab_threads", "anchor_json")?;
    let anchor: CollabAnchor = serde_json::from_value(anchor_val)
        .map_err(|e| AppError::Internal(format!("invalid collab_threads.anchor_json: {e}")))?;

    Ok(CollabThreadSummary {
        id: CollabThreadId::from_uuid(col(row, "collab_threads", "id")?),
        org_id: OrgId::from_uuid(col(row, "collab_threads", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "collab_threads", "space_id")?),
        target_uri: col(row, "collab_threads", "target_uri")?,
        status: status_raw.parse::<CollabThreadStatus>()?,
        anchor,
        created_by: UserId::from_uuid(col(row, "collab_threads", "created_by")?),
        created_by_name: col(row, "collab_threads", "created_by_name")?,
        resolved_by: col::<Option<Uuid>>(row, "collab_threads", "resolved_by")?
            .map(UserId::from_uuid),
        resolved_at: col::<Option<DateTime<Utc>>>(row, "collab_threads", "resolved_at")?,
        comment_count: col(row, "collab_threads", "comment_count")?,
        comments: Vec::new(),
        created_at: col::<DateTime<Utc>>(row, "collab_threads", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "collab_threads", "updated_at")?,
    })
}

fn row_to_comment_view(row: &PgRow) -> Result<CollabCommentView, AppError> {
    let mentions_val: serde_json::Value = col(row, "collab_comments", "mentions_json")?;
    let mentions: Vec<String> = serde_json::from_value(mentions_val)
        .map_err(|e| AppError::Internal(format!("invalid collab_comments.mentions_json: {e}")))?;

    Ok(CollabCommentView {
        id: CollabCommentId::from_uuid(col(row, "collab_comments", "id")?),
        thread_id: CollabThreadId::from_uuid(col(row, "collab_comments", "thread_id")?),
        org_id: OrgId::from_uuid(col(row, "collab_comments", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "collab_comments", "space_id")?),
        author_user_id: UserId::from_uuid(col(row, "collab_comments", "author_user_id")?),
        author_name: col(row, "collab_comments", "author_name")?,
        body: col(row, "collab_comments", "body")?,
        mentions,
        created_at: col::<DateTime<Utc>>(row, "collab_comments", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "collab_comments", "updated_at")?,
    })
}

fn row_to_presence_member(row: &PgRow) -> Result<CollabPresenceMember, AppError> {
    Ok(CollabPresenceMember {
        user_id: UserId::from_uuid(col(row, "collab_presence", "user_id")?),
        display_name: col(row, "collab_presence", "display_name")?,
        target_uri: col(row, "collab_presence", "target_uri")?,
        cursor_label: col(row, "collab_presence", "cursor_label")?,
        last_seen_at: col::<DateTime<Utc>>(row, "collab_presence", "last_seen_at")?,
    })
}
