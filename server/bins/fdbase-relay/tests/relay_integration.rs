// reason: integration test helpers use expect() for clear assertion failure messages
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::{net::SocketAddr, sync::Arc, time::Duration};

use fdbase_connect_proto::{
    BinaryFrameType, CloseReason, DhKeypair, FDBASE_RELAY_TOKEN_HEADER, FDBASE_SIG_HEADER,
    HandshakeState, NoisePattern, PROTOCOL_VERSION, RelayControl, RequestSigInput, RouteMode,
    SignedAcl, SigningKeypair, decode_binary_frame, encode_binary_frame, open_mbox, seal_mbox,
    sign_request,
};
use fdbase_relay::{RelayConfig, RelayState, build_router};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue},
    },
};

async fn spawn_relay(config: RelayConfig) -> (SocketAddr, Arc<RelayState>) {
    let state = Arc::new(RelayState::new(config));
    let app = build_router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    let shutdown = state.shutdown.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    });
    (addr, state)
}

fn signed_ws_request(
    addr: SocketAddr,
    path_and_query: &str,
    signer: &SigningKeypair,
    nonce: &str,
    ts_offset_secs: i64,
    relay_token: Option<&str>,
) -> tokio_tungstenite::tungstenite::http::Request<()> {
    let authority = addr.to_string();
    let url = format!("ws://{authority}{path_and_query}");
    let mut req = url.into_client_request().expect("client request");
    let ts = RelayState::now_unix() + ts_offset_secs;
    let sig = sign_request(
        signer,
        &RequestSigInput {
            method: "GET",
            authority: &authority,
            path_and_query,
            timestamp: ts,
            nonce,
            body: b"",
        },
    )
    .expect("sign");
    req.headers_mut().insert(
        HeaderName::from_static("fdbase-sig"),
        HeaderValue::from_str(&sig).expect("sig hdr"),
    );
    if let Some(tok) = relay_token {
        req.headers_mut().insert(
            HeaderName::from_static("fdbase-relay-token"),
            HeaderValue::from_str(tok).expect("tok hdr"),
        );
    }
    let _ = (FDBASE_SIG_HEADER, FDBASE_RELAY_TOKEN_HEADER);
    req
}

async fn send_ctrl<S>(ws: &mut S, ctrl: &RelayControl)
where
    S: SinkExt<Message> + Unpin,
    S::Error: std::fmt::Debug,
{
    let json = serde_json::to_string(ctrl).expect("serialize ctrl");
    ws.send(Message::Text(json.into()))
        .await
        .expect("send ctrl");
}

async fn recv_ctrl<S>(ws: &mut S) -> RelayControl
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let msg = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for control frame")
        .expect("stream ended")
        .expect("ws ok");
    match msg {
        Message::Text(t) => serde_json::from_str(&t).expect("valid RelayControl JSON"),
        other => panic!("expected Text control frame, got {other:?}"),
    }
}

