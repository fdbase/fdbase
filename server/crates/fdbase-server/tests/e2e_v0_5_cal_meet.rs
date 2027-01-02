//! T30-Node1 permanent PostgreSQL 17 E2E lock for `core.calendar` & `core.meetings`
//! (`e2e_v0_5_cal_meet`).
//!
//! Verifies:
//! 1. Calendar timezones (`Asia/Shanghai` + `-05:00` offset), RRULE expansion, free/busy conflict
//!    detection (excluding `cancelled` events), and lossless/idempotent RFC 5545 ICS roundtrip.
//! 2. Meetings soft `fdb://` URIs, binary 8 KiB non-UTF-8 audio blob SHA-256 roundtrip, and
//!    strict HITL approval gating on `calendar_create_event` & `meetings_create_action_item`
//!    via `POST /api/v1/mcp` + `POST /api/v1/approvals/{id}/decide`.
//! 3. Cross-Space RBAC (Space B Member, Space A Viewer) and Cross-Org isolation (Org 2 Admin).
//! 4. Core plugin toggles (`core.calendar`, `core.meetings`) fail-closed suppression on routes,
//!    global search, and tools, followed by 100% lossless re-enable including binary audio SHA-256.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_5_cal_meet -- --test-threads=1 --nocapture`

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use chrono::{DateTime, Utc};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
    send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{
    AuthResponse, CreateApiTokenRequest, CreatedApiTokenResponse, LoginRequest,
};
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarSummary, CreateCalendarEventRequest, CreateCalendarRequest,
    FreeBusyResponse, ImportIcsRequest, ImportIcsResponse, UpdateCalendarEventRequest,
    UpdateCalendarRequest,
};
use fdbase_proto::dto::mcp::{McpJsonRpcRequest, McpJsonRpcResponse};
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary, UpdateMeetingActionItemRequest, UpdateMeetingRequest,
};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, CalendarEventStatus, GlobalSearchResponse,
    MeetingActionPriority, MeetingActionStatus, MeetingStatus, OrgId, SpaceRole, ToolDescriptor,
    ToolRiskLevel, UserId,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

/// Pure-Rust FIPS 180-4 SHA-256 hex digest helper for binary blob integrity assertions.
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a_2f98,
        0x7137_4491,
        0xb5c0_fbcf,
        0xe9b5_dba5,
        0x3956_c25b,
        0x59f1_11f1,
        0x923f_82a4,
        0xab1c_5ed5,
        0xd807_aa98,
        0x1283_5b01,
        0x2431_85be,
        0x550c_7dc3,
        0x72be_5d74,
        0x80de_b1fe,
        0x9bdc_06a7,
        0xc19b_f174,
        0xe49b_69c1,
        0xefbe_4786,
        0x0fc1_9dc6,
        0x240c_a1cc,
        0x2de9_2c6f,
        0x4a74_84aa,
        0x5cb0_a9dc,
        0x76f9_88da,
        0x983e_5152,
        0xa831_c66d,
        0xb003_27c8,
        0xbf59_7fc7,
        0xc6e0_0bf3,
        0xd5a7_9147,
        0x06ca_6351,
        0x1429_2967,
        0x27b7_0a85,
        0x2e1b_2138,
        0x4d2c_6dfc,
        0x5338_0d13,
        0x650a_7354,
        0x766a_0abb,
        0x81c2_c92e,
        0x9272_2c85,
        0xa2bf_e8a1,
        0xa81a_664b,
        0xc24b_8b70,
        0xc76c_51a3,
        0xd192_e819,
        0xd699_0624,
        0xf40e_3585,
        0x106a_a070,
        0x19a4_c116,
        0x1e37_6c08,
        0x2748_774c,
        0x34b0_bcb5,
        0x391c_0cb3,
        0x4ed8_aa4a,
        0x5b9c_ca4f,
        0x682e_6ff3,
        0x748f_82ee,
        0x78a5_636f,
        0x84c8_7814,
        0x8cc7_0208,
        0x90be_fffa,
        0xa450_6ceb,
        0xbef9_a3f7,
        0xc671_78f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

/// Builds a deterministic 8 KiB non-UTF-8 binary payload resembling a WebM/EBML audio container.
fn deterministic_webm_audio_8k() -> Vec<u8> {
    let mut payload = Vec::with_capacity(8192);
    // EBML header magic bytes (non-UTF-8)
    payload.extend_from_slice(&[
        0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01, 0xFF, 0xFE,
    ]);
    let mut state: u32 = 0x5EED_C0DE;
    while payload.len() < 8192 {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        payload.push((state >> 24) as u8);
    }
    payload
}

/// Sends a multipart/form-data upload with a single `file` field and returns `(status, body)`.
async fn send_multipart_audio(
    app: &axum::Router,
    uri: &str,
    token: &str,
    filename: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error>> {
    let boundary = "----FDBaseAudioBoundary7MA4YWxkTrZu0gW";
    let mut body = Vec::with_capacity(bytes.len() + 256);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let req = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(body))?;

    let (status, _headers, resp_bytes) = send_raw(app, req).await?;
    Ok((status, resp_bytes))
}

fn parse_utc(ts: &str) -> Result<DateTime<Utc>, Box<dyn std::error::Error>> {
    Ok(DateTime::parse_from_rfc3339(ts)?.with_timezone(&Utc))
}

