//! In-process real WebSocket end-to-end integration tests for [`WireClient`].

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use fdbase_plugin_sdk::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, PLUGIN_TOKEN_HEADER, PermissionsSpec, RuntimeSpec,
    RuntimeTier, SdkError, ToolDescriptor, ToolRiskLevel, TransportType, WireChannelAck,
    WireClient, WireClientConfig, WireFrame, WireHttpInvokeResult, WireToolResultParams, rpc_code,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_util::sync::CancellationToken;

fn sample_manifest() -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "Echo E2E Test".to_string());
    let mut description = HashMap::new();
    description.insert(
        "en".to_string(),
        "In-process WebSocket E2E test plugin".to_string(),
    );
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "echo-test".to_string(),
        slug: "echo-test".to_string(),
        version: "0.1.0".to_string(),
        name,
        description: Some(description),
        license: "Apache-2.0".to_string(),
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: None,
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: Some(30),
        },
        permissions: PermissionsSpec {
            required_role: None,
            scopes: vec!["tools".to_string()],
            egress_domains: vec!["api.example.com".to_string()],
            read: Vec::new(),
            write_via_hitl: Vec::new(),
            network: None,
        },
        vault_secrets: Vec::new(),
        events: None,
        public_routes: vec!["/ping".to_string()],
        resources: None,
        capabilities: vec![
            "tools".to_string(),
            "http".to_string(),
            "channel".to_string(),
        ],
        tools: Vec::new(),
    }
}

#[allow(clippy::expect_used)]
fn build_test_client(
    endpoint: String,
    token: String,
    slow_started_tx: Option<Arc<tokio::sync::Mutex<Option<oneshot::Sender<()>>>>>,
) -> WireClient {
    let mut cfg = WireClientConfig::new(endpoint, token, "echo-test", "0.1.0");
    cfg.manifest = Some(sample_manifest());
    cfg.capabilities = vec![
        "tools".to_string(),
        "http".to_string(),
        "channel".to_string(),
    ];
    cfg.heartbeat_interval = Duration::from_millis(80);
    cfg.handshake_timeout = Duration::from_secs(5);

    let echo_desc = ToolDescriptor {
        name: "echo_ping".to_string(),
        module_id: "echo-test".to_string(),
        description: "Echo arguments".to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({"type": "object"}),
    };
    let slow_desc = ToolDescriptor {
        name: "slow_op".to_string(),
        module_id: "echo-test".to_string(),
        description: "Cancellable slow tool".to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({"type": "object"}),
    };

    WireClient::builder(cfg)
        .tool(
            echo_desc,
            Arc::new(|params, _cancel| {
                Box::pin(async move {
                    Ok(WireToolResultParams {
                        tool_name: Some(params.tool_name),
                        ok: true,
                        summary: format!("space={}", params.space_id),
                        result_json: params.arguments,
                    })
                })
            }),
        )
        .tool(
            slow_desc,
            Arc::new(move |params, cancel| {
                let started_slot = slow_started_tx.clone();
                Box::pin(async move {
                    if let Some(slot) = started_slot
                        && let Some(tx) = slot.lock().await.take()
                    {
                        let _ = tx.send(());
                    }
                    tokio::select! {
                        () = cancel.cancelled() => Err(SdkError::Cancelled),
                        () = tokio::time::sleep(Duration::from_secs(30)) => Ok(WireToolResultParams {
                            tool_name: Some(params.tool_name),
                            ok: true,
                            summary: "finished".to_string(),
                            result_json: json!({}),
                        }),
                    }
                })
            }),
        )
        .on_http(Arc::new(|req, _cancel| {
            Box::pin(async move {
                let mut headers = HashMap::new();
                headers.insert("content-type".to_string(), "application/json".to_string());
                Ok(WireHttpInvokeResult {
                    status: 200,
                    headers,
                    body: json!({ "method": req.method, "path": req.path, "body": req.body })
                        .to_string(),
                })
            })
        }))
        .on_channel_outbound(Arc::new(|msg, _cancel| {
            Box::pin(async move {
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some(format!("msg-{}-{}", msg.channel, msg.conversation_ref)),
                    error: None,
                })
            })
        }))
        .build()
        .expect("test client builds cleanly")
}