#[tokio::test]
async fn health_and_auth_guards_reject_bad_token_expired_replay_and_unauthorized_device() {
    let config = RelayConfig {
        relay_id: "relay-test-1".to_string(),
        relay_token: Some("enroll-secret-42".to_string()),
        ..RelayConfig::default()
    };
    let (addr, state) = spawn_relay(config).await;

    // 1. GET /v1/health via raw TCP/HTTP check (zero extra HTTP client deps).
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .expect("connect health");
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(
            format!("GET /v1/health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .expect("write health req");
    let mut buf = String::new();
    stream
        .read_to_string(&mut buf)
        .await
        .expect("read health resp");
    assert!(buf.contains("200 OK"), "unexpected health response: {buf}");
    assert!(buf.contains("\"relay_id\":\"relay-test-1\""));
    assert!(buf.contains("\"protocol_version\":1"));

    let host_kp = SigningKeypair::generate();

    // 2. Missing relay token -> 401
    let req_no_tok = signed_ws_request(addr, "/v1/relay/host", &host_kp, "nonce_tok_001", 0, None);
    let err = connect_async(req_no_tok)
        .await
        .expect_err("missing token must fail");
    assert!(err.to_string().contains("401"), "expected 401, got {err}");

    // 3. Expired FDBase-Sig (>60s) -> 401
    let req_exp = signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_kp,
        "nonce_exp_001",
        -90,
        Some("enroll-secret-42"),
    );
    let err = connect_async(req_exp)
        .await
        .expect_err("expired sig must fail");
    assert!(err.to_string().contains("401"), "expected 401, got {err}");

    // 4. Valid connect, then exact same nonce replayed -> 401
    let req_ok = signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_kp,
        "nonce_replay_001",
        0,
        Some("enroll-secret-42"),
    );
    let (mut host_ws, _) = connect_async(req_ok).await.expect("valid host connect");
    let req_replay = signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_kp,
        "nonce_replay_001",
        0,
        Some("enroll-secret-42"),
    );
    let err = connect_async(req_replay)
        .await
        .expect_err("replayed nonce must fail");
    assert!(
        err.to_string().contains("401"),
        "expected 401 on replay, got {err}"
    );

    // 5. Unauthorized device -> 403
    let dev_kp = SigningKeypair::generate();
    let req_dev = signed_ws_request(
        addr,
        "/v1/relay/device/host-x",
        &dev_kp,
        "nonce_dev_001",
        0,
        None,
    );
    let err = connect_async(req_dev)
        .await
        .expect_err("unauthorized device must fail");
    assert!(err.to_string().contains("403"), "expected 403, got {err}");

    let _ = host_ws.close(None).await;
    state.shutdown.cancel();
}

