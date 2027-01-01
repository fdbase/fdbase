//! Independent Wire v2 Red-Team & Real OS Sidecar Process Verification (`e2e_v0_3_wire`).
//!
//! Verifies against real PostgreSQL 17 and live TCP/WebSocket listeners:
//! 1. Auth hardening on `GET /api/v1/ext/wire/ws` (missing, forged, revoked, read-only PAT,
//!    Member role rejected; Owner read+write PAT accepted).
//! 2. Numeric & string JSON-RPC 2.0 ID echo fidelity, cross-slug hijack blocking (`-32003`),
//!    manifest anti-storm & SSRF egress validation (`-32602`), `tool.invoke`, `http.invoke`,
//!    `channel.inbound` anti-storm (`-32010`), `channel.outbound`, `rpc.cancel`, and disconnect cleanup.
//! 3. Oversized 16 MiB + 64 KiB frame bomb rejection without crashing the server or leaving zombies.
//! 4. Real OS `fdbase-echo-sidecar` child process handshake, tool/HTTP/channel RPCs, and hard
//!    `SIGKILL` (`kill -9`) LIFO zero-zombie cleanup.

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_ext::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_WIRE_FRAME_BYTES, ManifestV2, PermissionsSpec,
    RuntimeSpec, RuntimeTier, TransportType, WireChannelOutboundParams, WireFrame,
    WireHttpInvokeParams, WireHttpInvokeResult, WirePluginInfo,
};
use fdbase_proto::dto::auth::{
    AuthResponse, CreateApiTokenRequest, CreateMemberRequest, CreatedApiTokenResponse,
    LoginRequest, UserSummary,
};
use fdbase_proto::{Role, ToolDescriptor, ToolRiskLevel};
use fdbase_server::build_router;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Error as WsError;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use uuid::Uuid;

fn build_ws_request(
    url: &str,
    plugin_token: Option<&str>,
) -> Result<tokio_tungstenite::tungstenite::handshake::client::Request, Box<dyn std::error::Error>>
{
    let mut req = url.into_client_request()?;
    if let Some(tok) = plugin_token {
        req.headers_mut()
            .insert("x-fdbase-plugin-token", HeaderValue::from_str(tok)?);
    }
    Ok(req)
}

async fn recv_wire_frame<S>(ws_stream: &mut S) -> Result<WireFrame, Box<dyn std::error::Error>>
where
    S: futures_util::Stream<Item = Result<WsMessage, WsError>> + Unpin,
{
    let msg = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await?
        .ok_or("websocket stream closed before receiving expected frame")??;
    let text = msg.into_text()?;
    Ok(serde_json::from_str(&text)?)
}

async fn send_wire_frame<S>(
    ws_stream: &mut S,
    frame: &WireFrame,
) -> Result<(), Box<dyn std::error::Error>>
where
    S: futures_util::Sink<WsMessage, Error = WsError> + Unpin,
{
    ws_stream
        .send(WsMessage::Text(serde_json::to_string(frame)?.into()))
        .await?;
    Ok(())
}

fn build_valid_alpha_manifest() -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "Alpha Plugin".to_string());
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "com.fdbase.ext-alpha".to_string(),
        slug: "ext-alpha".to_string(),
        version: "1.0.0".to_string(),
        name,
        description: Some(HashMap::from([(
            "en".to_string(),
            "Red-team verification plugin".to_string(),
        )])),
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: Some("/healthz".to_string()),
            rpc_timeout_sec: Some(15),
        },
        permissions: PermissionsSpec {
            required_role: Some("admin".to_string()),
            scopes: vec!["read".to_string(), "write".to_string()],
            egress_domains: vec!["api.example.com".to_string()],
            ..Default::default()
        },
        vault_secrets: Vec::new(),
        events: Some(EventHooksSpec {
            subscribes: vec!["channel.inbound".to_string()],
            emits: vec!["channel.outbound".to_string()],
        }),
        public_routes: Vec::new(),
        resources: None,
        capabilities: vec![
            "tools".to_string(),
            "http".to_string(),
            "channel.outbound".to_string(),
        ],
        tools: vec![
            ToolDescriptor {
                name: "alpha_read".to_string(),
                module_id: "ext-alpha".to_string(),
                description: "Read-only alpha tool".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({
                    "type": "object",
                    "properties": { "q": { "type": "string" } }
                }),
            },
            ToolDescriptor {
                name: "alpha_write".to_string(),
                module_id: "ext-alpha".to_string(),
                description: "Write alpha tool requiring approval".to_string(),
                risk_level: ToolRiskLevel::WriteRequiresApproval,
                parameters_schema: json!({
                    "type": "object",
                    "properties": { "value": { "type": "string" } }
                }),
            },
        ],
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: None,
    }
}

