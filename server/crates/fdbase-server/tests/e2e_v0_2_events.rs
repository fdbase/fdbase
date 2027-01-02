//! T08 Permanent E2E Verification Lock for v0.2 Monotonic `rev` Event Bus & SSE Streams:
//! 1. 20 concurrent publishers -> 3 independent SSE subscribers (strict +1 monotonic rev, id == rev).
//! 2. Disconnect + 30 missed events -> exact replay via `?since=<rev>` and `Last-Event-ID` + live tail.
//! 3. Overflow > 512 ring window & future `?since` wraparound -> immediate `ResyncRequired` + live recovery.
//! 4. Cross-Space & cross-Org zero-leak isolation + real HTTP deletion tombstones & `attention_dot`.
//! 5. Deterministic SSE wire-shape golden contract (`docs/contracts/sse-shape.json`).

mod common;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, BodyDataStream};
use axum::http::{Method, Request, StatusCode, header};
use chrono::Utc;
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest};
use fdbase_proto::dto::events::{AttentionDot, SequencedEvent, SystemEvent};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail};
use fdbase_proto::dto::tables::{CreateTableRequest, TableDetail};
use fdbase_proto::{
    ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId, OrgId, ProviderId, SpaceId,
    UserId,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tower::ServiceExt;
use uuid::Uuid;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};

const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(10);

struct ParsedSseFrame {
    id: u64,
    event_name: Option<String>,
    raw_json: Value,
    sequenced: SequencedEvent,
}

struct SseTestClient {
    stream: Pin<Box<BodyDataStream>>,
    buffer: String,
}

impl SseTestClient {
    async fn connect(
        app: &Router,
        uri: &str,
        token: &str,
        last_event_id: Option<u64>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let mut builder = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::ACCEPT, "text/event-stream");
        if let Some(id) = last_event_id {
            builder = builder.header("last-event-id", id.to_string());
        }
        let req = builder.body(Body::empty())?;
        let resp = app.clone().oneshot(req).await?;
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "expected 200 OK for SSE {uri}, got {}",
            resp.status()
        );
        let content_type = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            content_type.contains("text/event-stream"),
            "expected text/event-stream content-type, got '{content_type}'"
        );
        Ok(Self {
            stream: Box::pin(resp.into_body().into_data_stream()),
            buffer: String::new(),
        })
    }

    async fn next_frame(&mut self) -> Result<ParsedSseFrame, Box<dyn std::error::Error>> {
        loop {
            if let Some(frame) = self.try_extract_frame()? {
                return Ok(frame);
            }
            let chunk = timeout(STREAM_IO_TIMEOUT, self.stream.next())
                .await
                .map_err(|_| "timed out waiting for SSE chunk")?
                .ok_or("SSE stream ended unexpectedly")??;
            let text = String::from_utf8(chunk.to_vec())?;
            self.buffer.push_str(&text.replace("\r\n", "\n"));
        }
    }

    async fn next_non_heartbeat(&mut self) -> Result<ParsedSseFrame, Box<dyn std::error::Error>> {
        loop {
            let frame = self.next_frame().await?;
            if !matches!(frame.sequenced.event, SystemEvent::Heartbeat { .. }) {
                return Ok(frame);
            }
        }
    }

    fn try_extract_frame(&mut self) -> Result<Option<ParsedSseFrame>, Box<dyn std::error::Error>> {
        while let Some(pos) = self.buffer.find("\n\n") {
            let raw_block = self.buffer[..pos].to_string();
            self.buffer.drain(..pos + 2);

            let mut id_str: Option<String> = None;
            let mut event_name: Option<String> = None;
            let mut data_lines: Vec<&str> = Vec::new();

            for line in raw_block.lines() {
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("id:") {
                    id_str = Some(rest.trim().to_string());
                } else if let Some(rest) = line.strip_prefix("event:") {
                    event_name = Some(rest.trim().to_string());
                } else if let Some(rest) = line.strip_prefix("data:") {
                    data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
                }
            }

            if data_lines.is_empty() {
                // Keep-alive or comment-only frame
                continue;
            }

            let data_payload = data_lines.join("\n");
            let raw_json: Value = serde_json::from_str(&data_payload)?;
            let sequenced: SequencedEvent = serde_json::from_value(raw_json.clone())?;
            let id = id_str
                .ok_or("SSE frame missing required 'id:' line")?
                .parse::<u64>()?;
            assert_eq!(
                id, sequenced.rev,
                "SSE id line ({id}) must strictly match JSON rev ({})",
                sequenced.rev
            );
            assert_eq!(
                raw_json.get("rev").and_then(Value::as_u64),
                Some(id),
                "raw JSON rev must match SSE id line"
            );

            return Ok(Some(ParsedSseFrame {
                id,
                event_name,
                raw_json,
                sequenced,
            }));
        }
        Ok(None)
    }
}

