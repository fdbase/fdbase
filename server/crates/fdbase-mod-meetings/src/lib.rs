//! L3 Meetings module (`fdbase-mod-meetings`): meeting records, audio/video blob attachments,
//! structured summaries, and action item tracking.
//!
//! `fdbase-mod-meetings` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
mod repo_segments;
pub mod service;

pub use domain::{
    DEFAULT_SEARCH_LIMIT, MAX_LINKED_URIS, MAX_MEETING_AUDIO_BYTES, MAX_PARTICIPANTS,
    MAX_SEARCH_LIMIT, MAX_SEGMENTS_PER_UPSERT, MAX_TITLE_CHARS, escape_ilike,
    extract_action_candidates, normalize_and_validate_audio_mime, render_segments_to_transcript_md,
    sanitize_audio_filename, validate_uri,
};
pub use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, ExtractMeetingActionsRequest,
    ExtractMeetingActionsResponse, GenerateMeetingMinutesRequest, GenerateMeetingMinutesResponse,
    MeetingActionItemSummary, MeetingDetail, MeetingSummary, MeetingTranscriptSegment,
    PromoteMeetingRequest, RenameMeetingSpeakerRequest, UpdateMeetingActionItemRequest,
    UpdateMeetingRequest, UpsertMeetingSegmentsRequest, UpsertTranscriptSegmentItem,
};
pub use service::MeetingsService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Meetings module.
#[derive(Debug, Default, Clone, Copy)]
pub struct MeetingsModule;

