//! End-to-end PG17 integration tests for Meetings v2:
//! - HTTP Range streaming (`206 Partial Content` / `416 Range Not Satisfiable`) & RFC 5987 CJK filename
//! - Structured transcript segments (`GET/PUT /segments`) & FTS sync
//! - Single-meeting PIPL speaker rename (`PATCH /speakers`)
//! - Minutes generation (`POST /generate-minutes`) with `heuristic_fallback`, action dedup & MemoryHub sync
//! - Async MemoryHub sync & `meetings.update` / `meetings.action_item.update` audit logs
//! - Action extraction (`POST /extract-actions`)
//! - Cross-space promote (`POST /promote`) with audio strip/copy, speaker redaction & RBAC/plugin checks
//! - Agent tools (`meetings_get`, `meetings_create`, `meetings_generate_minutes`, fixed priority enum)

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{
    PG_TEST_LOCK, bootstrap_setup_and_login, build_pg_app, cleanup_tenant, send_json, send_raw,
    send_status,
};
use fdbase_proto::dto::audit::AuditLogEntry;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, ExtractMeetingActionsRequest,
    ExtractMeetingActionsResponse, GenerateMeetingMinutesRequest, GenerateMeetingMinutesResponse,
    MeetingActionItemSummary, MeetingDetail, MeetingSummary, MeetingTranscriptSegment,
    PromoteMeetingRequest, RenameMeetingSpeakerRequest, UpdateMeetingActionItemRequest,
    UpdateMeetingRequest, UpsertMeetingSegmentsRequest, UpsertTranscriptSegmentItem,
};
use fdbase_proto::dto::memory::MemoryEntryView;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_MEETINGS, UpdatePluginStateRequest};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::{MeetingActionStatus, MeetingStatus, ToolRiskLevel};
use serde_json::{Value, json};
use uuid::Uuid;

async fn upload_multipart_audio(
    app: &Router,
    uri: &str,
    token: &str,
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error>> {
    let boundary = "----fdbaseMeetingsV2Boundary";
    let mut payload = Vec::new();
    payload.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    payload.extend_from_slice(bytes);
    payload.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let req = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(payload))?;
    let (status, _headers, body) = send_raw(app, req).await?;
    Ok((status, body))
}

