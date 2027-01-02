//! Inbound Wire v2 JSON-RPC 2.0 frame dispatch and tracked handler execution.

use std::future::Future;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::client::{InFlightTasks, PendingHostCalls, WireClient};
use crate::error::SdkError;
use crate::protocol::{
    WIDGET_RESOLVE_METHOD, WIRE_JSONRPC_VERSION, WireChannelOutboundParams, WireFrame,
    WireHttpInvokeParams, WireIdKey, WireRpcCancelParams, WireToolInvokeParams,
    WireWidgetResolveParams, rpc_code,
};

impl WireClient {
    pub(crate) async fn dispatch_frame(
        &self,
        frame: WireFrame,
        outbound_tx: &mpsc::Sender<WireFrame>,
        pending_host_calls: &PendingHostCalls,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        if frame.jsonrpc != WIRE_JSONRPC_VERSION {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    frame.id,
                    rpc_code::INVALID_REQUEST,
                    format!("unsupported jsonrpc version '{}'", frame.jsonrpc),
                ))
                .await;
            return;
        }

        let Some(method) = frame.method else {
            // Response frame for a pending plugin -> host RPC.
            if let Some(key) = frame.id.as_ref().and_then(WireIdKey::from_value) {
                let sender = {
                    let mut guard = pending_host_calls.lock().await;
                    guard.remove(&key)
                };
                if let Some(tx) = sender {
                    let outcome = if let Some(rpc_err) = frame.error {
                        Err(SdkError::Rpc {
                            code: rpc_err.code,
                            message: rpc_err.message,
                        })
                    } else {
                        Ok(frame.result.unwrap_or(Value::Null))
                    };
                    let _ = tx.send(outcome);
                }
            }
            return;
        };

        match method.as_str() {
            "rpc.cancel" => {
                self.handle_rpc_cancel(frame.id, frame.params, outbound_tx, in_flight)
                    .await;
            }
            "plugin.health" => {
                self.handle_plugin_health(frame.id, outbound_tx, in_flight, session_shutdown)
                    .await;
            }
            "tool.invoke" => {
                self.handle_tool_invoke(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            "http.invoke" => {
                self.handle_http_invoke(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            "channel.outbound" => {
                self.handle_channel_outbound(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            WIDGET_RESOLVE_METHOD => {
                self.handle_widget_resolve(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            other => {
                self.handle_custom_rpc(
                    other,
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
        }
    }

    async fn handle_rpc_cancel(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
    ) {
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing rpc.cancel params",
                ))
                .await;
            return;
        };
        let parsed: WireRpcCancelParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid rpc.cancel params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let cancelled = if let Some(target_key) = WireIdKey::from_value(&parsed.id) {
            let token = {
                let mut guard = in_flight.lock().await;
                guard.remove(&target_key)
            };
            if let Some(tok) = token {
                tok.cancel();
                true
            } else {
                false
            }
        } else {
            false
        };

        if id.is_some() {
            let _ = outbound_tx
                .send(WireFrame::ok_result(id, json!({ "cancelled": cancelled })))
                .await;
        }
    }

    async fn handle_plugin_health(
        &self,
        id: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.health_handler else {
            let _ = outbound_tx
                .send(WireFrame::ok_result(
                    id,
                    json!({
                        "ok": true,
                        "plugin_id": self.config.plugin_id,
                        "version": self.config.version,
                    }),
                ))
                .await;
            return;
        };

        let handler = Arc::clone(handler);
        let req_token = session_shutdown.child_token();
        let id_key = id.as_ref().and_then(WireIdKey::from_value);
        if let Some(ref key) = id_key {
            let mut guard = in_flight.lock().await;
            guard.insert(key.clone(), req_token.clone());
        }

        let out_tx = outbound_tx.clone();
        let in_flight_ref = Arc::clone(in_flight);
        // Spawn off the read loop so slow custom health probes never block inbound frames.
        tokio::spawn(async move {
            let resp = tokio::select! {
                () = req_token.cancelled() => {
                    WireFrame::err_result(id, rpc_code::CANCELLED, "health probe cancelled")
                }
                outcome = handler() => match outcome {
                    Ok(val) => WireFrame::ok_result(id, val),
                    Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
                }
            };
            if let Some(ref key) = id_key {
                let mut guard = in_flight_ref.lock().await;
                guard.remove(key);
            }
            let _ = out_tx.send(resp).await;
        });
    }

    async fn handle_tool_invoke(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing tool.invoke params",
                ))
                .await;
            return;
        };
        let invoke: WireToolInvokeParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid tool.invoke params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let Some(registered) = self.tools.get(&invoke.tool_name) else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    format!("tool '{}' not registered", invoke.tool_name),
                ))
                .await;
            return;
        };

        let handler = Arc::clone(&registered.handler);
        spawn_tracked_rpc(
            id,
            outbound_tx,
            in_flight,
            session_shutdown,
            move |cancel| async move {
                let res = handler(invoke, cancel).await?;
                serde_json::to_value(res)
                    .map_err(|err| SdkError::Protocol(format!("serialize tool result: {err}")))
            },
        )
        .await;
    }

    async fn handle_http_invoke(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.http_handler else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    "http.invoke handler not registered",
                ))
                .await;
            return;
        };
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing http.invoke params",
                ))
                .await;
            return;
        };
        let invoke: WireHttpInvokeParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid http.invoke params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let handler = Arc::clone(handler);
        spawn_tracked_rpc(
            id,
            outbound_tx,
            in_flight,
            session_shutdown,
            move |cancel| async move {
                let res = handler(invoke, cancel).await?;
                serde_json::to_value(res)
                    .map_err(|err| SdkError::Protocol(format!("serialize http result: {err}")))
            },
        )
        .await;
    }

    async fn handle_channel_outbound(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.channel_outbound_handler else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    "channel.outbound handler not registered",
                ))
                .await;
            return;
        };
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing channel.outbound params",
                ))
                .await;
            return;
        };
        let invoke: WireChannelOutboundParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid channel.outbound params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let handler = Arc::clone(handler);
        spawn_tracked_rpc(
            id,
            outbound_tx,
            in_flight,
            session_shutdown,
            move |cancel| async move {
                let res = handler(invoke, cancel).await?;
                serde_json::to_value(res).map_err(|err| {
                    SdkError::Protocol(format!("serialize channel.outbound ack: {err}"))
                })
            },
        )
        .await;
    }

    async fn handle_widget_resolve(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.widget_resolve_handler else {
            if self.custom_rpc_handlers.contains_key(WIDGET_RESOLVE_METHOD) {
                self.handle_custom_rpc(
                    WIDGET_RESOLVE_METHOD,
                    id,
                    params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
                return;
            }
            if id.is_some() {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::METHOD_NOT_FOUND,
                        "widget.resolve handler not registered",
                    ))
                    .await;
            }
            return;
        };
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing widget.resolve params",
                ))
                .await;
            return;
        };
        let invoke: WireWidgetResolveParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid widget.resolve params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let handler = Arc::clone(handler);
        spawn_tracked_rpc(
            id,
            outbound_tx,
            in_flight,
            session_shutdown,
            move |cancel| async move { handler(invoke, cancel).await },
        )
        .await;
    }

    async fn handle_custom_rpc(
        &self,
        method: &str,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(handler) = self.custom_rpc_handlers.get(method) else {
            if id.is_some() {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::METHOD_NOT_FOUND,
                        format!("method '{method}' not found"),
                    ))
                    .await;
            }
            return;
        };

        let handler = Arc::clone(handler);
        let payload = params.unwrap_or(Value::Null);
        spawn_tracked_rpc(
            id,
            outbound_tx,
            in_flight,
            session_shutdown,
            move |cancel| async move { handler(payload, cancel).await },
        )
        .await;
    }
}

