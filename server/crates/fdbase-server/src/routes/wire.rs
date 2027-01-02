//! Wire v2 JSON-RPC 2.0 WebSocket plugin endpoint (`GET /api/v1/ext/wire/ws`),
//! connected external plugin listing (`GET /api/v1/ext/plugins`), and plugin HTTP
//! invocation bridge (`POST /api/v1/ext/plugins/{plugin_id}/http`).

use std::sync::Arc;

use axum::Json;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::Response;
use fdbase_ext::{
    MAX_WIRE_FRAME_BYTES, WireFrame, WireHttpInvokeParams, WireHttpInvokeResult, WireHub,
    WirePluginInfo,
};
use fdbase_proto::{AppError, ErrorBody, Role};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const WIRE_OUTBOUND_CAPACITY: usize = 64;

/// Optional query parameters for `GET /api/v1/ext/wire/ws`.
#[derive(Debug, Default, Deserialize)]
pub struct WireWsQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub plugin_id: Option<String>,
}

/// Upgrades an authenticated Admin/Owner connection to a Wire v2 JSON-RPC 2.0 WebSocket session.
///
/// Supports `Authorization: Bearer <token>`, `X-FDBase-Plugin-Token: <token>`, or `?token=<token>`.
/// External plugins send `plugin.register` (or legacy `wire.register`) to expose dynamic tools and
/// automatically have all registered tools removed in LIFO order when the WebSocket closes.
#[utoipa::path(
    get,
    path = "/api/v1/ext/wire/ws",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    params(
        ("token" = Option<String>, Query, description = "Optional Bearer token for WebSocket clients"),
        ("plugin_id" = Option<String>, Query, description = "Optional bound plugin slug to prevent cross-slug registration hijacking")
    ),
    responses(
        (status = 101, description = "Switching Protocols to Wire v2 JSON-RPC 2.0 WebSocket"),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden (Admin or Owner required)", body = ErrorBody)
    )
)]
pub async fn wire_ws(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<WireWsQuery>,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    if !matches!(principal.role, Role::Owner | Role::Admin) {
        return Err(AppError::Forbidden(
            "admin or owner role is required to connect Wire v2 external plugins".into(),
        )
        .into());
    }

    let services = state.require_services()?;
    let wire = Arc::clone(&services.wire);
    let shutdown = state.shutdown.child_token();
    let bound_plugin_id = query
        .plugin_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(ws
        .max_frame_size(MAX_WIRE_FRAME_BYTES)
        .max_message_size(MAX_WIRE_FRAME_BYTES)
        .on_upgrade(move |socket| handle_wire_socket(socket, wire, bound_plugin_id, shutdown)))
}

/// Lists all currently connected Wire v2 external plugins and their registered tools.
#[utoipa::path(
    get,
    path = "/api/v1/ext/plugins",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Connected Wire v2 external plugins", body = [WirePluginInfo]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_plugins(
    State(state): State<AppState>,
    AuthPrincipal(_principal): AuthPrincipal,
) -> ApiResult<Json<Vec<WirePluginInfo>>> {
    let services = state.require_services()?;
    Ok(Json(services.wire.list_plugins().await))
}

/// Proxies an authenticated `http.invoke` RPC request to a connected Wire v2 external plugin.
#[utoipa::path(
    post,
    path = "/api/v1/ext/plugins/{plugin_id}/http",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    params(
        ("plugin_id" = String, Path, description = "Connected Wire v2 plugin identifier")
    ),
    request_body = WireHttpInvokeParams,
    responses(
        (status = 200, description = "HTTP response returned by the connected plugin", body = WireHttpInvokeResult),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin not connected", body = ErrorBody)
    )
)]
pub async fn invoke_plugin_http(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(plugin_id): Path<String>,
    Json(req): Json<WireHttpInvokeParams>,
) -> ApiResult<Json<WireHttpInvokeResult>> {
    if !matches!(principal.role, Role::Owner | Role::Admin | Role::Member) {
        return Err(AppError::Forbidden(
            "insufficient role to invoke Wire v2 plugin HTTP endpoint".into(),
        )
        .into());
    }
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, &plugin_id)
        .await?;
    let res = services.wire.invoke_http(&plugin_id, req).await?;
    Ok(Json(res))
}

async fn handle_wire_socket(
    socket: WebSocket,
    wire: Arc<WireHub>,
    bound_plugin_id: Option<String>,
    shutdown: CancellationToken,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<WireFrame>(WIRE_OUTBOUND_CAPACITY);
    let mut session_plugin_id: Option<String> = None;

    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => {
                let _ = ws_tx.send(Message::Close(None)).await;
                break;
            }
            maybe_out = outbound_rx.recv() => {
                let Some(frame) = maybe_out else {
                    break;
                };
                if let Ok(text) = serde_json::to_string(&frame)
                    && ws_tx.send(Message::Text(text.into())).await.is_err()
                {
                    break;
                }
            }
            maybe_in = ws_rx.next() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        if text.len() > MAX_WIRE_FRAME_BYTES {
                            let err_frame = WireFrame::err_result(
                                None,
                                -32600,
                                format!("wire frame exceeds maximum size of {MAX_WIRE_FRAME_BYTES} bytes"),
                            );
                            if let Ok(serialized) = serde_json::to_string(&err_frame) {
                                let _ = ws_tx.send(Message::Text(serialized.into())).await;
                            }
                            let _ = ws_tx.send(Message::Close(None)).await;
                            break;
                        }
                        let response = match serde_json::from_str::<WireFrame>(&text) {
                            Ok(frame) => {
                                wire.handle_incoming_frame_bound(
                                    &mut session_plugin_id,
                                    bound_plugin_id.as_deref(),
                                    &outbound_tx,
                                    frame,
                                )
                                .await
                            }
                            Err(err) => Some(WireFrame::err_result(
                                None,
                                -32700,
                                format!("invalid JSON-RPC 2.0 frame: {err}"),
                            )),
                        };
                        if let Some(reply) = response
                            && let Ok(serialized) = serde_json::to_string(&reply)
                            && ws_tx.send(Message::Text(serialized.into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_) | Message::Binary(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                }
            }
        }
    }

    if let Some(plugin_id) = session_plugin_id {
        let _ = wire.disconnect_plugin(&plugin_id).await;
    }
}
