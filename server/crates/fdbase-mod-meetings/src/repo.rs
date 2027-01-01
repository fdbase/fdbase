//! PostgreSQL 17 repository queries and row mappers for `meeting_records` and
//! `meeting_action_items`.
//!
//! Only touches Meetings tables plus read-only kernel `spaces` / `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::meetings::{MeetingActionItemSummary, MeetingSummary};
use fdbase_proto::{
    AppError, MeetingActionItemId, MeetingActionPriority, MeetingActionStatus, MeetingId,
    MeetingStatus, OrgId, SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::escape_ilike;

#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ListMeetingsParams<'a> {
    pub(crate) scope: AccessScope,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) status: Option<MeetingStatus>,
    pub(crate) query: Option<&'a str>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct SearchMeetingsParams<'a> {
    pub(crate) scope: AccessScope,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertMeetingParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) title: String,
    pub(crate) status: MeetingStatus,
    pub(crate) started_at: Option<DateTime<Utc>>,
    pub(crate) ended_at: Option<DateTime<Utc>>,
    pub(crate) location: String,
    pub(crate) participants: Vec<String>,
    pub(crate) summary_md: String,
    pub(crate) transcript_md: String,
    pub(crate) notes_md: String,
    pub(crate) linked_uris: Vec<String>,
    pub(crate) audio_duration_ms: i64,
    pub(crate) consent_mode: String,
    pub(crate) transcription_status: String,
    pub(crate) summary_status: String,
    pub(crate) calendar_event_id: Option<Uuid>,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateMeetingParams {
    pub(crate) scope: AccessScope,
    pub(crate) meeting_id: MeetingId,
    pub(crate) title: String,
    pub(crate) status: MeetingStatus,
    pub(crate) started_at: Option<DateTime<Utc>>,
    pub(crate) ended_at: Option<DateTime<Utc>>,
    pub(crate) location: String,
    pub(crate) participants: Vec<String>,
    pub(crate) summary_md: String,
    pub(crate) transcript_md: String,
    pub(crate) notes_md: String,
    pub(crate) linked_uris: Vec<String>,
    pub(crate) audio_duration_ms: i64,
    pub(crate) consent_mode: String,
    pub(crate) transcription_status: String,
    pub(crate) summary_status: String,
    pub(crate) calendar_event_id: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub(crate) struct AttachAudioParams<'a> {
    pub(crate) scope: AccessScope,
    pub(crate) meeting_id: MeetingId,
    pub(crate) blob_key: &'a str,
    pub(crate) filename: &'a str,
    pub(crate) mime_type: &'a str,
    pub(crate) size_bytes: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertActionItemParams {
    pub(crate) meeting_id: MeetingId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) title: String,
    pub(crate) assignee_name: Option<String>,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) priority: MeetingActionPriority,
    pub(crate) linked_uri: Option<String>,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateActionItemParams {
    pub(crate) scope: AccessScope,
    pub(crate) meeting_id: MeetingId,
    pub(crate) item_id: MeetingActionItemId,
    pub(crate) title: String,
    pub(crate) assignee_name: Option<String>,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) priority: MeetingActionPriority,
    pub(crate) status: MeetingActionStatus,
    pub(crate) linked_uri: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct MeetingRecordRow {
    pub(crate) summary: MeetingSummary,
    pub(crate) transcript_md: String,
    pub(crate) notes_md: String,
    pub(crate) audio_blob_key: Option<String>,
}

/// PostgreSQL 17 repository for `meeting_records` and `meeting_action_items`.
#[derive(Debug, Clone)]
pub(crate) struct MeetingsRepo {
    db: DbPool,
}

