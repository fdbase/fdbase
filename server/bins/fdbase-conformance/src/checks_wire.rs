//! Wire v2 sidecar binary reverse-WebSocket handshake & health probe checks (`fdbase-conformance wire`).

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use fdbase_ext::wire::{MAX_WIRE_FRAME_BYTES, WIRE_JSONRPC_VERSION, WireFrame, WireRegisterParams};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, oneshot};
use uuid::Uuid;

use crate::report::{CheckOutcome, ConformanceReport};

const PLUGIN_TOKEN_HEADER: &str = "x-fdbase-plugin-token";

#[derive(Debug, Deserialize)]
struct WireWsQuery {
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    plugin_id: Option<String>,
}

#[derive(Clone)]
struct WireHarnessState {
    expected_token: String,
    expected_plugin_id: String,
    timeout: Duration,
    result_tx: Arc<Mutex<Option<oneshot::Sender<Vec<CheckOutcome>>>>>,
}

/// Spawns a Wire v2 sidecar binary against an ephemeral local Reverse-WebSocket harness,
/// verifies `x-fdbase-plugin-token` authentication, `plugin.register` handshake + ManifestV2
/// validation, and `plugin.health` roundtrip, then terminates cleanly without zombies.
pub async fn run_wire_checks(bin: &Path, timeout_sec: u64) -> ConformanceReport {
    let target = bin.display().to_string();
    let timeout = Duration::from_secs(timeout_sec.max(1));
    let mut checks = Vec::new();

    let listener = match TcpListener::bind("127.0.0.1:0").await {
        Ok(l) => l,
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "wire.harness_bind",
                format!("failed to bind ephemeral Wire v2 WS listener: {err}"),
            ));
            return ConformanceReport::new("wire", target, checks);
        }
    };
    let addr = match listener.local_addr() {
        Ok(a) => a,
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "wire.harness_bind",
                format!("failed to inspect Wire v2 WS listener address: {err}"),
            ));
            return ConformanceReport::new("wire", target, checks);
        }
    };

    let expected_token = format!("conf-wire-{}", Uuid::new_v4().simple());
    let expected_plugin_id = "conformance-wire-sidecar".to_string();
    let (result_tx, result_rx) = oneshot::channel::<Vec<CheckOutcome>>();

    let state = WireHarnessState {
        expected_token: expected_token.clone(),
        expected_plugin_id: expected_plugin_id.clone(),
        timeout,
        result_tx: Arc::new(Mutex::new(Some(result_tx))),
    };

    let router = Router::new()
        .route("/api/v1/ext/wire/ws", get(wire_ws_handler))
        .with_state(state);

    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let wire_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id={expected_plugin_id}");

    let mut child = match Command::new(bin)
        .env("FDBASE_WIRE_URL", &wire_url)
        .env("FDBASE_PLUGIN_TOKEN", &expected_token)
        .env("FDBASE_PLUGIN_ID", &expected_plugin_id)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => {
            checks.push(CheckOutcome::pass(
                "wire.spawn",
                format!("spawned sidecar binary '{target}'"),
            ));
            c
        }
        Err(err) => {
            server_task.abort();
            checks.push(CheckOutcome::fail(
                "wire.spawn",
                format!("failed to spawn sidecar binary '{target}': {err}"),
            ));
            return ConformanceReport::new("wire", target, checks);
        }
    };

    let stderr_buf = Arc::new(Mutex::new(String::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let buf = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut bytes = Vec::new();
            let _ = stderr.read_to_end(&mut bytes).await;
            let mut guard = buf.lock().await;
            guard.push_str(&String::from_utf8_lossy(&bytes));
        });
    }

    // Wait for either the Reverse-WS session checks to finish, the child to exit prematurely,
    // or the overall timeout to elapse.
    let overall_timeout = timeout.saturating_mul(2).max(Duration::from_secs(3));
    let session_outcome = tokio::select! {
        res = tokio::time::timeout(overall_timeout, result_rx) => {
            match res {
                Ok(Ok(ws_checks)) => Ok(ws_checks),
                Ok(Err(_)) => Err("Wire v2 WS harness channel closed unexpectedly".to_string()),
                Err(_) => Err(format!(
                    "sidecar did not complete Wire v2 reverse-WS handshake within {}s",
                    overall_timeout.as_secs()
                )),
            }
        }
        exit_res = child.wait() => {
            let detail = match exit_res {
                Ok(status) => format!("sidecar exited prematurely ({status}) before Wire v2 handshake completed"),
                Err(err) => format!("failed waiting on sidecar process: {err}"),
            };
            Err(detail)
        }
    };

    match session_outcome {
        Ok(ws_checks) => checks.extend(ws_checks),
        Err(err) => {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let stderr_text = stderr_buf.lock().await.trim().to_string();
            let detail = if stderr_text.is_empty() {
                err
            } else {
                let snippet: String = stderr_text.chars().take(400).collect();
                format!("{err}; stderr: {snippet}")
            };
            checks.push(CheckOutcome::fail("wire.ws_connect", detail));
        }
    }

    server_task.abort();

    match terminate_child(&mut child).await {
        Ok(detail) => checks.push(CheckOutcome::pass("wire.clean_shutdown", detail)),
        Err(err) => checks.push(CheckOutcome::fail("wire.clean_shutdown", err)),
    }

    ConformanceReport::new("wire", target, checks)
}