#[tokio::test]
async fn concurrent_20_publishers_deliver_strictly_monotonic_revs_to_multiple_sse_subscribers()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t08-conc").await?;

    let mut sub1 =
        SseTestClient::connect(&app, "/api/v1/events/stream", &tenant.token, None).await?;
    let mut sub2 =
        SseTestClient::connect(&app, "/api/v1/events/stream", &tenant.token, None).await?;
    let mut sub3 =
        SseTestClient::connect(&app, "/api/v1/events/stream", &tenant.token, None).await?;

    let events_bus = state.require_services()?.core.events.clone();
    let base_rev = events_bus.current_rev();

    let mut tasks = JoinSet::new();
    for worker in 0..20usize {
        let bus = events_bus.clone();
        tasks.spawn(async move {
            for step in 0..5usize {
                bus.publish(SystemEvent::UpdateAvailable {
                    version: format!("t08-w{worker}-s{step}"),
                });
            }
        });
    }
    while let Some(res) = tasks.join_next().await {
        res?;
    }

    assert_eq!(events_bus.current_rev(), base_rev + 100);

    let mut collected_sequences: Vec<Vec<(u64, String)>> = Vec::with_capacity(3);
    for sub in [&mut sub1, &mut sub2, &mut sub3] {
        let mut seq = Vec::with_capacity(100);
        for offset in 1..=100u64 {
            let frame = sub.next_non_heartbeat().await?;
            assert_eq!(frame.event_name.as_deref(), Some("system"));
            assert_eq!(
                frame.id,
                base_rev + offset,
                "rev must increment strictly by +1 with zero gaps or reordering"
            );
            match frame.sequenced.event {
                SystemEvent::UpdateAvailable { version } => {
                    seq.push((frame.id, version));
                }
                other => {
                    return Err(format!("unexpected event in concurrency test: {other:?}").into());
                }
            }
        }
        collected_sequences.push(seq);
    }

    assert_eq!(collected_sequences[0].len(), 100);
    assert_eq!(collected_sequences[0], collected_sequences[1]);
    assert_eq!(collected_sequences[0], collected_sequences[2]);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn reconnect_with_since_and_last_event_id_replays_exact_30_missed_events()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t08-resume").await?;
    let events_bus = state.require_services()?.core.events.clone();

    let mut client1 =
        SseTestClient::connect(&app, "/api/v1/events/stream", &tenant.token, None).await?;

    for i in 1..=5u64 {
        events_bus.publish(SystemEvent::UpdateAvailable {
            version: format!("init-{i}"),
        });
    }

    let mut last_rev = 0u64;
    for i in 1..=5u64 {
        let frame = client1.next_non_heartbeat().await?;
        assert_eq!(
            frame.sequenced.event,
            SystemEvent::UpdateAvailable {
                version: format!("init-{i}"),
            }
        );
        last_rev = frame.id;
    }

    // Actively disconnect client 1.
    drop(client1);

    // Publish 30 events while client is disconnected.
    for i in 1..=30u64 {
        events_bus.publish(SystemEvent::UpdateAvailable {
            version: format!("missed-{i}"),
        });
    }

    // Reconnect via both `?since=<last_rev>` and `Last-Event-ID: <last_rev>`.
    let mut query_client = SseTestClient::connect(
        &app,
        &format!("/api/v1/events/stream?since={last_rev}"),
        &tenant.token,
        None,
    )
    .await?;
    let mut header_client =
        SseTestClient::connect(&app, "/api/v1/events/stream", &tenant.token, Some(last_rev))
            .await?;

    // Publish 3 live events after both clients reconnect.
    for i in 1..=3u64 {
        events_bus.publish(SystemEvent::UpdateAvailable {
            version: format!("live-{i}"),
        });
    }

    let expected_versions: Vec<String> = (1..=30u64)
        .map(|i| format!("missed-{i}"))
        .chain((1..=3u64).map(|i| format!("live-{i}")))
        .collect();

    for (label, client) in [
        ("query ?since", &mut query_client),
        ("header Last-Event-ID", &mut header_client),
    ] {
        for (idx, expected_ver) in expected_versions.iter().enumerate() {
            let expected_rev = last_rev + 1 + idx as u64;
            let frame = client.next_non_heartbeat().await?;
            assert_eq!(
                frame.id, expected_rev,
                "[{label}] expected contiguous rev {expected_rev}, got {}",
                frame.id
            );
            assert_eq!(
                frame.sequenced.event,
                SystemEvent::UpdateAvailable {
                    version: expected_ver.clone(),
                },
                "[{label}] mismatch at rev {expected_rev}"
            );
        }
    }

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn out_of_window_512_and_future_since_trigger_resync_required()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t08-resync").await?;
    let events_bus = state.require_services()?.core.events.clone();

    for i in 1..=5u64 {
        events_bus.publish(SystemEvent::UpdateAvailable {
            version: format!("seed-{i}"),
        });
    }
    let old_rev = events_bus.current_rev();

    // Overflow the default 512 replay ring by publishing 600 events.
    for i in 1..=600u64 {
        events_bus.publish(SystemEvent::UpdateAvailable {
            version: format!("overflow-{i}"),
        });
    }

    // 1. Out-of-window `?since=<old_rev>` must emit `resync_required` as the VERY FIRST frame.
    let mut overflow_client = SseTestClient::connect(
        &app,
        &format!("/api/v1/events/stream?since={old_rev}"),
        &tenant.token,
        None,
    )
    .await?;

    let first_frame = overflow_client.next_frame().await?;
    assert_eq!(
        first_frame.raw_json.get("type").and_then(Value::as_str),
        Some("resync_required")
    );
    match first_frame.sequenced.event {
        SystemEvent::ResyncRequired {
            requested_since,
            oldest_available_rev,
            current_rev,
        } => {
            assert_eq!(requested_since, old_rev);
            assert!(
                oldest_available_rev > old_rev + 1,
                "expected oldest_available_rev ({oldest_available_rev}) > old_rev + 1 ({})",
                old_rev + 1
            );
            assert_eq!(current_rev, old_rev + 600);
            assert_eq!(first_frame.id, old_rev + 600);
        }
        other => {
            return Err(format!("expected ResyncRequired as first frame, got {other:?}").into());
        }
    }

    // Live events published after resync must continue flowing cleanly.
    events_bus.publish(SystemEvent::UpdateAvailable {
        version: "post-resync-live".to_string(),
    });
    let live_frame = overflow_client.next_non_heartbeat().await?;
    assert_eq!(live_frame.id, old_rev + 601);
    assert_eq!(
        live_frame.sequenced.event,
        SystemEvent::UpdateAvailable {
            version: "post-resync-live".to_string(),
        }
    );

    // 2. Future `?since=999999` (simulating server restart rev reset) must also emit `resync_required`.
    let mut future_client = SseTestClient::connect(
        &app,
        "/api/v1/events/stream?since=999999",
        &tenant.token,
        None,
    )
    .await?;
    let future_first = future_client.next_frame().await?;
    assert_eq!(
        future_first.raw_json.get("type").and_then(Value::as_str),
        Some("resync_required")
    );
    match future_first.sequenced.event {
        SystemEvent::ResyncRequired {
            requested_since,
            oldest_available_rev,
            current_rev,
        } => {
            assert_eq!(requested_since, 999_999);
            assert!(oldest_available_rev >= 1);
            assert_eq!(current_rev, old_rev + 601);
        }
        other => {
            return Err(format!("expected ResyncRequired for future since, got {other:?}").into());
        }
    }

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn sse_stream_enforces_space_and_org_isolation_and_emits_tombstones()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let org1 = seed_isolated_org_and_login(&app, &db, "t08-iso-org1").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "t08-iso-org2").await?;

    // Space A = org1.space_id; create Space B in Org 1.
    let space_a = org1.space_id;
    let space_b = SpaceId::new();
    let unique = Uuid::new_v4().simple().to_string();
    sqlx::query(
        "INSERT INTO spaces (id, org_id, slug, name, is_default, created_by) VALUES ($1, $2, $3, 'Space B', FALSE, $4)",
    )
    .bind(space_b.as_uuid())
    .bind(org1.org_id.as_uuid())
    .bind(format!("space-b-{unique}"))
    .bind(org1.user_id.as_uuid())
    .execute(db.pool())
    .await?;

    // Create two regular Org 1 Member users: User A (only Space A), User B (only Space B).
    let password = "MemberSecurePass123!";
    let pw_hash = AuthService::hash_password(password)?;
    let user_a_id = UserId::new();
    let user_b_id = UserId::new();
    let email_a = format!("user-a-{unique}@fdbase.local");
    let email_b = format!("user-b-{unique}@fdbase.local");

    for (uid, email, display, space_id) in [
        (user_a_id, &email_a, "User A", space_a),
        (user_b_id, &email_b, "User B", space_b),
    ] {
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'member', 'active')",
        )
        .bind(uid.as_uuid())
        .bind(org1.org_id.as_uuid())
        .bind(email)
        .bind(display)
        .bind(&pw_hash)
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_id.as_uuid())
        .bind(uid.as_uuid())
        .execute(db.pool())
        .await?;
    }

    let login_a: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email_a.clone(),
            password: password.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    let login_b: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email_b.clone(),
            password: password.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;

    // 1. User A attempting to subscribe to Space B must receive 403 Forbidden.
    let (forbidden_status, _body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/events/stream?space_id={space_b}"),
        Some(&login_a.token),
        None,
    )
    .await?;
    assert_eq!(
        forbidden_status,
        StatusCode::FORBIDDEN,
        "User A must not be allowed to subscribe to Space B SSE stream"
    );

    // 2. Establish 3 concurrent live SSE streams:
    //    - User A (unfiltered org stream, restricted to accessible_spaces = {space_a})
    //    - User B (filtered to space_b)
    //    - Org 2 Admin (cross-org stream)
    let mut stream_user_a =
        SseTestClient::connect(&app, "/api/v1/events/stream", &login_a.token, None).await?;
    let mut stream_user_b = SseTestClient::connect(
        &app,
        &format!("/api/v1/events/stream?space_id={space_b}"),
        &login_b.token,
        None,
    )
    .await?;
    let mut stream_org2 =
        SseTestClient::connect(&app, "/api/v1/events/stream", &org2.token, None).await?;

    // 3. Execute real HTTP mutations in Space B as User B.
    let conv_b: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&login_b.token),
        Some(&CreateConversationRequest {
            space_id: space_b,
            title: Some("Secret Space B Chat".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval_b: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&login_b.token),
        Some(&CreateApprovalRequest {
            space_id: space_b,
            conversation_id: Some(conv_b.id),
            action_kind: "tool.tables.create_record".to_string(),
            title: "Space B Pending Approval".to_string(),
            summary: "Requires HITL review in Space B".to_string(),
            payload_json: Some(json!({"secret": "space-b-only"})),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let doc_b: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&login_b.token),
        Some(&CreateDocumentRequest {
            space_id: space_b,
            folder_id: None,
            title: "Space B Secret Doc".to_string(),
            content_md: Some("Top secret markdown".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (del_doc_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", doc_b.id),
        Some(&login_b.token),
        None,
    )
    .await?;
    assert_eq!(del_doc_status, StatusCode::NO_CONTENT);

    let table_b: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&login_b.token),
        Some(&CreateTableRequest {
            space_id: space_b,
            name: "Space B Secret Table".to_string(),
            description: Some("Confidential records".to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (del_table_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{}", table_b.table.id),
        Some(&login_b.token),
        None,
    )
    .await?;
    assert_eq!(del_table_status, StatusCode::NO_CONTENT);

    let (del_conv_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/conversations/{}", conv_b.id),
        Some(&login_b.token),
        None,
    )
    .await?;
    assert_eq!(del_conv_status, StatusCode::NO_CONTENT);

    // 4. Emit deterministic fence events in Space A (for User A) and Org 2 (for Org 2 Admin).
    let fence_a: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&login_a.token),
        Some(&CreateApprovalRequest {
            space_id: space_a,
            conversation_id: None,
            action_kind: "fence.space_a".to_string(),
            title: "Space A Fence".to_string(),
            summary: "Fence event for User A".to_string(),
            payload_json: Some(json!({"fence": "a"})),
            risk_level: Some(ApprovalRiskLevel::Low),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let fence_org2: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&org2.token),
        Some(&CreateApprovalRequest {
            space_id: org2.space_id,
            conversation_id: None,
            action_kind: "fence.org2".to_string(),
            title: "Org 2 Fence".to_string(),
            summary: "Fence event for Org 2".to_string(),
            payload_json: Some(json!({"fence": "org2"})),
            risk_level: Some(ApprovalRiskLevel::Low),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 5. Verify User B receives all 4 Space B events with exact attention_dot and tombstones.
    let ev_approval = stream_user_b.next_non_heartbeat().await?;
    assert_eq!(
        ev_approval
            .raw_json
            .get("attention_dot")
            .and_then(Value::as_str),
        Some("pending_approval")
    );
    match ev_approval.sequenced.event {
        SystemEvent::ApprovalCreated {
            approval,
            attention_dot,
        } => {
            assert_eq!(approval.id, approval_b.id);
            assert_eq!(approval.space_id, space_b);
            assert_eq!(attention_dot, AttentionDot::PendingApproval);
        }
        other => return Err(format!("expected ApprovalCreated for User B, got {other:?}").into()),
    }

    let ev_doc_removed = stream_user_b.next_non_heartbeat().await?;
    assert_eq!(
        ev_doc_removed.sequenced.event,
        SystemEvent::Removed {
            org_id: org1.org_id,
            space_id: Some(space_b),
            resource_kind: "kb_document".to_string(),
            resource_id: doc_b.id.to_string(),
        }
    );

    let ev_table_created = stream_user_b.next_non_heartbeat().await?;
    assert_eq!(
        ev_table_created.sequenced.event,
        SystemEvent::TableUpdated {
            org_id: org1.org_id,
            space_id: space_b,
            table_id: table_b.table.id,
            action: "table_created".to_string(),
            record_id: None,
            field_id: None,
        }
    );

    let ev_table_removed = stream_user_b.next_non_heartbeat().await?;
    assert_eq!(
        ev_table_removed.sequenced.event,
        SystemEvent::Removed {
            org_id: org1.org_id,
            space_id: Some(space_b),
            resource_kind: "table".to_string(),
            resource_id: table_b.table.id.to_string(),
        }
    );

    let ev_conv_removed = stream_user_b.next_non_heartbeat().await?;
    assert_eq!(
        ev_conv_removed.sequenced.event,
        SystemEvent::Removed {
            org_id: org1.org_id,
            space_id: Some(space_b),
            resource_kind: "conversation".to_string(),
            resource_id: conv_b.id.to_string(),
        }
    );

    // 6. Verify User A received ZERO Space B events — first non-heartbeat event MUST be its Space A fence.
    let user_a_first = stream_user_a.next_non_heartbeat().await?;
    match user_a_first.sequenced.event {
        SystemEvent::ApprovalCreated { approval, .. } => {
            assert_eq!(
                approval.id, fence_a.id,
                "User A leaked a non-Space-A event before its own fence!"
            );
            assert_eq!(approval.space_id, space_a);
        }
        other => {
            return Err(format!(
                "User A received unexpected event (possible cross-space leak): {other:?}"
            )
            .into());
        }
    }

    // 7. Verify Org 2 Admin received ZERO Org 1 events — first non-heartbeat event MUST be its Org 2 fence.
    let org2_first = stream_org2.next_non_heartbeat().await?;
    match org2_first.sequenced.event {
        SystemEvent::ApprovalCreated { approval, .. } => {
            assert_eq!(
                approval.id, fence_org2.id,
                "Org 2 Admin leaked an Org 1 event before its own fence!"
            );
            assert_eq!(approval.org_id, org2.org_id);
        }
        other => {
            return Err(format!(
                "Org 2 Admin received unexpected event (possible cross-org leak): {other:?}"
            )
            .into());
        }
    }

    cleanup_tenant(&db, &org1, &tmp_dir).await;
    cleanup_tenant(&db, &org2, &tmp_dir).await;
    Ok(())
}

/// Deterministically extracts a flat `path -> JSON type` map by recursively walking `value`.
fn extract_json_shape(value: &Value) -> BTreeMap<String, String> {
    fn walk(prefix: &str, val: &Value, out: &mut BTreeMap<String, String>) {
        match val {
            Value::Null => {
                out.insert(prefix.to_string(), "null".to_string());
            }
            Value::Bool(_) => {
                out.insert(prefix.to_string(), "boolean".to_string());
            }
            Value::Number(_) => {
                out.insert(prefix.to_string(), "number".to_string());
            }
            Value::String(_) => {
                out.insert(prefix.to_string(), "string".to_string());
            }
            Value::Array(items) => {
                if items.is_empty() {
                    out.insert(prefix.to_string(), "array<empty>".to_string());
                } else {
                    for item in items {
                        let item_prefix = format!("{prefix}[]");
                        walk(&item_prefix, item, out);
                    }
                }
            }
            Value::Object(map) => {
                if map.is_empty() {
                    out.insert(prefix.to_string(), "object".to_string());
                } else {
                    for (k, v) in map {
                        let next_prefix = if prefix.is_empty() {
                            k.clone()
                        } else {
                            format!("{prefix}.{k}")
                        };
                        walk(&next_prefix, v, out);
                    }
                }
            }
        }
    }

    let mut out = BTreeMap::new();
    walk("", value, &mut out);
    out
}

#[test]
fn sse_wire_shape_matches_golden_contract() -> Result<(), Box<dyn std::error::Error>> {
    let now = Utc::now();
    let org_id = OrgId::new();
    let space_id = SpaceId::new();
    let conv_id = ConversationId::new();
    let user_id = UserId::new();
    let approval_id = ApprovalId::new();
    let provider_id = ProviderId::new();

    let pending_approval = ApprovalSummary {
        id: approval_id,
        org_id,
        space_id,
        conversation_id: Some(conv_id),
        requested_by: Some(user_id),
        action_kind: "tool.kb.create_doc".to_string(),
        title: "Create Runbook".to_string(),
        summary: "Create a new markdown runbook".to_string(),
        payload_json: json!({"tool_name": "kb.create_doc"}),
        risk_level: ApprovalRiskLevel::High,
        status: ApprovalStatus::Pending,
        decided_by: None,
        decision_note: None,
        decided_at: None,
        expires_at: Some(now),
        created_at: now,
    };

    let mut decided_approval = pending_approval.clone();
    decided_approval.status = ApprovalStatus::Approved;
    decided_approval.decided_by = Some(user_id);
    decided_approval.decision_note = Some("Approved by operator".to_string());
    decided_approval.decided_at = Some(now);

    let conversation = ConversationSummary {
        id: conv_id,
        org_id,
        space_id,
        title: "Architecture Review".to_string(),
        agent_name: "Copilot".to_string(),
        agent_color: "#3b82f6".to_string(),
        provider_id: Some(provider_id),
        model_override: Some("gpt-4o".to_string()),
        last_message_preview: "Latest reply".to_string(),
        last_message_at: Some(now),
        pending_approval_count: 1,
        pending_approval_title: Some("Create Runbook".to_string()),
        created_at: now,
        updated_at: now,
        conversation_kind: Default::default(),
        parent_conversation_id: None,
        worker_status: None,
        batch_id: None,
        bot_id: None,
        active_executor: None,
        attention_dot: None,
        space_kind: Default::default(),
        topic_slug: None,
        pinned: false,
        muted_folded: false,
    };

    let variants: [(&str, SequencedEvent); 8] = [
        (
            "approval_created",
            SequencedEvent {
                rev: 1,
                event: SystemEvent::ApprovalCreated {
                    approval: pending_approval,
                    attention_dot: AttentionDot::PendingApproval,
                },
            },
        ),
        (
            "approval_decided",
            SequencedEvent {
                rev: 2,
                event: SystemEvent::ApprovalDecided {
                    approval: decided_approval,
                    attention_dot: AttentionDot::None,
                },
            },
        ),
        (
            "conversation_updated",
            SequencedEvent {
                rev: 3,
                event: SystemEvent::ConversationUpdated {
                    conversation,
                    attention_dot: AttentionDot::Unread,
                },
            },
        ),
        (
            "removed",
            SequencedEvent {
                rev: 4,
                event: SystemEvent::Removed {
                    org_id,
                    space_id: Some(space_id),
                    resource_kind: "kb_document".to_string(),
                    resource_id: Uuid::new_v4().to_string(),
                },
            },
        ),
        (
            "resync_required",
            SequencedEvent {
                rev: 5,
                event: SystemEvent::ResyncRequired {
                    requested_since: 1,
                    oldest_available_rev: 100,
                    current_rev: 612,
                },
            },
        ),
        (
            "update_available",
            SequencedEvent {
                rev: 6,
                event: SystemEvent::UpdateAvailable {
                    version: "0.2.0".to_string(),
                },
            },
        ),
        (
            "heartbeat",
            SequencedEvent {
                rev: 7,
                event: SystemEvent::Heartbeat { timestamp: now },
            },
        ),
        (
            "hello",
            SequencedEvent {
                rev: 8,
                event: SystemEvent::Hello {
                    boot_id: Uuid::new_v4(),
                    current_rev: 8,
                    oldest_available_rev: 1,
                    catch_up_count: 0,
                },
            },
        ),
    ];

    let mut actual_shapes: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for (name, ev) in variants {
        let val = serde_json::to_value(&ev)?;
        assert_eq!(
            val.get("type").and_then(Value::as_str),
            Some(name),
            "serialized type tag must match variant key '{name}'"
        );
        actual_shapes.insert(name.to_string(), extract_json_shape(&val));
    }

    let contract_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../docs/contracts/sse-shape.json");
    let raw_contract = std::fs::read_to_string(&contract_path)?;
    #[derive(serde::Deserialize)]
    struct VersionedSseShapeContract {
        min_client_version: String,
        events: BTreeMap<String, BTreeMap<String, String>>,
    }
    let contract: VersionedSseShapeContract = serde_json::from_str(&raw_contract)?;
    assert!(
        !contract.min_client_version.trim().is_empty(),
        "docs/contracts/sse-shape.json must declare a non-empty min_client_version"
    );
    let expected_shapes = contract.events;

    if actual_shapes != expected_shapes {
        let mut diffs = Vec::new();
        for (variant, expected_map) in &expected_shapes {
            match actual_shapes.get(variant) {
                None => diffs.push(format!("missing variant '{variant}' in runtime output")),
                Some(actual_map) => {
                    for (k, v) in expected_map {
                        match actual_map.get(k) {
                            None => diffs.push(format!("{variant}.{k}: missing (expected {v})")),
                            Some(av) if av != v => {
                                diffs.push(format!("{variant}.{k}: type changed {v} -> {av}"))
                            }
                            _ => {}
                        }
                    }
                    for (k, av) in actual_map {
                        if !expected_map.contains_key(k) {
                            diffs.push(format!("{variant}.{k}: unexpected new field ({av})"));
                        }
                    }
                }
            }
        }
        for variant in actual_shapes.keys() {
            if !expected_shapes.contains_key(variant) {
                diffs.push(format!(
                    "unexpected new variant '{variant}' in runtime output"
                ));
            }
        }
        return Err(format!(
            "SSE wire shape drifted from docs/contracts/sse-shape.json:\n{}",
            diffs.join("\n")
        )
        .into());
    }

    Ok(())
}