impl MeetingsRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    // ---- Ownership & Space Access Guards ----

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM spaces s
                 WHERE s.id = $1
                   AND s.org_id = $2
                   AND ($3::BOOLEAN OR EXISTS (
                       SELECT 1 FROM space_members sm
                       WHERE sm.space_id = s.id AND sm.user_id = $4
                   ))
             )",
        )
        .bind(space_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking space access: {err}")))?;

        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    // ---- Meetings ----

    pub(crate) async fn list_meetings(
        &self,
        params: ListMeetingsParams<'_>,
    ) -> Result<Vec<MeetingSummary>, AppError> {
        let ilike_pattern = params.query.map(|q| format!("%{}%", escape_ilike(q)));
        let rows = sqlx::query(
            "SELECT m.id, m.org_id, m.space_id, m.title, m.status, m.started_at, m.ended_at,
                    m.location, m.participants_json, m.summary_md, m.audio_blob_key,
                    m.audio_filename, m.audio_mime_type, m.audio_size_bytes, m.audio_duration_ms,
                    m.consent_mode, m.transcription_status, m.summary_status, m.calendar_event_id,
                    m.linked_uris_json, m.created_by, m.created_at, m.updated_at,
                    COUNT(a.id)::BIGINT AS action_item_count,
                    COUNT(a.id) FILTER (WHERE a.status IN ('open', 'in_progress'))::BIGINT
                        AS open_action_count,
                    (SELECT COUNT(*)::BIGINT FROM meeting_transcript_segments s
                     WHERE s.meeting_id = m.id) AS segment_count
             FROM meeting_records m
             LEFT JOIN meeting_action_items a ON a.meeting_id = m.id
             WHERE m.org_id = $1
               AND ($2::UUID IS NULL OR m.space_id = $2)
               AND ($3::TEXT IS NULL OR m.status = $3)
               AND ($4::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = m.space_id AND sm.user_id = $5
               ))
               AND (
                   $6::TEXT IS NULL
                   OR to_tsvector(
                       'simple',
                       coalesce(m.title, '') || ' ' ||
                       coalesce(m.summary_md, '') || ' ' ||
                       coalesce(m.notes_md, '') || ' ' ||
                       coalesce(m.transcript_md, '')
                   ) @@ plainto_tsquery('simple', $6)
                   OR m.title ILIKE $7 ESCAPE '\\'
                   OR m.summary_md ILIKE $7 ESCAPE '\\'
                   OR m.notes_md ILIKE $7 ESCAPE '\\'
                   OR m.transcript_md ILIKE $7 ESCAPE '\\'
               )
             GROUP BY m.id
             ORDER BY m.updated_at DESC, m.created_at DESC
             LIMIT 200",
        )
        .bind(params.scope.org_id.as_uuid())
        .bind(params.space_id.map(|id| id.as_uuid()))
        .bind(params.status.map(|s| s.as_str()))
        .bind(params.scope.is_org_admin)
        .bind(params.scope.user_id.as_uuid())
        .bind(params.query)
        .bind(ilike_pattern)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing meetings: {err}")))?;

        rows.iter().map(row_to_meeting_summary).collect()
    }

    pub(crate) async fn search_meetings(
        &self,
        params: SearchMeetingsParams<'_>,
    ) -> Result<Vec<MeetingSummary>, AppError> {
        let ilike_pattern = format!("%{}%", escape_ilike(params.query));
        let rows = sqlx::query(
            "SELECT m.id, m.org_id, m.space_id, m.title, m.status, m.started_at, m.ended_at,
                    m.location, m.participants_json, m.summary_md, m.audio_blob_key,
                    m.audio_filename, m.audio_mime_type, m.audio_size_bytes, m.audio_duration_ms,
                    m.consent_mode, m.transcription_status, m.summary_status, m.calendar_event_id,
                    m.linked_uris_json, m.created_by, m.created_at, m.updated_at,
                    COUNT(a.id)::BIGINT AS action_item_count,
                    COUNT(a.id) FILTER (WHERE a.status IN ('open', 'in_progress'))::BIGINT
                        AS open_action_count,
                    (SELECT COUNT(*)::BIGINT FROM meeting_transcript_segments s
                     WHERE s.meeting_id = m.id) AS segment_count,
                    (
                        ts_rank(
                            to_tsvector(
                                'simple',
                                coalesce(m.title, '') || ' ' ||
                                coalesce(m.summary_md, '') || ' ' ||
                                coalesce(m.notes_md, '') || ' ' ||
                                coalesce(m.transcript_md, '')
                            ),
                            plainto_tsquery('simple', $3)
                        )
                        + CASE WHEN m.title ILIKE $7 ESCAPE '\\' THEN 1.0 ELSE 0.0 END
                        + CASE WHEN m.summary_md ILIKE $7 ESCAPE '\\' THEN 0.5 ELSE 0.0 END
                        + CASE WHEN m.notes_md ILIKE $7 ESCAPE '\\' THEN 0.3 ELSE 0.0 END
                        + CASE WHEN m.transcript_md ILIKE $7 ESCAPE '\\' THEN 0.2 ELSE 0.0 END
                    )::REAL AS rank
             FROM meeting_records m
             LEFT JOIN meeting_action_items a ON a.meeting_id = m.id
             WHERE m.org_id = $1
               AND ($2::UUID IS NULL OR m.space_id = $2)
               AND ($5::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = m.space_id AND sm.user_id = $6
               ))
               AND (
                   to_tsvector(
                       'simple',
                       coalesce(m.title, '') || ' ' ||
                       coalesce(m.summary_md, '') || ' ' ||
                       coalesce(m.notes_md, '') || ' ' ||
                       coalesce(m.transcript_md, '')
                   ) @@ plainto_tsquery('simple', $3)
                   OR m.title ILIKE $7 ESCAPE '\\'
                   OR m.summary_md ILIKE $7 ESCAPE '\\'
                   OR m.notes_md ILIKE $7 ESCAPE '\\'
                   OR m.transcript_md ILIKE $7 ESCAPE '\\'
               )
             GROUP BY m.id
             ORDER BY rank DESC, m.updated_at DESC
             LIMIT $4",
        )
        .bind(params.scope.org_id.as_uuid())
        .bind(params.space_id.map(|id| id.as_uuid()))
        .bind(params.query)
        .bind(params.limit)
        .bind(params.scope.is_org_admin)
        .bind(params.scope.user_id.as_uuid())
        .bind(&ilike_pattern)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed searching meetings: {err}")))?;

        rows.iter().map(row_to_meeting_summary).collect()
    }

    pub(crate) async fn get_meeting_record(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
    ) -> Result<MeetingRecordRow, AppError> {
        let row = sqlx::query(
            "SELECT m.id, m.org_id, m.space_id, m.title, m.status, m.started_at, m.ended_at,
                    m.location, m.participants_json, m.summary_md, m.transcript_md, m.notes_md,
                    m.audio_blob_key, m.audio_filename, m.audio_mime_type, m.audio_size_bytes,
                    m.audio_duration_ms, m.consent_mode, m.transcription_status, m.summary_status,
                    m.calendar_event_id, m.linked_uris_json, m.created_by, m.created_at,
                    m.updated_at,
                    COUNT(a.id)::BIGINT AS action_item_count,
                    COUNT(a.id) FILTER (WHERE a.status IN ('open', 'in_progress'))::BIGINT
                        AS open_action_count,
                    (SELECT COUNT(*)::BIGINT FROM meeting_transcript_segments s
                     WHERE s.meeting_id = m.id) AS segment_count
             FROM meeting_records m
             LEFT JOIN meeting_action_items a ON a.meeting_id = m.id
             WHERE m.id = $1
               AND m.org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = m.space_id AND sm.user_id = $4
               ))
             GROUP BY m.id",
        )
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching meeting: {err}")))?;

        match row {
            Some(r) => row_to_meeting_record(&r),
            None => Err(AppError::NotFound(format!(
                "meeting '{meeting_id}' not found"
            ))),
        }
    }

    pub(crate) async fn insert_meeting(
        &self,
        params: InsertMeetingParams,
    ) -> Result<MeetingRecordRow, AppError> {
        let participants_json = serde_json::to_value(&params.participants)
            .map_err(|err| AppError::Internal(format!("failed serializing participants: {err}")))?;
        let linked_uris_json = serde_json::to_value(&params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let row = sqlx::query(
            "INSERT INTO meeting_records (
                 org_id, space_id, title, status, started_at, ended_at, location,
                 participants_json, summary_md, transcript_md, notes_md,
                 linked_uris_json, audio_duration_ms, consent_mode,
                 transcription_status, summary_status, calendar_event_id, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING id, org_id, space_id, title, status, started_at, ended_at, location,
                       participants_json, summary_md, transcript_md, notes_md,
                       audio_blob_key, audio_filename, audio_mime_type, audio_size_bytes,
                       audio_duration_ms, consent_mode, transcription_status, summary_status,
                       calendar_event_id, linked_uris_json, created_by, created_at, updated_at,
                       0::BIGINT AS action_item_count, 0::BIGINT AS open_action_count,
                       0::BIGINT AS segment_count",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(&params.title)
        .bind(params.status.as_str())
        .bind(params.started_at)
        .bind(params.ended_at)
        .bind(&params.location)
        .bind(participants_json)
        .bind(&params.summary_md)
        .bind(&params.transcript_md)
        .bind(&params.notes_md)
        .bind(linked_uris_json)
        .bind(params.audio_duration_ms)
        .bind(&params.consent_mode)
        .bind(&params.transcription_status)
        .bind(&params.summary_status)
        .bind(params.calendar_event_id)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating meeting: {err}")))?;

        row_to_meeting_record(&row)
    }

    pub(crate) async fn update_meeting(&self, params: UpdateMeetingParams) -> Result<(), AppError> {
        let participants_json = serde_json::to_value(&params.participants)
            .map_err(|err| AppError::Internal(format!("failed serializing participants: {err}")))?;
        let linked_uris_json = serde_json::to_value(&params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let result = sqlx::query(
            "UPDATE meeting_records
             SET title = $1, status = $2, started_at = $3, ended_at = $4, location = $5,
                 participants_json = $6, summary_md = $7, transcript_md = $8, notes_md = $9,
                 linked_uris_json = $10, audio_duration_ms = $11, consent_mode = $12,
                 transcription_status = $13, summary_status = $14, calendar_event_id = $15,
                 updated_at = now()
             WHERE id = $16
               AND org_id = $17
               AND ($18::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_records.space_id AND sm.user_id = $19
               ))",
        )
        .bind(&params.title)
        .bind(params.status.as_str())
        .bind(params.started_at)
        .bind(params.ended_at)
        .bind(&params.location)
        .bind(participants_json)
        .bind(&params.summary_md)
        .bind(&params.transcript_md)
        .bind(&params.notes_md)
        .bind(linked_uris_json)
        .bind(params.audio_duration_ms)
        .bind(&params.consent_mode)
        .bind(&params.transcription_status)
        .bind(&params.summary_status)
        .bind(params.calendar_event_id)
        .bind(params.meeting_id.as_uuid())
        .bind(params.scope.org_id.as_uuid())
        .bind(params.scope.is_org_admin)
        .bind(params.scope.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating meeting: {err}")))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "meeting '{}' not found",
                params.meeting_id
            )));
        }
        Ok(())
    }

    pub(crate) async fn update_audio_metadata(
        &self,
        params: AttachAudioParams<'_>,
    ) -> Result<(), AppError> {
        let result = sqlx::query(
            "UPDATE meeting_records
             SET audio_blob_key = $1, audio_filename = $2, audio_mime_type = $3,
                 audio_size_bytes = $4, updated_at = now()
             WHERE id = $5
               AND org_id = $6
               AND ($7::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_records.space_id AND sm.user_id = $8
               ))",
        )
        .bind(params.blob_key)
        .bind(params.filename)
        .bind(params.mime_type)
        .bind(params.size_bytes)
        .bind(params.meeting_id.as_uuid())
        .bind(params.scope.org_id.as_uuid())
        .bind(params.scope.is_org_admin)
        .bind(params.scope.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating meeting audio metadata: {err}"))
        })?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "meeting '{}' not found",
                params.meeting_id
            )));
        }
        Ok(())
    }

    pub(crate) async fn delete_meeting_returning_space_and_blob(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
    ) -> Result<(SpaceId, Option<String>), AppError> {
        let row = sqlx::query(
            "DELETE FROM meeting_records
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_records.space_id AND sm.user_id = $4
               ))
             RETURNING space_id, audio_blob_key",
        )
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed deleting meeting: {err}")))?;

        let Some(row) = row else {
            return Err(AppError::NotFound(format!(
                "meeting '{meeting_id}' not found"
            )));
        };
        let space_id = SpaceId::from_uuid(col(&row, "meeting_records", "space_id")?);
        let blob_key: Option<String> = col(&row, "meeting_records", "audio_blob_key")?;
        Ok((space_id, blob_key))
    }

    // ---- Action Items ----

    pub(crate) async fn list_action_items(
        &self,
        org_id: OrgId,
        meeting_id: MeetingId,
    ) -> Result<Vec<MeetingActionItemSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, meeting_id, org_id, space_id, title, assignee_name, due_at,
                    priority, status, linked_uri, created_by, created_at, updated_at
             FROM meeting_action_items
             WHERE meeting_id = $1 AND org_id = $2
             ORDER BY created_at ASC, id ASC
             LIMIT 500",
        )
        .bind(meeting_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing meeting action items: {err}")))?;

        rows.iter().map(row_to_action_item).collect()
    }

    pub(crate) async fn get_action_item(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
        item_id: MeetingActionItemId,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, meeting_id, org_id, space_id, title, assignee_name, due_at,
                    priority, status, linked_uri, created_by, created_at, updated_at
             FROM meeting_action_items
             WHERE id = $1
               AND meeting_id = $2
               AND org_id = $3
               AND ($4::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_action_items.space_id AND sm.user_id = $5
               ))",
        )
        .bind(item_id.as_uuid())
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching meeting action item: {err}")))?;

        match row {
            Some(r) => row_to_action_item(&r),
            None => Err(AppError::NotFound(format!(
                "action item '{item_id}' not found in meeting '{meeting_id}'"
            ))),
        }
    }

    pub(crate) async fn insert_action_item(
        &self,
        params: InsertActionItemParams,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let row = sqlx::query(
            "INSERT INTO meeting_action_items (
                 meeting_id, org_id, space_id, title, assignee_name, due_at,
                 priority, status, linked_uri, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8, $9)
             RETURNING id, meeting_id, org_id, space_id, title, assignee_name, due_at,
                       priority, status, linked_uri, created_by, created_at, updated_at",
        )
        .bind(params.meeting_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(&params.title)
        .bind(&params.assignee_name)
        .bind(params.due_at)
        .bind(params.priority.as_str())
        .bind(&params.linked_uri)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating meeting action item: {err}")))?;

        row_to_action_item(&row)
    }

    pub(crate) async fn update_action_item(
        &self,
        params: UpdateActionItemParams,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let row = sqlx::query(
            "UPDATE meeting_action_items
             SET title = $1, assignee_name = $2, due_at = $3, priority = $4,
                 status = $5, linked_uri = $6, updated_at = now()
             WHERE id = $7
               AND meeting_id = $8
               AND org_id = $9
               AND ($10::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_action_items.space_id AND sm.user_id = $11
               ))
             RETURNING id, meeting_id, org_id, space_id, title, assignee_name, due_at,
                       priority, status, linked_uri, created_by, created_at, updated_at",
        )
        .bind(&params.title)
        .bind(&params.assignee_name)
        .bind(params.due_at)
        .bind(params.priority.as_str())
        .bind(params.status.as_str())
        .bind(&params.linked_uri)
        .bind(params.item_id.as_uuid())
        .bind(params.meeting_id.as_uuid())
        .bind(params.scope.org_id.as_uuid())
        .bind(params.scope.is_org_admin)
        .bind(params.scope.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating meeting action item: {err}")))?;

        match row {
            Some(r) => row_to_action_item(&r),
            None => Err(AppError::NotFound(format!(
                "action item '{}' not found in meeting '{}'",
                params.item_id, params.meeting_id
            ))),
        }
    }

    pub(crate) async fn delete_action_item(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
        item_id: MeetingActionItemId,
    ) -> Result<(), AppError> {
        let result = sqlx::query(
            "DELETE FROM meeting_action_items
             WHERE id = $1
               AND meeting_id = $2
               AND org_id = $3
               AND ($4::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = meeting_action_items.space_id AND sm.user_id = $5
               ))",
        )
        .bind(item_id.as_uuid())
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed deleting meeting action item: {err}")))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "action item '{item_id}' not found in meeting '{meeting_id}'"
            )));
        }
        Ok(())
    }
}

