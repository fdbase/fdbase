//! T34-Node1 permanent PostgreSQL 17 E2E lock for `core.collab` and `core.refinery`
//! (`e2e_v0_5_collab_refinery`).
//!
//! Verifies:
//! 1. Dual-client live HTTP SSE monotonic `rev` sync for `collab_activity` events, `@mention`
//!    `attention_dot: "unread"`, `?since=<rev>` reconnect catch-up, cross-space zero-leak
//!    isolation, and presence heartbeat/RBAC enforcement.
//! 2. Document Refinery layout-aware multi-page Markdown extraction (`heading_path`, `page_no`,
//!    normalized `bbox`), strict idempotency across re-submissions / `/reprocess` / direct worker
//!    retries with zero duplicate chunk rows in PG17, and space-scoped CJK hybrid search.
//! 3. Anti-OOM & spoofed binary upfront rejection (>16 MiB payload, ELF, MZ PE, non-PDF bytes as
//!    `application/pdf`, disallowed MIME) with zero rows persisted in `refinery_documents`.
//! 4. Viewer read-only RBAC enforcement, `core.collab` & `core.refinery` plugin toggle fail-closed
//!    suppression & lossless re-enable, and `SpaceDeleteHook` reclamation of all 5 tables in PG17.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_5_collab_refinery -- --test-threads=1 --nocapture`

mod common;

use std::fmt::Write as _;
use std::pin::Pin;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
    send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::collab::{
    CollabAnchor, CollabCommentView, CollabPresenceHeartbeatRequest, CollabPresenceMember,
    CollabThreadSummary, CreateCollabCommentRequest, CreateCollabThreadRequest,
    UpdateCollabThreadStatusRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SequencedEvent, SystemEvent};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_COLLAB, CORE_PLUGIN_REFINERY, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::refinery::{
    RefineryDocumentDetail, RefineryDocumentSummary, RefinerySearchHit, SubmitRefineryTextRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    CollabThreadStatus, GlobalSearchResponse, OrgId, RefineryJobStatus, RefineryParserKind,
    SpaceId, SpaceRole, ToolDescriptor, UserId,
};
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::timeout;
use uuid::Uuid;

const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(10);

struct ParsedSseFrame {
    id: u64,
    raw_json: Value,
    sequenced: SequencedEvent,
}

type BoxedByteStream =
    Pin<Box<dyn Stream<Item = Result<axum::body::Bytes, reqwest::Error>> + Send>>;

struct SseHttpClient {
    stream: BoxedByteStream,
    buffer: String,
}

impl SseHttpClient {
    async fn connect(
        client: &reqwest::Client,
        url: &str,
        token: &str,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let resp = client
            .get(url)
            .bearer_auth(token)
            .header(header::ACCEPT, "text/event-stream")
            .send()
            .await?;
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "expected 200 OK for SSE {url}, got {}",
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
            stream: Box::pin(resp.bytes_stream()),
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
            let mut data_lines: Vec<&str> = Vec::new();

            for line in raw_block.lines() {
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("id:") {
                    id_str = Some(rest.trim().to_string());
                } else if let Some(rest) = line.strip_prefix("data:") {
                    data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
                }
            }

            if data_lines.is_empty() {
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
                "SSE id ({id}) must match JSON rev ({})",
                sequenced.rev
            );
            return Ok(Some(ParsedSseFrame {
                id,
                raw_json,
                sequenced,
            }));
        }
        Ok(None)
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{context}: expected 404 plugin_disabled, got {status} body={text}"
    );
    assert!(
        text.contains("plugin_disabled"),
        "{context}: expected body to contain 'plugin_disabled', got body={text}"
    );
}

struct RefineryUpload<'a> {
    space_id: SpaceId,
    source_uri: &'a str,
    title: &'a str,
    filename: &'a str,
    mime_type: &'a str,
    file_bytes: &'a [u8],
}

