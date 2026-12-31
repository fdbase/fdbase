//! PostgreSQL 17 + `BlobStore` backed Meetings service: meeting records CRUD, audio/transcript
//! blob attachments, action item tracking, soft `fdb://` URI links, and hybrid FTS search.

use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary, UpdateMeetingActionItemRequest, UpdateMeetingRequest,
};
use fdbase_proto::{
    AppError, MeetingActionItemId, MeetingActionPriority, MeetingId, MeetingStatus, Principal,
    Role, SpaceId,
};

use crate::domain::{
    build_audio_blob_key, normalize_and_validate_audio_mime, normalize_search_limit,
    sanitize_audio_filename, sanitize_linked_uris, sanitize_optional_assignee,
    sanitize_optional_uri, sanitize_participants, sanitize_short_field, validate_action_title,
    validate_audio_size, validate_meeting_title, validate_time_range,
};
use crate::repo::{
    AccessScope, AttachAudioParams, InsertActionItemParams, InsertMeetingParams,
    ListMeetingsParams, MeetingsRepo, SearchMeetingsParams, UpdateActionItemParams,
    UpdateMeetingParams,
};

/// PostgreSQL 17 + `BlobStore` Meetings service enforcing strict `org_id` and space membership
/// isolation.
#[derive(Debug, Clone)]
pub struct MeetingsService {
    repo: MeetingsRepo,
    blobs: BlobStore,
}

impl MeetingsService {
    /// Creates a new `MeetingsService` backed by PostgreSQL 17 and `BlobStore`.
    #[must_use]
    pub const fn new(db: DbPool, blobs: BlobStore) -> Self {
        Self {
            repo: MeetingsRepo::new(db),
            blobs,
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    /// Returns a reference to the underlying blob store.
    #[must_use]
    pub const fn blobs(&self) -> &BlobStore {
        &self.blobs
    }

    fn access_scope(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    // ========================================================================
    // Meetings
    // ========================================================================

    /// Lists meetings visible to `principal` with optional space, status, and text filters.
    pub async fn list_meetings(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        status: Option<MeetingStatus>,
        query: Option<&str>,
    ) -> Result<Vec<MeetingSummary>, AppError> {
        let normalized_query = query.map(str::trim).filter(|q| !q.is_empty());
        self.repo
            .list_meetings(ListMeetingsParams {
                scope: Self::access_scope(principal),
                space_id,
                status,
                query: normalized_query,
            })
            .await
    }

    /// Fetches full meeting details including transcript, notes, and ordered action items.
    pub async fn get_meeting(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
    ) -> Result<MeetingDetail, AppError> {
        let scope = Self::access_scope(principal);
        let record = self.repo.get_meeting_record(scope, meeting_id).await?;
        let action_items = self
            .repo
            .list_action_items(principal.org_id, meeting_id)
            .await?;
        Ok(MeetingDetail {
            meeting: record.summary,
            transcript_md: record.transcript_md,
            notes_md: record.notes_md,
            action_items,
        })
    }

    /// Creates a new meeting record in `req.space_id`.
    pub async fn create_meeting(
        &self,
        principal: &Principal,
        req: CreateMeetingRequest,
    ) -> Result<MeetingDetail, AppError> {
        let scope = Self::access_scope(principal);
        let title = validate_meeting_title(&req.title)?;
        validate_time_range(req.started_at, req.ended_at)?;
        let location = sanitize_short_field(req.location.as_deref().unwrap_or(""), "location")?;
        let participants = sanitize_participants(req.participants.unwrap_or_default())?;
        let linked_uris = sanitize_linked_uris(req.linked_uris.unwrap_or_default())?;

        self.repo.ensure_space_access(scope, req.space_id).await?;

        let record = self
            .repo
            .insert_meeting(InsertMeetingParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                title,
                status: req.status.unwrap_or(MeetingStatus::Scheduled),
                started_at: req.started_at,
                ended_at: req.ended_at,
                location,
                participants,
                summary_md: req.summary_md.unwrap_or_default(),
                transcript_md: req.transcript_md.unwrap_or_default(),
                notes_md: req.notes_md.unwrap_or_default(),
                linked_uris,
                created_by: principal.user_id,
            })
            .await?;

        Ok(MeetingDetail {
            meeting: record.summary,
            transcript_md: record.transcript_md,
            notes_md: record.notes_md,
            action_items: Vec::new(),
        })
    }

    /// Partially updates an existing meeting record.
    pub async fn update_meeting(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        req: UpdateMeetingRequest,
    ) -> Result<MeetingDetail, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_meeting_record(scope, meeting_id).await?;

        let title = match req.title {
            Some(raw) => validate_meeting_title(&raw)?,
            None => existing.summary.title,
        };
        let status = req.status.unwrap_or(existing.summary.status);
        let started_at = req.started_at.or(existing.summary.started_at);
        let ended_at = req.ended_at.or(existing.summary.ended_at);
        validate_time_range(started_at, ended_at)?;

        let location = match req.location {
            Some(raw) => sanitize_short_field(&raw, "location")?,
            None => existing.summary.location,
        };
        let participants = match req.participants {
            Some(items) => sanitize_participants(items)?,
            None => existing.summary.participants,
        };
        let linked_uris = match req.linked_uris {
            Some(uris) => sanitize_linked_uris(uris)?,
            None => existing.summary.linked_uris,
        };

        self.repo
            .update_meeting(UpdateMeetingParams {
                scope,
                meeting_id,
                title,
                status,
                started_at,
                ended_at,
                location,
                participants,
                summary_md: req.summary_md.unwrap_or(existing.summary.summary_md),
                transcript_md: req.transcript_md.unwrap_or(existing.transcript_md),
                notes_md: req.notes_md.unwrap_or(existing.notes_md),
                linked_uris,
            })
            .await?;

        self.get_meeting(principal, meeting_id).await
    }

    /// Deletes a meeting record, cleans up any attached audio blob, and returns its `SpaceId`.
    pub async fn delete_meeting(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
    ) -> Result<SpaceId, AppError> {
        let scope = Self::access_scope(principal);
        let (space_id, audio_blob_key) = self
            .repo
            .delete_meeting_returning_space_and_blob(scope, meeting_id)
            .await?;

        if let Some(blob_key) = audio_blob_key {
            self.delete_blob_best_effort(&blob_key).await;
        }
        Ok(space_id)
    }

    // ========================================================================
    // Audio / Transcript Blob Attachments
    // ========================================================================

    /// Attaches or replaces an audio/transcript binary blob on a meeting record.
    pub async fn attach_audio_blob(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        filename: &str,
        mime_type: &str,
        bytes: Vec<u8>,
    ) -> Result<MeetingDetail, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_meeting_record(scope, meeting_id).await?;

        let size_bytes = validate_audio_size(bytes.len())?;
        let safe_filename = sanitize_audio_filename(filename)?;
        let safe_mime = normalize_and_validate_audio_mime(mime_type)?;
        let new_blob_key = build_audio_blob_key(
            principal.org_id,
            existing.summary.space_id,
            meeting_id,
            &safe_filename,
        );

        self.blobs.put(&new_blob_key, bytes).await?;

        if let Err(err) = self
            .repo
            .update_audio_metadata(AttachAudioParams {
                scope,
                meeting_id,
                blob_key: &new_blob_key,
                filename: &safe_filename,
                mime_type: &safe_mime,
                size_bytes,
            })
            .await
        {
            self.delete_blob_best_effort(&new_blob_key).await;
            return Err(err);
        }

        if let Some(old_key) = existing.audio_blob_key
            && old_key != new_blob_key
        {
            self.delete_blob_best_effort(&old_key).await;
        }

        self.get_meeting(principal, meeting_id).await
    }