pub(crate) fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|err| AppError::Internal(format!("invalid {table}.{name}: {err}")))
}

fn decode_string_vec(value: serde_json::Value, field: &str) -> Result<Vec<String>, AppError> {
    serde_json::from_value(value)
        .map_err(|err| AppError::Internal(format!("invalid meeting_records.{field}: {err}")))
}

fn row_to_meeting_summary(row: &PgRow) -> Result<MeetingSummary, AppError> {
    let status_raw: String = col(row, "meeting_records", "status")?;
    let participants_val: serde_json::Value = col(row, "meeting_records", "participants_json")?;
    let linked_uris_val: serde_json::Value = col(row, "meeting_records", "linked_uris_json")?;
    let audio_blob_key: Option<String> = col(row, "meeting_records", "audio_blob_key")?;

    Ok(MeetingSummary {
        id: MeetingId::from_uuid(col(row, "meeting_records", "id")?),
        org_id: OrgId::from_uuid(col(row, "meeting_records", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "meeting_records", "space_id")?),
        title: col(row, "meeting_records", "title")?,
        status: status_raw.parse::<MeetingStatus>()?,
        started_at: col(row, "meeting_records", "started_at")?,
        ended_at: col(row, "meeting_records", "ended_at")?,
        location: col(row, "meeting_records", "location")?,
        participants: decode_string_vec(participants_val, "participants_json")?,
        summary_md: col(row, "meeting_records", "summary_md")?,
        has_audio_blob: audio_blob_key.is_some(),
        audio_filename: col(row, "meeting_records", "audio_filename")?,
        audio_mime_type: col(row, "meeting_records", "audio_mime_type")?,
        audio_size_bytes: col(row, "meeting_records", "audio_size_bytes")?,
        audio_duration_ms: col(row, "meeting_records", "audio_duration_ms")?,
        consent_mode: col(row, "meeting_records", "consent_mode")?,
        transcription_status: col(row, "meeting_records", "transcription_status")?,
        summary_status: col(row, "meeting_records", "summary_status")?,
        calendar_event_id: col(row, "meeting_records", "calendar_event_id")?,
        linked_uris: decode_string_vec(linked_uris_val, "linked_uris_json")?,
        action_item_count: col(row, "meeting_records", "action_item_count")?,
        open_action_count: col(row, "meeting_records", "open_action_count")?,
        segment_count: col(row, "meeting_records", "segment_count")?,
        created_by: col::<Option<Uuid>>(row, "meeting_records", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "meeting_records", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "meeting_records", "updated_at")?,
    })
}

