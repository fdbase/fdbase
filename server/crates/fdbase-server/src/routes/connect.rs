//! ADR-0009 Remote Connect HTTP API routes (`/api/v1/connect/*`).

use axum::extract::{Path, State};
use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post, put},
};
use fdbase_proto::dto::connect::*;
use serde_json::Value;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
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

pub fn router() -> Router<AppState> {
    Router::new().nest(
        "/api/v1/connect",
        Router::new()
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