#[tokio::test]
async fn wire_client_rejects_wrong_token() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let _ = accept_hdr_async(
            stream,
            |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                let token = req
                    .headers()
                    .get(PLUGIN_TOKEN_HEADER)
                    .and_then(|v| v.to_str().ok());
                if token != Some("expected-secret") {
                    let err_resp = Response::builder()
                        .status(StatusCode::UNAUTHORIZED)
                        .body(Some("unauthorized".to_string()))
                        .unwrap();
                    return Err(err_resp);
                }
                Ok(resp)
            },
        )
        .await;
    });

    let client = build_test_client(
        format!("ws://{addr}/api/v1/ext/wire/ws"),
        "wrong-token".to_string(),
        None,
    );
    let err = client
        .connect_and_run(CancellationToken::new())
        .await
        .expect_err("expected auth failure");
    assert!(matches!(err, SdkError::Auth(_)), "got {err:?}");
    let _ = server.await;
}

#[tokio::test]
async fn wire_client_full_e2e_protocol_flow() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let expected_token = "secret-e2e-token";

    let (slow_started_tx, slow_started_rx) = oneshot::channel();
    let slow_started_slot = Arc::new(tokio::sync::Mutex::new(Some(slow_started_tx)));
    let (server_done_tx, server_done_rx) = oneshot::channel();
    let shutdown = CancellationToken::new();
    let server_shutdown = shutdown.clone();

    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let ws = accept_hdr_async(
            stream,
            |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                assert_eq!(req.uri().path(), "/api/v1/ext/wire/ws");
                let tok = req
                    .headers()
                    .get(PLUGIN_TOKEN_HEADER)
                    .and_then(|v| v.to_str().ok());
                if tok != Some(expected_token) {
                    let err_resp = Response::builder()
                        .status(StatusCode::UNAUTHORIZED)
                        .body(Some("unauthorized".to_string()))
                        .unwrap();
                    return Err(err_resp);
                }
                Ok(resp)
            },
        )
        .await
        .expect("ws accept");

        let (mut sink, mut source) = ws.split();

        // 1. Expect `plugin.register` with ManifestV2
        let first = source.next().await.unwrap().unwrap();
        let reg_frame: WireFrame = serde_json::from_str(first.to_text().unwrap()).unwrap();
        assert_eq!(reg_frame.method.as_deref(), Some("plugin.register"));
        let reg_params = reg_frame.params.unwrap();
        assert_eq!(reg_params["plugin_id"], json!("echo-test"));
        assert_eq!(
            reg_params["manifest"]["schema_version"],
            json!(MANIFEST_SCHEMA_VERSION_V2)
        );
        let reg_ack = WireFrame::ok_result(
            reg_frame.id,
            json!({
                "registered": true,
                "plugin_id": "echo-test",
                "version": "0.1.0",
                "tools": ["echo_ping", "slow_op"]
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&reg_ack).unwrap().into(),
        ))
        .await
        .unwrap();

        // Helper to read next non-heartbeat response matching `expected_id`,
        // while counting incoming `plugin.health` heartbeats.
        let mut heartbeats_seen = 0_u32;
        async fn recv_for_id(
            source: &mut futures_util::stream::SplitStream<
                tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
            >,
            sink: &mut futures_util::stream::SplitSink<
                tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
                Message,
            >,
            expected_id: &Value,
            heartbeats_seen: &mut u32,
        ) -> WireFrame {
            loop {
                let msg = tokio::time::timeout(Duration::from_secs(5), source.next())
                    .await
                    .expect("timed out waiting for frame")
                    .expect("stream closed")
                    .expect("ws error");
                if let Message::Text(text) = msg {
                    let frame: WireFrame = serde_json::from_str(text.as_str()).unwrap();
                    if frame.method.as_deref() == Some("plugin.health") {
                        *heartbeats_seen += 1;
                        let ack = WireFrame::ok_result(
                            frame.id,
                            json!({"ok": true, "timestamp": "2026-12-30T12:00:00Z", "plugin_id": "echo-test"}),
                        );
                        sink.send(Message::Text(serde_json::to_string(&ack).unwrap().into()))
                            .await
                            .unwrap();
                        continue;
                    }
                    if frame.id.as_ref() == Some(expected_id) {
                        return frame;
                    }
                }
            }
        }

        // 2. Host -> Plugin `tool.invoke` with NUMERIC id: 42
        let invoke_num = WireFrame::request(
            42,
            "tool.invoke",
            json!({
                "tool_name": "echo_ping",
                "space_id": "sp-1",
                "arguments": {"msg": "hello-num"}
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&invoke_num).unwrap().into(),
        ))
        .await
        .unwrap();
        let resp_num = recv_for_id(&mut source, &mut sink, &json!(42), &mut heartbeats_seen).await;
        assert_eq!(resp_num.id, Some(json!(42)));
        assert_eq!(resp_num.result.as_ref().unwrap()["ok"], json!(true));
        assert_eq!(
            resp_num.result.as_ref().unwrap()["result_json"]["msg"],
            json!("hello-num")
        );

        // 3. Host -> Plugin `tool.invoke` with STRING id: "req-str-1"
        let invoke_str = WireFrame::request(
            "req-str-1",
            "tool.invoke",
            json!({
                "tool_name": "echo_ping",
                "space_id": "sp-2",
                "arguments": {"msg": "hello-str"}
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&invoke_str).unwrap().into(),
        ))
        .await
        .unwrap();
        let resp_str = recv_for_id(
            &mut source,
            &mut sink,
            &json!("req-str-1"),
            &mut heartbeats_seen,
        )
        .await;
        assert_eq!(resp_str.id, Some(json!("req-str-1")));
        assert_eq!(
            resp_str.result.as_ref().unwrap()["result_json"]["msg"],
            json!("hello-str")
        );

        // 4. Host -> Plugin `http.invoke`
        let http_req = WireFrame::request(
            "http-1",
            "http.invoke",
            json!({
                "method": "POST",
                "path": "/echo",
                "query": {},
                "headers": {"x-test": "1"},
                "body": "ping-body"
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&http_req).unwrap().into(),
        ))
        .await
        .unwrap();
        let http_resp = recv_for_id(
            &mut source,
            &mut sink,
            &json!("http-1"),
            &mut heartbeats_seen,
        )
        .await;
        assert_eq!(http_resp.result.as_ref().unwrap()["status"], json!(200));

        // 5. Host -> Plugin `channel.outbound`
        let ch_req = WireFrame::request(
            99,
            "channel.outbound",
            json!({
                "channel": "feishu",
                "conversation_ref": "chat-1",
                "text": "hello world",
                "metadata": {}
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&ch_req).unwrap().into(),
        ))
        .await
        .unwrap();
        let ch_resp = recv_for_id(&mut source, &mut sink, &json!(99), &mut heartbeats_seen).await;
        assert_eq!(ch_resp.result.as_ref().unwrap()["ok"], json!(true));
        assert_eq!(
            ch_resp.result.as_ref().unwrap()["message_id"],
            json!("msg-feishu-chat-1")
        );

        // 6. `rpc.cancel` cancelling a slow in-flight tool handler
        let slow_req = WireFrame::request(
            "slow-1",
            "tool.invoke",
            json!({
                "tool_name": "slow_op",
                "space_id": "sp-3",
                "arguments": {}
            }),
        );
        sink.send(Message::Text(
            serde_json::to_string(&slow_req).unwrap().into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), slow_started_rx)
            .await
            .expect("slow_op should start")
            .unwrap();

        let cancel_req = WireFrame::request(
            "cancel-1",
            "rpc.cancel",
            json!({"id": "slow-1", "reason": "user aborted"}),
        );
        sink.send(Message::Text(
            serde_json::to_string(&cancel_req).unwrap().into(),
        ))
        .await
        .unwrap();

        // Collect both cancel ack ("cancel-1") and cancelled tool error ("slow-1")
        let mut saw_cancel_ack = false;
        let mut saw_slow_cancelled = false;
        while !(saw_cancel_ack && saw_slow_cancelled) {
            let msg = tokio::time::timeout(Duration::from_secs(5), source.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(text) = msg {
                let frame: WireFrame = serde_json::from_str(text.as_str()).unwrap();
                if frame.method.as_deref() == Some("plugin.health") {
                    heartbeats_seen += 1;
                    continue;
                }
                if frame.id == Some(json!("cancel-1")) {
                    assert_eq!(frame.result.as_ref().unwrap()["cancelled"], json!(true));
                    saw_cancel_ack = true;
                } else if frame.id == Some(json!("slow-1")) {
                    assert_eq!(frame.error.as_ref().unwrap().code, rpc_code::CANCELLED);
                    saw_slow_cancelled = true;
                }
            }
        }

        // 7. Ensure at least one `plugin.health` heartbeat is received
        while heartbeats_seen == 0 {
            let msg = tokio::time::timeout(Duration::from_secs(5), source.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(text) = msg {
                let frame: WireFrame = serde_json::from_str(text.as_str()).unwrap();
                if frame.method.as_deref() == Some("plugin.health") {
                    heartbeats_seen += 1;
                }
            }
        }
        assert!(heartbeats_seen >= 1);
        let _ = server_done_tx.send(());
        server_shutdown.cancelled().await;
    });

    let client = build_test_client(
        format!("ws://{addr}/api/v1/ext/wire/ws"),
        expected_token.to_string(),
        Some(slow_started_slot),
    );
    let client_shutdown = shutdown.clone();
    let client_task = tokio::spawn(async move { client.connect_and_run(client_shutdown).await });

    tokio::time::timeout(Duration::from_secs(10), server_done_rx)
        .await
        .expect("server assertions timed out")
        .expect("server task panicked before finishing assertions");
    shutdown.cancel();
    server_task.await.expect("server task exited cleanly");
    let client_res = tokio::time::timeout(Duration::from_secs(5), client_task)
        .await
        .expect("client should shut down promptly")
        .unwrap();
    assert!(
        client_res.is_ok(),
        "unexpected client error: {client_res:?}"
    );
}

