//! Real end-to-end loopback TCP integration tests for ADR-0009 Wave 2:
//! a) Direct `GET /api/v1/connect/channel` `Noise_IK` handshake + encrypted RPC, events, scopes & priority;
//! b) Full Relay E2E: device -> `fdbase-relay` (WS Binary) -> outbound `RelayHostClient` -> decrypted RPC;
//! c) `FullRevoke` immediate local session cut-off (<= 3s) & reconnect rejection + expired lease check;
//! d) Offline `mbox.put` while host disconnected -> host reconnects -> decrypt, verify, dedup & `mbox.ack`;
//! e) `AskFallbackPolicy` timeout -> deterministic `ExpiredDeny` + TOCTOU mismatch rejection + cross-device cancel.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use fdbase_connect_proto::{
    BinaryFrameType, DhKeypair, DhPublicKey, HandshakeState, MAX_FRAME_PAYLOAD_BYTES, NoisePattern,
    PROTOCOL_VERSION, PrioritySendScheduler, RelayControl, RequestSigInput, RouteMode,
    SendPriority, SigningKeypair, decode_binary_frame, encode_binary_frame, seal_mbox,
    sign_request,
};
use fdbase_platform::PlatformConfig;
use fdbase_proto::dto::connect::DeviceScope;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{ApprovalId, OrgId, SpaceId};
use fdbase_relay::{RelayConfig, RelayState, build_router as build_relay_router};
use fdbase_server::connect_channel::{
    ConnectChannelHub, DeviceAuthRecord, bind_local_e2ee_loopback,
};
use fdbase_server::connect_relay_client::{
    RelayClientConfig, RelayHostClient, detect_wall_clock_jump,
};
use fdbase_server::remote_approval::{
    ApprovalResolution, AskFallbackPolicy, AskTimeoutOutcome, RemoteApprovalRequest,
    SealedApprovalPush, SealedPushSink, compute_state_digest,
};
use fdbase_server::{AppState, build_router as build_server_router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

async fn spawn_relay(config: RelayConfig) -> TestResult<(SocketAddr, Arc<RelayState>)> {
    let state = Arc::new(RelayState::new(config));
    let app = build_relay_router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let shutdown = state.shutdown.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    });
    Ok((addr, state))
}

async fn spawn_fdbased(
    offline_only: bool,
) -> TestResult<(SocketAddr, AppState, std::path::PathBuf)> {
    let dir = std::env::temp_dir().join(format!("fdbase-e2ee-e2e-{}", Uuid::new_v4().simple()));
    let mut cfg = PlatformConfig::from_lookup(|_| None)?;
    cfg.data_dir = dir.clone();
    cfg.offline_only = offline_only;
    let state = AppState::stateless(cfg);
    let app = build_server_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let shutdown = state.shutdown.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    });
    Ok((addr, state, dir))
}

fn signed_ws_req(
    addr: SocketAddr,
    path_and_query: &str,
    signer: &SigningKeypair,
    nonce: &str,
    client_ver: Option<&str>,
) -> TestResult<tokio_tungstenite::tungstenite::http::Request<()>> {
    let authority = addr.to_string();
    let url = format!("ws://{authority}{path_and_query}");
    let mut req = url.into_client_request()?;
    let sig = sign_request(
        signer,
        &RequestSigInput {
            method: "GET",
            authority: &authority,
            path_and_query,
            timestamp: ConnectChannelHub::now_unix(),
            nonce,
            body: b"",
        },
    )?;
    req.headers_mut().insert(
        HeaderName::from_static("fdbase-sig"),
        HeaderValue::from_str(&sig)?,
    );
    if let Some(v) = client_ver {
        req.headers_mut().insert(
            HeaderName::from_static("x-fdbase-client-version"),
            HeaderValue::from_str(v)?,
        );
    }
    Ok(req)
}

async fn recv_ws<S>(ws: &mut S) -> TestResult<Message>
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let msg = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await?
        .ok_or("ws stream closed")??;
    Ok(msg)
}