async fn spawn_tracked_rpc<F, Fut>(
    id: Option<Value>,
    outbound_tx: &mpsc::Sender<WireFrame>,
    in_flight: &InFlightTasks,
    session_shutdown: &CancellationToken,
    work: F,
) where
    F: FnOnce(CancellationToken) -> Fut + Send + 'static,
    Fut: Future<Output = Result<Value, SdkError>> + Send + 'static,
{
    let req_token = session_shutdown.child_token();
    let id_key = id.as_ref().and_then(WireIdKey::from_value);
    if let Some(ref key) = id_key {
        let mut guard = in_flight.lock().await;
        guard.insert(key.clone(), req_token.clone());
    }

    let out_tx = outbound_tx.clone();
    let in_flight_ref = Arc::clone(in_flight);
    tokio::spawn(async move {
        let outcome = work(req_token).await;
        if let Some(ref key) = id_key {
            let mut guard = in_flight_ref.lock().await;
            guard.remove(key);
        }
        if id.is_none() {
            return;
        }
        let frame = match outcome {
            Ok(val) => WireFrame::ok_result(id, val),
            Err(SdkError::Cancelled) => {
                WireFrame::err_result(id, rpc_code::CANCELLED, "request cancelled")
            }
            Err(SdkError::Rpc { code, message }) => WireFrame::err_result(id, code, message),
            Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
        };
        let _ = out_tx.send(frame).await;
    });
}
