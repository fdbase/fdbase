//! PostgreSQL 17 repository operations for `meeting_transcript_segments`, single-meeting
//! speaker renaming, and cross-space promotion helpers.
//!
//! Only touches Meetings tables plus read-only kernel `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::meetings::{MeetingActionItemSummary, MeetingTranscriptSegment};
use fdbase_proto::{
    AppError, MeetingActionPriority, MeetingActionStatus, MeetingId, OrgId, SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::domain::{
    ValidatedSegmentItem, render_segments_to_transcript_md, replace_speaker_in_transcript_md,
    sanitize_participants,
};
use crate::repo::{AccessScope, MeetingsRepo, col, row_to_action_item};

#[derive(Debug, Clone)]
pub(crate) struct InsertCopiedActionItemParams {
    pub(crate) meeting_id: MeetingId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) title: String,
    pub(crate) assignee_name: Option<String>,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) priority: MeetingActionPriority,
    pub(crate) status: MeetingActionStatus,
    pub(crate) linked_uri: Option<String>,
    pub(crate) created_by: UserId,
}

impl MeetingsRepo {
    pub(crate) async fn list_segments(
        &self,
        org_id: OrgId,
        meeting_id: MeetingId,
    ) -> Result<Vec<MeetingTranscriptSegment>, AppError> {
        let rows = sqlx::query(
            "SELECT id, meeting_id, seq, start_ms, end_ms, channel, speaker_label,
                    text, confidence, created_at, updated_at
             FROM meeting_transcript_segments
             WHERE meeting_id = $1 AND org_id = $2
             ORDER BY seq ASC, start_ms ASC
             LIMIT 10000",
        )
        .bind(meeting_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_all(self.db().pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed listing meeting transcript segments: {err}"))
        })?;

        rows.iter().map(row_to_transcript_segment).collect()
    }

    pub(crate) async fn upsert_segments_and_sync_transcript(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
        space_id: SpaceId,
        items: &[ValidatedSegmentItem],
        replace: bool,
    ) -> Result<Vec<MeetingTranscriptSegment>, AppError> {
        let mut tx = self
            .db()
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting transaction: {err}")))?;

        if replace {
            sqlx::query(
                "DELETE FROM meeting_transcript_segments
                 WHERE meeting_id = $1 AND org_id = $2",
            )
            .bind(meeting_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed clearing transcript segments: {err}"))
            })?;
        }

