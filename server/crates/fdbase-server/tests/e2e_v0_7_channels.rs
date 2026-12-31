//! Server-side Wire v2 channel routing and IM HITL approval card security E2E suite
//! (`e2e_v0_7_channels`).
//!
//! Per ADR-0002 (§6), third-party SaaS channel binaries (`channel-feishu`, `channel-wecom`,
//! `channel-email`) are retired from the official monorepo. This suite verifies the core L1/L3
//! channel protocol, Wire v2 Reverse-WS routing, and callback security invariants without
//! spawning external third-party SaaS binaries:
//! 1. Live in-process Wire v2 Reverse-WS channel routing (`channel.inbound` depth guard &
//!    anti-storm `-32010`, `channel.outbound` dispatch/ack, clean zero-zombie disconnect) paired
//!    with L1 channel binding + HITL approval + compact `<= 32B` IM card + signed card callback
//!    approval resolution closed loop.
//! 2. Red-team callback hardening on `/api/v1/channels/cards/callback`: oversized `> 32B`
//!    callback token (`400`), expired timestamp `-600s` (`401`), forged HMAC signature (`401`),
//!    and replayed nonce across cards under the same binding (`401`).

mod common;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_ext::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, ManifestV2, PermissionsSpec, RuntimeSpec,
    RuntimeTier, TransportType, WireChannelOutboundParams, WireFrame,
};
use fdbase_mod_channels::{MAX_CALLBACK_TOKEN_BYTES, sign_card_callback};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::auth::{CreateApiTokenRequest, CreatedApiTokenResponse};
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, ChannelCardStatus, ChannelProviderKind,
};
use fdbase_server::build_router;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Error as WsError;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use uuid::Uuid;