struct ChildKillGuard {
    child: Option<tokio::process::Child>,
}

impl ChildKillGuard {
    const fn new(child: tokio::process::Child) -> Self {
        Self { child: Some(child) }
    }

    async fn kill_and_wait(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(ref mut child) = self.child {
            child.kill().await?;
            let _ = child.wait().await;
        }
        self.child = None;
        Ok(())
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        if let Some(ref mut child) = self.child {
            child.try_wait()
        } else {
            Ok(None)
        }
    }
}

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        if let Some(ref mut child) = self.child {
            let _ = child.start_kill();
        }
    }
}

#[tokio::test]
async fn wire_v2_auth_forged_readonly_and_member_tokens_rejected()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "wire-auth").await?;

    // Bind a real local TCP listener serving `build_router(state.clone())`
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let ws_url = format!("ws://{addr}/api/v1/ext/wire/ws");

    // 1. Missing token -> 401 Unauthorized
    let res = tokio_tungstenite::connect_async(build_ws_request(&ws_url, None)?).await;
    match res {
        Err(WsError::Http(resp)) => assert_eq!(
            resp.status().as_u16(),
            401,
            "missing token must return 401 Unauthorized"
        ),
        other => {
            return Err(
                format!("expected 401 HTTP rejection for missing token, got {other:?}").into(),
            );
        }
    }

    // 2. Forged X-FDBase-Plugin-Token -> 401 Unauthorized
    let res = tokio_tungstenite::connect_async(build_ws_request(
        &ws_url,
        Some("fdb_pat_forged_garbage_token"),
    )?)
    .await;
    match res {
        Err(WsError::Http(resp)) => assert_eq!(
            resp.status().as_u16(),
            401,
            "forged token must return 401 Unauthorized"
        ),
        other => {
            return Err(
                format!("expected 401 HTTP rejection for forged token, got {other:?}").into(),
            );
        }
    }

    // 3. Revoked session JWT passed via X-FDBase-Plugin-Token -> 401 Unauthorized
    let second_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: owner.email.clone(),
            password: owner.password.clone(),
        }),
        StatusCode::OK,
    )
    .await?;
    let (logout_status, _) = send_status::<()>(
        &app,
        Method::POST,
        "/api/v1/auth/logout",
        Some(&second_login.token),
        None,
    )
    .await?;
    assert_eq!(logout_status, StatusCode::NO_CONTENT);

    let res =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, Some(&second_login.token))?)
            .await;
    match res {
        Err(WsError::Http(resp)) => assert_eq!(
            resp.status().as_u16(),
            401,
            "revoked session JWT must return 401 Unauthorized"
        ),
        other => {
            return Err(
                format!("expected 401 HTTP rejection for revoked JWT, got {other:?}").into(),
            );
        }
    }

    // 4. Read-only Scoped API Token (scopes: ["read"]) -> 403 Forbidden
    let ro_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Wire Read-Only PAT".to_string(),
            scopes: vec!["read".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let res =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, Some(&ro_pat.token))?).await;
    match res {
        Err(WsError::Http(resp)) => assert_eq!(
            resp.status().as_u16(),
            403,
            "read-only PAT must return 403 Forbidden"
        ),
        other => {
            return Err(
                format!("expected 403 HTTP rejection for read-only PAT, got {other:?}").into(),
            );
        }
    }

    // 5. Normal Member role session JWT -> 403 Forbidden
    let unique = Uuid::new_v4().simple().to_string();
    let member_email = format!("wire-member-{unique}@fdbase.local");
    let member_pass = "WireMemberPass123!".to_string();
    let _: UserSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/members",
        Some(&owner.token),
        Some(&CreateMemberRequest {
            email: member_email.clone(),
            display_name: "Wire Member".to_string(),
            password: member_pass.clone(),
            role: Role::Member,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let member_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: member_email,
            password: member_pass,
        }),
        StatusCode::OK,
    )
    .await?;
    let res =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, Some(&member_login.token))?)
            .await;
    match res {
        Err(WsError::Http(resp)) => assert_eq!(
            resp.status().as_u16(),
            403,
            "Member role session JWT must return 403 Forbidden"
        ),
        other => {
            return Err(
                format!("expected 403 HTTP rejection for Member JWT, got {other:?}").into(),
            );
        }
    }

    // 6. Owner read+write Scoped API Token (scopes: ["read", "write"]) -> 101 Switching Protocols
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Wire Read-Write PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (mut ws_stream, upgrade_resp) =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, Some(&rw_pat.token))?).await?;
    assert_eq!(
        upgrade_resp.status().as_u16(),
        101,
        "Owner read+write PAT must upgrade with 101 Switching Protocols"
    );
    let _ = ws_stream.close(None).await;

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn wire_v2_numeric_and_string_ids_manifest_hijack_http_channel_and_cancel()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "wire-proto").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Wire Proto RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let ws_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=ext-alpha");
    let (mut ws_stream, upgrade_resp) =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, Some(&rw_pat.token))?).await?;
    assert_eq!(upgrade_resp.status().as_u16(), 101);

    // 1. Cross-slug hijack -> -32003
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("hijack-1"),
            "plugin.register",
            json!({
                "plugin_id": "ext-victim",
                "version": "1.0.0"
            }),
        ),
    )
    .await?;
    let hijack_reply = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(
        hijack_reply.error.as_ref().map(|e| e.code),
        Some(-32003),
        "cross-slug hijack must fail with -32003, got {hijack_reply:?}"
    );

    // 2. Wildcard event storm -> -32602
    let mut wildcard_manifest = build_valid_alpha_manifest();
    wildcard_manifest.events = Some(EventHooksSpec {
        subscribes: vec!["*".to_string()],
        emits: Vec::new(),
    });
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("storm-1"),
            "plugin.register",
            json!({
                "plugin_id": "ext-alpha",
                "manifest": wildcard_manifest
            }),
        ),
    )
    .await?;
    let storm_reply = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(
        storm_reply.error.as_ref().map(|e| e.code),
        Some(-32602),
        "wildcard event subscription must fail with -32602, got {storm_reply:?}"
    );

    // 3. Unsafe egress domains ("http://169.254.169.254" and "*") -> -32602
    for (idx, bad_domain) in ["http://169.254.169.254", "*"].iter().enumerate() {
        let mut unsafe_manifest = build_valid_alpha_manifest();
        unsafe_manifest.permissions.egress_domains = vec![(*bad_domain).to_string()];
        send_wire_frame(
            &mut ws_stream,
            &WireFrame::request(
                json!(format!("egress-{idx}")),
                "plugin.register",
                json!({
                    "plugin_id": "ext-alpha",
                    "manifest": unsafe_manifest
                }),
            ),
        )
        .await?;
        let egress_reply = recv_wire_frame(&mut ws_stream).await?;
        assert_eq!(
            egress_reply.error.as_ref().map(|e| e.code),
            Some(-32602),
            "unsafe egress domain '{bad_domain}' must fail with -32602, got {egress_reply:?}"
        );
    }

    // 4. Valid plugin.register with NUMERIC id: 1
    let valid_manifest = build_valid_alpha_manifest();
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!(1),
            "plugin.register",
            json!({
                "plugin_id": "ext-alpha",
                "manifest": valid_manifest
            }),
        ),
    )
    .await?;
    let reg_reply = recv_wire_frame(&mut ws_stream).await?;
    assert!(
        reg_reply.error.is_none(),
        "valid registration failed: {:?}",
        reg_reply.error
    );
    assert!(
        matches!(reg_reply.id, Some(Value::Number(ref n)) if n.as_i64() == Some(1)),
        "expected exact numeric id 1, got {:?}",
        reg_reply.id
    );
    assert_eq!(
        reg_reply
            .result
            .as_ref()
            .and_then(|v| v.get("registered"))
            .and_then(Value::as_bool),
        Some(true)
    );

    // 5. plugin.health with STRING id: "health-str-2"
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(json!("health-str-2"), "plugin.health", json!({})),
    )
    .await?;
    let health_reply = recv_wire_frame(&mut ws_stream).await?;
    assert!(
        health_reply.error.is_none(),
        "plugin.health failed: {:?}",
        health_reply.error
    );
    assert!(
        matches!(health_reply.id, Some(Value::String(ref s)) if s == "health-str-2"),
        "expected exact string id 'health-str-2', got {:?}",
        health_reply.id
    );
    assert_eq!(
        health_reply
            .result
            .as_ref()
            .and_then(|v| v.get("ok"))
            .and_then(Value::as_bool),
        Some(true)
    );

    let services = state.require_services()?;
    assert!(services.tools.get("alpha_read").is_some());
    assert!(services.tools.get("alpha_write").is_some());

    // 6. tool.invoke roundtrip
    let principal = services.core.auth.authenticate_token(&owner.token).await?;
    let tools_reg = Arc::clone(&services.tools);
    let space_id = owner.space_id;
    let invoke_task = tokio::spawn(async move {
        tools_reg
            .execute_read_only("alpha_read", &principal, space_id, json!({"q": "hello"}))
            .await
    });

    let invoke_frame = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(invoke_frame.method.as_deref(), Some("tool.invoke"));
    let invoke_id = invoke_frame.id.clone().ok_or("missing tool.invoke id")?;
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::ok_result(
            Some(invoke_id),
            json!({
                "tool_name": "alpha_read",
                "ok": true,
                "summary": "alpha ok",
                "result_json": {"n": 7}
            }),
        ),
    )
    .await?;

    let tool_out = invoke_task.await??;
    assert!(tool_out.ok);
    assert_eq!(tool_out.summary, "alpha ok");
    assert_eq!(tool_out.result_json, json!({"n": 7}));

    // 7. POST /api/v1/ext/plugins/ext-alpha/http (http.invoke)
    let http_client = reqwest::Client::new();
    let http_url = format!("http://{addr}/api/v1/ext/plugins/ext-alpha/http");
    let bearer_tok = owner.token.clone();
    let http_task = tokio::spawn(async move {
        http_client
            .post(&http_url)
            .bearer_auth(&bearer_tok)
            .json(&WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/alpha-echo".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some("{\"ping\":1}".to_string()),
            })
            .send()
            .await
    });

    let http_frame = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(http_frame.method.as_deref(), Some("http.invoke"));
    let http_id = http_frame.id.clone().ok_or("missing http.invoke id")?;
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::ok_result(
            Some(http_id),
            json!({
                "status": 200,
                "headers": {"x-plugin": "alpha"},
                "body": "{\"echo\":true}"
            }),
        ),
    )
    .await?;

    let http_resp = http_task.await??;
    assert_eq!(http_resp.status().as_u16(), 200);
    let parsed_http: WireHttpInvokeResult = http_resp.json().await?;
    assert_eq!(parsed_http.status, 200);
    assert_eq!(
        parsed_http.headers.get("x-plugin").map(String::as_str),
        Some("alpha")
    );
    assert_eq!(parsed_http.body, "{\"echo\":true}");

    // 8. channel.inbound anti-storm (depth 1 -> ok, depth 4 -> -32010)
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("in-ok"),
            "channel.inbound",
            json!({
                "channel": "feishu",
                "conversation_ref": "oc_alpha",
                "sender_id": "ou_1",
                "text": "hello depth 1",
                "depth": 1
            }),
        ),
    )
    .await?;
    let inbound_ok = recv_wire_frame(&mut ws_stream).await?;
    assert!(inbound_ok.error.is_none());
    assert_eq!(
        inbound_ok
            .result
            .as_ref()
            .and_then(|v| v.get("ok"))
            .and_then(Value::as_bool),
        Some(true)
    );

    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("in-storm"),
            "channel.inbound",
            json!({
                "channel": "feishu",
                "conversation_ref": "oc_alpha",
                "sender_id": "ou_1",
                "text": "event storm depth 4",
                "depth": 4
            }),
        ),
    )
    .await?;
    let inbound_storm = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(
        inbound_storm.error.as_ref().map(|e| e.code),
        Some(-32010),
        "channel.inbound depth=4 must return -32010, got {inbound_storm:?}"
    );

    // 9. channel.outbound roundtrip
    let wire_hub = Arc::clone(&services.wire);
    let out_task = tokio::spawn(async move {
        wire_hub
            .dispatch_channel_outbound(
                "ext-alpha",
                WireChannelOutboundParams {
                    channel: "feishu".to_string(),
                    conversation_ref: "oc_alpha".to_string(),
                    text: "outbound hello".to_string(),
                    reply_to: None,
                    metadata: json!({}),
                },
            )
            .await
    });

    let out_frame = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(out_frame.method.as_deref(), Some("channel.outbound"));
    let out_id = out_frame.id.clone().ok_or("missing channel.outbound id")?;
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::ok_result(Some(out_id), json!({ "ok": true, "message_id": "msg-99" })),
    )
    .await?;

    let out_ack = out_task.await??;
    assert!(out_ack.ok);
    assert_eq!(out_ack.message_id.as_deref(), Some("msg-99"));

    // 10. rpc.cancel cancels an in-flight invoke_http call cleanly
    let wire_hub_cancel = Arc::clone(&services.wire);
    let cancel_task = tokio::spawn(async move {
        wire_hub_cancel
            .invoke_http(
                "ext-alpha",
                WireHttpInvokeParams {
                    method: "GET".to_string(),
                    path: "/slow-endpoint".to_string(),
                    query: HashMap::new(),
                    headers: HashMap::new(),
                    body: None,
                },
            )
            .await
    });

    let slow_frame = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(slow_frame.method.as_deref(), Some("http.invoke"));
    let slow_id = slow_frame.id.clone().ok_or("missing slow http.invoke id")?;

    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("cancel-1"),
            "rpc.cancel",
            json!({
                "id": slow_id,
                "reason": "red-team abort"
            }),
        ),
    )
    .await?;
    let cancel_ack = recv_wire_frame(&mut ws_stream).await?;
    assert!(cancel_ack.error.is_none());
    assert_eq!(
        cancel_ack
            .result
            .as_ref()
            .and_then(|v| v.get("cancelled"))
            .and_then(Value::as_bool),
        Some(true)
    );

    let cancel_res = tokio::time::timeout(Duration::from_secs(5), cancel_task).await??;
    assert!(
        matches!(
            cancel_res,
            Err(fdbase_proto::AppError::BadRequest(ref msg)) if msg.contains("cancelled")
        ),
        "expected cancellation error from in-flight invoke_http, got {cancel_res:?}"
    );

    // 11. Close WS socket and assert ext-alpha + both tools are removed cleanly
    let _ = ws_stream.close(None).await;
    drop(ws_stream);

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut cleaned = false;
    while Instant::now() < deadline {
        let plugins = services.wire.list_plugins().await;
        if !plugins.iter().any(|p| p.plugin_id == "ext-alpha")
            && services.tools.get("alpha_read").is_none()
            && services.tools.get("alpha_write").is_none()
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned,
        "ext-alpha and tools alpha_read/alpha_write must be removed after WS close"
    );

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn wire_v2_rejects_oversized_16mib_frame_bomb_without_crashing_server()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "wire-bomb").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Wire Bomb RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    // Connect with a large client ceiling (> 17 MiB) so the client can transmit the 16 MiB + 64 KiB bomb
    let ws_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=bomb-plugin");
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_write_buffer_size = 20 * 1024 * 1024;
    ws_config.max_message_size = Some(20 * 1024 * 1024);
    ws_config.max_frame_size = Some(20 * 1024 * 1024);
    let (mut ws_stream, _) = tokio_tungstenite::connect_async_with_config(
        build_ws_request(&ws_url, Some(&rw_pat.token))?,
        Some(ws_config),
        false,
    )
    .await?;

    // Register bomb-plugin with bomb_tool
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!(1),
            "plugin.register",
            json!({
                "plugin_id": "bomb-plugin",
                "version": "1.0.0",
                "tools": [{
                    "name": "bomb_tool",
                    "module_id": "bomb-plugin",
                    "description": "Tool registered before oversized frame bomb",
                    "risk_level": "read_only",
                    "parameters_schema": {"type": "object"}
                }]
            }),
        ),
    )
    .await?;
    let reg_ack = recv_wire_frame(&mut ws_stream).await?;
    assert!(reg_ack.error.is_none());

    let plugins_before: Vec<WirePluginInfo> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/ext/plugins",
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        plugins_before.iter().any(|p| p.plugin_id == "bomb-plugin"),
        "bomb-plugin must appear in GET /api/v1/ext/plugins before bomb"
    );

    // Send oversized 16 MiB + 64 KiB text frame bomb
    let bomb_len = MAX_WIRE_FRAME_BYTES + 65_536;
    let bomb_payload = "A".repeat(bomb_len);
    let send_res = ws_stream.send(WsMessage::Text(bomb_payload.into())).await;

    // Assert server rejects/closes the offending WebSocket connection
    let mut rejected = send_res.is_err();
    if !rejected {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_secs(2), ws_stream.next()).await {
                Ok(Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None) => {
                    rejected = true;
                    break;
                }
                Ok(Some(Ok(WsMessage::Text(txt)))) => {
                    if let Ok(frame) = serde_json::from_str::<WireFrame>(&txt)
                        && frame.error.is_some()
                    {
                        rejected = true;
                    }
                }
                Ok(Some(Ok(_))) => {}
                Err(_) => break,
            }
        }
    }
    assert!(
        rejected,
        "server must reject or close WebSocket connection on 16 MiB + 64 KiB frame bomb"
    );
    drop(ws_stream);

    // Assert zero zombies within 2s
    let services = state.require_services()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut cleaned = false;
    while Instant::now() < deadline {
        let plugins_now: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if !plugins_now.iter().any(|p| p.plugin_id == "bomb-plugin")
            && services.tools.get("bomb_tool").is_none()
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned,
        "bomb-plugin and bomb_tool must be cleaned up within 2s of oversized frame rejection"
    );

    // Assert server remains 100% healthy: GET /healthz -> 200 OK
    let http_client = reqwest::Client::new();
    let health_resp = http_client
        .get(format!("http://{addr}/healthz"))
        .send()
        .await?;
    assert_eq!(health_resp.status().as_u16(), 200);

    // Second legitimate plugin connects and registers cleanly
    let survivor_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=survivor-plugin");
    let (mut survivor_ws, upgrade_resp) =
        tokio_tungstenite::connect_async(build_ws_request(&survivor_url, Some(&rw_pat.token))?)
            .await?;
    assert_eq!(upgrade_resp.status().as_u16(), 101);
    send_wire_frame(
        &mut survivor_ws,
        &WireFrame::request(
            json!(2),
            "plugin.register",
            json!({
                "plugin_id": "survivor-plugin",
                "version": "1.0.0",
                "tools": []
            }),
        ),
    )
    .await?;
    let survivor_ack = recv_wire_frame(&mut survivor_ws).await?;
    assert!(
        survivor_ack.error.is_none(),
        "survivor-plugin registration failed: {:?}",
        survivor_ack.error
    );
    let _ = survivor_ws.close(None).await;

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn wire_v2_real_sdk_echo_sidecar_process_and_sigkill_lifo_cleanup()
-> Result<(), Box<dyn std::error::Error>> {
    let sidecar_bin = match std::env::var("FDBASE_ECHO_SIDECAR_BIN") {
        Ok(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../plugins/target/debug/fdbase-echo-sidecar"),
    };

    if !sidecar_bin.exists() {
        let required = std::env::var("REQUIRE_SIDECAR_E2E")
            .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
        assert!(
            !required,
            "REQUIRE_SIDECAR_E2E is set, but fdbase-echo-sidecar binary was not found at {}",
            sidecar_bin.display()
        );
        return Ok(());
    }

    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "wire-sidecar").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "Wire Sidecar RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let wire_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id=echo-sidecar");
    let mut cmd = tokio::process::Command::new(&sidecar_bin);
    cmd.env("FDBASE_WIRE_URL", &wire_url)
        .env("FDBASE_PLUGIN_TOKEN", &rw_pat.token)
        .env("FDBASE_PLUGIN_ID", "echo-sidecar")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn()?;
    let stdout_buf = Arc::new(Mutex::new(String::new()));
    let stderr_buf = Arc::new(Mutex::new(String::new()));

    if let Some(mut stdout) = child.stdout.take() {
        let buf = Arc::clone(&stdout_buf);
        tokio::spawn(async move {
            let mut tmp = Vec::new();
            let _ = stdout.read_to_end(&mut tmp).await;
            let mut guard = buf.lock().await;
            guard.push_str(&String::from_utf8_lossy(&tmp));
        });
    }
    if let Some(mut stderr) = child.stderr.take() {
        let buf = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut tmp = Vec::new();
            let _ = stderr.read_to_end(&mut tmp).await;
            let mut guard = buf.lock().await;
            guard.push_str(&String::from_utf8_lossy(&tmp));
        });
    }

    let mut child_guard = ChildKillGuard::new(child);

    // Poll GET /api/v1/ext/plugins (up to 5s) until echo-sidecar is registered with echo_ping & echo_write
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut registered_info: Option<WirePluginInfo> = None;
    let mut early_exit: Option<std::process::ExitStatus> = None;

    while Instant::now() < deadline {
        let plugins: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if let Some(info) = plugins.into_iter().find(|p| p.plugin_id == "echo-sidecar")
            && info.tools.iter().any(|t| t == "echo_ping")
            && info.tools.iter().any(|t| t == "echo_write")
        {
            registered_info = Some(info);
            break;
        }
        if let Some(status) = child_guard.try_wait()? {
            early_exit = Some(status);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    if registered_info.is_none() {
        let _ = child_guard.kill_and_wait().await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let out = stdout_buf.lock().await.clone();
        let err = stderr_buf.lock().await.clone();
        let plugins_now: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        state.shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
        cleanup_tenant(&db, &owner, &tmp_dir).await;
        panic!(
            "echo-sidecar failed to register with tools [echo_ping, echo_write] within 5s.\n\
             binary: {}\n\
             early_exit: {early_exit:?}\n\
             connected_plugins: {plugins_now:?}\n\
             sidecar stdout:\n{out}\n\
             sidecar stderr:\n{err}",
            sidecar_bin.display()
        );
    }

    let services = state.require_services()?;
    let principal = services.core.auth.authenticate_token(&owner.token).await?;

    // 1. Execute echo_ping tool
    let tool_out = services
        .tools
        .execute_read_only(
            "echo_ping",
            &principal,
            owner.space_id,
            json!({"hello": "sidecar"}),
        )
        .await?;
    assert!(
        tool_out.ok,
        "echo_ping returned ok=false: summary={}, result={}",
        tool_out.summary, tool_out.result_json
    );
    assert_eq!(
        tool_out.result_json["arguments"]["hello"],
        json!("sidecar"),
        "unexpected echo_ping result_json: {}",
        tool_out.result_json
    );

    // 2. Call real HTTP POST /api/v1/ext/plugins/echo-sidecar/http
    let http_client = reqwest::Client::new();
    let http_resp = http_client
        .post(format!(
            "http://{addr}/api/v1/ext/plugins/echo-sidecar/http"
        ))
        .bearer_auth(&owner.token)
        .json(&WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/echo".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some("{\"ping\":42}".to_string()),
        })
        .send()
        .await?;
    assert_eq!(http_resp.status().as_u16(), 200);
    let http_result: WireHttpInvokeResult = http_resp.json().await?;
    assert_eq!(http_result.status, 200);
    assert!(
        http_result.body.contains("\"ping\":42"),
        "expected HTTP response body to contain '\"ping\":42', got: {}",
        http_result.body
    );

    // 3. Call dispatch_channel_outbound("echo-sidecar", ...)
    let out_ack = services
        .wire
        .dispatch_channel_outbound(
            "echo-sidecar",
            WireChannelOutboundParams {
                channel: "echo".to_string(),
                conversation_ref: "conv-sidecar-1".to_string(),
                text: "hello sidecar channel".to_string(),
                reply_to: None,
                metadata: json!({"source": "e2e"}),
            },
        )
        .await?;
    assert!(out_ack.ok, "channel.outbound ack not ok: {out_ack:?}");
    assert!(
        out_ack.message_id.is_some(),
        "expected channel.outbound ack.message_id to be Some, got {out_ack:?}"
    );

    // 4. Hard SIGKILL (kill -9) and verify LIFO zero-zombie cleanup within 2s
    child_guard.kill_and_wait().await?;

    let cleanup_deadline = Instant::now() + Duration::from_secs(2);
    let mut cleaned = false;
    while Instant::now() < cleanup_deadline {
        let plugins_after: Vec<WirePluginInfo> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/ext/plugins",
            Some(&owner.token),
            None,
            StatusCode::OK,
        )
        .await?;
        if !plugins_after.iter().any(|p| p.plugin_id == "echo-sidecar")
            && services.tools.get("echo_ping").is_none()
            && services.tools.get("echo_write").is_none()
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned,
        "echo-sidecar and tools [echo_ping, echo_write] must be removed within 2s after SIGKILL"
    );

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