fn assert_forbidden_or_not_found(status: StatusCode, body: &[u8], context: &str) {
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{context}: expected 403 or 404, got {status} body={}",
        String::from_utf8_lossy(body)
    );
}

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert!(
        status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN,
        "{context}: expected 404/403 when plugin disabled, got {status} body={text}"
    );
    if status == StatusCode::NOT_FOUND {
        assert!(
            text.contains("plugin_disabled"),
            "{context}: expected body to contain 'plugin_disabled', got body={text}"
        );
    }
}

async fn seed_user_and_login(
    app: &axum::Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: &str,
    prefix: &str,
) -> Result<(UserId, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let user_id = UserId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(format!("{prefix} User"))
    .bind(&pw_hash)
    .bind(org_role)
    .execute(db.pool())
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest { email, password }),
        StatusCode::OK,
    )
    .await?;

    Ok((user_id, login.token))
}

#[tokio::test]
async fn calendar_timezone_rrule_conflicts_and_ics_lossless_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t30-cal-ics").await?;
    let space_a = tenant.space_id;

    // 1. Create an Asia/Shanghai calendar in Space A.
    let cal_a: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id: space_a,
            name: "Shanghai Engineering Calendar".to_string(),
            description: Some("Primary APAC calendar".to_string()),
            color: Some("#2563eb".to_string()),
            timezone: Some("Asia/Shanghai".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(cal_a.timezone, "Asia/Shanghai");

    // 2. Create recurring weekly event: Monday 09:00 Asia/Shanghai = 01:00Z..02:00Z, MO/WE x 4.
    //    2026-06-01 is Monday; occurrences are Jun 1, Jun 3, Jun 8, Jun 10.
    let rrule_str = "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4";
    let recurring_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal_a.id,
            title: "Weekly Eng Standup".to_string(),
            description: Some("Recurring sync across APAC and US".to_string()),
            location: Some("Room 402".to_string()),
            starts_at: parse_utc("2026-06-01T01:00:00Z")?,
            ends_at: parse_utc("2026-06-01T02:00:00Z")?,
            all_day: Some(false),
            timezone: Some("Asia/Shanghai".to_string()),
            rrule: Some(rrule_str.to_string()),
            status: Some(CalendarEventStatus::Confirmed),
            transparency: None,
            exdates: None,
            attendees: Some(vec!["alice@fdbase.local".to_string()]),
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        recurring_event.rrule.as_deref(),
        Some("FREQ=WEEKLY;COUNT=4;BYDAY=MO,WE")
    );

    // 3. Create overlapping event submitted with a -05:00 timezone offset (equivalent to 01:30Z..02:30Z on Mon Jun 1).
    let overlap_payload = json!({
        "calendar_id": cal_a.id,
        "title": "US East Overlap Sync",
        "description": "Submitted in -05:00 offset",
        "location": "Zoom",
        "starts_at": "2026-05-31T20:30:00-05:00",
        "ends_at": "2026-05-31T21:30:00-05:00",
        "all_day": false,
        "timezone": "America/New_York",
        "status": "confirmed"
    });
    let overlap_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&overlap_payload),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(overlap_event.starts_at, parse_utc("2026-06-01T01:30:00Z")?);
    assert_eq!(overlap_event.ends_at, parse_utc("2026-06-01T02:30:00Z")?);

    // 4. Create an all-day event with CJK title + commas and newlines in description.
    let cjk_title = "季度复盘：研发与产品对齐，第一期";
    let cjk_desc = "议题1，架构评审\n议题2, 性能压测; 指标确认\n结论：通过";
    let all_day_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal_a.id,
            title: cjk_title.to_string(),
            description: Some(cjk_desc.to_string()),
            location: Some("上海总部".to_string()),
            starts_at: parse_utc("2026-06-02T00:00:00Z")?,
            ends_at: parse_utc("2026-06-03T00:00:00Z")?,
            all_day: Some(true),
            timezone: Some("Asia/Shanghai".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(all_day_event.all_day);

    // 5. Create a cancelled event overlapping the exact Monday 01:00Z..02:30Z slot.
    let cancelled_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal_a.id,
            title: "Cancelled Slot Blocker".to_string(),
            description: Some("Must NOT appear in conflicts".to_string()),
            location: None,
            starts_at: parse_utc("2026-06-01T01:15:00Z")?,
            ends_at: parse_utc("2026-06-01T02:15:00Z")?,
            all_day: Some(false),
            timezone: Some("Asia/Shanghai".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Cancelled),
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(cancelled_event.status, CalendarEventStatus::Cancelled);

    // 6. Query GET /api/v1/calendar/freebusy across 2 weeks.
    let fb: FreeBusyResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/calendar/freebusy?space_id={space_a}&start=2026-06-01T00:00:00Z&end=2026-06-15T00:00:00Z"
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;

    let recurring_occs: Vec<_> = fb
        .occurrences
        .iter()
        .filter(|o| o.event_id == recurring_event.id)
        .collect();
    assert_eq!(
        recurring_occs.len(),
        4,
        "expected 4 weekly MO/WE recurring occurrences across 2 weeks, got: {recurring_occs:?}"
    );
    let expected_starts = [
        parse_utc("2026-06-01T01:00:00Z")?,
        parse_utc("2026-06-03T01:00:00Z")?,
        parse_utc("2026-06-08T01:00:00Z")?,
        parse_utc("2026-06-10T01:00:00Z")?,
    ];
    for expected in expected_starts {
        assert!(
            recurring_occs.iter().any(|o| o.starts_at == expected),
            "missing recurring occurrence at {expected}; got {recurring_occs:?}"
        );
    }

    // Assert exact conflict [01:30Z, 02:00Z] and ZERO conflicts involving the cancelled event.
    assert!(
        fb.conflicts.iter().all(|c| {
            c.event_a.event_id != cancelled_event.id && c.event_b.event_id != cancelled_event.id
        }),
        "cancelled event must be EXCLUDED from conflicts, got: {:?}",
        fb.conflicts
    );
    let exact_conflict = fb
        .conflicts
        .iter()
        .find(|c| {
            let pair = (c.event_a.event_id, c.event_b.event_id);
            pair == (recurring_event.id, overlap_event.id)
                || pair == (overlap_event.id, recurring_event.id)
        })
        .ok_or("expected overlap conflict between recurring_event and overlap_event")?;
    assert_eq!(
        exact_conflict.overlap_start,
        parse_utc("2026-06-01T01:30:00Z")?
    );
    assert_eq!(
        exact_conflict.overlap_end,
        parse_utc("2026-06-01T02:00:00Z")?
    );

    // 7. Export ICS via GET /api/v1/calendar/calendars/{id}/export.ics.
    let export_req = Request::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/calendar/calendars/{}/export.ics",
            cal_a.id
        ))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .body(Body::empty())?;
    let (exp_status, exp_headers, exp_bytes) = send_raw(&app, export_req).await?;
    assert_eq!(
        exp_status,
        StatusCode::OK,
        "ICS export failed: {}",
        String::from_utf8_lossy(&exp_bytes)
    );
    let content_type = exp_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        content_type.contains("text/calendar"),
        "expected text/calendar content-type, got '{content_type}'"
    );
    let ics_text = String::from_utf8(exp_bytes)?;
    assert!(ics_text.contains("BEGIN:VCALENDAR"));
    assert!(ics_text.contains("BEGIN:VEVENT"));
    assert!(ics_text.contains("RRULE:"));

    // 8. Create a second calendar and import the exported ICS losslessly.
    let cal_b: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id: space_a,
            name: "ICS Roundtrip Target Calendar".to_string(),
            description: None,
            color: None,
            timezone: Some("Asia/Shanghai".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let first_import: ImportIcsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/import.ics",
        Some(&tenant.token),
        Some(&ImportIcsRequest {
            calendar_id: cal_b.id,
            ics_content: ics_text.clone(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        first_import.imported_count >= 3,
        "expected imported_count >= 3, got {first_import:?}"
    );

    let reimported_events: Vec<CalendarEventSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/calendar/events?space_id={space_a}&calendar_id={}",
            cal_b.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let initial_cal_b_count = reimported_events.len();
    assert!(initial_cal_b_count >= 3);

    let imported_cjk = reimported_events
        .iter()
        .find(|e| e.title == cjk_title)
        .ok_or("re-imported calendar missing CJK all-day event")?;
    assert!(
        imported_cjk.all_day,
        "all_day flag must be preserved losslessly on ICS roundtrip"
    );
    assert_eq!(
        imported_cjk.description, cjk_desc,
        "escaped description with commas and newlines must roundtrip losslessly"
    );

    let imported_recurring = reimported_events
        .iter()
        .find(|e| e.title == "Weekly Eng Standup")
        .ok_or("re-imported calendar missing recurring event")?;
    assert_eq!(
        imported_recurring.rrule, recurring_event.rrule,
        "RRULE must be preserved losslessly on ICS roundtrip"
    );

    // 9. Re-import the exact same ICS a second time into cal_b -> strict idempotency!
    let second_import: ImportIcsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/import.ics",
        Some(&tenant.token),
        Some(&ImportIcsRequest {
            calendar_id: cal_b.id,
            ics_content: ics_text,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        second_import.imported_count, 0,
        "second ICS import must be idempotent with imported_count == 0, got {second_import:?}"
    );
    assert!(
        second_import.updated_count >= 3,
        "second ICS import must update >= 3 existing events, got {second_import:?}"
    );

    let events_after_second: Vec<CalendarEventSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/calendar/events?space_id={space_a}&calendar_id={}",
            cal_b.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        events_after_second.len(),
        initial_cal_b_count,
        "total event count must remain unchanged after idempotent second ICS import"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn meetings_blobs_soft_uris_and_hitl_approval_gate() -> Result<(), Box<dyn std::error::Error>>
{
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t30-meet-hitl").await?;
    let space_a = tenant.space_id;

    // 1. Create a meeting with soft fdb:// URIs, participants, summary, notes, and transcript.
    let linked_cal_uri = format!("fdb://calendar/event/{}", Uuid::new_v4());
    let linked_kb_uri = format!("fdb://kb/doc/{}", Uuid::new_v4());
    let meeting_needle = "APOLLO_MEET_HITL_NEEDLE";

    let created_meeting: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id: space_a,
            title: format!("Architecture Sync {meeting_needle}"),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-06-05T08:00:00Z")?),
            ended_at: Some(parse_utc("2026-06-05T09:00:00Z")?),
            location: Some("Boardroom A".to_string()),
            participants: Some(vec!["Alice Chen".to_string(), "Bob Li".to_string()]),
            summary_md: Some(format!("Summary referencing {meeting_needle}.")),
            transcript_md: Some("Alice: Let's ship v0.5.\nBob: Agreed.".to_string()),
            notes_md: Some("- Follow up on calendar ICS\n- Verify audio blobs".to_string()),
            linked_uris: Some(vec![linked_cal_uri.clone(), linked_kb_uri.clone()]),
            audio_duration_ms: None,
            consent_mode: None,
            transcription_status: None,
            summary_status: None,
            calendar_event_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        created_meeting.meeting.linked_uris,
        vec![linked_cal_uri, linked_kb_uri]
    );
    assert_eq!(
        created_meeting.meeting.participants,
        vec!["Alice Chen".to_string(), "Bob Li".to_string()]
    );
    assert!(!created_meeting.meeting.has_audio_blob);

    // 2. Upload deterministic 8 KiB non-UTF-8 binary audio payload (audio/webm).
    let audio_bytes = deterministic_webm_audio_8k();
    assert_eq!(audio_bytes.len(), 8192);
    assert!(
        std::str::from_utf8(&audio_bytes).is_err(),
        "test payload must be non-UTF-8 binary"
    );
    let expected_sha256 = sha256_hex(&audio_bytes);

    let (up_status, up_body) = send_multipart_audio(
        &app,
        &format!("/api/v1/meetings/{}/audio", created_meeting.meeting.id),
        &tenant.token,
        "sync-recording.webm",
        "audio/webm",
        &audio_bytes,
    )
    .await?;
    assert_eq!(
        up_status,
        StatusCode::OK,
        "audio upload failed: {}",
        String::from_utf8_lossy(&up_body)
    );
    let updated_meeting: MeetingDetail = serde_json::from_slice(&up_body)?;
    assert!(updated_meeting.meeting.has_audio_blob);
    assert_eq!(updated_meeting.meeting.audio_size_bytes, 8192);
    assert_eq!(
        updated_meeting.meeting.audio_mime_type.as_deref(),
        Some("audio/webm")
    );

    // 3. Download via GET /api/v1/meetings/{id}/audio -> exact SHA-256 & byte-for-byte match.
    let dl_req = Request::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/meetings/{}/audio",
            created_meeting.meeting.id
        ))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .body(Body::empty())?;
    let (dl_status, _dl_headers, dl_bytes) = send_raw(&app, dl_req).await?;
    assert_eq!(dl_status, StatusCode::OK);
    assert_eq!(dl_bytes.len(), 8192);
    assert_eq!(sha256_hex(&dl_bytes), expected_sha256);
    assert_eq!(dl_bytes, audio_bytes);

    // 4. Verify GET /api/v1/tools exposes all 4 calendar/meetings tools with exact risk levels.
    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let find_tool = |name: &str| -> Result<&ToolDescriptor, Box<dyn std::error::Error>> {
        tools
            .iter()
            .find(|t| t.name == name)
            .ok_or_else(|| format!("missing expected tool '{name}' in /api/v1/tools").into())
    };
    assert_eq!(
        find_tool("calendar_list_events")?.risk_level,
        ToolRiskLevel::ReadOnly
    );
    assert_eq!(
        find_tool("meetings_search")?.risk_level,
        ToolRiskLevel::ReadOnly
    );
    assert_eq!(
        find_tool("calendar_create_event")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );
    assert_eq!(
        find_tool("meetings_create_action_item")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );

    // 5. Create read+write PAT for POST /api/v1/mcp calls.
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&tenant.token),
        Some(&CreateApiTokenRequest {
            name: "T30 Calendar & Meetings RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(30),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let mcp_uri = format!("/api/v1/mcp?space_id={space_a}");

    let cal_events_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM calendar_events WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let action_items_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM meeting_action_items WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    // 6. Invoke calendar_create_event via POST /api/v1/mcp -> MUST pause for HITL approval!
    let cal_tool_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(101)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "calendar_create_event",
                "arguments": {
                    "title": "HITL Approved Launch Review",
                    "starts_at": "2026-06-06T10:00:00Z",
                    "ends_at": "2026-06-06T11:00:00Z",
                    "description": "Created only after HITL approval"
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        cal_tool_resp.error.is_none(),
        "calendar_create_event returned JSON-RPC error: {:?}",
        cal_tool_resp.error
    );
    let cal_tool_result = cal_tool_resp
        .result
        .ok_or("calendar_create_event missing result")?;
    assert_eq!(
        cal_tool_result["approval_required"].as_bool(),
        Some(true),
        "calendar_create_event MUST require HITL approval: {cal_tool_result}"
    );
    let cal_approval_id = Uuid::parse_str(
        cal_tool_result["approval_id"]
            .as_str()
            .ok_or("calendar_create_event missing approval_id")?,
    )?;

    // 7. Invoke meetings_create_action_item via POST /api/v1/mcp -> MUST pause for HITL approval!
    let meet_tool_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(102)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "meetings_create_action_item",
                "arguments": {
                    "meeting_id": created_meeting.meeting.id.to_string(),
                    "title": "HITL Approved Follow-Up Task",
                    "assignee_name": "Alice Chen",
                    "priority": "high"
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        meet_tool_resp.error.is_none(),
        "meetings_create_action_item returned JSON-RPC error: {:?}",
        meet_tool_resp.error
    );
    let meet_tool_result = meet_tool_resp
        .result
        .ok_or("meetings_create_action_item missing result")?;
    assert_eq!(
        meet_tool_result["approval_required"].as_bool(),
        Some(true),
        "meetings_create_action_item MUST require HITL approval: {meet_tool_result}"
    );
    let meet_approval_id = Uuid::parse_str(
        meet_tool_result["approval_id"]
            .as_str()
            .ok_or("meetings_create_action_item missing approval_id")?,
    )?;

    // Verify NEITHER write materialized in PG17 BEFORE approval, and both approvals are pending.
    let cal_events_pending: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM calendar_events WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let action_items_pending: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM meeting_action_items WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(
        cal_events_pending, cal_events_before,
        "calendar_events count must remain unchanged before HITL approval"
    );
    assert_eq!(
        action_items_pending, action_items_before,
        "meeting_action_items count must remain unchanged before HITL approval"
    );

    for (aid, expected_kind) in [
        (cal_approval_id, "tool.calendar_create_event"),
        (meet_approval_id, "tool.meetings_create_action_item"),
    ] {
        let row =
            sqlx::query("SELECT status, action_kind FROM approvals WHERE id = $1 AND org_id = $2")
                .bind(aid)
                .bind(tenant.org_id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        let status: String = row.try_get("status")?;
        let kind: String = row.try_get("action_kind")?;
        assert_eq!(status, "pending");
        assert_eq!(kind, expected_kind);
    }

    // 8. Admin approves both via POST /api/v1/approvals/{id}/decide.
    for aid in [cal_approval_id, meet_approval_id] {
        let decided: ApprovalSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/approvals/{aid}/decide"),
            Some(&tenant.token),
            Some(&DecideApprovalRequest {
                decision: ApprovalDecision::Approve,
                note: Some("Approved by T30 E2E admin".to_string()),
            }),
            StatusCode::OK,
        )
        .await?;
        assert_eq!(decided.status, ApprovalStatus::Approved);
    }

    // 9. Verify BOTH materialized in PG17 and are readable via HTTP GET endpoints.
    let cal_events_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM calendar_events WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let action_items_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM meeting_action_items WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(cal_events_after, cal_events_before + 1);
    assert_eq!(action_items_after, action_items_before + 1);

    let listed_events: Vec<CalendarEventSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/events?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        listed_events
            .iter()
            .any(|e| e.title == "HITL Approved Launch Review"),
        "approved calendar event not found in GET /api/v1/calendar/events: {listed_events:?}"
    );

    let reloaded_meeting: MeetingDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}", created_meeting.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        reloaded_meeting
            .action_items
            .iter()
            .any(|a| a.title == "HITL Approved Follow-Up Task"
                && a.assignee_name.as_deref() == Some("Alice Chen")),
        "approved action item not found in GET /api/v1/meetings/{{id}}: {:?}",
        reloaded_meeting.action_items
    );

    // 10. Verify read-only tools execute immediately without creating any new approvals.
    let approvals_before_ro: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM approvals WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    let ro_cal_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(103)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "calendar_list_events",
                "arguments": {
                    "start": "2026-06-01T00:00:00Z",
                    "end": "2026-06-10T00:00:00Z"
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(ro_cal_resp.error.is_none());
    let ro_cal_res = ro_cal_resp
        .result
        .ok_or("calendar_list_events missing result")?;
    assert_eq!(ro_cal_res["isError"].as_bool(), Some(false));
    assert!(ro_cal_res.get("approval_required").is_none());
    let ro_cal_text = ro_cal_res["content"][0]["text"]
        .as_str()
        .ok_or("calendar_list_events missing text")?;
    assert!(
        ro_cal_text.contains("HITL Approved Launch Review"),
        "calendar_list_events should return approved event, got: {ro_cal_text}"
    );

    let ro_meet_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(104)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "meetings_search",
                "arguments": { "query": meeting_needle }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(ro_meet_resp.error.is_none());
    let ro_meet_res = ro_meet_resp
        .result
        .ok_or("meetings_search missing result")?;
    assert_eq!(ro_meet_res["isError"].as_bool(), Some(false));
    assert!(ro_meet_res.get("approval_required").is_none());
    let ro_meet_text = ro_meet_res["content"][0]["text"]
        .as_str()
        .ok_or("meetings_search missing text")?;
    assert!(
        ro_meet_text.contains(meeting_needle),
        "meetings_search should return seeded meeting, got: {ro_meet_text}"
    );

    let approvals_after_ro: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM approvals WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(
        approvals_after_ro, approvals_before_ro,
        "read-only tools must NOT create any approvals"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn calendar_and_meetings_cross_space_rbac_and_cross_org_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t30-rbac-org1").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "t30-rbac-org2").await?;

    // Create dedicated Space A and Space B in Org 1.
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "RBAC Space A".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "RBAC Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Seed Member B (only in Space B as Editor) and Viewer A (in Space A as Viewer).
    let (member_b_id, member_b_token) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t30-member-b").await?;
    let (viewer_a_id, viewer_a_token) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t30-viewer-a").await?;

    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_b.id),
        Some(&org1.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: member_b_id,
            role: SpaceRole::Editor,
        }),
    )
    .await?;
    assert!(st.is_success());

    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_a.id),
        Some(&org1.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_a_id,
            role: SpaceRole::Viewer,
        }),
    )
    .await?;
    assert!(st.is_success());

    // Seed Space A calendar, event, meeting, audio blob, and action item as Org 1 Owner.
    let cal_a: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&org1.token),
        Some(&CreateCalendarRequest {
            space_id: space_a.id,
            name: "Space A Private Calendar".to_string(),
            description: None,
            color: None,
            timezone: Some("UTC".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let event_a: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&org1.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal_a.id,
            title: "Space A Confidential Event".to_string(),
            description: Some("Secret roadmap".to_string()),
            location: None,
            starts_at: parse_utc("2026-07-01T10:00:00Z")?,
            ends_at: parse_utc("2026-07-01T11:00:00Z")?,
            all_day: Some(false),
            timezone: Some("UTC".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let meeting_a: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&org1.token),
        Some(&CreateMeetingRequest {
            space_id: space_a.id,
            title: "Space A Board Meeting".to_string(),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-07-01T12:00:00Z")?),
            ended_at: Some(parse_utc("2026-07-01T13:00:00Z")?),
            location: None,
            participants: Some(vec!["Owner".to_string()]),
            summary_md: Some("Confidential summary".to_string()),
            transcript_md: Some("Confidential transcript".to_string()),
            notes_md: Some("Confidential notes".to_string()),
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
    let audio_bytes = deterministic_webm_audio_8k();
    let (up_st, up_body) = send_multipart_audio(
        &app,
        &format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id),
        &org1.token,
        "board.webm",
        "audio/webm",
        &audio_bytes,
    )
    .await?;
    assert_eq!(
        up_st,
        StatusCode::OK,
        "seed audio upload failed: {}",
        String::from_utf8_lossy(&up_body)
    );
    let action_a: MeetingActionItemSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting_a.meeting.id),
        Some(&org1.token),
        Some(&CreateMeetingActionItemRequest {
            title: "Space A Action".to_string(),
            assignee_name: Some("Owner".to_string()),
            due_at: None,
            priority: Some(MeetingActionPriority::High),
            linked_uri: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let sample_ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:rbac-probe@test\r\nDTSTART:20260702T100000Z\r\nDTEND:20260702T110000Z\r\nSUMMARY:Probe\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    // 1. Both Member B (Space B only) AND Org 2 Admin must get 403 or 404 on ALL Space A endpoints.
    for (actor_label, token) in [("Member B", &member_b_token), ("Org 2 Admin", &org2.token)] {
        let get_uris = [
            format!("/api/v1/calendar/calendars?space_id={}", space_a.id),
            format!("/api/v1/calendar/events?space_id={}", space_a.id),
            format!("/api/v1/calendar/events/{}", event_a.id),
            format!(
                "/api/v1/calendar/freebusy?space_id={}&start=2026-07-01T00:00:00Z&end=2026-07-02T00:00:00Z",
                space_a.id
            ),
            format!("/api/v1/calendar/calendars/{}/export.ics", cal_a.id),
            format!("/api/v1/meetings?space_id={}", space_a.id),
            format!("/api/v1/meetings/{}", meeting_a.meeting.id),
            format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id),
        ];
        for uri in get_uris {
            let (st, body) = send_status::<()>(&app, Method::GET, &uri, Some(token), None).await?;
            assert_forbidden_or_not_found(st, &body, &format!("{actor_label} GET {uri}"));
        }

        let (st, body) = send_status(
            &app,
            Method::POST,
            "/api/v1/calendar/import.ics",
            Some(token),
            Some(&ImportIcsRequest {
                calendar_id: cal_a.id,
                ics_content: sample_ics.to_string(),
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST import.ics"));

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/meetings/{}/action-items", meeting_a.meeting.id),
            Some(token),
            Some(&CreateMeetingActionItemRequest {
                title: "Unauthorized Action".to_string(),
                assignee_name: None,
                due_at: None,
                priority: None,
                linked_uri: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST action-items"));

        let (st, body) = send_status(
            &app,
            Method::PATCH,
            &format!(
                "/api/v1/meetings/{}/action-items/{}",
                meeting_a.meeting.id, action_a.id
            ),
            Some(token),
            Some(&UpdateMeetingActionItemRequest {
                title: Some("Tampered".to_string()),
                assignee_name: None,
                due_at: None,
                priority: None,
                status: Some(MeetingActionStatus::Done),
                linked_uri: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} PATCH action-item"));

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!(
                "/api/v1/meetings/{}/action-items/{}",
                meeting_a.meeting.id, action_a.id
            ),
            Some(token),
            None,
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} DELETE action-item"));
    }

    // 2. Viewer A CAN read Space A calendars/events/freebusy/export/meetings/audio (200 OK).
    let viewer_read_uris = [
        format!("/api/v1/calendar/calendars?space_id={}", space_a.id),
        format!("/api/v1/calendar/events?space_id={}", space_a.id),
        format!("/api/v1/calendar/events/{}", event_a.id),
        format!(
            "/api/v1/calendar/freebusy?space_id={}&start=2026-07-01T00:00:00Z&end=2026-07-02T00:00:00Z",
            space_a.id
        ),
        format!("/api/v1/calendar/calendars/{}/export.ics", cal_a.id),
        format!("/api/v1/meetings?space_id={}", space_a.id),
        format!("/api/v1/meetings/{}", meeting_a.meeting.id),
        format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id),
    ];
    for uri in viewer_read_uris {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&viewer_a_token), None).await?;
        assert_eq!(
            st,
            StatusCode::OK,
            "Viewer A must be allowed to GET {uri}, got {st} body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 3. Viewer A gets 403 Forbidden on ALL mutations.
    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&viewer_a_token),
        Some(&CreateCalendarRequest {
            space_id: space_a.id,
            name: "Viewer Calendar".to_string(),
            description: None,
            color: None,
            timezone: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST calendar");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/calendar/calendars/{}", cal_a.id),
        Some(&viewer_a_token),
        Some(&UpdateCalendarRequest {
            name: Some("Mutated".to_string()),
            description: None,
            color: None,
            timezone: None,
            is_visible: None,
            sync_interval_secs: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH calendar");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/calendar/calendars/{}", cal_a.id),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE calendar");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&viewer_a_token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal_a.id,
            title: "Viewer Event".to_string(),
            description: None,
            location: None,
            starts_at: parse_utc("2026-07-02T10:00:00Z")?,
            ends_at: parse_utc("2026-07-02T11:00:00Z")?,
            all_day: None,
            timezone: None,
            rrule: None,
            status: None,
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST event");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/calendar/events/{}", event_a.id),
        Some(&viewer_a_token),
        Some(&UpdateCalendarEventRequest {
            calendar_id: None,
            title: Some("Mutated".to_string()),
            description: None,
            location: None,
            starts_at: None,
            ends_at: None,
            all_day: None,
            timezone: None,
            rrule: None,
            status: None,
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH event");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/calendar/events/{}", event_a.id),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE event");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/calendar/import.ics",
        Some(&viewer_a_token),
        Some(&ImportIcsRequest {
            calendar_id: cal_a.id,
            ics_content: sample_ics.to_string(),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST import.ics");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&viewer_a_token),
        Some(&CreateMeetingRequest {
            space_id: space_a.id,
            title: "Viewer Meeting".to_string(),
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
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST meeting");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/meetings/{}", meeting_a.meeting.id),
        Some(&viewer_a_token),
        Some(&UpdateMeetingRequest {
            title: Some("Mutated".to_string()),
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH meeting");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/meetings/{}", meeting_a.meeting.id),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE meeting");

    let (st, _) = send_multipart_audio(
        &app,
        &format!("/api/v1/meetings/{}/audio", meeting_a.meeting.id),
        &viewer_a_token,
        "viewer-upload.webm",
        "audio/webm",
        &audio_bytes,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST audio upload");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting_a.meeting.id),
        Some(&viewer_a_token),
        Some(&CreateMeetingActionItemRequest {
            title: "Viewer Action".to_string(),
            assignee_name: None,
            due_at: None,
            priority: None,
            linked_uri: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST action-item");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!(
            "/api/v1/meetings/{}/action-items/{}",
            meeting_a.meeting.id, action_a.id
        ),
        Some(&viewer_a_token),
        Some(&UpdateMeetingActionItemRequest {
            title: Some("Mutated".to_string()),
            assignee_name: None,
            due_at: None,
            priority: None,
            status: None,
            linked_uri: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH action-item");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!(
            "/api/v1/meetings/{}/action-items/{}",
            meeting_a.meeting.id, action_a.id
        ),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE action-item");

    cleanup_tenant(&db, &org2, &tmp_dir).await;
    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn core_plugins_toggle_disable_suppresses_and_reenable_is_lossless()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t30-toggle").await?;
    let space_a = tenant.space_id;

    let needle = "ZEPHYR_CAL_MEET_TOGGLE_NEEDLE";

    // 1. Seed calendar + event + meeting + 8 KiB audio blob + action item in Space A.
    let cal: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id: space_a,
            name: "Toggle Preservation Calendar".to_string(),
            description: Some("Lossless toggle check".to_string()),
            color: None,
            timezone: Some("Asia/Shanghai".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal.id,
            title: format!("Calendar Event {needle}"),
            description: Some(format!("Description with {needle}")),
            location: Some("HQ".to_string()),
            starts_at: parse_utc("2026-08-01T02:00:00Z")?,
            ends_at: parse_utc("2026-08-01T03:00:00Z")?,
            all_day: Some(false),
            timezone: Some("Asia/Shanghai".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            transparency: None,
            exdates: None,
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let meeting: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id: space_a,
            title: format!("Meeting Record {needle}"),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-08-01T04:00:00Z")?),
            ended_at: Some(parse_utc("2026-08-01T05:00:00Z")?),
            location: Some("Room B".to_string()),
            participants: Some(vec!["Owner".to_string()]),
            summary_md: Some(format!("Summary containing {needle}")),
            transcript_md: Some(format!("Transcript mentioning {needle}")),
            notes_md: Some("Lossless notes".to_string()),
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
    let audio_bytes = deterministic_webm_audio_8k();
    let expected_sha256 = sha256_hex(&audio_bytes);
    let (up_st, up_body) = send_multipart_audio(
        &app,
        &format!("/api/v1/meetings/{}/audio", meeting.meeting.id),
        &tenant.token,
        "lossless-toggle.webm",
        "audio/webm",
        &audio_bytes,
    )
    .await?;
    assert_eq!(
        up_st,
        StatusCode::OK,
        "audio upload failed: {}",
        String::from_utf8_lossy(&up_body)
    );
    let action_item: MeetingActionItemSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting.meeting.id),
        Some(&tenant.token),
        Some(&CreateMeetingActionItemRequest {
            title: "Preserve across plugin toggle".to_string(),
            assignee_name: Some("Owner".to_string()),
            due_at: None,
            priority: Some(MeetingActionPriority::Medium),
            linked_uri: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2. Confirm search returns hits for both calendar and meetings, and tools include all 4.
    let search_before: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={needle}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "calendar"),
        "expected calendar search hit before disable: {:?}",
        search_before.hits
    );
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "meetings"),
        "expected meetings search hit before disable: {:?}",
        search_before.hits
    );

    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    for expected_tool in [
        "calendar_list_events",
        "calendar_create_event",
        "meetings_search",
        "meetings_create_action_item",
    ] {
        assert!(
            tools_before.iter().any(|t| t.name == expected_tool),
            "expected tool '{expected_tool}' before disable"
        );
    }

    // 3. Disable core.calendar and core.meetings for Space A via PATCH /api/v1/plugins.
    for plugin_id in [CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS] {
        let disabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a),
                enabled: Some(false),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(!disabled.enabled);
        assert_eq!(disabled.space_override, Some(false));
    }

    // 4. Assert all calendar & meeting routes fail closed with 403/404.
    let disabled_uris = [
        format!("/api/v1/calendar/calendars?space_id={space_a}"),
        format!("/api/v1/calendar/events?space_id={space_a}"),
        format!(
            "/api/v1/calendar/freebusy?space_id={space_a}&start=2026-08-01T00:00:00Z&end=2026-08-02T00:00:00Z"
        ),
        format!("/api/v1/meetings?space_id={space_a}"),
        format!("/api/v1/meetings/{}", meeting.meeting.id),
        format!("/api/v1/meetings/{}/audio", meeting.meeting.id),
    ];
    for uri in disabled_uris {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&tenant.token), None).await?;
        assert_plugin_disabled(st, &body, &format!("GET {uri} while disabled"));
    }

    // 5. Assert /api/v1/search (both scoped & unscoped) and /api/v1/tools?space_id=A suppress both.
    for search_uri in [
        format!("/api/v1/search?space_id={space_a}&q={needle}"),
        format!("/api/v1/search?q={needle}"),
    ] {
        let suppressed: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &search_uri,
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            !suppressed
                .hits
                .iter()
                .any(|h| matches!(h.module_id.as_str(), "calendar" | "meetings")),
            "search '{search_uri}' leaked disabled calendar/meetings hits: {:?}",
            suppressed.hits
        );
    }

    // Also verify unscoped GET /api/v1/meetings does not leak disabled-space meetings.
    let unscoped_meetings: Vec<MeetingSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/meetings",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !unscoped_meetings.iter().any(|m| m.id == meeting.meeting.id),
        "unscoped GET /api/v1/meetings leaked disabled-space meeting"
    );

    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled
            .iter()
            .any(|t| matches!(t.module_id.as_str(), "calendar" | "meetings")),
        "expected calendar & meetings tools suppressed while disabled, got: {tools_disabled:?}"
    );

    // 6. Re-enable core.calendar and core.meetings for Space A.
    for plugin_id in [CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS] {
        let reenabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a),
                enabled: Some(true),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(reenabled.enabled);
    }

    // 7. Assert 100% lossless restoration of calendar, event, meeting, action item, AND binary audio SHA-256!
    let restored_cals: Vec<CalendarSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/calendars?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_cals
            .iter()
            .any(|c| c.id == cal.id && c.name == cal.name)
    );

    let restored_event: CalendarEventSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/events/{}", event.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_event.title, event.title);
    assert_eq!(restored_event.description, event.description);

    let restored_meeting: MeetingDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}", meeting.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_meeting.meeting.title, meeting.meeting.title);
    assert!(restored_meeting.meeting.has_audio_blob);
    assert_eq!(restored_meeting.meeting.audio_size_bytes, 8192);
    assert!(
        restored_meeting
            .action_items
            .iter()
            .any(|a| a.id == action_item.id && a.title == action_item.title),
        "action item missing after plugin re-enable: {:?}",
        restored_meeting.action_items
    );

    let dl_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/meetings/{}/audio", meeting.meeting.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", tenant.token))
        .body(Body::empty())?;
    let (dl_st, _dl_hdrs, dl_bytes) = send_raw(&app, dl_req).await?;
    assert_eq!(dl_st, StatusCode::OK);
    assert_eq!(dl_bytes.len(), 8192);
    assert_eq!(
        sha256_hex(&dl_bytes),
        expected_sha256,
        "binary audio blob SHA-256 must match 100% after disable/re-enable"
    );
    assert_eq!(dl_bytes, audio_bytes);

    let search_after: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={needle}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(search_after.hits.iter().any(|h| h.module_id == "calendar"));
    assert!(search_after.hits.iter().any(|h| h.module_id == "meetings"));

    let tools_after: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    for expected_tool in [
        "calendar_list_events",
        "calendar_create_event",
        "meetings_search",
        "meetings_create_action_item",
    ] {
        assert!(
            tools_after.iter().any(|t| t.name == expected_tool),
            "expected tool '{expected_tool}' restored after re-enable"
        );
    }

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