async fn wait_for_relay_host_ready(relay_addr: SocketAddr) -> TestResult {
    for _ in 0..50 {
        let mut stream = tokio::net::TcpStream::connect(relay_addr).await?;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        stream
            .write_all(
                format!(
                    "GET /v1/health HTTP/1.1\r\nHost: {relay_addr}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await?;
        let mut buf = String::new();
        stream.read_to_string(&mut buf).await?;
        if buf.contains("\"active_hosts\":1") {
            tokio::time::sleep(Duration::from_millis(25)).await;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Err("timed out waiting for host registration on relay".into())
}

fn register_mobile_device(
    hub: &ConnectChannelHub,
    sign_kp: &SigningKeypair,
    lease_until: Option<chrono::DateTime<Utc>>,
) -> Uuid {
    let device_id = Uuid::new_v4();
    hub.register_device(DeviceAuthRecord {
        device_id,
        device_sign_pub: sign_kp.public_key(),
        scopes: vec![DeviceScope::Read, DeviceScope::Chat, DeviceScope::Approve],
        lease_until,
        revoked_at: None,
    });
    device_id
}

#[derive(Debug, Default)]
struct RecordingPushSink(Mutex<Vec<SealedApprovalPush>>);

impl SealedPushSink for RecordingPushSink {
    fn dispatch_sealed_push(&self, push: SealedApprovalPush) {
        self.0.locked().push(push);
    }
}

/// (a) Direct `GET /api/v1/connect/channel` Noise_IK handshake + encrypted RPC + events + scopes + priority.
#[tokio::test]
async fn direct_channel_noise_ik_rpc_events_scopes_and_local_socket() -> TestResult {
    let (srv_addr, state, dir) = spawn_fdbased(false).await?;
    let host_dh_pub = state.connect_hub.identity.dh_keypair()?.public_key();
    let dev_sign = SigningKeypair::generate();
    let dev_dh = DhKeypair::generate();
    let dev_id = register_mobile_device(&state.connect_hub, &dev_sign, None);

    // Local-only E2EE loopback socket helper binds strictly on 127.0.0.1
    let (local_addr, _local_listener) = bind_local_e2ee_loopback().await?;
    assert!(local_addr.ip().is_loopback());

    // Version floor rejection on HTTP upgrade
    let old_req = signed_ws_req(
        srv_addr,
        "/api/v1/connect/channel",
        &dev_sign,
        "nonce_old_ver_01",
        Some("0.1.0"),
    )?;
    assert!(connect_async(old_req).await.is_err());

    // Connect direct Noise_IK E2EE channel
    let req = signed_ws_req(
        srv_addr,
        "/api/v1/connect/channel?route_mode=direct_lan",
        &dev_sign,
        "nonce_direct_001",
        Some("1.0.0"),
    )?;
    let (mut ws, _) = connect_async(req).await?;

    let mut hs = HandshakeState::new(
        NoisePattern::Ik,
        true,
        RouteMode::DirectLan,
        dev_dh,
        Some(host_dh_pub),
    )?;
    let client_hello =
        json!({"protocol_version": PROTOCOL_VERSION, "client_version": "1.0.0"}).to_string();
    let msg1 = hs.write_message(client_hello.as_bytes())?;
    ws.send(Message::Binary(
        encode_binary_frame(BinaryFrameType::Handshake, 0, &msg1)?.into(),
    ))
    .await?;

    let Message::Binary(msg2_wire) = recv_ws(&mut ws).await? else {
        return Err("expected Binary handshake msg2".into());
    };
    let msg2_frame = decode_binary_frame(&msg2_wire)?;
    assert_eq!(msg2_frame.frame_type, BinaryFrameType::Handshake);
    let host_hello_bytes = hs.read_message(&msg2_frame.payload)?;
    let host_hello: Value = serde_json::from_slice(&host_hello_bytes)?;
    assert_eq!(host_hello["host_id"], state.connect_hub.identity.host_id);
    assert_eq!(host_hello["protocol_version"], PROTOCOL_VERSION);
    let mut transport = hs.into_transport()?;

    // 1. Encrypted RPC round-trip (`ping`)
    let ping_ct = transport.encrypt(b"", br#"{"id":1,"m":"ping","b":{}}"#)?;
    ws.send(Message::Binary(
        encode_binary_frame(BinaryFrameType::Data, 0, &ping_ct)?.into(),
    ))
    .await?;
    let Message::Binary(resp_wire) = recv_ws(&mut ws).await? else {
        return Err("expected Binary ping response".into());
    };
    let resp_pt = transport.decrypt(b"", &decode_binary_frame(&resp_wire)?.payload)?;
    let resp_json: Value = serde_json::from_slice(&resp_pt)?;
    assert_eq!(resp_json["id"], 1);
    assert_eq!(resp_json["ok"], true);
    assert_eq!(resp_json["b"]["pong"], true);

    // 2. Scope enforcement: mobile device lacks `admin.pairing`
    let forbid_ct = transport.encrypt(b"", br#"{"id":2,"m":"connect.pair","b":{}}"#)?;
    ws.send(Message::Binary(
        encode_binary_frame(BinaryFrameType::Data, 0, &forbid_ct)?.into(),
    ))
    .await?;
    let Message::Binary(f_wire) = recv_ws(&mut ws).await? else {
        return Err("expected Binary forbidden response".into());
    };
    let f_json: Value =
        serde_json::from_slice(&transport.decrypt(b"", &decode_binary_frame(&f_wire)?.payload)?)?;
    assert_eq!(f_json["ok"], false);
    assert_eq!(f_json["err"]["code"], "forbidden_scope");

    // 3. Encrypted event stream subscription (`{id, sub, ev}` with `boot_id` + `rev`)
    let sub_ct = transport.encrypt(b"", br#"{"id":3,"m":"events.subscribe","b":{"since":0}}"#)?;
    ws.send(Message::Binary(
        encode_binary_frame(BinaryFrameType::Data, 0, &sub_ct)?.into(),
    ))
    .await?;
    let Message::Binary(ack_wire) = recv_ws(&mut ws).await? else {
        return Err("expected sub ack".into());
    };
    let ack: Value =
        serde_json::from_slice(&transport.decrypt(b"", &decode_binary_frame(&ack_wire)?.payload)?)?;
    assert_eq!(ack["ok"], true);
    assert_eq!(ack["sub"], "sub_3");

    state
        .connect_hub
        .events
        .publish(SystemEvent::UpdateAvailable {
            version: "2.0.0".to_string(),
        });
    let Message::Binary(ev_wire) = recv_ws(&mut ws).await? else {
        return Err("expected encrypted event push".into());
    };
    let ev: Value =
        serde_json::from_slice(&transport.decrypt(b"", &decode_binary_frame(&ev_wire)?.payload)?)?;
    assert_eq!(ev["sub"], "sub_3");
    assert_eq!(
        ev["boot_id"],
        state.connect_hub.events.boot_id().to_string()
    );
    assert!(ev["rev"].as_u64().unwrap_or(0) >= 1);
    assert_eq!(ev["ev"]["type"], "update_available");

    // 4. PrioritySendScheduler deterministic preemption (High beats Low <= 256 KiB chunk)
    let mut sched = PrioritySendScheduler::<&str>::new(8, MAX_FRAME_PAYLOAD_BYTES * 2);
    sched.enqueue(SendPriority::Low, "chunk_1", MAX_FRAME_PAYLOAD_BYTES)?;
    sched.enqueue(SendPriority::High, "approval_decision", 64)?;
    assert_eq!(
        sched.dequeue(),
        Some((SendPriority::High, "approval_decision"))
    );
    assert_eq!(sched.dequeue(), Some((SendPriority::Low, "chunk_1")));
    assert!(
        sched
            .enqueue(SendPriority::Low, "too_big", MAX_FRAME_PAYLOAD_BYTES + 1)
            .is_err()
    );

    // 5. Encrypted approval.decide over E2EE channel triggers cross-device cancel on live stream
    let e2ee_aid = ApprovalId::new();
    let e2ee_digest = compute_state_digest(b"live:e2ee:v1");
    let guard_live = Arc::clone(&state.connect_hub.approvals);
    let d_req = e2ee_digest.clone();
    let d_chk = e2ee_digest.clone();
    let approval_task = tokio::spawn(async move {
        guard_live
            .request_and_await(
                RemoteApprovalRequest {
                    approval_id: e2ee_aid,
                    org_id: OrgId::new(),
                    space_id: SpaceId::new(),
                    title: "E2EE remote approval".to_string(),
                    state_digest: d_req,
                },
                &AskFallbackPolicy {
                    ttl: Duration::from_secs(5),
                    ..AskFallbackPolicy::default()
                },
                move || d_chk,
                &CancellationToken::new(),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    let dec_body = json!({
        "id": 4,
        "m": "approval.decide",
        "b": {"approval_id": e2ee_aid.to_string(), "decision": "approve", "state_digest": e2ee_digest}
    })
    .to_string();
    let dec_ct = transport.encrypt(b"", dec_body.as_bytes())?;
    ws.send(Message::Binary(
        encode_binary_frame(BinaryFrameType::Data, 0, &dec_ct)?.into(),
    ))
    .await?;
    let mut saw_dec_ack = false;
    let mut saw_e2ee_cancel = false;
    for _ in 0..4 {
        let Message::Binary(w) = recv_ws(&mut ws).await? else {
            break;
        };
        let msg: Value =
            serde_json::from_slice(&transport.decrypt(b"", &decode_binary_frame(&w)?.payload)?)?;
        if msg["id"] == 4 && msg["ok"] == true {
            saw_dec_ack = true;
        }
        if msg["sub"] == "sub_3" && msg["ev"]["type"] == "removed" {
            saw_e2ee_cancel = true;
        }
        if saw_dec_ack && saw_e2ee_cancel {
            break;
        }
    }
    assert!(saw_dec_ack && saw_e2ee_cancel);
    assert!(approval_task.await?.is_approved());

    // 6. Direct channel FullRevoke immediately cuts off active direct WS session (<= 3s)
    let t0 = Instant::now();
    assert!(state.connect_hub.revoke_device(dev_id) >= 1);
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(m)) = ws.next().await {
            if matches!(m, Message::Close(_)) {
                return true;
            }
        }
        true
    })
    .await?;
    assert!(closed && t0.elapsed() < Duration::from_secs(3));

    state.shutdown.cancel();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

/// (b) & (c) Full Relay E2E + `FullRevoke` immediate local cut-off + expired-lease + Pulse/Offline guards.
#[tokio::test]
async fn relay_e2e_noise_ik_full_revoke_expired_lease_and_drain() -> TestResult {
    let relay_cfg = RelayConfig {
        relay_id: "relay-e2e-test".to_string(),
        relay_token: Some("tok-e2e-secret".to_string()),
        ..RelayConfig::default()
    };
    let (relay_addr, relay_state) = spawn_relay(relay_cfg).await?;
    let (srv_addr, host_state, dir) = spawn_fdbased(false).await?;

    // Verify FDBASE_OFFLINE_ONLY=1 refuses outbound relay sockets immediately
    let mut off_cfg = PlatformConfig::from_lookup(|_| None)?;
    off_cfg.data_dir = dir.join("offline");
    off_cfg.offline_only = true;
    let off_state = AppState::stateless(off_cfg);
    let off_client = RelayHostClient::new(
        Arc::clone(&off_state.connect_hub),
        RelayClientConfig::new(format!("ws://{relay_addr}"), Some("tok-e2e-secret".into())),
    );
    off_client.run(CancellationToken::new()).await?;

    // Verify 5s wall-clock jump Pulse wake detection
    assert!(!detect_wall_clock_jump(
        Duration::from_secs(2),
        3,
        Duration::from_secs(5),
    ));
    assert!(detect_wall_clock_jump(
        Duration::from_secs(1),
        8,
        Duration::from_secs(5),
    ));

    // Register active device + an expired-lease device
    let dev_sign = SigningKeypair::generate();
    let dev_dh = DhKeypair::generate();
    let dev_id = register_mobile_device(&host_state.connect_hub, &dev_sign, None);

    let expired_sign = SigningKeypair::generate();
    let _expired_id = register_mobile_device(
        &host_state.connect_hub,
        &expired_sign,
        Some(Utc::now() - chrono::Duration::seconds(60)),
    );
    let expired_req = signed_ws_req(
        srv_addr,
        "/api/v1/connect/channel",
        &expired_sign,
        "nonce_expired_01",
        Some("1.0.0"),
    )?;
    let expired_err = connect_async(expired_req)
        .await
        .err()
        .ok_or("expired lease must be rejected")?;
    assert!(expired_err.to_string().contains("403"));

    // Start live outbound RelayHostClient bridge to real fdbase-relay
    let bridge_cancel = CancellationToken::new();
    let mut client_cfg =
        RelayClientConfig::new(format!("ws://{relay_addr}"), Some("tok-e2e-secret".into()));
    client_cfg.reconnect_base_delay = Duration::from_millis(50);
    let host_client = RelayHostClient::new(Arc::clone(&host_state.connect_hub), client_cfg);
    let bridge_task = tokio::spawn(host_client.run(bridge_cancel.clone()));
    wait_for_relay_host_ready(relay_addr).await?;

    // Device connects to fdbase-relay -> receives presence + open -> Noise_IK -> encrypted RPC
    let host_id = host_state.connect_hub.identity.host_id.clone();
    let host_dh_pub: DhPublicKey = host_state.connect_hub.identity.dh_keypair()?.public_key();
    let dev_req = signed_ws_req(
        relay_addr,
        &format!("/v1/relay/device/{host_id}"),
        &dev_sign,
        "dev_relay_nonce_01",
        Some("1.0.0"),
    )?;
    let (mut dev_ws, _) = connect_async(dev_req).await?;

    let Message::Text(pres_txt) = recv_ws(&mut dev_ws).await? else {
        return Err("expected presence".into());
    };
    assert!(matches!(
        serde_json::from_str::<RelayControl>(&pres_txt)?,
        RelayControl::Presence { online: true, .. }
    ));

    let Message::Text(open_txt) = recv_ws(&mut dev_ws).await? else {
        return Err("expected open".into());
    };
    let RelayControl::Open { link_id, .. } = serde_json::from_str::<RelayControl>(&open_txt)?
    else {
        return Err("expected RelayControl::Open".into());
    };

    let mut hs = HandshakeState::new(
        NoisePattern::Ik,
        true,
        RouteMode::Relay,
        dev_dh,
        Some(host_dh_pub),
    )?;
    let msg1 = hs.write_message(br#"{"protocol_version":1,"client_version":"1.0.0"}"#)?;
    dev_ws
        .send(Message::Binary(
            encode_binary_frame(BinaryFrameType::Handshake, link_id, &msg1)?.into(),
        ))
        .await?;

    let Message::Binary(msg2_wire) = recv_ws(&mut dev_ws).await? else {
        return Err("expected Binary handshake msg2 over relay".into());
    };
    let msg2_frame = decode_binary_frame(&msg2_wire)?;
    assert_eq!(msg2_frame.link_id, link_id);
    let host_hello: Value = serde_json::from_slice(&hs.read_message(&msg2_frame.payload)?)?;
    assert_eq!(host_hello["host_id"], host_id);
    let mut transport = hs.into_transport()?;

    // Encrypted RPC round-trip through real fdbase-relay
    let rpc_ct = transport.encrypt(b"", br#"{"id":42,"m":"system.version","b":{}}"#)?;
    dev_ws
        .send(Message::Binary(
            encode_binary_frame(BinaryFrameType::Data, link_id, &rpc_ct)?.into(),
        ))
        .await?;
    let Message::Binary(rpc_resp_wire) = recv_ws(&mut dev_ws).await? else {
        return Err("expected Binary RPC response over relay".into());
    };
    let rpc_resp_frame = decode_binary_frame(&rpc_resp_wire)?;
    assert_eq!(rpc_resp_frame.link_id, link_id);
    let rpc_resp: Value =
        serde_json::from_slice(&transport.decrypt(b"", &rpc_resp_frame.payload)?)?;
    assert_eq!(rpc_resp["id"], 42);
    assert_eq!(rpc_resp["ok"], true);
    assert_eq!(rpc_resp["b"]["host_id"], host_id);

    // (c) FullRevoke immediately kills active device E2EE session (<= 3s) & blocks reconnect
    let revoke_started = Instant::now();
    let cancelled = host_state.connect_hub.revoke_device(dev_id);
    assert!(
        cancelled >= 1,
        "expected active relay session to be cancelled"
    );

    // Device must observe close / EOF within <= 3s
    let closed_in_time = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = dev_ws.next().await {
            if matches!(msg, Message::Close(_)) {
                return true;
            }
            if let Message::Text(t) = msg
                && matches!(
                    serde_json::from_str::<RelayControl>(&t),
                    Ok(RelayControl::Close { .. })
                )
            {
                return true;
            }
        }
        true
    })
    .await?;
    assert!(closed_in_time);
    assert!(revoke_started.elapsed() < Duration::from_secs(3));

    // Reconnect attempts on BOTH direct channel and relay are immediately rejected with 403
    tokio::time::sleep(Duration::from_millis(50)).await;
    let direct_retry = signed_ws_req(
        srv_addr,
        "/api/v1/connect/channel",
        &dev_sign,
        "nonce_revoked_direct",
        Some("1.0.0"),
    )?;
    let direct_err = connect_async(direct_retry)
        .await
        .err()
        .ok_or("revoked device must fail direct reconnect")?;
    assert!(direct_err.to_string().contains("403"));

    let relay_retry = signed_ws_req(
        relay_addr,
        &format!("/v1/relay/device/{host_id}"),
        &dev_sign,
        "nonce_revoked_relay",
        Some("1.0.0"),
    )?;
    let relay_err = connect_async(relay_retry)
        .await
        .err()
        .ok_or("revoked device must fail relay reconnect")?;
    assert!(relay_err.to_string().contains("403"));

    // Trigger relay drain pointing to a second live relay -> host gracefully migrates!
    let (relay2_addr, relay2_state) = spawn_relay(RelayConfig {
        relay_id: "relay-e2e-2".to_string(),
        relay_token: Some("tok-e2e-secret".to_string()),
        ..RelayConfig::default()
    })
    .await?;
    relay_state.trigger_drain("rolling_deploy", 50, Some(format!("ws://{relay2_addr}")));
    wait_for_relay_host_ready(relay2_addr).await?;

    bridge_cancel.cancel();
    let _ = bridge_task.await;
    host_state.shutdown.cancel();
    relay_state.shutdown.cancel();
    relay2_state.shutdown.cancel();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

/// (d) Offline `mbox.put` while host disconnected -> host reconnects -> decrypt, verify, dedup & `mbox.ack`.
#[tokio::test]
async fn offline_mbox_put_reconnect_decrypt_verify_dedup_and_ack() -> TestResult {
    let (relay_addr, relay_state) = spawn_relay(RelayConfig::default()).await?;
    let (_srv_addr, host_state, dir) = spawn_fdbased(false).await?;
    let host_id = host_state.connect_hub.identity.host_id.clone();
    let host_dh_pub = host_state.connect_hub.identity.dh_keypair()?.public_key();

    let dev_sign = SigningKeypair::generate();
    let dev_id = register_mobile_device(&host_state.connect_hub, &dev_sign, None);

    // 1. Host connects once to publish initial ACL, then disconnects (simulating laptop sleep)
    let first_cancel = CancellationToken::new();
    let first_client = RelayHostClient::new(
        Arc::clone(&host_state.connect_hub),
        RelayClientConfig::new(format!("ws://{relay_addr}"), None),
    );
    let first_task = tokio::spawn(first_client.run(first_cancel.clone()));
    wait_for_relay_host_ready(relay_addr).await?;
    first_cancel.cancel();
    let _ = first_task.await;
    tokio::time::sleep(Duration::from_millis(40)).await;

    // 2. While host is offline, device connects to relay and sends sealed `mbox.put`
    let dev_req = signed_ws_req(
        relay_addr,
        &format!("/v1/relay/device/{host_id}"),
        &dev_sign,
        "dev_mbox_nonce_01",
        Some("1.0.0"),
    )?;
    let (mut dev_ws, _) = connect_async(dev_req).await?;
    let Message::Text(pres) = recv_ws(&mut dev_ws).await? else {
        return Err("expected presence offline".into());
    };
    assert!(matches!(
        serde_json::from_str::<RelayControl>(&pres)?,
        RelayControl::Presence { online: false, .. }
    ));

    let now = ConnectChannelHub::now_unix();
    let payload = br#"{"kind":"approval","req_id":"apr-offline-1","decision":"approve"}"#;
    let envelope = seal_mbox(
        (&host_id, &dev_id.to_string(), "mbox_cn_001", now, 3600),
        &host_dh_pub,
        &dev_sign,
        None,
        payload,
    )?;
    dev_ws
        .send(Message::Text(
            serde_json::to_string(&RelayControl::MboxPut {
                envelope: envelope.clone(),
            })?
            .into(),
        ))
        .await?;
    let Message::Text(ack_txt) = recv_ws(&mut dev_ws).await? else {
        return Err("expected mbox.put_ack".into());
    };
    assert!(matches!(
        serde_json::from_str::<RelayControl>(&ack_txt)?,
        RelayControl::MboxPutAck {
            accepted: true,
            duplicate: false,
            ..
        }
    ));
    let _ = dev_ws.close(None).await;

    // 3. Host reconnects -> pulls mbox, verifies device & signature, decrypts, dedups, sends mbox.ack
    let second_cancel = CancellationToken::new();
    let second_client = RelayHostClient::new(
        Arc::clone(&host_state.connect_hub),
        RelayClientConfig::new(format!("ws://{relay_addr}"), None),
    );
    let second_task = tokio::spawn(second_client.run(second_cancel.clone()));
    wait_for_relay_host_ready(relay_addr).await?;

    let mut delivered = Vec::new();
    for _ in 0..40 {
        delivered = host_state.connect_hub.mbox_items();
        if !delivered.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].client_nonce, "mbox_cn_001");
    assert_eq!(delivered[0].payload, payload);

    // Re-ingesting the same client_nonce is deduplicated (48h window) -> still only 1 item
    let dup_outcome = host_state.connect_hub.ingest_mbox_envelope(&envelope).await;
    assert_eq!(
        dup_outcome,
        fdbase_server::connect_channel::MboxIngestOutcome::Duplicate
    );
    assert_eq!(host_state.connect_hub.mbox_items().len(), 1);

    // Revoked device's mbox envelope is rejected even with valid crypto signature
    host_state.connect_hub.revoke_device(dev_id);
    let revoked_env = seal_mbox(
        (&host_id, &dev_id.to_string(), "mbox_cn_002", now, 3600),
        &host_dh_pub,
        &dev_sign,
        None,
        b"should_not_deliver",
    )?;
    let rev_outcome = host_state
        .connect_hub
        .ingest_mbox_envelope(&revoked_env)
        .await;
    assert_eq!(
        rev_outcome,
        fdbase_server::connect_channel::MboxIngestOutcome::RejectedRevoked
    );
    assert_eq!(host_state.connect_hub.mbox_items().len(), 1);

    second_cancel.cancel();
    let _ = second_task.await;
    host_state.shutdown.cancel();
    relay_state.shutdown.cancel();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

/// (e) `AskFallbackPolicy` timeout -> deterministic `ExpiredDeny` + TOCTOU mismatch rejection + cross-device cancel.
#[tokio::test]
async fn remote_approval_ask_fallback_timeout_toctou_and_cross_device_cancel() -> TestResult {
    let (_srv_addr, state, dir) = spawn_fdbased(true).await?;
    let guard = Arc::clone(&state.connect_hub.approvals);
    let sink = Arc::new(RecordingPushSink::default());
    guard.set_push_sink(Arc::clone(&sink) as Arc<dyn SealedPushSink>);
    let mut ev_rx = state.connect_hub.events.subscribe();

    let org_id = OrgId::new();
    let space_id = SpaceId::new();
    let policy = AskFallbackPolicy {
        ttl: Duration::from_millis(80),
        timeout_outcome: AskTimeoutOutcome::ExpiredDeny,
        require_toctou_recheck: true,
    };

    // 1. Timeout -> deterministic ExpiredDeny (never auto-approve or hang) + sealed push + cancel event
    let id_timeout = ApprovalId::new();
    let digest_a = compute_state_digest(b"file:v1");
    let res_timeout = guard
        .request_and_await(
            RemoteApprovalRequest {
                approval_id: id_timeout,
                org_id,
                space_id,
                title: "Run migration".to_string(),
                state_digest: digest_a.clone(),
            },
            &policy,
            || digest_a.clone(),
            &CancellationToken::new(),
        )
        .await;
    assert!(matches!(
        res_timeout,
        ApprovalResolution::ExpiredDeny { .. }
    ));
    assert!(!res_timeout.is_approved());
    assert_eq!(guard.pending_count(), 0);
    assert_eq!(sink.0.locked().len(), 1);

    // Verify cross-device cancel event (`Removed` pending_approval_card) was broadcast
    let mut saw_cancel = false;
    while let Ok(seq_ev) = ev_rx.try_recv() {
        if let SystemEvent::Removed {
            resource_kind,
            resource_id,
            ..
        } = seq_ev.event
            && resource_kind == "pending_approval_card"
            && resource_id == id_timeout.to_string()
        {
            saw_cancel = true;
        }
    }
    assert!(
        saw_cancel,
        "expected cross-device pending_approval_card cancel event"
    );

    // 2. Delayed mobile approval where target state mutated -> TOCTOU mismatch rejection!
    let id_toctou = ApprovalId::new();
    let initial_digest = compute_state_digest(b"config:v1");
    let mutated_digest = compute_state_digest(b"config:v2_mutated");
    let long_policy = AskFallbackPolicy {
        ttl: Duration::from_secs(5),
        timeout_outcome: AskTimeoutOutcome::ExpiredDeny,
        require_toctou_recheck: true,
    };
    let guard_bg = Arc::clone(&guard);
    let init_clone = initial_digest.clone();
    let mut_clone = mutated_digest.clone();
    let waiter = tokio::spawn(async move {
        guard_bg
            .request_and_await(
                RemoteApprovalRequest {
                    approval_id: id_toctou,
                    org_id,
                    space_id,
                    title: "Patch config".to_string(),
                    state_digest: init_clone,
                },
                &long_policy,
                move || mut_clone,
                &CancellationToken::new(),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    guard.submit_decision(
        id_toctou,
        "dev-ios-1",
        true,
        Some("looks good".to_string()),
        Some(initial_digest.clone()),
    )?;
    let toctou_res = waiter.await?;
    assert!(matches!(
        toctou_res,
        ApprovalResolution::ToctouMismatchRejected {
            ref expected_digest,
            ref actual_digest,
            ..
        } if expected_digest == &initial_digest && actual_digest == &mutated_digest
    ));
    assert!(!toctou_res.is_approved());

    // 3. Matching TOCTOU digest -> Approved + second device decision gets Conflict (CAS)
    let id_ok = ApprovalId::new();
    let ok_digest = compute_state_digest(b"record:v5");
    let guard_ok = Arc::clone(&guard);
    let d1 = ok_digest.clone();
    let d2 = ok_digest.clone();
    let ok_waiter = tokio::spawn(async move {
        guard_ok
            .request_and_await(
                RemoteApprovalRequest {
                    approval_id: id_ok,
                    org_id,
                    space_id,
                    title: "Send report".to_string(),
                    state_digest: d1,
                },
                &AskFallbackPolicy {
                    ttl: Duration::from_secs(5),
                    ..AskFallbackPolicy::default()
                },
                move || d2,
                &CancellationToken::new(),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    guard.submit_decision(id_ok, "dev-ios-1", true, None, Some(ok_digest.clone()))?;
    assert!(
        guard
            .submit_decision(id_ok, "dev-web-2", false, None, None)
            .is_err()
    );
    let ok_res = ok_waiter.await?;
    assert!(ok_res.is_approved());

    let _ = AttentionDot::None;
    state.shutdown.cancel();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
