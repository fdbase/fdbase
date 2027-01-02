//! ADR-0009 Remote Connect HTTP API routes (`/api/v1/connect/*`).

use std::sync::Arc;

use axum::extract::{OriginalUri, Path, Query, State, ws::WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header::HOST};
use axum::{
    Json, Router,
    response::Response,
    routing::{get, post, put},
};
use fdbase_connect_proto::{
    FDBASE_SIG_HEADER, MAX_FRAME_PAYLOAD_BYTES, MIN_CLIENT_VERSION, PROTOCOL_VERSION, RouteMode,
    check_version_floor,
};
use fdbase_proto::{AppError, dto::connect::*};
use serde::Deserialize;
use serde_json::Value;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::connect_channel::run_direct_channel_ws;
use crate::error::ApiResult;
use crate::routes::setup_sas::{
    DeviceExitMode, DeviceExitRequest, DeviceExitResponse, sas_approve, sas_commit, sas_reveal,
};
use crate::state::AppState;

#[utoipa::path(get, path = "/api/v1/connect/status", tag = "Connect", security(("bearer_auth" = [])), responses((status = 200, body = ConnectStatusResponse)))]
pub async fn get_connect_status(
    State(s): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
) -> ApiResult<Json<ConnectStatusResponse>> {
    Ok(Json(s.require_services()?.connect.get_status(&p).await?))
}

#[utoipa::path(put, path = "/api/v1/connect/drivers/{id}", tag = "Connect", security(("bearer_auth" = [])), params(("id" = String, Path)), request_body = UpdateConnectDriverRequest, responses((status = 200, body = ConnectDriverView)))]
pub async fn update_connect_driver(
    State(s): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<String>,
    Json(req): Json<UpdateConnectDriverRequest>,
) -> ApiResult<Json<ConnectDriverView>> {
    let svc = s.require_services()?;
    Ok(Json(svc.connect.update_driver(&p, &id, req).await?))
}

#[utoipa::path(get, path = "/api/v1/connect/devices", tag = "Connect", security(("bearer_auth" = [])), responses((status = 200, body = AuthorizedDeviceListResponse)))]
pub async fn list_connect_devices(
    State(s): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
) -> ApiResult<Json<AuthorizedDeviceListResponse>> {
    Ok(Json(s.require_services()?.connect.list_devices(&p).await?))
}

#[utoipa::path(post, path = "/api/v1/connect/devices/{id}/exit", tag = "Connect", security(("bearer_auth" = [])), params(("id" = Uuid, Path)), request_body = DeviceExitRequest, responses((status = 200, body = DeviceExitResponse)))]
pub async fn exit_connect_device(
    State(s): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<Uuid>,
    Json(req): Json<DeviceExitRequest>,
) -> ApiResult<Json<DeviceExitResponse>> {
    let svc = s.require_services()?;
    let full = matches!(req.mode, DeviceExitMode::FullRevoke);
    let (sc, dkr, sd, rrp) = svc.connect.exit_device(&p, id, full).await?;
    let _ = svc.sas_store.exit_device(&p, id, req.mode);
    if full {
        let _ = s.connect_hub.revoke_device(id);
    }
    Ok(Json(DeviceExitResponse {
        device_id: id,
        mode: req.mode,
        session_cleared: sc,
        device_key_retained: dkr,
        sse_disconnected: sd,
        requires_re_pair: rrp,
    }))
}

#[utoipa::path(post, path = "/api/v1/connect/pair", tag = "Connect", security(("bearer_auth" = [])), responses((status = 201, body = ConnectPairResponse)))]
pub async fn create_connect_pair(
    State(s): State<AppState>,
    AuthPrincipal(p): AuthPrincipal,
    body: Option<Json<Value>>,
) -> ApiResult<(StatusCode, Json<ConnectPairResponse>)> {
    let ttl = body.and_then(|Json(v)| v["ttl_secs"].as_i64());
    let res = s.require_services()?.connect.create_pair(&p, ttl).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ConnectChannelQuery {
    pub route_mode: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/connect/channel", tag = "Connect", params(ConnectChannelQuery), responses((status = 101, description = "E2EE channel"), (status = 400), (status = 401), (status = 403)))]
pub async fn connect_channel_ws(
    State(s): State<AppState>,
    Query(q): Query<ConnectChannelQuery>,
    h: HeaderMap,
    OriginalUri(uri): OriginalUri,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    let hdr = |k: &str| h.get(k).and_then(|v| v.to_str().ok());
    let sig = hdr(FDBASE_SIG_HEADER).ok_or_else(|| AppError::Unauthorized("missing sig".into()))?;
    let auth = hdr(HOST.as_str()).ok_or_else(|| AppError::BadRequest("missing Host".into()))?;
    if let Some(cv) = hdr("x-fdbase-client-version") {
        check_version_floor(
            PROTOCOL_VERSION,
            cv,
            PROTOCOL_VERSION,
            MIN_CLIENT_VERSION,
            "upgrade",
        )
        .map_err(|e| AppError::BadRequest(e.to_string()))?;
    }
    let pq = uri.path_and_query().map_or(uri.path(), |x| x.as_str());
    let peer = s
        .connect_hub
        .verify_and_authorize_sig(sig, "GET", auth, pq)
        .await?;
    let rm = match q.route_mode.as_deref().map(str::trim) {
        Some("direct_lan") => RouteMode::DirectLan,
        Some("direct_tailscale") => RouteMode::DirectTailscale,
        Some("relay") => RouteMode::Relay,
        _ => RouteMode::DirectWss,
    };
    let (hub, sd, lim) = (
        Arc::clone(&s.connect_hub),
        s.shutdown.child_token(),
        MAX_FRAME_PAYLOAD_BYTES + 128,
    );
    Ok(ws
        .max_frame_size(lim)
        .max_message_size(lim)
        .on_upgrade(move |sock| run_direct_channel_ws(sock, hub, peer, rm, sd)))
}

pub fn router() -> Router<AppState> {
    Router::new().nest(
        "/api/v1/connect",
        Router::new()
            .route("/channel", get(connect_channel_ws))
            .route("/status", get(get_connect_status))
            .route("/drivers/{id}", put(update_connect_driver))
            .route("/devices", get(list_connect_devices))
            .route("/devices/{id}/exit", post(exit_connect_device))
            .route("/pair", post(create_connect_pair))
            .route("/sas/commit", post(sas_commit))
            .route("/sas/{grant_id}/reveal", post(sas_reveal))
            .route("/sas/{grant_id}/approve", post(sas_approve)),
    )
}