fn build_ws_request(
    url: &str,
    plugin_token: &str,
) -> Result<tokio_tungstenite::tungstenite::handshake::client::Request, Box<dyn std::error::Error>>
{
    let mut req = url.into_client_request()?;
    req.headers_mut().insert(
        "x-fdbase-plugin-token",
        HeaderValue::from_str(plugin_token)?,
    );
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

fn build_channel_router_manifest(slug: &str) -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "Channel Router Test Plugin".to_string());
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: format!("com.fdbase.{slug}"),
        slug: slug.to_string(),
        version: "1.0.0".to_string(),
        name,
        description: Some(HashMap::from([(
            "en".to_string(),
            "In-process Wire v2 channel routing verification plugin".to_string(),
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
            egress_domains: Vec::new(),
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
            "channel.inbound".to_string(),
            "channel.outbound".to_string(),
        ],
        tools: Vec::new(),
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
    }
}

// ============================================================================
// Test 1: Wire v2 channel routing + L1 HITL IM card approval closed loop
// ============================================================================

#[tokio::test]
async fn e2e_v0_7_wire_v2_channel_routing_and_hitl_card_approval_loop()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "t44-wire-chan").await?;
    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&owner.token),
        Some(&CreateApiTokenRequest {
            name: "T44 Wire Channel PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(7),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server_addr = listener.local_addr()?;
    let server_shutdown = state.shutdown.clone();
    let server_router = build_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_router)
            .with_graceful_shutdown(server_shutdown.cancelled_owned())
            .await;
    });

    let plugin_slug = "ext-channel-router";
    let ws_url = format!("ws://{server_addr}/api/v1/ext/wire/ws?plugin_id={plugin_slug}");
    let (mut ws_stream, upgrade_resp) =
        tokio_tungstenite::connect_async(build_ws_request(&ws_url, &rw_pat.token)?).await?;
    assert_eq!(upgrade_resp.status().as_u16(), 101);

    let manifest = build_channel_router_manifest(plugin_slug);
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!(1),
            "plugin.register",
            json!({
                "plugin_id": plugin_slug,
                "manifest": manifest
            }),
        ),
    )
    .await?;
    let reg_reply = recv_wire_frame(&mut ws_stream).await?;
    assert!(
        reg_reply.error.is_none(),
        "channel router registration failed: {:?}",
        reg_reply.error
    );

    // 1. channel.inbound depth=1 succeeds; depth=4 triggers anti-storm -32010
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::request(
            json!("in-ok"),
            "channel.inbound",
            json!({
                "channel": "webhook",
                "conversation_ref": "conv-hitl-001",
                "sender_id": "ext-user-1",
                "text": "Please approve Q4 purchase order",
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
                "channel": "webhook",
                "conversation_ref": "conv-hitl-001",
                "sender_id": "ext-user-1",
                "text": "looped storm event",
                "depth": 4
            }),
        ),
    )
    .await?;
    let inbound_storm = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(
        inbound_storm.error.as_ref().map(|e| e.code),
        Some(-32010),
        "channel.inbound depth=4 must fail with -32010, got {inbound_storm:?}"
    );

    // 2. channel.outbound dispatch & ack over live Wire v2
    let services = state.require_services()?;
    let wire_hub = Arc::clone(&services.wire);
    let out_task = tokio::spawn(async move {
        wire_hub
            .dispatch_channel_outbound(
                plugin_slug,
                WireChannelOutboundParams {
                    channel: "webhook".to_string(),
                    conversation_ref: "conv-hitl-001".to_string(),
                    text: "Preparing HITL approval card for Q4 purchase order".to_string(),
                    reply_to: None,
                    metadata: json!({ "po_no": "PO-2026-0042" }),
                },
            )
            .await
    });

    let out_frame = recv_wire_frame(&mut ws_stream).await?;
    assert_eq!(out_frame.method.as_deref(), Some("channel.outbound"));
    let out_id = out_frame.id.clone().ok_or("missing channel.outbound id")?;
    send_wire_frame(
        &mut ws_stream,
        &WireFrame::ok_result(
            Some(out_id),
            json!({ "ok": true, "message_id": "ext-msg-001" }),
        ),
    )
    .await?;

    let out_ack = out_task.await??;
    assert!(out_ack.ok);
    assert_eq!(out_ack.message_id.as_deref(), Some("ext-msg-001"));

    // 3. L1 channel binding + HITL approval + compact <=32B IM card + signed callback closed loop
    let l1_secret = "t44_channel_l1_card_secret";
    let binding: ChannelBindingSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&owner.token),
        Some(&CreateChannelBindingRequest {
            space_id: owner.space_id,
            provider_kind: ChannelProviderKind::Webhook,
            display_name: "T44 Core Channel HITL".to_string(),
            external_chat_id: "conv-hitl-001".to_string(),
            conversation_id: None,
            signing_secret: Some(l1_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(binding.has_signing_secret);

    let approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&owner.token),
        Some(&CreateApprovalRequest {
            space_id: owner.space_id,
            conversation_id: None,
            action_kind: "po.approve".to_string(),
            title: "Approve Q4 Purchase Order".to_string(),
            summary: "Release USD 12,000 vendor order".to_string(),
            payload_json: Some(json!({ "po_no": "PO-2026-0042" })),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let imcard: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&owner.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval.id,
            title: "Approve Q4 Purchase Order".to_string(),
            summary: "Click Approve to release PO-2026-0042".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(
        imcard.callback_token.len() <= MAX_CALLBACK_TOKEN_BYTES,
        "callback_token must be <= {MAX_CALLBACK_TOKEN_BYTES} bytes"
    );

    let now_ts = Utc::now().timestamp();
    let l1_nonce = format!("l1-nonce-{}", Uuid::new_v4().simple());
    let l1_sig = sign_card_callback(
        l1_secret.as_bytes(),
        &imcard.callback_token,
        ApprovalDecision::Approve,
        now_ts,
        &l1_nonce,
        "webhook:approver-1",
    )?;
    let l1_resolved: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: imcard.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: l1_nonce,
            signature: l1_sig,
            actor_external_id: "webhook:approver-1".to_string(),
            note: Some("Approved via channel callback".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(l1_resolved.verified);
    assert_eq!(l1_resolved.card.status, ChannelCardStatus::Approved);

    let approval_after: ApprovalSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approval_after.status, ApprovalStatus::Approved);

    // 4. Clean WebSocket disconnect & zero-zombie verification
    let _ = ws_stream.close(None).await;
    drop(ws_stream);

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut cleaned = false;
    while Instant::now() < deadline {
        let plugins = services.wire.list_plugins().await;
        if !plugins.iter().any(|p| p.plugin_id == plugin_slug) {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        cleaned,
        "channel router plugin must be unregistered after WS close"
    );

    state.shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

// ============================================================================
// Test 2: Red-team callback hardening (oversized / expired / forged / replay)
// ============================================================================

#[tokio::test]
async fn e2e_v0_7_channel_callback_redteam_blocks_forged_expired_replay_and_oversized_token()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "t44-redteam").await?;
    let signing_secret = "t44_redteam_hmac_secret_2026";

    let binding: ChannelBindingSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&owner.token),
        Some(&CreateChannelBindingRequest {
            space_id: owner.space_id,
            provider_kind: ChannelProviderKind::Webhook,
            display_name: "T44 Redteam Channel".to_string(),
            external_chat_id: "conv-redteam-001".to_string(),
            conversation_id: None,
            signing_secret: Some(signing_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval_1: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&owner.token),
        Some(&CreateApprovalRequest {
            space_id: owner.space_id,
            conversation_id: None,
            action_kind: "deploy.prod".to_string(),
            title: "Deploy Production #1".to_string(),
            summary: "First approval for red-team verification".to_string(),
            payload_json: None,
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let approval_2: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&owner.token),
        Some(&CreateApprovalRequest {
            space_id: owner.space_id,
            conversation_id: None,
            action_kind: "deploy.staging".to_string(),
            title: "Deploy Staging #2".to_string(),
            summary: "Second approval for replay nonce verification".to_string(),
            payload_json: None,
            risk_level: Some(ApprovalRiskLevel::Medium),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let card_1: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&owner.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval_1.id,
            title: "Deploy Production #1".to_string(),
            summary: "Approve prod deploy".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let card_2: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&owner.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: approval_2.id,
            title: "Deploy Staging #2".to_string(),
            summary: "Approve staging deploy".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let now_ts = Utc::now().timestamp();
    let expired_ts = now_ts - 600;
    let oversized_token = "x".repeat(MAX_CALLBACK_TOKEN_BYTES + 8);

    // 1. Oversized >32B callback_token -> 400 Bad Request
    let (status, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: oversized_token,
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: "rt-oversized".to_string(),
            signature: "0".repeat(64),
            actor_external_id: "webhook:attacker".to_string(),
            note: None,
        }),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "oversized callback_token must return 400, got {status}: {}",
        String::from_utf8_lossy(&body)
    );

    // 2. Expired timestamp (-600s) even with valid HMAC signature -> 401 Unauthorized
    let expired_sig = sign_card_callback(
        signing_secret.as_bytes(),
        &card_1.callback_token,
        ApprovalDecision::Approve,
        expired_ts,
        "rt-expired",
        "webhook:approver",
    )?;
    let (status, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card_1.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: expired_ts,
            nonce: "rt-expired".to_string(),
            signature: expired_sig,
            actor_external_id: "webhook:approver".to_string(),
            note: None,
        }),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "expired callback timestamp must return 401, got {status}: {}",
        String::from_utf8_lossy(&body)
    );

    // 3. Forged HMAC signature -> 401 Unauthorized
    let (status, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card_1.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: "rt-forged".to_string(),
            signature: "0".repeat(64),
            actor_external_id: "webhook:attacker".to_string(),
            note: None,
        }),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "forged callback signature must return 401, got {status}: {}",
        String::from_utf8_lossy(&body)
    );

    // 4. Valid signed callback succeeds, then replayed nonce on card_2 is blocked (401)
    let shared_nonce = format!("rt-replay-{}", Uuid::new_v4().simple());
    let valid_sig = sign_card_callback(
        signing_secret.as_bytes(),
        &card_1.callback_token,
        ApprovalDecision::Approve,
        now_ts,
        &shared_nonce,
        "webhook:approver",
    )?;
    let resolved: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card_1.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: now_ts,
            nonce: shared_nonce.clone(),
            signature: valid_sig,
            actor_external_id: "webhook:approver".to_string(),
            note: Some("Approved legitimately".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(resolved.verified);
    assert_eq!(resolved.card.status, ChannelCardStatus::Approved);

    let replay_sig = sign_card_callback(
        signing_secret.as_bytes(),
        &card_2.callback_token,
        ApprovalDecision::Reject,
        now_ts,
        &shared_nonce,
        "webhook:approver",
    )?;
    let (status, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&owner.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card_2.callback_token.clone(),
            decision: ApprovalDecision::Reject,
            timestamp: now_ts,
            nonce: shared_nonce,
            signature: replay_sig,
            actor_external_id: "webhook:approver".to_string(),
            note: None,
        }),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "replayed nonce must return 401, got {status}: {}",
        String::from_utf8_lossy(&body)
    );

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