    /// Downloads the audio/transcript attachment for a meeting as `(filename, mime_type, bytes)`.
    pub async fn download_audio_blob(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
    ) -> Result<(String, String, Vec<u8>), AppError> {
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_meeting_record(scope, meeting_id).await?;

        let Some(blob_key) = existing.audio_blob_key else {
            return Err(AppError::NotFound(format!(
                "meeting '{meeting_id}' has no audio attachment"
            )));
        };

        let bytes = self.blobs.get(&blob_key).await?;
        let filename = existing
            .summary
            .audio_filename
            .unwrap_or_else(|| "meeting-audio.bin".to_string());
        let mime_type = existing
            .summary
            .audio_mime_type
            .unwrap_or_else(|| "application/octet-stream".to_string());

        Ok((filename, mime_type, bytes))
    }

    // ========================================================================
    // Action Items
    // ========================================================================

    /// Creates a new action item attached to `meeting_id`.
    pub async fn create_action_item(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        req: CreateMeetingActionItemRequest,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let scope = Self::access_scope(principal);
        let title = validate_action_title(&req.title)?;
        let assignee_name = sanitize_optional_assignee(req.assignee_name)?;
        let linked_uri = sanitize_optional_uri(req.linked_uri)?;

        let meeting = self.repo.get_meeting_record(scope, meeting_id).await?;

        self.repo
            .insert_action_item(InsertActionItemParams {
                meeting_id,
                org_id: principal.org_id,
                space_id: meeting.summary.space_id,
                title,
                assignee_name,
                due_at: req.due_at,
                priority: req.priority.unwrap_or(MeetingActionPriority::Medium),
                linked_uri,
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates an existing action item belonging to `meeting_id`.
    pub async fn update_action_item(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        item_id: MeetingActionItemId,
        req: UpdateMeetingActionItemRequest,
    ) -> Result<MeetingActionItemSummary, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self
            .repo
            .get_action_item(scope, meeting_id, item_id)
            .await?;

        let title = match req.title {
            Some(raw) => validate_action_title(&raw)?,
            None => existing.title,
        };
        let assignee_name = match req.assignee_name {
            Some(raw) => sanitize_optional_assignee(Some(raw))?,
            None => existing.assignee_name,
        };
        let linked_uri = match req.linked_uri {
            Some(raw) => sanitize_optional_uri(Some(raw))?,
            None => existing.linked_uri,
        };

        self.repo
            .update_action_item(UpdateActionItemParams {
                scope,
                meeting_id,
                item_id,
                title,
                assignee_name,
                due_at: req.due_at.or(existing.due_at),
                priority: req.priority.unwrap_or(existing.priority),
                status: req.status.unwrap_or(existing.status),
                linked_uri,
            })
            .await
    }

    /// Deletes an action item from `meeting_id`.
    pub async fn delete_action_item(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        item_id: MeetingActionItemId,
    ) -> Result<(), AppError> {
        let scope = Self::access_scope(principal);
        self.repo
            .delete_action_item(scope, meeting_id, item_id)
            .await
    }

    // ========================================================================
    // Search
    // ========================================================================

    /// Searches meetings across title, summary, notes, and transcript for the global search hub.
    pub async fn search_meetings(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MeetingSummary>, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        self.repo
            .search_meetings(SearchMeetingsParams {
                scope: Self::access_scope(principal),
                space_id,
                query: trimmed,
                limit: normalize_search_limit(limit),
            })
            .await
    }

    async fn delete_blob_best_effort(&self, key: &str) {
        match self.blobs.delete(key).await {
            Ok(()) | Err(AppError::NotFound(_)) => {}
            Err(err) => {
                tracing::warn!(blob_key = %key, error = %err, "failed to clean up meeting audio blob");
            }
        }
    }
}