fn build_multipart_upload(boundary: &str, upload: &RefineryUpload<'_>) -> Vec<u8> {
    let mut body = Vec::with_capacity(upload.file_bytes.len() + 512);
    for (name, val) in [
        ("space_id", upload.space_id.to_string()),
        ("source_uri", upload.source_uri.to_string()),
        ("title", upload.title.to_string()),
    ] {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(val.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
            upload.filename, upload.mime_type
        )
        .as_bytes(),
    );
    body.extend_from_slice(upload.file_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

async fn send_refinery_upload(
    app: &Router,
    token: &str,
    upload: &RefineryUpload<'_>,
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error>> {
    let boundary = format!("fdbase-refinery-{}", Uuid::new_v4().simple());
    let payload = build_multipart_upload(&boundary, upload);
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/refinery/documents/upload")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(payload))?;
    let (status, _headers, body) = send_raw(app, req).await?;
    Ok((status, body))
}

async fn seed_user_and_login(
    app: &Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: &str,
    prefix: &str,
    display_name: &str,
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
    .bind(display_name)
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

async fn query_space_collab_refinery_counts(
    db: &fdbase_platform::db::DbPool,
    space_id: SpaceId,
) -> Result<(i64, i64, i64, i64, i64), Box<dyn std::error::Error>> {
    let threads: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM collab_threads WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let comments: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM collab_comments WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let presence: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM collab_presence WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let docs: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM refinery_documents WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let chunks: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM refinery_chunks WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    Ok((threads, comments, presence, docs, chunks))
}

#[tokio::test]
async fn collab_dual_client_sse_rev_sync_and_cross_space_zero_leak()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t34-collab-sse").await?;

    // 1. Create Space A and Space B in Org 1.
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Collab SSE Space A".to_string(),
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
            name: "Collab SSE Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Seed Editor A1 & Editor A2 (Space A) and Member B (Space B ONLY).
    let (editor_a1_id, token_a1) = seed_user_and_login(
        &app,
        &db,
        org1.org_id,
        "member",
        "t34-editor-a1",
        "Editor A1",
    )
    .await?;
    let (editor_a2_id, token_a2) = seed_user_and_login(
        &app,
        &db,
        org1.org_id,
        "member",
        "t34-editor-a2",
        "Editor A2",
    )
    .await?;
    let (member_b_id, token_b) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t34-member-b", "Member B").await?;

    for (sid, uid) in [
        (space_a.id, editor_a1_id),
        (space_a.id, editor_a2_id),
        (space_b.id, member_b_id),
    ] {
        let (st, body) = send_status(
            &app,
            Method::PUT,
            &format!("/api/v1/spaces/{sid}/members"),
            Some(&org1.token),
            Some(&UpsertSpaceMemberRequest {
                user_id: uid,
                role: SpaceRole::Editor,
            }),
        )
        .await?;
        assert!(
            st.is_success(),
            "failed adding member {uid} to space {sid}: {st} {}",
            String::from_utf8_lossy(&body)
        );
    }

    // 2. Bind an ephemeral TCP listener with `axum::serve` and open live HTTP SSE streams via reqwest.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let base_url = format!("http://{addr}");
    let serve_app = app.clone();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, serve_app).await;
    });

    let http_client = reqwest::Client::new();
    let stream_url = format!("{base_url}/api/v1/events/stream");
    let mut client_a1 = SseHttpClient::connect(&http_client, &stream_url, &token_a1).await?;
    let mut client_a2 = SseHttpClient::connect(&http_client, &stream_url, &token_a2).await?;
    let mut client_b = SseHttpClient::connect(&http_client, &stream_url, &token_b).await?;

    // 3. Editor A1 creates anchored thread with `@alice`, Editor A2 replies with `@bob`,
    //    Editor A1 resolves then reopens the thread.
    let target_uri = format!("fdb://{}/kb/doc/arch", space_a.id);
    let thread: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&token_a1),
        Some(&CreateCollabThreadRequest {
            space_id: space_a.id,
            target_uri: target_uri.clone(),
            anchor: Some(CollabAnchor {
                quote: Some("Distributed event bus".to_string()),
                section_path: Some("Architecture > Realtime".to_string()),
                page_no: Some(1),
                start_offset: Some(0),
                end_offset: Some(21),
                bbox_json: Some(json!({"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.08})),
            }),
            body: "Please inspect monotonic rev handling @alice".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(thread.status, CollabThreadStatus::Open);

    let reply: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread.id),
        Some(&token_a2),
        Some(&CreateCollabCommentRequest {
            body: "Confirmed with @bob, looks solid!".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(reply.mentions, vec!["bob"]);

    let resolved: CollabThreadSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/collab/threads/{}/status", thread.id),
        Some(&token_a1),
        Some(&UpdateCollabThreadStatusRequest {
            status: CollabThreadStatus::Resolved,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(resolved.status, CollabThreadStatus::Resolved);

    let reopened: CollabThreadSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/collab/threads/{}/status", thread.id),
        Some(&token_a1),
        Some(&UpdateCollabThreadStatusRequest {
            status: CollabThreadStatus::Open,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(reopened.status, CollabThreadStatus::Open);

    // 4. Assert BOTH Client A1 and Client A2 receive strictly monotonically increasing rev
    //    `collab_activity` events with exact `attention_dot` values.
    let expected_steps: [(&str, Option<&str>, AttentionDot, &str); 4] = [
        (
            "thread_created",
            Some("alice"),
            AttentionDot::Unread,
            "unread",
        ),
        ("comment_added", Some("bob"), AttentionDot::Unread, "unread"),
        ("status_updated", None, AttentionDot::None, "none"),
        ("status_updated", None, AttentionDot::None, "none"),
    ];

    let mut revs_a1 = Vec::with_capacity(4);
    let mut revs_a2 = Vec::with_capacity(4);

    for (label, client, rev_sink) in [
        ("Client A1", &mut client_a1, &mut revs_a1),
        ("Client A2", &mut client_a2, &mut revs_a2),
    ] {
        let mut prev_rev = 0u64;
        for (exp_action, exp_mention, exp_dot, exp_dot_str) in expected_steps {
            let frame = client.next_non_heartbeat().await?;
            assert!(
                frame.id > prev_rev,
                "[{label}] rev must be strictly increasing (prev={prev_rev}, got={})",
                frame.id
            );
            prev_rev = frame.id;
            rev_sink.push(frame.id);

            assert_eq!(
                frame.raw_json.get("type").and_then(Value::as_str),
                Some("collab_activity"),
                "[{label}] expected collab_activity event"
            );
            assert_eq!(
                frame.raw_json.get("attention_dot").and_then(Value::as_str),
                Some(exp_dot_str),
                "[{label}] expected attention_dot='{exp_dot_str}' for action '{exp_action}'"
            );

            match frame.sequenced.event {
                SystemEvent::CollabActivity {
                    org_id,
                    space_id,
                    target_uri: ev_uri,
                    thread_id,
                    action,
                    mentions,
                    attention_dot,
                    ..
                } => {
                    assert_eq!(org_id, org1.org_id);
                    assert_eq!(space_id, space_a.id);
                    assert_eq!(ev_uri, target_uri);
                    assert_eq!(thread_id, thread.id);
                    assert_eq!(action, exp_action);
                    assert_eq!(attention_dot, exp_dot);
                    match exp_mention {
                        Some(m) => assert_eq!(mentions, vec![m.to_string()]),
                        None => assert!(mentions.is_empty()),
                    }
                }
                other => {
                    return Err(format!("[{label}] expected CollabActivity, got {other:?}").into());
                }
            }
        }
    }
    assert_eq!(
        revs_a1, revs_a2,
        "Client A1 and Client A2 must observe identical monotonic rev sequences"
    );
    let last_rev = *revs_a2
        .last()
        .ok_or("missing last rev from Client A2 sequence")?;

    // 5. Disconnect Client A2, post another comment from Editor A1, reconnect with `?since=<last_rev>`.
    drop(client_a2);

    let _offline_reply: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread.id),
        Some(&token_a1),
        Some(&CreateCollabCommentRequest {
            body: "Offline catch-up ping @alice".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let a1_next = client_a1.next_non_heartbeat().await?;
    assert_eq!(
        a1_next.id,
        last_rev + 1,
        "Client A1 should see exact next rev {}",
        last_rev + 1
    );

    let reconnect_url = format!("{base_url}/api/v1/events/stream?since={last_rev}");
    let mut client_a2_resumed =
        SseHttpClient::connect(&http_client, &reconnect_url, &token_a2).await?;
    let caught_up = client_a2_resumed.next_non_heartbeat().await?;
    assert_eq!(
        caught_up.id,
        last_rev + 1,
        "reconnected Client A2 must catch up missed event with exact next rev {}",
        last_rev + 1
    );
    assert_eq!(
        caught_up
            .raw_json
            .get("attention_dot")
            .and_then(Value::as_str),
        Some("unread")
    );
    match caught_up.sequenced.event {
        SystemEvent::CollabActivity {
            space_id,
            thread_id,
            action,
            mentions,
            attention_dot,
            ..
        } => {
            assert_eq!(space_id, space_a.id);
            assert_eq!(thread_id, thread.id);
            assert_eq!(action, "comment_added");
            assert_eq!(mentions, vec!["alice".to_string()]);
            assert_eq!(attention_dot, AttentionDot::Unread);
        }
        other => {
            return Err(format!("expected caught-up CollabActivity, got {other:?}").into());
        }
    }

    // 6. Publish a Space B event and assert Client B's VERY FIRST event is Space B (ZERO Space A leaks!).
    let space_b_uri = format!("fdb://{}/kb/doc/space-b-fence", space_b.id);
    let space_b_thread: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&token_b),
        Some(&CreateCollabThreadRequest {
            space_id: space_b.id,
            target_uri: space_b_uri.clone(),
            anchor: None,
            body: "Space B live fence comment".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let b_first = client_b.next_non_heartbeat().await?;
    match b_first.sequenced.event {
        SystemEvent::CollabActivity {
            space_id,
            thread_id,
            target_uri: ev_uri,
            action,
            ..
        } => {
            assert_eq!(
                space_id, space_b.id,
                "Client B leaked a non-Space-B collab event!"
            );
            assert_eq!(thread_id, space_b_thread.id);
            assert_eq!(ev_uri, space_b_uri);
            assert_eq!(action, "thread_created");
        }
        other => {
            return Err(format!(
                "Client B received unexpected event (possible cross-space leak): {other:?}"
            )
            .into());
        }
    }

    // 7. Presence heartbeat & list return active Space A members and block Member B with 403.
    let active_after_a1: Vec<CollabPresenceMember> = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&token_a1),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_a.id,
            target_uri: target_uri.clone(),
            cursor_label: Some("Section 1".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(active_after_a1.iter().any(|m| m.user_id == editor_a1_id));

    let active_after_a2: Vec<CollabPresenceMember> = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&token_a2),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_a.id,
            target_uri: target_uri.clone(),
            cursor_label: Some("Section 2".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(active_after_a2.iter().any(|m| m.user_id == editor_a1_id));
    assert!(active_after_a2.iter().any(|m| m.user_id == editor_a2_id));

    let listed_presence: Vec<CollabPresenceMember> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/collab/presence?space_id={}", space_a.id),
        Some(&token_a1),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_presence.iter().any(|m| m.user_id == editor_a1_id));
    assert!(listed_presence.iter().any(|m| m.user_id == editor_a2_id));

    let (b_post_st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&token_b),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_a.id,
            target_uri: target_uri.clone(),
            cursor_label: None,
        }),
    )
    .await?;
    assert_eq!(
        b_post_st,
        StatusCode::FORBIDDEN,
        "Member B must receive 403 on Space A POST presence"
    );

    let (b_get_st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/collab/presence?space_id={}", space_a.id),
        Some(&token_b),
        None,
    )
    .await?;
    assert_eq!(
        b_get_st,
        StatusCode::FORBIDDEN,
        "Member B must receive 403 on Space A GET presence"
    );

    drop(client_a1);
    drop(client_a2_resumed);
    drop(client_b);
    server_handle.abort();
    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn refinery_idempotent_resubmit_and_retry_zero_duplicate_chunks()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t34-refinery-idem").await?;

    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Refinery Space A".to_string(),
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
            name: "Refinery Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (editor_a_id, token_a) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t34-ref-a", "Editor A").await?;
    let (member_b_id, token_b) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t34-ref-b", "Member B").await?;

    for (sid, uid) in [(space_a.id, editor_a_id), (space_b.id, member_b_id)] {
        let (st, _) = send_status(
            &app,
            Method::PUT,
            &format!("/api/v1/spaces/{sid}/members"),
            Some(&org1.token),
            Some(&UpsertSpaceMemberRequest {
                user_id: uid,
                role: SpaceRole::Editor,
            }),
        )
        .await?;
        assert!(st.is_success());
    }

    // 1. Submit multi-heading, multi-page Markdown document with `?sync=true`.
    let md_content = "\
# 架构设计
FDBase 内核采用严格分层与租户隔离设计。

## 存储引擎
基于 PostgreSQL 17 提供事务一致性与全文检索能力。

--- page 2 ---
## 灾备恢复
支持多区域快照备份与秒级灾备恢复演练，确保零数据丢失。
";
    let submit_req = SubmitRefineryTextRequest {
        space_id: space_a.id,
        source_uri: format!("fdb://{}/kb/doc/architecture", space_a.id),
        title: "架构设计与灾备恢复手册".to_string(),
        filename: Some("architecture.md".to_string()),
        mime_type: Some("text/markdown".to_string()),
        content: md_content.to_string(),
        parser_kind: Some(RefineryParserKind::Builtin),
    };

    let initial: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&token_a),
        Some(&submit_req),
        StatusCode::ACCEPTED,
    )
    .await?;

    assert_eq!(initial.document.status, RefineryJobStatus::Ready);
    assert!(
        initial.document.chunk_count >= 2,
        "expected chunk_count >= 2, got {}",
        initial.document.chunk_count
    );
    assert!(
        initial.document.page_count >= 2,
        "expected page_count >= 2, got {}",
        initial.document.page_count
    );
    assert_eq!(initial.chunks.len() as i64, initial.document.chunk_count);

    for chunk in &initial.chunks {
        assert!(
            !chunk.heading_path.is_empty(),
            "chunk {} missing heading_path",
            chunk.chunk_index
        );
        assert!(
            chunk.page_no >= 1,
            "chunk {} invalid page_no {}",
            chunk.chunk_index,
            chunk.page_no
        );
        let bbox = chunk
            .bbox
            .as_ref()
            .ok_or("expected normalized bbox provenance on every chunk")?;
        for (coord_name, coord_val) in [("x", bbox.x), ("y", bbox.y), ("w", bbox.w), ("h", bbox.h)]
        {
            assert!(
                (0.0..=1.0).contains(&coord_val),
                "bbox.{coord_name} ({coord_val}) out of normalized [0.0, 1.0] range"
            );
        }
    }

    let doc_id = initial.document.id;
    let initial_chunk_count = initial.document.chunk_count;

    // 2. Idempotency stress:
    //    a) Re-submit exact same payload 2 more times -> same document.id reused!
    for attempt in 1..=2 {
        let resub: RefineryDocumentDetail = send_json(
            &app,
            Method::POST,
            "/api/v1/refinery/documents/text?sync=true",
            Some(&token_a),
            Some(&submit_req),
            StatusCode::ACCEPTED,
        )
        .await?;
        assert_eq!(
            resub.document.id, doc_id,
            "resubmit attempt {attempt} must reuse existing document.id"
        );
        assert_eq!(resub.document.status, RefineryJobStatus::Ready);
        assert_eq!(resub.document.chunk_count, initial_chunk_count);
    }

    //    b) Call POST /api/v1/refinery/documents/{id}/reprocess?sync=true 2 times.
    for attempt in 1..=2 {
        let reprocessed: RefineryDocumentSummary = send_json::<(), _>(
            &app,
            Method::POST,
            &format!("/api/v1/refinery/documents/{doc_id}/reprocess?sync=true"),
            Some(&token_a),
            None,
            StatusCode::ACCEPTED,
        )
        .await?;
        assert_eq!(
            reprocessed.status,
            RefineryJobStatus::Ready,
            "reprocess attempt {attempt} must complete as ready"
        );
        assert_eq!(reprocessed.chunk_count, initial_chunk_count);
    }

    //    c) Directly call refinery.process_document(org_id, doc_id) 2 more times (crashed worker retry).
    let services = state.require_services()?;
    for attempt in 1..=2 {
        let retried = services
            .refinery
            .process_document(org1.org_id, doc_id)
            .await?;
        assert_eq!(
            retried.document.status,
            RefineryJobStatus::Ready,
            "direct worker retry {attempt} must remain ready"
        );
        assert_eq!(retried.document.chunk_count, initial_chunk_count);
    }

    //    d) Direct PG17 verification: 1 document row, ZERO duplicate chunk rows!
    let doc_rows: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM refinery_documents WHERE id = $1")
            .bind(doc_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(doc_rows, 1, "expected exactly 1 refinery_documents row");

    let (chunk_rows, distinct_indices): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*)::BIGINT, COUNT(DISTINCT chunk_index)::BIGINT FROM refinery_chunks WHERE refinery_doc_id = $1",
    )
    .bind(doc_id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert_eq!(
        chunk_rows, initial_chunk_count,
        "chunk row count ({chunk_rows}) must match initial chunk_count ({initial_chunk_count})"
    );
    assert_eq!(
        chunk_rows, distinct_indices,
        "chunk_rows ({chunk_rows}) must equal COUNT(DISTINCT chunk_index) ({distinct_indices}) — zero duplicates!"
    );

    // 3. Space-scoped & global search return hits for Space A and 0 hits for Member B (Space B only).
    let encoded_query = percent_encode("灾备恢复");
    let space_a_hits: Vec<RefinerySearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/refinery/search?space_id={}&q={encoded_query}",
            space_a.id
        ),
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        space_a_hits
            .iter()
            .any(|h| h.chunk.refinery_doc_id == doc_id),
        "Space A refinery search must hit doc {doc_id}, got: {space_a_hits:?}"
    );

    let global_a: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={encoded_query}"),
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        global_a.hits.iter().any(|h| h.module_id == "refinery"),
        "Space A global search must include refinery hit, got: {:?}",
        global_a.hits
    );

    let member_b_refinery: Vec<RefinerySearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/refinery/search?q={encoded_query}"),
        Some(&token_b),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        member_b_refinery.is_empty(),
        "Member B must see 0 refinery search hits for Space A document, got: {member_b_refinery:?}"
    );

    let (b_scoped_st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/refinery/search?space_id={}&q={encoded_query}",
            space_a.id
        ),
        Some(&token_b),
        None,
    )
    .await?;
    assert_eq!(
        b_scoped_st,
        StatusCode::FORBIDDEN,
        "Member B querying Space A directly via /api/v1/refinery/search must get 403"
    );

    let global_b: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={encoded_query}"),
        Some(&token_b),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !global_b.hits.iter().any(|h| h.module_id == "refinery"),
        "Member B global search must see 0 Space A refinery hits, got: {:?}",
        global_b.hits
    );

    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn refinery_anti_oom_rejects_oversized_and_malformed_binaries_upfront()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t34-refinery-oom").await?;

    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Anti-OOM Space".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Oversized upload: 16 MiB + 1024 bytes -> 400 BadRequest or 413 PayloadTooLarge.
    let oversized = vec![b'A'; 16 * 1024 * 1024 + 1024];
    let oversized_uri = format!("fdb://{}/kb/doc/oversized", space_a.id);
    let (oversized_st, oversized_body) = send_refinery_upload(
        &app,
        &org1.token,
        &RefineryUpload {
            space_id: space_a.id,
            source_uri: &oversized_uri,
            title: "Oversized Payload",
            filename: "oversized.txt",
            mime_type: "text/plain",
            file_bytes: &oversized,
        },
    )
    .await?;
    assert!(
        oversized_st == StatusCode::BAD_REQUEST || oversized_st == StatusCode::PAYLOAD_TOO_LARGE,
        "oversized upload must be rejected with 400 or 413, got {oversized_st} body={}",
        String::from_utf8_lossy(&oversized_body)
    );

    // 2. Malformed / spoofed binaries -> ALL rejected with 400 BadRequest.
    let hostile_cases: [(&str, &str, &str, &[u8]); 4] = [
        (
            "ELF header spoofed as text/plain",
            "spoof-elf.txt",
            "text/plain",
            b"\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00malicious-binary",
        ),
        (
            "MZ PE header spoofed as text/markdown",
            "spoof-pe.md",
            "text/markdown",
            b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00malicious-pe",
        ),
        (
            "Non-%PDF- binary spoofed as application/pdf",
            "fake.pdf",
            "application/pdf",
            b"\x89PNG\r\n\x1a\nnot-a-valid-pdf-header-at-all",
        ),
        (
            "Disallowed MIME application/x-msdownload",
            "dropper.exe",
            "application/x-msdownload",
            b"plain payload with disallowed mime",
        ),
    ];

    for (idx, (label, filename, mime, bytes)) in hostile_cases.iter().enumerate() {
        let hostile_uri = format!("fdb://{}/kb/doc/hostile-{idx}", space_a.id);
        let (st, body) = send_refinery_upload(
            &app,
            &org1.token,
            &RefineryUpload {
                space_id: space_a.id,
                source_uri: &hostile_uri,
                title: label,
                filename,
                mime_type: mime,
                file_bytes: bytes,
            },
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "[{label}] expected 400 BadRequest, got {st} body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 3. Direct PG17 verification: strictly 0 rows persisted in refinery_documents for space_a.
    let persisted: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM refinery_documents WHERE space_id = $1")
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(
        persisted, 0,
        "anti-OOM and hostile binary rejections must persist ZERO rows in refinery_documents"
    );

    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn collab_and_refinery_rbac_plugin_toggle_lossless_and_space_delete_cleanup()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t34-rbac-toggle").await?;
    let space_a = org1.space_id;
    let needle = "ORION_COLLAB_REFINERY_LOCK_NEEDLE";

    // Seed Viewer A in Space A.
    let (viewer_a_id, viewer_token) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t34-viewer-a", "Viewer A").await?;
    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&org1.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_a_id,
            role: SpaceRole::Viewer,
        }),
    )
    .await?;
    assert!(st.is_success());

    // Seed Space A collab thread + comment + presence, and refinery doc + chunks as Org 1 Owner.
    let target_uri_a = format!("fdb://{space_a}/kb/doc/toggle-target");
    let thread_a: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&org1.token),
        Some(&CreateCollabThreadRequest {
            space_id: space_a,
            target_uri: target_uri_a.clone(),
            anchor: Some(CollabAnchor {
                quote: Some("Lossless toggle quote".to_string()),
                section_path: Some("Overview".to_string()),
                page_no: Some(1),
                start_offset: Some(0),
                end_offset: Some(21),
                bbox_json: None,
            }),
            body: format!("Initial review thread for {needle}"),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _comment_a: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread_a.id),
        Some(&org1.token),
        Some(&CreateCollabCommentRequest {
            body: "Second comment preserved across toggle".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _presence_a: Vec<CollabPresenceMember> = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&org1.token),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_a,
            target_uri: target_uri_a.clone(),
            cursor_label: Some("Owner Cursor".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;

    let doc_a: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&org1.token),
        Some(&SubmitRefineryTextRequest {
            space_id: space_a,
            source_uri: target_uri_a.clone(),
            title: format!("Refinery Doc {needle}"),
            filename: Some("lossless.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content: format!("# Section One\nContent containing {needle} for search verification."),
            parser_kind: Some(RefineryParserKind::Builtin),
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(doc_a.document.status, RefineryJobStatus::Ready);
    assert!(!doc_a.chunks.is_empty());

    // 1. Viewer A CAN read collab threads, send presence heartbeat, read refinery docs, and search chunks (200 OK).
    for uri in [
        format!("/api/v1/collab/threads?space_id={space_a}"),
        format!("/api/v1/collab/presence?space_id={space_a}"),
        format!("/api/v1/refinery/documents?space_id={space_a}"),
        format!("/api/v1/refinery/documents/{}", doc_a.document.id),
        format!("/api/v1/refinery/search?space_id={space_a}&q={needle}"),
    ] {
        let (get_st, get_body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&viewer_token), None).await?;
        assert_eq!(
            get_st,
            StatusCode::OK,
            "Viewer A must be allowed to GET {uri}, got {get_st} body={}",
            String::from_utf8_lossy(&get_body)
        );
    }

    let (viewer_hb_st, viewer_hb_body) = send_status(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&viewer_token),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_a,
            target_uri: target_uri_a.clone(),
            cursor_label: Some("Viewer Reading".to_string()),
        }),
    )
    .await?;
    assert_eq!(
        viewer_hb_st,
        StatusCode::OK,
        "Viewer A must be allowed to POST presence heartbeat, got {viewer_hb_st} body={}",
        String::from_utf8_lossy(&viewer_hb_body)
    );

    // 2. Viewer A receives 403 Forbidden on ALL collab & refinery mutations.
    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&viewer_token),
        Some(&CreateCollabThreadRequest {
            space_id: space_a,
            target_uri: target_uri_a.clone(),
            anchor: None,
            body: "Viewer cannot create thread".to_string(),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST collab thread");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread_a.id),
        Some(&viewer_token),
        Some(&CreateCollabCommentRequest {
            body: "Viewer cannot reply".to_string(),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST collab comment");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/collab/threads/{}/status", thread_a.id),
        Some(&viewer_token),
        Some(&UpdateCollabThreadStatusRequest {
            status: CollabThreadStatus::Resolved,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH collab status");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/collab/threads/{}", thread_a.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE collab thread");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text",
        Some(&viewer_token),
        Some(&SubmitRefineryTextRequest {
            space_id: space_a,
            source_uri: format!("fdb://{space_a}/kb/doc/viewer-submit"),
            title: "Viewer Submit".to_string(),
            filename: None,
            mime_type: None,
            content: "Viewer cannot submit".to_string(),
            parser_kind: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST refinery text");

    let viewer_upload_uri = format!("fdb://{space_a}/kb/doc/viewer-upload");
    let (st, _) = send_refinery_upload(
        &app,
        &viewer_token,
        &RefineryUpload {
            space_id: space_a,
            source_uri: &viewer_upload_uri,
            title: "Viewer Upload",
            filename: "viewer.txt",
            mime_type: "text/plain",
            file_bytes: b"Viewer cannot upload",
        },
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST refinery upload");

    let (st, _) = send_status::<()>(
        &app,
        Method::POST,
        &format!("/api/v1/refinery/documents/{}/reprocess", doc_a.document.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST refinery reprocess");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/refinery/documents/{}", doc_a.document.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE refinery doc");

    // 3. Disable `core.collab` and `core.refinery` for Space A via PATCH /api/v1/plugins.
    for plugin_id in [CORE_PLUGIN_COLLAB, CORE_PLUGIN_REFINERY] {
        let disabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&org1.token),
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

    // Assert collab & refinery routes fail closed with 404 plugin_disabled.
    for uri in [
        format!("/api/v1/collab/threads?space_id={space_a}"),
        format!("/api/v1/collab/presence?space_id={space_a}"),
        format!("/api/v1/refinery/documents?space_id={space_a}"),
        format!("/api/v1/refinery/documents/{}", doc_a.document.id),
        format!("/api/v1/refinery/search?space_id={space_a}&q={needle}"),
    ] {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&org1.token), None).await?;
        assert_plugin_disabled(st, &body, &format!("GET {uri} while disabled"));
    }

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&org1.token),
        Some(&CreateCollabThreadRequest {
            space_id: space_a,
            target_uri: target_uri_a.clone(),
            anchor: None,
            body: "Disabled collab thread".to_string(),
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/collab/threads while disabled");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text",
        Some(&org1.token),
        Some(&SubmitRefineryTextRequest {
            space_id: space_a,
            source_uri: format!("fdb://{space_a}/kb/doc/disabled"),
            title: "Disabled".to_string(),
            filename: None,
            mime_type: None,
            content: "Disabled refinery".to_string(),
            parser_kind: None,
        }),
    )
    .await?;
    assert_plugin_disabled(
        st,
        &body,
        "POST /api/v1/refinery/documents/text while disabled",
    );

    // Assert /api/v1/search & /api/v1/tools?space_id=<A> suppress both plugins.
    for search_uri in [
        format!("/api/v1/search?space_id={space_a}&q={needle}"),
        format!("/api/v1/search?q={needle}"),
    ] {
        let suppressed: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &search_uri,
            Some(&org1.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            !suppressed
                .hits
                .iter()
                .any(|h| h.module_id == "collab" || h.module_id == "refinery"),
            "search '{search_uri}' leaked disabled collab/refinery hits: {:?}",
            suppressed.hits
        );
    }

    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled
            .iter()
            .any(|t| t.module_id == "collab" || t.module_id == "refinery"),
        "expected collab and refinery tools suppressed while disabled, got: {tools_disabled:?}"
    );

    // 4. Re-enable both -> assert threads, comments, refinery docs, and chunks are 100% intact.
    for plugin_id in [CORE_PLUGIN_COLLAB, CORE_PLUGIN_REFINERY] {
        let reenabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&org1.token),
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

    let restored_threads: Vec<CollabThreadSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/collab/threads?space_id={space_a}"),
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_threads.len(), 1);
    assert_eq!(restored_threads[0].id, thread_a.id);
    assert_eq!(restored_threads[0].comments.len(), 2);

    let restored_doc: RefineryDocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/refinery/documents/{}", doc_a.document.id),
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_doc.document.id, doc_a.document.id);
    assert_eq!(restored_doc.document.status, RefineryJobStatus::Ready);
    assert_eq!(restored_doc.chunks.len(), doc_a.chunks.len());

    let search_restored: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?space_id={space_a}&q={needle}"),
        Some(&org1.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search_restored
            .hits
            .iter()
            .any(|h| h.module_id == "refinery"),
        "expected refinery hit restored after re-enable"
    );

    // 5. Space C delete cleanup across all 5 PG17 tables while Space A remains untouched.
    let space_c: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Space C Cleanup Drill".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let target_uri_c = format!("fdb://{}/kb/doc/cleanup-target", space_c.id);
    let thread_c: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&org1.token),
        Some(&CreateCollabThreadRequest {
            space_id: space_c.id,
            target_uri: target_uri_c.clone(),
            anchor: None,
            body: "Space C thread to be reclaimed".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _reply_c: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread_c.id),
        Some(&org1.token),
        Some(&CreateCollabCommentRequest {
            body: "Space C reply comment".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _presence_c: Vec<CollabPresenceMember> = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/presence",
        Some(&org1.token),
        Some(&CollabPresenceHeartbeatRequest {
            space_id: space_c.id,
            target_uri: target_uri_c.clone(),
            cursor_label: Some("Space C Cursor".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    let doc_c: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&org1.token),
        Some(&SubmitRefineryTextRequest {
            space_id: space_c.id,
            source_uri: target_uri_c,
            title: "Space C Refinery Doc".to_string(),
            filename: Some("space-c.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content:
                "# Space C\nCleanup drill content.\n\n--- page 2 ---\n## Page 2\nSecond chunk."
                    .to_string(),
            parser_kind: Some(RefineryParserKind::Builtin),
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(doc_c.document.status, RefineryJobStatus::Ready);

    let space_a_counts_before = query_space_collab_refinery_counts(&db, space_a).await?;
    let space_c_counts_before = query_space_collab_refinery_counts(&db, space_c.id).await?;
    assert!(space_c_counts_before.0 >= 1, "Space C collab_threads");
    assert!(space_c_counts_before.1 >= 2, "Space C collab_comments");
    assert!(space_c_counts_before.2 >= 1, "Space C collab_presence");
    assert!(space_c_counts_before.3 >= 1, "Space C refinery_documents");
    assert!(space_c_counts_before.4 >= 1, "Space C refinery_chunks");

    let (del_st, del_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space_c.id),
        Some(&org1.token),
        None,
    )
    .await?;
    assert!(
        del_st == StatusCode::NO_CONTENT || del_st == StatusCode::OK,
        "DELETE /api/v1/spaces/{{space_c}} failed: {del_st} body={}",
        String::from_utf8_lossy(&del_body)
    );

    assert_eq!(
        query_space_collab_refinery_counts(&db, space_c.id).await?,
        (0, 0, 0, 0, 0),
        "SpaceDeleteHook must reclaim all rows in collab_threads, collab_comments, collab_presence, refinery_documents, and refinery_chunks for Space C"
    );
    assert_eq!(
        query_space_collab_refinery_counts(&db, space_a).await?,
        space_a_counts_before,
        "Space A rows across all 5 tables must remain completely untouched after Space C deletion"
    );

    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}