#[tokio::test]
async fn end_to_end_noise_ik_over_relay_binary_frames() {
    let (addr, state) = spawn_relay(RelayConfig::default()).await;
    let host_sign = SigningKeypair::generate();
    let dev_sign = SigningKeypair::generate();
    let host_dh = DhKeypair::generate();
    let dev_dh = DhKeypair::generate();

    // Connect & register host
    let (mut host_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_sign,
        "h_nonce_0001",
        0,
        None,
    ))
    .await
    .expect("host connect");
    send_ctrl(
        &mut host_ws,
        &RelayControl::Register {
            host_id: "host-e2ee".to_string(),
            host_sign_pub: host_sign.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: "1.0.0".to_string(),
            session_epoch: 0,
        },
    )
    .await;
    assert!(matches!(
        recv_ctrl(&mut host_ws).await,
        RelayControl::Ready { .. }
    ));

    // Push signed ACL allowing device
    let acl = SignedAcl::sign(
        &host_sign,
        "host-e2ee",
        1,
        RelayState::now_unix() + 3600,
        vec![dev_sign.public_key().to_b64url()],
    );
    send_ctrl(&mut host_ws, &RelayControl::Acl { acl }).await;

    // Wait briefly so ACL is applied before device connects
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Connect authorized device
    let (mut dev_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-e2ee",
        &dev_sign,
        "d_nonce_0001",
        0,
        None,
    ))
    .await
    .expect("device connect");

    assert!(matches!(
        recv_ctrl(&mut dev_ws).await,
        RelayControl::Presence { online: true, .. }
    ));
    let dev_link_id = match recv_ctrl(&mut dev_ws).await {
        RelayControl::Open { link_id, .. } => link_id,
        other => panic!("expected Open on device, got {other:?}"),
    };
    let host_link_id = match recv_ctrl(&mut host_ws).await {
        RelayControl::Open { link_id, .. } => link_id,
        other => panic!("expected Open on host, got {other:?}"),
    };
    assert_eq!(dev_link_id, host_link_id);

    // Run full Noise_IK handshake over WS Binary frames through the blind relay
    let mut init = HandshakeState::new(
        NoisePattern::Ik,
        true,
        RouteMode::Relay,
        dev_dh,
        Some(host_dh.public_key()),
    )
    .expect("init IK");
    let mut resp = HandshakeState::new(NoisePattern::Ik, false, RouteMode::Relay, host_dh, None)
        .expect("resp IK");

    let m1 = init.write_message(b"hello-host").expect("m1");
    let f1 = encode_binary_frame(BinaryFrameType::Handshake, dev_link_id, &m1).expect("enc f1");
    dev_ws
        .send(Message::Binary(f1.into()))
        .await
        .expect("send f1");

    let host_in = tokio::time::timeout(Duration::from_secs(2), host_ws.next())
        .await
        .expect("timeout")
        .expect("some")
        .expect("ok");
    let Message::Binary(raw_f1) = host_in else {
        panic!("expected binary")
    };
    let dec_f1 = decode_binary_frame(&raw_f1).expect("dec f1");
    assert_eq!(dec_f1.link_id, host_link_id);
    assert_eq!(dec_f1.frame_type, BinaryFrameType::Handshake);
    assert_eq!(
        resp.read_message(&dec_f1.payload).expect("read m1"),
        b"hello-host"
    );

    let m2 = resp.write_message(b"hello-dev").expect("m2");
    let f2 = encode_binary_frame(BinaryFrameType::Handshake, host_link_id, &m2).expect("enc f2");
    host_ws
        .send(Message::Binary(f2.into()))
        .await
        .expect("send f2");

    let dev_in = tokio::time::timeout(Duration::from_secs(2), dev_ws.next())
        .await
        .expect("timeout")
        .expect("some")
        .expect("ok");
    let Message::Binary(raw_f2) = dev_in else {
        panic!("expected binary")
    };
    let dec_f2 = decode_binary_frame(&raw_f2).expect("dec f2");
    assert_eq!(
        init.read_message(&dec_f2.payload).expect("read m2"),
        b"hello-dev"
    );

    // Encrypted transport data frame round-trip
    let mut init_tr = init.into_transport().expect("init tr");
    let mut resp_tr = resp.into_transport().expect("resp tr");
    let ct = init_tr.encrypt(b"rpc", b"list-spaces").expect("enc");
    let data_frame = encode_binary_frame(BinaryFrameType::Data, dev_link_id, &ct).expect("frame");
    dev_ws
        .send(Message::Binary(data_frame.into()))
        .await
        .expect("send data");

    let host_data = tokio::time::timeout(Duration::from_secs(2), host_ws.next())
        .await
        .expect("timeout")
        .expect("some")
        .expect("ok");
    let Message::Binary(raw_data) = host_data else {
        panic!("expected binary")
    };
    let dec_data = decode_binary_frame(&raw_data).expect("dec data");
    assert_eq!(
        resp_tr.decrypt(b"rpc", &dec_data.payload).expect("dec pt"),
        b"list-spaces"
    );

    state.shutdown.cancel();
}