#[tokio::test]
async fn pg17_meetings_v2_end_to_end_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = bootstrap_setup_and_login(&app, &db, "meetings-v2").await?;
    let space_a = tenant.space_id;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: Some(format!("meet-v2-target-{}", Uuid::new_v4().simple())),
            name: "Meetings Target Space".to_string(),
            description: Some("Cross-space promote target".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Verify built-in meetings tools & fixed priority enum (no "urgent")
    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let find_tool = |name: &str| {
        tools
            .iter()
            .find(|t| t.name == name)
            .cloned()
            .ok_or_else(|| format!("missing tool {name}"))
    };
    assert_eq!(
        find_tool("meetings_get")?.risk_level,
        ToolRiskLevel::ReadOnly
    );
    assert_eq!(
        find_tool("meetings_create")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );
    assert_eq!(
        find_tool("meetings_generate_minutes")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );
    let action_tool = find_tool("meetings_create_action_item")?;
    assert_eq!(
        action_tool.parameters_schema["properties"]["priority"]["enum"],
        json!(["low", "medium", "high"])
    );

    // 2. Create two meetings (second verifies single-meeting speaker rename isolation)
    let calendar_event_id = Uuid::new_v4();
    let meeting_a: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id: space_a,
            title: "周会 100% 冲刺评审".to_string(),
            status: Some(MeetingStatus::InProgress),
            started_at: None,
            ended_at: None,
            location: Some("Zoom".to_string()),
            participants: Some(vec!["Speaker 1".to_string(), "Speaker 2".to_string()]),
            summary_md: Some("决策: 全面升级会议系统到 v2 架构".to_string()),
            transcript_md: None,
            notes_md: Some(
                "决策: 优先落地 HTTP Range 分段流式播放\n- [ ] 补齐会议单测\n行动项：验证 MemoryHub 去重"
                    .to_string(),
            ),
            linked_uris: None,
            audio_duration_ms: Some(125_000),
            consent_mode: Some("announced_notice".to_string()),
            transcription_status: Some("completed".to_string()),
            summary_status: Some("idle".to_string()),
            calendar_event_id: Some(calendar_event_id),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(meeting_a.meeting.audio_duration_ms, 125_000);
    assert_eq!(meeting_a.meeting.consent_mode, "announced_notice");
    assert_eq!(meeting_a.meeting.calendar_event_id, Some(calendar_event_id));

    let meeting_other: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id: space_a,
            title: "Other Meeting".to_string(),
            status: Some(MeetingStatus::Scheduled),
            started_at: None,
            ended_at: None,
            location: None,
            participants: Some(vec!["Speaker 1".to_string()]),
            summary_md: None,
            transcript_md: None,
            notes_md: None,
            linked_uris: None,
            audio_duration_ms: None,
            consent_mode: None,
            transcription_status: None,
            summary_status: None,
            calendar_event_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 3. Upload Chinese-named audio and test 200, 206 Range, 416 invalid Range, RFC 5987 header
    let audio_bytes: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    let (up_status, _) = upload_multipart_audio(
        &app,
        &format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id),
        &tenant.token,
        "周会录音.webm",
        "audio/webm",
        &audio_bytes,
    )
    .await?;
    assert_eq!(up_status, StatusCode::OK);

    let range_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .header(header::RANGE, "bytes=100-199")
        .body(Body::empty())?;
    let (st_206, hdr_206, body_206) = send_raw(&app, range_req).await?;
    assert_eq!(st_206, StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        hdr_206
            .get(header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        hdr_206
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some("bytes 100-199/4096")
    );
    assert_eq!(
        hdr_206
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()),
        Some("100")
    );
    let disp = hdr_206
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        disp.contains("filename*=UTF-8''%E5%91%A8%E4%BC%9A%E5%BD%95%E9%9F%B3.webm"),
        "expected RFC 5987 CJK filename, got: {disp}"
    );
    assert_eq!(body_206, &audio_bytes[100..=199]);

    let bad_range_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .header(header::RANGE, "bytes=9999-10000")
        .body(Body::empty())?;
    let (st_416, hdr_416, _) = send_raw(&app, bad_range_req).await?;
    assert_eq!(st_416, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        hdr_416
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some("bytes */4096")
    );

    // 4. Upsert structured segments + speaker rename (PIPL single-meeting scope)
    let upserted_detail: MeetingDetail = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/meetings/{}/segments", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&UpsertMeetingSegmentsRequest {
            segments: vec![
                UpsertTranscriptSegmentItem {
                    seq: 0,
                    start_ms: 0,
                    end_ms: 5_000,
                    channel: "mic".to_string(),
                    speaker_label: "Speaker 1".to_string(),
                    text: "决策: 本周上线结构化分段与 Range 音频".to_string(),
                    confidence: Some(0.95),
                },
                UpsertTranscriptSegmentItem {
                    seq: 1,
                    start_ms: 5_000,
                    end_ms: 12_000,
                    channel: "system".to_string(),
                    speaker_label: String::new(),
                    text: "待办: 整理多端同步文档".to_string(),
                    confidence: Some(0.92),
                },
            ],
            replace: true,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(upserted_detail.segments.len(), 2);
    assert_eq!(upserted_detail.meeting.segment_count, 2);
    assert!(
        upserted_detail
            .transcript_md
            .contains("决策: 本周上线结构化分段与 Range 音频")
    );

    let listed_segs: Vec<MeetingTranscriptSegment> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}/segments", meeting_a.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(listed_segs.len(), 2);

    let renamed: MeetingDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/meetings/{}/speakers", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&RenameMeetingSpeakerRequest {
            from_label: "Speaker 1".to_string(),
            to_label: "张明".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(renamed.segments[0].speaker_label, "张明");
    assert!(renamed.transcript_md.contains("[00:00] 张明:"));
    assert!(renamed.meeting.participants.contains(&"张明".to_string()));

    // Rename unnamed segment (from_label == "") -> "李华"
    let renamed_empty: MeetingDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/meetings/{}/speakers", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&RenameMeetingSpeakerRequest {
            from_label: String::new(),
            to_label: "李华".to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(renamed_empty.segments[1].speaker_label, "李华");
    assert!(renamed_empty.transcript_md.contains("[00:05] 李华:"));
    assert!(
        renamed_empty
            .meeting
            .participants
            .contains(&"李华".to_string())
    );

    // Ensure other meeting's "Speaker 1" was NOT touched
    let other_reloaded: MeetingDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}", meeting_other.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(other_reloaded.meeting.participants, vec!["Speaker 1"]);

    // 5. Extract actions (dry-run vs create: true with dedup)
    let preview: ExtractMeetingActionsResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/extract-actions", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&ExtractMeetingActionsRequest {
            create: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!preview.candidates.is_empty());
    assert!(preview.created.is_empty());

    let extracted: ExtractMeetingActionsResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/extract-actions", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&ExtractMeetingActionsRequest { create: Some(true) }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(extracted.created.len(), extracted.candidates.len());

    // 6. Generate minutes (heuristic_fallback when no provider configured) + MemoryHub sync
    let gen_resp: GenerateMeetingMinutesResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/generate-minutes", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&GenerateMeetingMinutesRequest {
            template: Some("review".to_string()),
            create_action_items: Some(true),
            sync_memory: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(gen_resp.generation_mode, "heuristic_fallback");
    assert_eq!(gen_resp.detail.meeting.summary_status, "completed");
    assert!(!gen_resp.decisions.is_empty());
    assert!(gen_resp.synced_memory_count >= 1);

    let expected_uri = format!("fdb://{space_a}/meetings/{}", meeting_a.meeting.id);
    let memories: Vec<MemoryEntryView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/memory"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        memories.iter().any(|m| m.source_uri == expected_uri),
        "expected MemoryHub entry with canonical source_uri {expected_uri}"
    );

    // Second generate-minutes call deduplicates both action items and memory entries
    let gen_resp_2: GenerateMeetingMinutesResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/generate-minutes", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&GenerateMeetingMinutesRequest {
            template: Some("review".to_string()),
            create_action_items: Some(true),
            sync_memory: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(gen_resp_2.created_action_items.len(), 0);
    assert_eq!(gen_resp_2.synced_memory_count, 0);

    // 7. PATCH meeting -> completed + PATCH action item -> audit logs recorded
    let _completed: MeetingDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/meetings/{}", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&UpdateMeetingRequest {
            status: Some(MeetingStatus::Completed),
            ..Default::default()
        }),
        StatusCode::OK,
    )
    .await?;

    let manual_action: MeetingActionItemSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&CreateMeetingActionItemRequest {
            title: "检查审计日志".to_string(),
            assignee_name: Some("张明".to_string()),
            due_at: None,
            priority: None,
            linked_uri: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _updated_action: MeetingActionItemSummary = send_json(
        &app,
        Method::PATCH,
        &format!(
            "/api/v1/meetings/{}/action-items/{}",
            meeting_a.meeting.id, manual_action.id
        ),
        Some(&tenant.token),
        Some(&UpdateMeetingActionItemRequest {
            status: Some(MeetingActionStatus::Done),
            ..Default::default()
        }),
        StatusCode::OK,
    )
    .await?;

    // 8. Cross-space promote (strip audio + redact speakers, then copy audio, then disabled target)
    let promoted_redacted: MeetingDetail = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/promote", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&PromoteMeetingRequest {
            target_space_id: space_b.id,
            strip_raw_audio: Some(true),
            redact_speakers: Some(true),
            note: Some("脱敏同步给管理层".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(promoted_redacted.meeting.space_id, space_b.id);
    assert!(!promoted_redacted.meeting.has_audio_blob);
    assert_eq!(promoted_redacted.segments.len(), 2);
    assert_eq!(promoted_redacted.segments[0].speaker_label, "参会人 A");
    assert_eq!(promoted_redacted.segments[1].speaker_label, "参会人 B");
    assert!(promoted_redacted.notes_md.contains("脱敏同步给管理层"));

    let promoted_with_audio: MeetingDetail = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/promote", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&PromoteMeetingRequest {
            target_space_id: space_b.id,
            strip_raw_audio: Some(false),
            redact_speakers: Some(false),
            note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(promoted_with_audio.meeting.has_audio_blob);
    assert_eq!(promoted_with_audio.meeting.audio_size_bytes, 4096);

    // Disable core.meetings in target space -> promote must fail with 404
    let _ = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_MEETINGS.to_string(),
            space_id: Some(space_b.id),
            enabled: Some(false),
        }),
    )
    .await?;
    let (promote_disabled_status, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/promote", meeting_a.meeting.id),
        Some(&tenant.token),
        Some(&PromoteMeetingRequest {
            target_space_id: space_b.id,
            strip_raw_audio: Some(true),
            redact_speakers: Some(false),
            note: None,
        }),
    )
    .await?;
    assert_eq!(promote_disabled_status, StatusCode::NOT_FOUND);

    // 9. Verify meetings_get tool execution via MCP endpoint returns full payload
    let mcp_resp: Value = send_json(
        &app,
        Method::POST,
        "/api/v1/mcp",
        Some(&tenant.token),
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "space_id": space_a,
                "name": "meetings_get",
                "arguments": { "meeting_id": meeting_a.meeting.id }
            }
        })),
        StatusCode::OK,
    )
    .await?;
    let mcp_text = mcp_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(
        mcp_text.contains("segments"),
        "meetings_get must include segments: {mcp_text}"
    );
    assert!(
        mcp_text.contains("action_items"),
        "meetings_get must include action_items: {mcp_text}"
    );

    // 10. Verify ILIKE escaping on GET /api/v1/meetings?q=100%25
    let pct_list: Vec<MeetingSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings?space_id={space_a}&q=100%25"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pct_list.len(), 1);
    assert_eq!(pct_list[0].id, meeting_a.meeting.id);

    // 11. Verify audit log entries include meetings.update, meetings.action_item.update, meetings.promote
    let audit_logs: Vec<AuditLogEntry> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/audit?limit=100",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let actions: Vec<&str> = audit_logs.iter().map(|a| a.action.as_str()).collect();
    for expected_action in [
        "meetings.update",
        "meetings.action_item.update",
        "meetings.promote",
        "meetings.segments.upsert",
        "meetings.speakers.rename",
        "meetings.generate_minutes",
    ] {
        assert!(
            actions.contains(&expected_action),
            "missing audit action '{expected_action}' in {actions:?}"
        );
    }

    // Drain any background sync task cleanly before cleanup
    state.tracker.close();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), state.tracker.wait()).await;

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