async fn wire_ws_handler(
    State(state): State<WireHarnessState>,
    headers: HeaderMap,
    Query(query): Query<WireWsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let header_tok = headers
        .get(PLUGIN_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let presented_tok = header_tok.or(query.token.as_deref().map(str::trim));

    if presented_tok != Some(state.expected_token.as_str()) {
        send_outcomes(
            &state.result_tx,
            vec![CheckOutcome::fail(
                "wire.ws_connect",
                "sidecar presented missing or mismatched x-fdbase-plugin-token on WS upgrade",
            )],
        )
        .await;
        return (StatusCode::UNAUTHORIZED, "invalid plugin token").into_response();
    }

    let bound_slug = query.plugin_id.unwrap_or_default();
    ws.max_frame_size(MAX_WIRE_FRAME_BYTES)
        .max_message_size(MAX_WIRE_FRAME_BYTES)
        .on_upgrade(move |socket| handle_wire_conformance_socket(socket, state, bound_slug))
}

async fn handle_wire_conformance_socket(
    socket: WebSocket,
    state: WireHarnessState,
    bound_slug: String,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut checks = vec![CheckOutcome::pass(
        "wire.ws_connect",
        format!("sidecar connected via Reverse-WS with valid token (plugin_id='{bound_slug}')"),
    )];

    // 1. Expect `plugin.register` (or legacy `wire.register`) request from sidecar
    match recv_text_frame(&mut ws_rx, &mut ws_tx, state.timeout).await {
        Ok(frame) => {
            let method = frame.method.as_deref().unwrap_or("");
            if frame.jsonrpc != WIRE_JSONRPC_VERSION {
                checks.push(CheckOutcome::fail(
                    "wire.register",
                    format!(
                        "invalid jsonrpc version '{}': expected '{WIRE_JSONRPC_VERSION}'",
                        frame.jsonrpc
                    ),
                ));
            } else if !matches!(method, "plugin.register" | "wire.register") {
                checks.push(CheckOutcome::fail(
                    "wire.register",
                    format!("expected initial 'plugin.register' request, got method '{method}'"),
                ));
            } else if frame.id.is_none() {
                checks.push(CheckOutcome::fail(
                    "wire.register",
                    "plugin.register frame missing JSON-RPC 'id'",
                ));
            } else {
                let parsed: Result<WireRegisterParams, String> = frame
                    .params
                    .ok_or_else(|| "missing plugin.register params".to_string())
                    .and_then(|v| {
                        serde_json::from_value(v)
                            .map_err(|err| format!("invalid plugin.register params: {err}"))
                    });
                match parsed {
                    Ok(reg) => {
                        let manifest_err = reg
                            .manifest
                            .as_ref()
                            .and_then(|m| m.validate().err())
                            .map(|err| format!("embedded ManifestV2 validation failed: {err}"));
                        if let Some(m_err) = manifest_err {
                            checks.push(CheckOutcome::fail("wire.register", m_err));
                        } else if reg.plugin_id != state.expected_plugin_id {
                            checks.push(CheckOutcome::fail(
                                "wire.register",
                                format!(
                                    "plugin_id mismatch: registered '{}', expected '{}'",
                                    reg.plugin_id, state.expected_plugin_id
                                ),
                            ));
                        } else {
                            let ack = WireFrame::ok_result(
                                frame.id,
                                json!({
                                    "registered": true,
                                    "plugin_id": reg.plugin_id,
                                    "tools_count": reg.tools.len()
                                }),
                            );
                            if let Err(err) = send_wire_frame(&mut ws_tx, &ack).await {
                                checks.push(CheckOutcome::fail(
                                    "wire.register",
                                    format!("failed sending plugin.register ack: {err}"),
                                ));
                            } else {
                                checks.push(CheckOutcome::pass(
                                    "wire.register",
                                    format!(
                                        "plugin.register succeeded (plugin_id='{}', version='{}', tools={})",
                                        reg.plugin_id,
                                        reg.version,
                                        reg.tools.len()
                                    ),
                                ));
                            }
                        }
                    }
                    Err(err) => checks.push(CheckOutcome::fail("wire.register", err)),
                }
            }
        }
        Err(err) => checks.push(CheckOutcome::fail("wire.register", err)),
    }

    // 2. Host -> plugin `plugin.health` JSON-RPC 2.0 roundtrip probe
    let probe_id = json!(2);
    let probe_req = WireFrame::request(probe_id.clone(), "plugin.health", json!({}));
    match send_wire_frame(&mut ws_tx, &probe_req).await {
        Ok(()) => match recv_text_frame(&mut ws_rx, &mut ws_tx, state.timeout).await {
            Ok(resp) => {
                if let Some(rpc_err) = resp.error {
                    checks.push(CheckOutcome::fail(
                        "wire.health_probe",
                        format!(
                            "plugin.health returned JSON-RPC error ({}): {}",
                            rpc_err.code, rpc_err.message
                        ),
                    ));
                } else if resp.id != Some(probe_id) {
                    checks.push(CheckOutcome::fail(
                        "wire.health_probe",
                        format!("plugin.health response id mismatch: got {:?}", resp.id),
                    ));
                } else if resp.result.is_some() {
                    checks.push(CheckOutcome::pass(
                        "wire.health_probe",
                        "plugin.health probe succeeded over Wire v2 Reverse-WS",
                    ));
                } else {
                    checks.push(CheckOutcome::fail(
                        "wire.health_probe",
                        "plugin.health response missing 'result'",
                    ));
                }
            }
            Err(err) => checks.push(CheckOutcome::fail("wire.health_probe", err)),
        },
        Err(err) => checks.push(CheckOutcome::fail(
            "wire.health_probe",
            format!("failed sending plugin.health probe: {err}"),
        )),
    }

    let _ = ws_tx.send(Message::Close(None)).await;
    send_outcomes(&state.result_tx, checks).await;
}

async fn send_outcomes(
    tx_slot: &Arc<Mutex<Option<oneshot::Sender<Vec<CheckOutcome>>>>>,
    checks: Vec<CheckOutcome>,
) {
    let maybe_tx = {
        let mut guard = tx_slot.lock().await;
        guard.take()
    };
    if let Some(tx) = maybe_tx {
        let _ = tx.send(checks);
    }
}

async fn send_wire_frame<S>(ws_tx: &mut S, frame: &WireFrame) -> Result<(), String>
where
    S: futures_util::Sink<Message, Error = axum::Error> + Unpin,
{
    let text = serde_json::to_string(frame)
        .map_err(|err| format!("failed serializing WireFrame: {err}"))?;
    if text.len() > MAX_WIRE_FRAME_BYTES {
        return Err(format!(
            "encoded frame size {} exceeds MAX_WIRE_FRAME_BYTES ({MAX_WIRE_FRAME_BYTES})",
            text.len()
        ));
    }
    ws_tx
        .send(Message::Text(text.into()))
        .await
        .map_err(|err| format!("failed sending WS text frame: {err}"))
}

async fn recv_text_frame<R, S>(
    ws_rx: &mut R,
    ws_tx: &mut S,
    timeout: Duration,
) -> Result<WireFrame, String>
where
    R: futures_util::Stream<Item = Result<Message, axum::Error>> + Unpin,
    S: futures_util::Sink<Message, Error = axum::Error> + Unpin,
{
    tokio::time::timeout(timeout, async {
        while let Some(next_msg) = ws_rx.next().await {
            let msg = next_msg.map_err(|err| format!("WS read error: {err}"))?;
            match msg {
                Message::Text(text) => {
                    if text.len() > MAX_WIRE_FRAME_BYTES {
                        return Err(format!(
                            "received WS frame size {} exceeds MAX_WIRE_FRAME_BYTES ({MAX_WIRE_FRAME_BYTES})",
                            text.len()
                        ));
                    }
                    let frame: WireFrame = serde_json::from_str(text.as_str())
                        .map_err(|err| format!("invalid Wire v2 JSON-RPC frame: {err}"))?;
                    return Ok(frame);
                }
                Message::Ping(payload) => {
                    let _ = ws_tx.send(Message::Pong(payload)).await;
                }
                Message::Close(frame) => {
                    return Err(format!("sidecar closed WS connection unexpectedly: {frame:?}"));
                }
                Message::Pong(_) | Message::Binary(_) => {}
            }
        }
        Err("sidecar WS stream ended before expected frame".to_string())
    })
    .await
    .map_err(|_| {
        format!(
            "timed out waiting for Wire v2 WS frame after {}s",
            timeout.as_secs()
        )
    })?
}

async fn terminate_child(child: &mut Child) -> Result<String, String> {
    if let Ok(Some(status)) = child.try_wait() {
        return Ok(format!("sidecar already exited cleanly ({status})"));
    }

    child
        .kill()
        .await
        .map_err(|err| format!("failed to kill sidecar process: {err}"))?;
    let status = child
        .wait()
        .await
        .map_err(|err| format!("failed to reap sidecar process: {err}"))?;
    Ok(format!("sidecar terminated and reaped cleanly ({status})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_register_ack_frame_serializes_with_jsonrpc_v2() -> Result<(), Box<dyn std::error::Error>>
    {
        let frame = WireFrame::ok_result(
            Some(json!("register-1")),
            json!({"registered": true, "plugin_id": "echo-sidecar"}),
        );
        let text = serde_json::to_string(&frame)?;
        let decoded: WireFrame = serde_json::from_str(&text)?;
        assert_eq!(decoded.jsonrpc, WIRE_JSONRPC_VERSION);
        assert_eq!(decoded.id, Some(json!("register-1")));
        assert_eq!(
            decoded.result,
            Some(json!({"registered": true, "plugin_id": "echo-sidecar"}))
        );
        Ok(())
    }
}