#[tokio::test]
async fn slow_consumer_triggers_drop_link_without_stalling_fast_device_or_host() {
    let config = RelayConfig {
        link_queue_max_frames: 4,
        link_queue_max_bytes: 16 * 1024,
        ..RelayConfig::default()
    };
    let (addr, state) = spawn_relay(config).await;
    let host_sign = SigningKeypair::generate();
    let slow_dev = SigningKeypair::generate();
    let fast_dev = SigningKeypair::generate();

    let (mut host_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_sign,
        "h_slow_0001",
        0,
        None,
    ))
    .await
    .expect("host connect");
    send_ctrl(
        &mut host_ws,
        &RelayControl::Register {
            host_id: "host-bp".to_string(),
            host_sign_pub: host_sign.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: "1.0.0".to_string(),
            session_epoch: 0,
        },
    )
    .await;
    assert!(matches!(
        recv_ctrl(&mut host_ws).await,
        RelayControl::Ready { .. }
    ));

    let acl = SignedAcl::sign(
        &host_sign,
        "host-bp",
        1,
        RelayState::now_unix() + 3600,
        vec![
            slow_dev.public_key().to_b64url(),
            fast_dev.public_key().to_b64url(),
        ],
    );
    send_ctrl(&mut host_ws, &RelayControl::Acl { acl }).await;
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Connect slow device (and intentionally never drain its inbound frames!)
    let (mut slow_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-bp",
        &slow_dev,
        "d_slow_0001",
        0,
        None,
    ))
    .await
    .expect("slow dev connect");
    let _ = recv_ctrl(&mut slow_ws).await; // Presence
    let slow_lid = match recv_ctrl(&mut slow_ws).await {
        RelayControl::Open { link_id, .. } => link_id,
        other => panic!("expected Open, got {other:?}"),
    };
    let _ = recv_ctrl(&mut host_ws).await; // Open for slow

    // Connect fast device
    let (mut fast_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-bp",
        &fast_dev,
        "d_fast_0001",
        0,
        None,
    ))
    .await
    .expect("fast dev connect");
    let _ = recv_ctrl(&mut fast_ws).await; // Presence
    let fast_lid = match recv_ctrl(&mut fast_ws).await {
        RelayControl::Open { link_id, .. } => link_id,
        other => panic!("expected Open, got {other:?}"),
    };
    let _ = recv_ctrl(&mut host_ws).await; // Open for fast

    // Blast 32 frames of 4 KiB each to slow_lid (128 KiB >> 16 KiB cap) to force drop-link.
    let big_chunk = vec![0xABu8; 4096];
    for _ in 0..32 {
        let f = encode_binary_frame(BinaryFrameType::Data, slow_lid, &big_chunk).expect("enc");
        host_ws
            .send(Message::Binary(f.into()))
            .await
            .expect("send slow burst");
    }

    // Host must receive Close { link_id: slow_lid, reason: SlowConsumer } without blocking!
    let mut saw_slow_drop = false;
    for _ in 0..8 {
        if let RelayControl::Close { link_id, reason } = recv_ctrl(&mut host_ws).await
            && link_id == slow_lid
            && reason == CloseReason::SlowConsumer
        {
            saw_slow_drop = true;
            break;
        }
    }
    assert!(
        saw_slow_drop,
        "host must receive SlowConsumer drop-link notification"
    );

    // Fast device must still receive data cleanly on the same Host tunnel!
    let fast_frame =
        encode_binary_frame(BinaryFrameType::Data, fast_lid, b"still-alive").expect("enc");
    host_ws
        .send(Message::Binary(fast_frame.into()))
        .await
        .expect("send fast");
    let fast_in = tokio::time::timeout(Duration::from_secs(2), fast_ws.next())
        .await
        .expect("fast timeout")
        .expect("fast some")
        .expect("fast ok");
    let Message::Binary(raw) = fast_in else {
        panic!("expected binary on fast dev")
    };
    let dec = decode_binary_frame(&raw).expect("dec");
    assert_eq!(dec.payload, b"still-alive");

    state.shutdown.cancel();
}

