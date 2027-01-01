//! PostgreSQL 17 + `BlobStore` backed Meetings service: meeting records CRUD, audio/transcript
//! blob attachments, action item tracking, soft `fdb://` URI links, and hybrid FTS search.

use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary, MeetingTranscriptSegment, PromoteMeetingRequest, RenameMeetingSpeakerRequest,
    UpdateMeetingActionItemRequest, UpdateMeetingRequest, UpsertMeetingSegmentsRequest,
};
use fdbase_proto::{
    AppError, MeetingActionItemId, MeetingActionPriority, MeetingId, MeetingStatus, Principal,
    Role, SpaceId,
};

use crate::domain::{
    MAX_SEGMENTS_PER_UPSERT, ValidatedSegmentItem, build_audio_blob_key,
    build_redacted_speaker_map, normalize_and_validate_audio_mime, normalize_search_limit,
    render_segments_to_transcript_md, replace_speaker_in_transcript_md, sanitize_audio_filename,
    sanitize_linked_uris, sanitize_optional_assignee, sanitize_optional_uri, sanitize_participants,
    sanitize_short_field, validate_action_title, validate_audio_duration_ms, validate_audio_size,
    validate_consent_mode, validate_meeting_title, validate_pipeline_status, validate_segment_item,
    validate_time_range,
};
use crate::repo::{
    AccessScope, AttachAudioParams, InsertActionItemParams, InsertMeetingParams,
    ListMeetingsParams, MeetingsRepo, SearchMeetingsParams, UpdateActionItemParams,
    UpdateMeetingParams,
};
use crate::repo_segments::InsertCopiedActionItemParams;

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

    /// Fetches full meeting details including transcript, notes, segments, and ordered action items.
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
        let segments = self
            .repo
            .list_segments(principal.org_id, meeting_id)
            .await?;
        Ok(MeetingDetail {
            meeting: record.summary,
            transcript_md: record.transcript_md,
            notes_md: record.notes_md,
            action_items,
            segments,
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
        let audio_duration_ms = validate_audio_duration_ms(req.audio_duration_ms.unwrap_or(0))?;
        let consent_mode =
            validate_consent_mode(req.consent_mode.as_deref().unwrap_or("explicit_banner"))?;
        let transcription_status = validate_pipeline_status(
            req.transcription_status.as_deref().unwrap_or("idle"),
            "transcription_status",
        )?;
        let summary_status = validate_pipeline_status(
            req.summary_status.as_deref().unwrap_or("idle"),
            "summary_status",
        )?;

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
                audio_duration_ms,
                consent_mode,
                transcription_status,
                summary_status,
                calendar_event_id: req.calendar_event_id,
                created_by: principal.user_id,
            })
            .await?;

        Ok(MeetingDetail {
            meeting: record.summary,
            transcript_md: record.transcript_md,
            notes_md: record.notes_md,
            action_items: Vec::new(),
            segments: Vec::new(),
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
        let audio_duration_ms = match req.audio_duration_ms {
            Some(ms) => validate_audio_duration_ms(ms)?,
            None => existing.summary.audio_duration_ms,
        };
        let consent_mode = match req.consent_mode {
            Some(raw) => validate_consent_mode(&raw)?,
            None => existing.summary.consent_mode,
        };
        let transcription_status = match req.transcription_status {
            Some(raw) => validate_pipeline_status(&raw, "transcription_status")?,
            None => existing.summary.transcription_status,
        };
        let summary_status = match req.summary_status {
            Some(raw) => validate_pipeline_status(&raw, "summary_status")?,
            None => existing.summary.summary_status,
        };
        let calendar_event_id = req.calendar_event_id.or(existing.summary.calendar_event_id);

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
                audio_duration_ms,
                consent_mode,
                transcription_status,
                summary_status,
                calendar_event_id,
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
    // Structured Transcript Segments, Speaker Rename & Cross-Space Promote
    // ========================================================================

    /// Lists ordered structured transcript segments for `meeting_id`.
    pub async fn list_segments(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
    ) -> Result<Vec<MeetingTranscriptSegment>, AppError> {
        let scope = Self::access_scope(principal);
        let _ = self.repo.get_meeting_record(scope, meeting_id).await?;
        self.repo.list_segments(principal.org_id, meeting_id).await
    }

    /// Upserts (or replaces) structured transcript segments and synchronizes `transcript_md`.
    pub async fn upsert_segments(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        req: UpsertMeetingSegmentsRequest,
    ) -> Result<Vec<MeetingTranscriptSegment>, AppError> {
        if req.segments.len() > MAX_SEGMENTS_PER_UPSERT {
            return Err(AppError::BadRequest(format!(
                "segments exceeds maximum batch size of {MAX_SEGMENTS_PER_UPSERT}"
            )));
        }
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_meeting_record(scope, meeting_id).await?;
        let validated: Vec<ValidatedSegmentItem> = req
            .segments
            .iter()
            .map(validate_segment_item)
            .collect::<Result<_, _>>()?;

        self.repo
            .upsert_segments_and_sync_transcript(
                scope,
                meeting_id,
                existing.summary.space_id,
                &validated,
                req.replace,
            )
            .await
    }

    /// Renames a speaker label strictly within a single meeting (PIPL-compliant) and refreshes
    /// `transcript_md` and `participants`. Allows `from_label == ""` to name unnamed segments.
    pub async fn rename_speaker(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        req: RenameMeetingSpeakerRequest,
    ) -> Result<MeetingDetail, AppError> {
        let from_label = sanitize_short_field(&req.from_label, "from_label")?;
        let to_label = sanitize_short_field(&req.to_label, "to_label")?;
        if to_label.is_empty() {
            return Err(AppError::BadRequest("to_label must not be empty".into()));
        }

        let scope = Self::access_scope(principal);
        let existing = self.repo.get_meeting_record(scope, meeting_id).await?;
        self.repo
            .rename_speaker_and_sync(
                scope,
                meeting_id,
                &from_label,
                &to_label,
                existing.summary.participants,
                &existing.transcript_md,
            )
            .await?;

        self.get_meeting(principal, meeting_id).await
    }

    /// Promotes a meeting into `req.target_space_id` as an independent copy with optional audio
    /// stripping and speaker anonymization (`参会人 A/B/...`).
    pub async fn promote_meeting(
        &self,
        principal: &Principal,
        meeting_id: MeetingId,
        req: PromoteMeetingRequest,
    ) -> Result<MeetingDetail, AppError> {
        let scope = Self::access_scope(principal);
        let source = self.repo.get_meeting_record(scope, meeting_id).await?;
        self.repo
            .ensure_space_access(scope, req.target_space_id)
            .await?;

        let source_segments = self
            .repo
            .list_segments(principal.org_id, meeting_id)
            .await?;
        let source_actions = self
            .repo
            .list_action_items(principal.org_id, meeting_id)
            .await?;

        let strip_raw_audio = req.strip_raw_audio.unwrap_or(true);
        let redact_speakers = req.redact_speakers.unwrap_or(false);

        let redaction_map = if redact_speakers {
            build_redacted_speaker_map(&source.summary.participants, &source_segments)
        } else {
            std::collections::HashMap::new()
        };

        let copied_participants = if redact_speakers {
            let mapped: Vec<String> = source
                .summary
                .participants
                .iter()
                .map(|p| redaction_map.get(p).cloned().unwrap_or_else(|| p.clone()))
                .collect();
            sanitize_participants(mapped)?
        } else {
            source.summary.participants.clone()
        };

        let copied_segments_input: Vec<ValidatedSegmentItem> = source_segments
            .iter()
            .map(|seg| {
                let speaker_label = if redact_speakers {
                    redaction_map
                        .get(&seg.speaker_label)
                        .cloned()
                        .unwrap_or_else(|| seg.speaker_label.clone())
                } else {
                    seg.speaker_label.clone()
                };
                ValidatedSegmentItem {
                    seq: seg.seq,
                    start_ms: seg.start_ms,
                    end_ms: seg.end_ms,
                    channel: seg.channel.clone(),
                    speaker_label,
                    text: seg.text.clone(),
                    confidence: seg.confidence,
                }
            })
            .collect();

        let copied_transcript = if redact_speakers && source_segments.is_empty() {
            let mut text = source.transcript_md.clone();
            for (orig, alias) in &redaction_map {
                text = replace_speaker_in_transcript_md(&text, orig, alias);
            }
            text
        } else if !source_segments.is_empty() {
            let preview_segs: Vec<MeetingTranscriptSegment> = source_segments
                .iter()
                .zip(copied_segments_input.iter())
                .map(|(orig, inp)| {
                    let mut cloned = orig.clone();
                    cloned.speaker_label = inp.speaker_label.clone();
                    cloned
                })
                .collect();
            render_segments_to_transcript_md(&preview_segs)
        } else {
            source.transcript_md.clone()
        };

        let copied_notes = match req.note.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            Some(note) if source.notes_md.trim().is_empty() => format!("> 晋升说明：{note}"),
            Some(note) => format!("> 晋升说明：{note}\n\n{}", source.notes_md),
            None => source.notes_md.clone(),
        };

        let mut linked_uris = source.summary.linked_uris.clone();
        let source_uri = format!("fdb://{}/meetings/{}", source.summary.space_id, meeting_id);
        if !linked_uris.contains(&source_uri) {
            linked_uris.push(source_uri);
        }
        let linked_uris = sanitize_linked_uris(linked_uris)?;

        let created = self
            .repo
            .insert_meeting(InsertMeetingParams {
                org_id: principal.org_id,
                space_id: req.target_space_id,
                title: source.summary.title.clone(),
                status: source.summary.status,
                started_at: source.summary.started_at,
                ended_at: source.summary.ended_at,
                location: source.summary.location.clone(),
                participants: copied_participants,
                summary_md: source.summary.summary_md.clone(),
                transcript_md: copied_transcript,
                notes_md: copied_notes,
                linked_uris,
                audio_duration_ms: if strip_raw_audio {
                    0
                } else {
                    source.summary.audio_duration_ms
                },
                consent_mode: source.summary.consent_mode.clone(),
                transcription_status: source.summary.transcription_status.clone(),
                summary_status: source.summary.summary_status.clone(),
                calendar_event_id: None,
                created_by: principal.user_id,
            })
            .await?;

        let new_meeting_id = created.summary.id;
        if !copied_segments_input.is_empty() {
            let _ = self
                .repo
                .upsert_segments_and_sync_transcript(
                    scope,
                    new_meeting_id,
                    req.target_space_id,
                    &copied_segments_input,
                    true,
                )
                .await?;
        }

        for item in source_actions {
            let assignee_name = if redact_speakers {
                item.assignee_name
                    .map(|name| redaction_map.get(&name).cloned().unwrap_or(name))
            } else {
                item.assignee_name
            };
            let _ = self
                .repo
                .insert_copied_action_item(InsertCopiedActionItemParams {
                    meeting_id: new_meeting_id,
                    org_id: principal.org_id,
                    space_id: req.target_space_id,
                    title: item.title,
                    assignee_name,
                    due_at: item.due_at,
                    priority: item.priority,
                    status: item.status,
                    linked_uri: item.linked_uri,
                    created_by: principal.user_id,
                })
                .await?;
        }

        if !strip_raw_audio && let Some(src_blob_key) = source.audio_blob_key {
            let bytes = self.blobs.get(&src_blob_key).await?;
            let filename = source
                .summary
                .audio_filename
                .as_deref()
                .unwrap_or("meeting-audio.bin");
            let mime_type = source
                .summary
                .audio_mime_type
                .as_deref()
                .unwrap_or("audio/webm");
            let _ = self
                .attach_audio_blob(principal, new_meeting_id, filename, mime_type, bytes)
                .await?;
        }

        self.get_meeting(principal, new_meeting_id).await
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