impl MeetingsModule {
    pub const MODULE_ID: &'static str = "meetings";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for MeetingsModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Meetings",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::{TimeZone, Utc};
    use fdbase_platform::blob::BlobStore;
    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, MeetingActionPriority, MeetingActionStatus, MeetingStatus, OrgId, Principal,
        Role, SessionId, SpaceId, UserId,
    };
    use uuid::Uuid;

    use super::*;

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: format!("user-{user_id}@fdbase.local"),
            display_name: "Meeting Test User".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn module_metadata_matches_meetings_contract() {
        let module = MeetingsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "meetings");
        assert_eq!(meta.name, "Meetings");
    }

    async fn seed_org_with_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("meetings-org-{suffix}"))
            .bind(format!("Meetings Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(owner_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("meetings-owner-{suffix}@fdbase.local"))
        .bind("Meetings Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'member')",
        )
        .bind(member_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("meetings-member-{suffix}@fdbase.local"))
        .bind("Meetings Member")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        for (space_id, slug, name) in [
            (space_a, format!("space-a-{suffix}"), "Space A"),
            (space_b, format!("space-b-{suffix}"), "Space B"),
        ] {
            sqlx::query(
                "INSERT INTO spaces (id, org_id, slug, name, created_by)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(space_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(slug)
            .bind(name)
            .bind(owner_id.as_uuid())
            .execute(db.pool())
            .await?;
        }

        // Grant member access only to space_a
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_a.as_uuid())
        .bind(member_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            make_principal(org_id, owner_id, Role::Owner),
            make_principal(org_id, member_id, Role::Member),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_meetings_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-meetings-test-{suffix}"));
        let blobs = BlobStore::new_local(&tmp_dir)?;
        let service = MeetingsService::new(db.clone(), blobs.clone());

        let (owner, member, space_a, space_b) = seed_org_with_spaces(&db, &suffix).await?;
        let (other_org_owner, _, other_space, _) =
            seed_org_with_spaces(&db, &format!("other-{suffix}")).await?;

        let started_at = Utc.with_ymd_and_hms(2026, 12, 31, 9, 0, 0).single();
        let ended_at = Utc.with_ymd_and_hms(2026, 12, 31, 10, 0, 0).single();

        // 1. Meeting CRUD + soft fdb:// URI roundtrip
        let created = service
            .create_meeting(
                &owner,
                CreateMeetingRequest {
                    space_id: space_a,
                    title: "Q4 Architecture Review".to_string(),
                    status: Some(MeetingStatus::InProgress),
                    started_at,
                    ended_at,
                    location: Some("Room 402 / Zoom".to_string()),
                    participants: Some(vec![
                        "Alice".to_string(),
                        "Bob".to_string(),
                        "Alice".to_string(),
                    ]),
                    summary_md: Some("Reviewed PG17 migration and L3 isolation.".to_string()),
                    transcript_md: Some(
                        "Alice: Let's keep modules isolated via fdb:// URIs.".to_string(),
                    ),
                    notes_md: Some("- [ ] Ship meetings crate\n行动项：补充集成测试".to_string()),
                    linked_uris: Some(vec![
                        "fdb://calendar/event/123".to_string(),
                        "fdb://kb/doc/456".to_string(),
                    ]),
                    audio_duration_ms: Some(3_600_000),
                    consent_mode: Some("announced_notice".to_string()),
                    transcription_status: Some("completed".to_string()),
                    summary_status: Some("idle".to_string()),
                    calendar_event_id: None,
                },
            )
            .await?;

        assert_eq!(created.meeting.title, "Q4 Architecture Review");
        assert_eq!(created.meeting.status, MeetingStatus::InProgress);
        assert_eq!(created.meeting.participants, vec!["Alice", "Bob"]);
        assert_eq!(
            created.meeting.linked_uris,
            vec!["fdb://calendar/event/123", "fdb://kb/doc/456"]
        );
        assert!(!created.meeting.has_audio_blob);
        assert_eq!(created.meeting.action_item_count, 0);
        assert_eq!(created.meeting.open_action_count, 0);
        assert_eq!(created.meeting.audio_duration_ms, 3_600_000);
        assert_eq!(created.meeting.consent_mode, "announced_notice");
        assert_eq!(created.meeting.transcription_status, "completed");

        // Unsafe URI rejected on create
        let bad_uri = service
            .create_meeting(
                &owner,
                CreateMeetingRequest {
                    space_id: space_a,
                    title: "Bad URI Meeting".to_string(),
                    status: None,
                    started_at: None,
                    ended_at: None,
                    location: None,
                    participants: None,
                    summary_md: None,
                    transcript_md: None,
                    notes_md: None,
                    linked_uris: Some(vec!["javascript:alert(1)".to_string()]),
                    audio_duration_ms: None,
                    consent_mode: None,
                    transcription_status: None,
                    summary_status: None,
                    calendar_event_id: None,
                },
            )
            .await;
        assert!(matches!(bad_uri, Err(AppError::BadRequest(_))));

        // Update meeting status & notes
        let updated = service
            .update_meeting(
                &owner,
                created.meeting.id,
                UpdateMeetingRequest {
                    title: Some("Q4 Architecture Review (Final)".to_string()),
                    status: Some(MeetingStatus::Completed),
                    summary_md: Some("Finalized L3 meetings isolation and 中文纪要.".to_string()),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(updated.meeting.title, "Q4 Architecture Review (Final)");
        assert_eq!(updated.meeting.status, MeetingStatus::Completed);
        assert_eq!(updated.meeting.linked_uris.len(), 2);

        // 2. Binary audio/transcript Blob attach -> download -> replace -> delete cleanup
        let audio_v1: Vec<u8> = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01];
        let with_audio_v1 = service
            .attach_audio_blob(
                &owner,
                created.meeting.id,
                "../../unsafe/standup-v1.webm",
                "audio/webm; codecs=opus",
                audio_v1.clone(),
            )
            .await?;
        assert!(with_audio_v1.meeting.has_audio_blob);
        assert_eq!(
            with_audio_v1.meeting.audio_filename.as_deref(),
            Some("standup-v1.webm")
        );
        assert_eq!(
            with_audio_v1.meeting.audio_mime_type.as_deref(),
            Some("audio/webm")
        );
        assert_eq!(
            with_audio_v1.meeting.audio_size_bytes,
            audio_v1.len() as i64
        );

        let (dl_name, dl_mime, dl_bytes) = service
            .download_audio_blob(&owner, created.meeting.id)
            .await?;
        assert_eq!(dl_name, "standup-v1.webm");
        assert_eq!(dl_mime, "audio/webm");
        assert_eq!(dl_bytes, audio_v1);

        // Inspect old blob key directly in DB so we can verify replacement deletes old blob
        let old_blob_key: String =
            sqlx::query_scalar("SELECT audio_blob_key FROM meeting_records WHERE id = $1")
                .bind(created.meeting.id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        assert!(blobs.exists(&old_blob_key).await?);

        // Replace with VTT transcript attachment
        let vtt_v2 = b"WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nShip meetings module.\n".to_vec();
        let with_audio_v2 = service
            .attach_audio_blob(
                &owner,
                created.meeting.id,
                "transcript.vtt",
                "text/vtt",
                vtt_v2.clone(),
            )
            .await?;
        assert_eq!(
            with_audio_v2.meeting.audio_filename.as_deref(),
            Some("transcript.vtt")
        );
        let new_blob_key: String =
            sqlx::query_scalar("SELECT audio_blob_key FROM meeting_records WHERE id = $1")
                .bind(created.meeting.id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        assert_ne!(old_blob_key, new_blob_key);
        assert!(!blobs.exists(&old_blob_key).await?);
        assert!(blobs.exists(&new_blob_key).await?);

        let (_, _, dl_v2) = service
            .download_audio_blob(&owner, created.meeting.id)
            .await?;
        assert_eq!(dl_v2, vtt_v2);

        // 3. ActionItem CRUD & enum transitions (Open -> InProgress -> Done)
        let action_1 = service
            .create_action_item(
                &owner,
                created.meeting.id,
                CreateMeetingActionItemRequest {
                    title: "Verify sql-ownership-lint".to_string(),
                    assignee_name: Some("Alice".to_string()),
                    due_at: ended_at,
                    priority: Some(MeetingActionPriority::High),
                    linked_uri: Some("fdb://tables/record/789".to_string()),
                },
            )
            .await?;
        assert_eq!(action_1.status, MeetingActionStatus::Open);
        assert_eq!(action_1.priority, MeetingActionPriority::High);
        assert_eq!(
            action_1.linked_uri.as_deref(),
            Some("fdb://tables/record/789")
        );

        let action_2 = service
            .create_action_item(
                &owner,
                created.meeting.id,
                CreateMeetingActionItemRequest {
                    title: "Prepare Wave 3 search integration".to_string(),
                    assignee_name: Some("Bob".to_string()),
                    due_at: None,
                    priority: None,
                    linked_uri: None,
                },
            )
            .await?;
        assert_eq!(action_2.priority, MeetingActionPriority::Medium);

        let in_progress = service
            .update_action_item(
                &owner,
                created.meeting.id,
                action_1.id,
                UpdateMeetingActionItemRequest {
                    title: None,
                    assignee_name: None,
                    due_at: None,
                    priority: None,
                    status: Some(MeetingActionStatus::InProgress),
                    linked_uri: None,
                },
            )
            .await?;
        assert_eq!(in_progress.status, MeetingActionStatus::InProgress);

        let done = service
            .update_action_item(
                &owner,
                created.meeting.id,
                action_1.id,
                UpdateMeetingActionItemRequest {
                    title: None,
                    assignee_name: None,
                    due_at: None,
                    priority: None,
                    status: Some(MeetingActionStatus::Done),
                    linked_uri: None,
                },
            )
            .await?;
        assert_eq!(done.status, MeetingActionStatus::Done);

        // Check counts on list & detail
        let detail = service.get_meeting(&owner, created.meeting.id).await?;
        assert_eq!(detail.action_items.len(), 2);
        assert_eq!(detail.meeting.action_item_count, 2);
        assert_eq!(detail.meeting.open_action_count, 1);

        // Delete one action item
        service
            .delete_action_item(&owner, created.meeting.id, action_2.id)
            .await?;
        let detail_after_del = service.get_meeting(&owner, created.meeting.id).await?;
        assert_eq!(detail_after_del.action_items.len(), 1);
        assert_eq!(detail_after_del.meeting.action_item_count, 1);
        assert_eq!(detail_after_del.meeting.open_action_count, 0);

        // 4. Search (English + CJK)
        let en_hits = service
            .search_meetings(&owner, Some(space_a), "Architecture", 10)
            .await?;
        assert_eq!(en_hits.len(), 1);
        assert_eq!(en_hits[0].id, created.meeting.id);

        let cjk_hits = service
            .search_meetings(&owner, Some(space_a), "中文纪要", 10)
            .await?;
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].id, created.meeting.id);

        // 5. Space membership isolation (member sees space_a, not space_b)
        let space_b_meeting = service
            .create_meeting(
                &owner,
                CreateMeetingRequest {
                    space_id: space_b,
                    title: "Private Space B Sync".to_string(),
                    status: None,
                    started_at: None,
                    ended_at: None,
                    location: None,
                    participants: None,
                    summary_md: Some("Restricted executive review".to_string()),
                    transcript_md: None,
                    notes_md: None,
                    linked_uris: None,
                    audio_duration_ms: None,
                    consent_mode: None,
                    transcription_status: None,
                    summary_status: None,
                    calendar_event_id: None,
                },
            )
            .await?;

        let member_list = service.list_meetings(&member, None, None, None).await?;
        assert_eq!(member_list.len(), 1);
        assert_eq!(member_list[0].id, created.meeting.id);
        assert!(matches!(
            service
                .get_meeting(&member, space_b_meeting.meeting.id)
                .await,
            Err(AppError::NotFound(_))
        ));

        // 6. Cross-org isolation
        assert!(matches!(
            service
                .get_meeting(&other_org_owner, created.meeting.id)
                .await,
            Err(AppError::NotFound(_))
        ));
        let other_org_list = service
            .list_meetings(&other_org_owner, None, None, None)
            .await?;
        assert!(other_org_list.is_empty());
        assert!(matches!(
            service
                .create_meeting(
                    &other_org_owner,
                    CreateMeetingRequest {
                        space_id: space_a,
                        title: "Cross Org Attempt".to_string(),
                        status: None,
                        started_at: None,
                        ended_at: None,
                        location: None,
                        participants: None,
                        summary_md: None,
                        transcript_md: None,
                        notes_md: None,
                        linked_uris: None,
                        audio_duration_ms: None,
                        consent_mode: None,
                        transcription_status: None,
                        summary_status: None,
                        calendar_event_id: None,
                    },
                )
                .await,
            Err(AppError::NotFound(_))
        ));
        let _ = other_space;

        // 6b. Structured segments upsert -> transcript sync -> speaker rename -> promote
        let segs = service
            .upsert_segments(
                &owner,
                created.meeting.id,
                UpsertMeetingSegmentsRequest {
                    segments: vec![
                        UpsertTranscriptSegmentItem {
                            seq: 0,
                            start_ms: 0,
                            end_ms: 4_000,
                            channel: "mic".to_string(),
                            speaker_label: "Alice".to_string(),
                            text: "100% committed to shipping v2".to_string(),
                            confidence: Some(0.96),
                        },
                        UpsertTranscriptSegmentItem {
                            seq: 1,
                            start_ms: 4_000,
                            end_ms: 9_000,
                            channel: "system".to_string(),
                            speaker_label: "Bob".to_string(),
                            text: "Let's keep speaker rename scoped".to_string(),
                            confidence: Some(0.91),
                        },
                    ],
                    replace: true,
                },
            )
            .await?;
        assert_eq!(segs.len(), 2);

        // ILIKE escaping check: literal "100%" matches only the meeting containing "100%"
        let pct_hits = service
            .search_meetings(&owner, Some(space_a), "100%", 10)
            .await?;
        assert_eq!(pct_hits.len(), 1);
        assert_eq!(pct_hits[0].id, created.meeting.id);
        let non_matching_wildcard = service
            .search_meetings(&owner, Some(space_a), "___NO_SUCH___%", 10)
            .await?;
        assert!(non_matching_wildcard.is_empty());

        let renamed = service
            .rename_speaker(
                &owner,
                created.meeting.id,
                RenameMeetingSpeakerRequest {
                    from_label: "Alice".to_string(),
                    to_label: "Alice Zhang".to_string(),
                },
            )
            .await?;
        assert_eq!(renamed.segments[0].speaker_label, "Alice Zhang");
        assert!(renamed.transcript_md.contains("[00:00] Alice Zhang:"));
        assert!(
            renamed
                .meeting
                .participants
                .contains(&"Alice Zhang".to_string())
        );
        assert_eq!(renamed.meeting.segment_count, 2);

        // Cross-space promote with speaker redaction & audio stripping
        let promoted = service
            .promote_meeting(
                &owner,
                created.meeting.id,
                PromoteMeetingRequest {
                    target_space_id: space_b,
                    strip_raw_audio: Some(true),
                    redact_speakers: Some(true),
                    note: Some("Shared with leadership".to_string()),
                },
            )
            .await?;
        assert_eq!(promoted.meeting.space_id, space_b);
        assert!(!promoted.meeting.has_audio_blob);
        assert_eq!(promoted.segments.len(), 2);
        assert_eq!(promoted.segments[0].speaker_label, "参会人 A");
        assert_eq!(promoted.segments[1].speaker_label, "参会人 B");
        assert!(
            promoted
                .notes_md
                .contains("晋升说明：Shared with leadership")
        );
        assert_eq!(promoted.action_items.len(), 1);

        // 7. Delete meeting cleans up blob and returns SpaceId
        let deleted_space = service.delete_meeting(&owner, created.meeting.id).await?;
        assert_eq!(deleted_space, space_a);
        assert!(!blobs.exists(&new_blob_key).await?);

        // Clean up seeded orgs & temp dir
        for oid in [owner.org_id, other_org_owner.org_id] {
            sqlx::query("DELETE FROM orgs WHERE id = $1")
                .bind(oid.as_uuid())
                .execute(db.pool())
                .await?;
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);

        Ok(())
    }
}