#[tokio::test]
async fn acl_revocation_disconnects_active_device_and_rejects_rollback() {
    let (addr, state) = spawn_relay(RelayConfig::default()).await;
    let host_sign = SigningKeypair::generate();
    let dev_sign = SigningKeypair::generate();

    let (mut host_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_sign,
        "h_acl_0001",
        0,
        None,
    ))
    .await
    .expect("host connect");
    send_ctrl(
        &mut host_ws,
        &RelayControl::Register {
            host_id: "host-acl".to_string(),
            host_sign_pub: host_sign.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: "1.0.0".to_string(),
            session_epoch: 0,
        },
    )
    .await;
    let _ = recv_ctrl(&mut host_ws).await;

    let acl_v1 = SignedAcl::sign(
        &host_sign,
        "host-acl",
        1,
        RelayState::now_unix() + 3600,
        vec![dev_sign.public_key().to_b64url()],
    );
    send_ctrl(
        &mut host_ws,
        &RelayControl::Acl {
            acl: acl_v1.clone(),
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Anti-rollback: re-submitting ACL ver=1 must return Error(acl_rejected).
    send_ctrl(&mut host_ws, &RelayControl::Acl { acl: acl_v1 }).await;
    match recv_ctrl(&mut host_ws).await {
        RelayControl::Error { code, .. } => assert_eq!(code, "acl_rejected"),
        other => panic!("expected acl_rejected error, got {other:?}"),
    }

    // Device connects while allowed
    let (mut dev_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-acl",
        &dev_sign,
        "d_acl_0001",
        0,
        None,
    ))
    .await
    .expect("dev connect");
    let _ = recv_ctrl(&mut dev_ws).await; // Presence
    let _ = recv_ctrl(&mut dev_ws).await; // Open
    let _ = recv_ctrl(&mut host_ws).await; // Open

    // Host pushes ACL ver=2 revoking dev_sign
    let acl_v2 = SignedAcl::sign(
        &host_sign,
        "host-acl",
        2,
        RelayState::now_unix() + 3600,
        vec![],
    );
    send_ctrl(&mut host_ws, &RelayControl::Acl { acl: acl_v2 }).await;

    // Device receives Close { reason: AclRevoked } and disconnects
    let mut saw_revoked = false;
    while let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_secs(2), dev_ws.next()).await
    {
        if let Message::Text(t) = msg
            && let Ok(RelayControl::Close {
                reason: CloseReason::AclRevoked,
                ..
            }) = serde_json::from_str::<RelayControl>(&t)
        {
            saw_revoked = true;
            break;
        }
    }
    assert!(saw_revoked, "revoked device must receive AclRevoked close");

    // Reconnect attempt must now fail with 403 Forbidden
    let err = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-acl",
        &dev_sign,
        "d_acl_0002",
        0,
        None,
    ))
    .await
    .expect_err("revoked device reconnect must fail");
    assert!(err.to_string().contains("403"), "expected 403, got {err}");

    state.shutdown.cancel();
}