#[tokio::test]
async fn wire_client_reports_oversized_outbound_response_and_resets_reconnect_backoff() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = CancellationToken::new();

    // Server accepts 3 connections:
    // Conn 1: closes before handshake ack (simulates transient failure; backoff grows)
    // Conn 2: completes handshake, triggers an oversized tool response -> expects explicit JSON-RPC error frame, then closes (established -> backoff resets!)
    // Conn 3: completes handshake promptly and signals test completion.
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        // Conn 1: drop immediately before handshake ack.
        let (stream1, _) = listener.accept().await.unwrap();
        let ws1 = tokio_tungstenite::accept_async(stream1).await.unwrap();
        drop(ws1);

        // Conn 2: complete handshake, invoke oversized tool, assert error response (never silently dropped!).
        let (stream2, _) = listener.accept().await.unwrap();
        let ws2 = tokio_tungstenite::accept_async(stream2).await.unwrap();
        let (mut sink2, mut source2) = ws2.split();
        if let Some(Ok(Message::Text(reg_txt))) = source2.next().await {
            let reg: WireFrame = serde_json::from_str(reg_txt.as_str()).unwrap();
            let ack = WireFrame::ok_result(reg.id, json!({"ok": true}));
            sink2
                .send(Message::Text(serde_json::to_string(&ack).unwrap().into()))
                .await
                .unwrap();
        }
        let big_req = WireFrame::request(
            "big-1",
            "tool.invoke",
            json!({"tool_name": "big_blob", "space_id": "sp-1", "arguments": {}}),
        );
        sink2
            .send(Message::Text(
                serde_json::to_string(&big_req).unwrap().into(),
            ))
            .await
            .unwrap();
        let resp_msg = tokio::time::timeout(Duration::from_secs(3), source2.next())
            .await
            .expect("host must receive explicit frame-too-large error instead of hanging")
            .unwrap()
            .unwrap();
        let Message::Text(resp_txt) = resp_msg else {
            panic!("expected text frame");
        };
        let resp_frame: WireFrame = serde_json::from_str(resp_txt.as_str()).unwrap();
        assert_eq!(resp_frame.id, Some(json!("big-1")));
        let rpc_err = resp_frame.error.expect("expected error on oversized frame");
        assert_eq!(rpc_err.code, rpc_code::INVALID_REQUEST);
        assert!(rpc_err.message.contains("exceeds max"));
        drop(sink2);
        drop(source2);

        // Conn 3: must reconnect quickly (backoff reset to initial 30ms instead of growing to 60ms+).
        let t_conn2_closed = std::time::Instant::now();
        let (stream3, _) = listener.accept().await.unwrap();
        let elapsed = t_conn2_closed.elapsed();
        assert!(
            elapsed < Duration::from_millis(500),
            "expected prompt reconnect after backoff reset, got {elapsed:?}"
        );
        let ws3 = tokio_tungstenite::accept_async(stream3).await.unwrap();
        let (mut sink3, mut source3) = ws3.split();
        if let Some(Ok(Message::Text(reg_txt))) = source3.next().await {
            let reg: WireFrame = serde_json::from_str(reg_txt.as_str()).unwrap();
            let ack = WireFrame::ok_result(reg.id, json!({"ok": true}));
            sink3
                .send(Message::Text(serde_json::to_string(&ack).unwrap().into()))
                .await
                .unwrap();
        }
        let _ = done_tx.send(());
    });

    let mut cfg = WireClientConfig::new(
        format!("ws://{addr}/api/v1/ext/wire/ws"),
        "tok",
        "backoff-test",
        "1.0.0",
    );
    cfg.max_frame_bytes = 2048;
    cfg.reconnect_initial_delay = Duration::from_millis(30);
    cfg.reconnect_max_delay = Duration::from_secs(5);
    cfg.heartbeat_interval = Duration::from_secs(60);

    let big_desc = ToolDescriptor {
        name: "big_blob".to_string(),
        module_id: "backoff-test".to_string(),
        description: "Returns payload larger than max_frame_bytes".to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({"type": "object"}),
    };
    let client = WireClient::builder(cfg)
        .tool(
            big_desc,
            Arc::new(|params, _cancel| {
                Box::pin(async move {
                    Ok(WireToolResultParams {
                        tool_name: Some(params.tool_name),
                        ok: true,
                        summary: "huge".to_string(),
                        result_json: json!({ "blob": "A".repeat(4096) }),
                    })
                })
            }),
        )
        .build()
        .unwrap();

    let client_shutdown = shutdown.clone();
    let client_task = tokio::spawn(async move { client.run_with_reconnect(client_shutdown).await });

    tokio::time::timeout(Duration::from_secs(5), done_rx)
        .await
        .expect("reconnect & oversized-frame e2e timed out")
        .unwrap();
    shutdown.cancel();
    server_task.await.unwrap();
    let res = tokio::time::timeout(Duration::from_secs(5), client_task)
        .await
        .unwrap()
        .unwrap();
    assert!(res.is_ok(), "unexpected client shutdown error: {res:?}");
}