fn row_to_meeting_record(row: &PgRow) -> Result<MeetingRecordRow, AppError> {
    Ok(MeetingRecordRow {
        summary: row_to_meeting_summary(row)?,
        transcript_md: col(row, "meeting_records", "transcript_md")?,
        notes_md: col(row, "meeting_records", "notes_md")?,
        audio_blob_key: col(row, "meeting_records", "audio_blob_key")?,
    })
}

pub(crate) fn row_to_action_item(row: &PgRow) -> Result<MeetingActionItemSummary, AppError> {
    let priority_raw: String = col(row, "meeting_action_items", "priority")?;
    let status_raw: String = col(row, "meeting_action_items", "status")?;
    Ok(MeetingActionItemSummary {
        id: MeetingActionItemId::from_uuid(col(row, "meeting_action_items", "id")?),
        meeting_id: MeetingId::from_uuid(col(row, "meeting_action_items", "meeting_id")?),
        org_id: OrgId::from_uuid(col(row, "meeting_action_items", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "meeting_action_items", "space_id")?),
        title: col(row, "meeting_action_items", "title")?,
        assignee_name: col(row, "meeting_action_items", "assignee_name")?,
        due_at: col(row, "meeting_action_items", "due_at")?,
        priority: priority_raw.parse::<MeetingActionPriority>()?,
        status: status_raw.parse::<MeetingActionStatus>()?,
        linked_uri: col(row, "meeting_action_items", "linked_uri")?,
        created_by: col::<Option<Uuid>>(row, "meeting_action_items", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "meeting_action_items", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "meeting_action_items", "updated_at")?,
    })
}