#[tokio::test]
async fn mbox_offline_delivery_idempotency_quota_and_graceful_drain() {
    let config = RelayConfig {
        mbox_max_bytes_per_device: 512,
        mbox_max_bytes_per_host: 1024,
        ..RelayConfig::default()
    };
    let (addr, state) = spawn_relay(config).await;
    let host_sign = SigningKeypair::generate();
    let host_dh = DhKeypair::generate();
    let dev_sign = SigningKeypair::generate();

    // Host registers, sets ACL, and goes offline
    let (mut host_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_sign,
        "h_mb_0001",
        0,
        None,
    ))
    .await
    .expect("host connect");
    send_ctrl(
        &mut host_ws,
        &RelayControl::Register {
            host_id: "host-mbox".to_string(),
            host_sign_pub: host_sign.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: "1.0.0".to_string(),
            session_epoch: 0,
        },
    )
    .await;
    let _ = recv_ctrl(&mut host_ws).await;
    let acl = SignedAcl::sign(
        &host_sign,
        "host-mbox",
        1,
        RelayState::now_unix() + 3600,
        vec![dev_sign.public_key().to_b64url()],
    );
    send_ctrl(&mut host_ws, &RelayControl::Acl { acl }).await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    let _ = host_ws.close(None).await;
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Device connects while host is offline and deposits an encrypted mbox envelope
    let (mut dev_ws, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/device/host-mbox",
        &dev_sign,
        "d_mb_0001",
        0,
        None,
    ))
    .await
    .expect("dev connect");
    assert!(matches!(
        recv_ctrl(&mut dev_ws).await,
        RelayControl::Presence { online: false, .. }
    ));

    let env1 = seal_mbox(
        (
            "host-mbox",
            "dev-1",
            "c_nonce_001",
            RelayState::now_unix(),
            3600,
        ),
        &host_dh.public_key(),
        &dev_sign,
        None,
        b"offline-approval-allow",
    )
    .expect("seal");

    send_ctrl(
        &mut dev_ws,
        &RelayControl::MboxPut {
            envelope: env1.clone(),
        },
    )
    .await;
    assert_eq!(
        recv_ctrl(&mut dev_ws).await,
        RelayControl::MboxPutAck {
            client_nonce: "c_nonce_001".to_string(),
            accepted: true,
            duplicate: false,
        }
    );

    // Idempotent duplicate client_nonce
    send_ctrl(&mut dev_ws, &RelayControl::MboxPut { envelope: env1 }).await;
    assert_eq!(
        recv_ctrl(&mut dev_ws).await,
        RelayControl::MboxPutAck {
            client_nonce: "c_nonce_001".to_string(),
            accepted: true,
            duplicate: true,
        }
    );

    // Exceed per-device quota (512 bytes) -> rejected
    let big_env = seal_mbox(
        (
            "host-mbox",
            "dev-1",
            "c_nonce_big",
            RelayState::now_unix(),
            3600,
        ),
        &host_dh.public_key(),
        &dev_sign,
        None,
        &vec![b'x'; 500],
    )
    .expect("seal big");
    send_ctrl(&mut dev_ws, &RelayControl::MboxPut { envelope: big_env }).await;
    match recv_ctrl(&mut dev_ws).await {
        RelayControl::Error { code, .. } => assert_eq!(code, "mbox_rejected"),
        other => panic!("expected mbox_rejected, got {other:?}"),
    }

    // Host comes back online, pulls & opens mbox, then acks
    let (mut host_ws2, _) = connect_async(signed_ws_request(
        addr,
        "/v1/relay/host",
        &host_sign,
        "h_mb_0002",
        0,
        None,
    ))
    .await
    .expect("host reconnect");
    send_ctrl(
        &mut host_ws2,
        &RelayControl::Register {
            host_id: "host-mbox".to_string(),
            host_sign_pub: host_sign.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: "1.0.0".to_string(),
            session_epoch: 1,
        },
    )
    .await;
    let _ = recv_ctrl(&mut host_ws2).await;

    send_ctrl(
        &mut host_ws2,
        &RelayControl::MboxPull {
            max_items: Some(10),
        },
    )
    .await;
    let items = match recv_ctrl(&mut host_ws2).await {
        RelayControl::MboxDeliver { items } => items,
        other => panic!("expected MboxDeliver, got {other:?}"),
    };
    assert_eq!(items.len(), 1);
    let pt = open_mbox(
        &items[0],
        &host_dh,
        &dev_sign.public_key(),
        RelayState::now_unix(),
    )
    .expect("open mbox");
    assert_eq!(pt, b"offline-approval-allow");

    send_ctrl(
        &mut host_ws2,
        &RelayControl::MboxAck {
            client_nonces: vec!["c_nonce_001".into()],
        },
    )
    .await;
    send_ctrl(
        &mut host_ws2,
        &RelayControl::MboxPull {
            max_items: Some(10),
        },
    )
    .await;
    assert_eq!(
        recv_ctrl(&mut host_ws2).await,
        RelayControl::MboxDeliver { items: vec![] }
    );

    // Trigger graceful drain and verify host receives Drain control frame + health reflects draining
    state.trigger_drain(
        "rolling_upgrade",
        2500,
        Some("wss://relay2.fdbase.com".into()),
    );
    assert_eq!(
        recv_ctrl(&mut host_ws2).await,
        RelayControl::Drain {
            reason: "rolling_upgrade".to_string(),
            retry_after_ms: 2500,
            alternate_relay_url: Some("wss://relay2.fdbase.com".to_string()),
        }
    );
    assert!(state.is_draining());

    state.shutdown.cancel();
}