        for item in items {
            sqlx::query(
                "INSERT INTO meeting_transcript_segments (
                     meeting_id, org_id, space_id, seq, start_ms, end_ms,
                     channel, speaker_label, text, confidence
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                 ON CONFLICT (meeting_id, seq) DO UPDATE
                 SET start_ms = EXCLUDED.start_ms,
                     end_ms = EXCLUDED.end_ms,
                     channel = EXCLUDED.channel,
                     speaker_label = EXCLUDED.speaker_label,
                     text = EXCLUDED.text,
                     confidence = EXCLUDED.confidence,
                     updated_at = now()",
            )
            .bind(meeting_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(item.seq)
            .bind(item.start_ms)
            .bind(item.end_ms)
            .bind(&item.channel)
            .bind(&item.speaker_label)
            .bind(&item.text)
            .bind(item.confidence)
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed upserting transcript segment: {err}"))
            })?;
        }

        let rows = sqlx::query(
            "SELECT id, meeting_id, seq, start_ms, end_ms, channel, speaker_label,
                    text, confidence, created_at, updated_at
             FROM meeting_transcript_segments
             WHERE meeting_id = $1 AND org_id = $2
             ORDER BY seq ASC, start_ms ASC
             LIMIT 10000",
        )
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed reloading transcript segments: {err}"))
        })?;

        let segments: Vec<MeetingTranscriptSegment> = rows
            .iter()
            .map(row_to_transcript_segment)
            .collect::<Result<_, _>>()?;
        let rebuilt_transcript = render_segments_to_transcript_md(&segments);

        sqlx::query(
            "UPDATE meeting_records
             SET transcript_md = $1, updated_at = now()
             WHERE id = $2 AND org_id = $3",
        )
        .bind(&rebuilt_transcript)
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed syncing transcript_md: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing segments tx: {err}")))?;

        Ok(segments)
    }

    pub(crate) async fn rename_speaker_and_sync(
        &self,
        scope: AccessScope,
        meeting_id: MeetingId,
        from_label: &str,
        to_label: &str,
        existing_participants: Vec<String>,
        existing_transcript: &str,
    ) -> Result<(), AppError> {
        let mut tx = self
            .db()
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting rename tx: {err}")))?;

        let update_res = sqlx::query(
            "UPDATE meeting_transcript_segments
             SET speaker_label = $1, updated_at = now()
             WHERE meeting_id = $2 AND org_id = $3 AND speaker_label = $4",
        )
        .bind(to_label)
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(from_label)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed renaming speaker in segments: {err}")))?;

        let rows = sqlx::query(
            "SELECT id, meeting_id, seq, start_ms, end_ms, channel, speaker_label,
                    text, confidence, created_at, updated_at
             FROM meeting_transcript_segments
             WHERE meeting_id = $1 AND org_id = $2
             ORDER BY seq ASC, start_ms ASC
             LIMIT 10000",
        )
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed loading segments after rename: {err}"))
        })?;

        let segments: Vec<MeetingTranscriptSegment> = rows
            .iter()
            .map(row_to_transcript_segment)
            .collect::<Result<_, _>>()?;

        let updated_transcript = if segments.is_empty() {
            replace_speaker_in_transcript_md(existing_transcript, from_label, to_label)
        } else {
            render_segments_to_transcript_md(&segments)
        };

        let mut renamed_participants: Vec<String> = existing_participants
            .into_iter()
            .map(|p| {
                if !from_label.is_empty() && p == from_label {
                    to_label.to_string()
                } else {
                    p
                }
            })
            .collect();
        if update_res.rows_affected() > 0 {
            renamed_participants.push(to_label.to_string());
        }
        let cleaned_participants = sanitize_participants(renamed_participants)?;
        let participants_json = serde_json::to_value(&cleaned_participants).map_err(|err| {
            AppError::Internal(format!("failed serializing renamed participants: {err}"))
        })?;

        sqlx::query(
            "UPDATE meeting_records
             SET participants_json = $1, transcript_md = $2, updated_at = now()
             WHERE id = $3 AND org_id = $4",
        )
        .bind(participants_json)
        .bind(&updated_transcript)
        .bind(meeting_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating renamed meeting: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing rename tx: {err}")))?;

        Ok(())
    }

    pub(crate) async fn insert_copied_action_item(
        &self,
        params: InsertCopiedActionItemParams,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let row = sqlx::query(
            "INSERT INTO meeting_action_items (
                 meeting_id, org_id, space_id, title, assignee_name, due_at,
                 priority, status, linked_uri, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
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
        .bind(params.status.as_str())
        .bind(&params.linked_uri)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db().pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed copying meeting action item: {err}")))?;

        row_to_action_item(&row)
    }
}

fn row_to_transcript_segment(row: &PgRow) -> Result<MeetingTranscriptSegment, AppError> {
    Ok(MeetingTranscriptSegment {
        id: col::<Uuid>(row, "meeting_transcript_segments", "id")?,
        meeting_id: MeetingId::from_uuid(col(row, "meeting_transcript_segments", "meeting_id")?),
        seq: col(row, "meeting_transcript_segments", "seq")?,
        start_ms: col(row, "meeting_transcript_segments", "start_ms")?,
        end_ms: col(row, "meeting_transcript_segments", "end_ms")?,
        channel: col(row, "meeting_transcript_segments", "channel")?,
        speaker_label: col(row, "meeting_transcript_segments", "speaker_label")?,
        text: col(row, "meeting_transcript_segments", "text")?,
        confidence: col(row, "meeting_transcript_segments", "confidence")?,
        created_at: col::<DateTime<Utc>>(row, "meeting_transcript_segments", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "meeting_transcript_segments", "updated_at")?,
    })
}
