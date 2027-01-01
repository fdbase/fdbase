//! Multi-client compatibility handshake, unified shell bootstrap, single-use
//! SHA-256 pairing codes & web tickets, and compute-node heartbeat / WS bridge.

use std::str::FromStr;
use std::sync::Arc;

use axum::Json;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Duration, Utc};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::auth::{OrgSummary, UserSummary};
use fdbase_proto::dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    PairCodeCreateResponse, PairCodePreviewRequest, PairCodePreviewResponse, PairCodeRedeemRequest,
    PairCodeRedeemResponse, ShellBootstrapResponse, WebTicketCreateResponse,
    WebTicketRedeemRequest, WebTicketRedeemResponse,
};
use fdbase_proto::{
    AppError, ErrorBody, OrgId, Principal, Role, SessionId, SpaceId, SpaceRole, UserStatus,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use utoipa::IntoParams;

use crate::auth::{AuthPrincipal, extract_client_metadata};
use crate::compat_state::{
    API_VERSION, COMPUTE_NODE_HEARTBEAT_INTERVAL_SECS, COMPUTE_NODE_PROTOCOL_VERSION,
    CompatRuntimeState, NodeRpcErrorBody, NodeRpcResponse, SINGLE_USE_TTL_SECS, SingleUseGrant,
    current_min_client_version, evaluate_client_headers, generate_random_secret,
    require_any_editor_space_for_org, validate_compute_node_slug,
};
use crate::error::ApiResult;
use crate::routes::auth::load_user_and_org;
use crate::state::{AppState, RuntimeServices};

const MAX_COMPUTE_WS_FRAME_BYTES: usize = 1024 * 1024;
const SESSION_TTL_HOURS: i64 = 24 * 7;
const HEADER_SERVER_VERSION: &str = "x-fdbase-server-version";
const HEADER_CLIENT_COMPATIBLE: &str = "x-fdbase-client-compatible";

const SUPPORTED_FEATURES: &[&str] = &[
    "auth.pair_codes",
    "auth.web_ticket",
    "chat.messages.post_sse",
    "compute_nodes.ws_jsonrpc",
    "events.sse.since_rev",
    "mcp.bidirectional",
    "mobile.tone_ir.v2",
    "plugins.space_overrides",
    "wire.v2",
];

/// Optional query parameters for `/api/v1/capabilities` and `/api/v1/shell/bootstrap`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct CapabilitiesQuery {
    /// Optional space ID to resolve per-space plugin overrides.
    pub space_id: Option<SpaceId>,
}

/// Optional query parameters for `GET /api/v1/compute-nodes/{slug}/ws`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ComputeNodeWsQuery {
    /// Optional Bearer token for WebSocket clients unable to set `Authorization`.
    #[serde(default)]
    pub token: Option<String>,
}

fn build_capabilities_payload(
    headers: &HeaderMap,
    space_id: Option<SpaceId>,
    enabled_plugins: Vec<String>,
) -> ClientCapabilitiesResponse {
    let min_client_version = current_min_client_version();
    let (client_compatible, update_required, required_min_version) =
        evaluate_client_headers(headers, &min_client_version);
    ClientCapabilitiesResponse {
        server_version: env!("CARGO_PKG_VERSION").to_string(),
        api_version: API_VERSION.to_string(),
        min_client_version,
        space_id,
        enabled_plugins,
        features: SUPPORTED_FEATURES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        client_compatible,
        update_required,
        required_min_version,
    }
}

async fn issue_session_for_grant(
    services: &RuntimeServices,
    grant: SingleUseGrant,
    user_agent: Option<&str>,
    ip_addr: Option<&str>,
) -> Result<(String, DateTime<Utc>, UserSummary, OrgSummary), AppError> {
    let (user, org) = load_user_and_org(services, grant.user_id, grant.org_id).await?;
    if user.status != UserStatus::Active {
        return Err(AppError::Forbidden("user account is disabled".into()));
    }

    let session_id = SessionId::new();
    let expires_at = Utc::now() + Duration::hours(SESSION_TTL_HOURS);
    let principal = Principal {
        user_id: user.id,
        org_id: user.org_id,
        role: user.role,
        email: user.email.clone(),
        display_name: user.display_name.clone(),
        session_id,
    };
    let token = services.core.auth.sign_jwt(&principal, expires_at)?;
    let token_hash = AuthService::hash_token(&token);

    sqlx::query(
        r"
        INSERT INTO sessions (id, user_id, org_id, token_hash, user_agent, ip_addr, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ",
    )
    .bind(session_id.as_uuid())
    .bind(user.id.as_uuid())
    .bind(user.org_id.as_uuid())
    .bind(&token_hash)
    .bind(user_agent)
    .bind(ip_addr)
    .bind(expires_at)
    .execute(services.core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed persisting redeemed session: {err}")))?;

    Ok((token, expires_at, user, org))
}

/// Returns server version, minimum compatible client versions, features, and enabled plugins.
#[utoipa::path(
    get,
    path = "/api/v1/capabilities",
    tag = "Compatibility",
    security(("bearer_auth" = [])),
    params(CapabilitiesQuery),
    responses(
        (status = 200, description = "Server capabilities and client compatibility status", body = ClientCapabilitiesResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn get_capabilities(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<CapabilitiesQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let services = state.require_services()?;
    let plugin_list = services
        .core
        .plugins
        .list_plugins(&principal, query.space_id)
        .await?;
    let enabled_plugins: Vec<String> = plugin_list
        .plugins
        .into_iter()
        .filter(|p| p.enabled)
        .map(|p| p.id)
        .collect();

    let payload = build_capabilities_payload(&headers, query.space_id, enabled_plugins);
    let mut resp = Json(&payload).into_response();
    if let Ok(ver) = HeaderValue::from_str(&payload.server_version) {
        resp.headers_mut().insert(HEADER_SERVER_VERSION, ver);
    }
    resp.headers_mut().insert(
        HEADER_CLIENT_COMPATIBLE,
        HeaderValue::from_static(if payload.client_compatible {
            "true"
        } else {
            "false"
        }),
    );
    Ok(resp)
}

/// Returns unified authenticated bootstrap state (user, org, spaces, capabilities, enabled plugins).
#[utoipa::path(
    get,
    path = "/api/v1/shell/bootstrap",
    tag = "Compatibility",
    security(("bearer_auth" = [])),
    params(CapabilitiesQuery),
    responses(
        (status = 200, description = "Unified shell bootstrap payload", body = ShellBootstrapResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn shell_bootstrap(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<CapabilitiesQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ShellBootstrapResponse>> {
    let services = state.require_services()?;
    let (user, org) = load_user_and_org(services, principal.user_id, principal.org_id).await?;
    let spaces = services.core.spaces.list_spaces(&principal).await?;
    let default_space_id = spaces
        .iter()
        .find(|s| s.is_default)
        .or_else(|| spaces.first())
        .map(|s| s.id);
    let target_space_id = query.space_id.or(default_space_id);

    let plugin_list = services
        .core
        .plugins
        .list_plugins(&principal, target_space_id)
        .await?;
    let enabled_plugins: Vec<_> = plugin_list
        .plugins
        .into_iter()
        .filter(|p| p.enabled)
        .collect();
    let enabled_plugin_ids: Vec<String> = enabled_plugins.iter().map(|p| p.id.clone()).collect();
    let capabilities = build_capabilities_payload(&headers, target_space_id, enabled_plugin_ids);
    let current_rev = services.core.events.current_rev();

    Ok(Json(ShellBootstrapResponse {
        user,
        org,
        spaces,
        default_space_id,
        capabilities,
        enabled_plugins,
        current_rev,
    }))
}

/// Issues a cryptographically random single-use pairing code (120s TTL, stored as SHA-256 only).
#[utoipa::path(
    post,
    path = "/api/v1/auth/pair-codes",
    tag = "Compatibility",
    security(("bearer_auth" = [])),
    responses(
        (status = 201, description = "Single-use pairing code created", body = PairCodeCreateResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 429, description = "Too many pending pair codes", body = ErrorBody)
    )
)]
pub async fn create_pair_code(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<(StatusCode, Json<PairCodeCreateResponse>)> {
    let _services = state.require_services()?;
    let raw_code = generate_random_secret("fdb_pc_", 24);
    let expires_at = Utc::now() + Duration::seconds(SINGLE_USE_TTL_SECS);
    state
        .compat
        .store_pair_code(
            &raw_code,
            SingleUseGrant {
                user_id: principal.user_id,
                org_id: principal.org_id,
                expires_at,
            },
        )
        .await?;

    Ok((
        StatusCode::CREATED,
        Json(PairCodeCreateResponse {
            code: raw_code,
            expires_at,
            ttl_seconds: SINGLE_USE_TTL_SECS as u64,
        }),
    ))
}

/// Masks an organization/instance/user label for safe unauthenticated pairing preview.
fn mask_preview_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some((local, domain)) = trimmed.split_once('@') {
        return format!("{}@{domain}", mask_preview_segment(local));
    }
    mask_preview_segment(trimmed)
}

fn mask_preview_segment(segment: &str) -> String {
    let chars: Vec<char> = segment.chars().collect();
    match chars.len() {
        0 => String::new(),
        1 => "*".to_string(),
        2 => format!("{}*", chars[0]),
        3..=5 => format!("{}***{}", chars[0], chars[chars.len() - 1]),
        _ => format!(
            "{}{}***{}{}",
            chars[0],
            chars[1],
            chars[chars.len() - 2],
            chars[chars.len() - 1]
        ),
    }
}

fn resolve_preview_origin(headers: &HeaderMap) -> String {
    if let Some(origin) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return origin.to_string();
    }
    if let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let scheme = if host.starts_with("127.0.0.1") || host.starts_with("localhost") {
            "http"
        } else {
            "https"
        };
        return format!("{scheme}://{host}");
    }
    String::new()
}

/// Read-only, non-consuming preview of a single-use pairing code.
///
/// Repeated calls return desensitized organization/instance metadata, remaining TTL, and a
/// 6-digit verification fingerprint without consuming the code.
#[utoipa::path(
    post,
    path = "/api/v1/auth/pair-codes/preview",
    tag = "Compatibility",
    request_body = PairCodePreviewRequest,
    responses(
        (status = 200, description = "Non-consuming pairing code preview", body = PairCodePreviewResponse),
        (status = 401, description = "Invalid, expired, or already redeemed pair code", body = ErrorBody),
        (status = 403, description = "Account disabled", body = ErrorBody)
    )
)]
pub async fn preview_pair_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PairCodePreviewRequest>,
) -> ApiResult<Json<PairCodePreviewResponse>> {
    let services = state.require_services()?;
    let grant = state.compat.peek_pair_code(&req.code).await?;
    let (user, org) = load_user_and_org(services, grant.user_id, grant.org_id).await?;
    if user.status != UserStatus::Active {
        return Err(AppError::Forbidden("user account is disabled".into()).into());
    }
    let remaining_secs = (grant.expires_at - Utc::now()).num_seconds().max(0) as u64;
    let masked_org = mask_preview_label(&org.name);
    let masked_user = mask_preview_label(&user.email);
    let masked_display = mask_preview_label(&user.display_name);
    let fingerprint = CompatRuntimeState::pair_code_verification_fingerprint(&req.code);

    Ok(Json(PairCodePreviewResponse {
        org_name: masked_org.clone(),
        instance_name: masked_org,
        origin: resolve_preview_origin(&headers),
        username: masked_user,
        display_name: masked_display,
        expires_at: grant.expires_at,
        ttl_seconds: remaining_secs,
        verification_fingerprint: fingerprint,
    }))
}

/// Consumes a single-use pairing code immediately and issues a fresh Bearer session token.
#[utoipa::path(
    post,
    path = "/api/v1/auth/pair-codes/redeem",
    tag = "Compatibility",
    request_body = PairCodeRedeemRequest,
    responses(
        (status = 200, description = "Pairing code redeemed for session", body = PairCodeRedeemResponse),
        (status = 401, description = "Invalid, expired, or already redeemed pair code", body = ErrorBody),
        (status = 403, description = "Account disabled", body = ErrorBody)
    )
)]
pub async fn redeem_pair_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PairCodeRedeemRequest>,
) -> ApiResult<Json<PairCodeRedeemResponse>> {
    let services = state.require_services()?;
    let grant = state.compat.consume_pair_code(&req.code).await?;
    let (header_ua, ip_addr) = extract_client_metadata(&headers);
    let device_ua = req
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|name| {
            match req
                .platform
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(plat) => format!("fdbase-pair/{plat} ({name})"),
                None => format!("fdbase-pair ({name})"),
            }
        })
        .or(header_ua);

    let (token, expires_at, user, org) =
        issue_session_for_grant(services, grant, device_ua.as_deref(), ip_addr.as_deref()).await?;
    Ok(Json(PairCodeRedeemResponse {
        token,
        expires_at,
        user,
        org,
    }))
}

/// Issues a cryptographically random single-use web handoff ticket (120s TTL, SHA-256 only).
#[utoipa::path(
    post,
    path = "/api/v1/auth/web-ticket",
    tag = "Compatibility",
    security(("bearer_auth" = [])),
    responses(
        (status = 201, description = "Single-use web ticket created", body = WebTicketCreateResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 429, description = "Too many pending web tickets", body = ErrorBody)
    )
)]
pub async fn create_web_ticket(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<(StatusCode, Json<WebTicketCreateResponse>)> {
    let _services = state.require_services()?;
    let raw_ticket = generate_random_secret("fdb_wt_", 32);
    let expires_at = Utc::now() + Duration::seconds(SINGLE_USE_TTL_SECS);
    state
        .compat
        .store_web_ticket(
            &raw_ticket,
            SingleUseGrant {
                user_id: principal.user_id,
                org_id: principal.org_id,
                expires_at,
            },
        )
        .await?;

    Ok((
        StatusCode::CREATED,
        Json(WebTicketCreateResponse {
            ticket: raw_ticket,
            expires_at,
            ttl_seconds: SINGLE_USE_TTL_SECS as u64,
        }),
    ))
}

/// Consumes a single-use web ticket immediately and issues a fresh Bearer session token.
#[utoipa::path(
    post,
    path = "/api/v1/auth/web-ticket/redeem",
    tag = "Compatibility",
    request_body = WebTicketRedeemRequest,
    responses(
        (status = 200, description = "Web ticket redeemed for session", body = WebTicketRedeemResponse),
        (status = 401, description = "Invalid, expired, or already redeemed web ticket", body = ErrorBody),
        (status = 403, description = "Account disabled", body = ErrorBody)
    )
)]
pub async fn redeem_web_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<WebTicketRedeemRequest>,
) -> ApiResult<Json<WebTicketRedeemResponse>> {
    let services = state.require_services()?;
    let grant = state.compat.consume_web_ticket(&req.ticket).await?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let (token, expires_at, user, org) =
        issue_session_for_grant(services, grant, user_agent.as_deref(), ip_addr.as_deref()).await?;

    Ok(Json(WebTicketRedeemResponse {
        token,
        expires_at,
        user,
        org,
    }))
}

/// Records an authenticated compute-node heartbeat and returns server cadence metadata.
#[utoipa::path(
    post,
    path = "/api/v1/compute-nodes/heartbeat",
    tag = "ComputeNodes",
    security(("bearer_auth" = [])),
    request_body = ComputeNodeHeartbeatRequest,
    responses(
        (status = 200, description = "Compute node heartbeat acknowledged", body = ComputeNodeHeartbeatResponse),
        (status = 400, description = "Invalid compute node slug", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden (requires editor/admin role and node ownership)", body = ErrorBody)
    )
)]
pub async fn compute_node_heartbeat(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ComputeNodeHeartbeatRequest>,
) -> ApiResult<Json<ComputeNodeHeartbeatResponse>> {
    let services = state.require_services()?;
    let slug = validate_compute_node_slug(&req.slug)?;
    require_any_editor_space_for_org(services.core.db.pool(), &principal).await?;
    let now = Utc::now();
    let protocol_version = state
        .compat
        .record_heartbeat(&principal, slug.clone(), &req, now)
        .await?;

    Ok(Json(ComputeNodeHeartbeatResponse {
        slug,
        org_id: principal.org_id,
        status: "online".to_string(),
        protocol_version,
        server_time: now,
        heartbeat_interval_secs: COMPUTE_NODE_HEARTBEAT_INTERVAL_SECS,
    }))
}

#[derive(Debug, Deserialize)]
struct ComputeRpcRequest {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct ComputeRpcResponse {
    jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ComputeRpcError>,
}

#[derive(Debug, Serialize)]
struct ComputeRpcError {
    code: i32,
    message: String,
}

impl ComputeRpcResponse {
    fn ok(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    fn err(id: Option<Value>, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(ComputeRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

/// Upgrades an authenticated compute-node connection to a JSON-RPC 2.0 WebSocket bridge.
///
/// Supports `Authorization: Bearer <token>` or `?token=<token>` and handles JSON-RPC 2.0
/// `node.register_capabilities`, `heartbeat` / `node.heartbeat`, `ping` / `node.ping`, and
/// `echo` / `node.echo` frames.
#[utoipa::path(
    get,
    path = "/api/v1/compute-nodes/{slug}/ws",
    tag = "ComputeNodes",
    security(("bearer_auth" = [])),
    params(
        ("slug" = String, Path, description = "Compute node slug"),
        ComputeNodeWsQuery
    ),
    responses(
        (status = 101, description = "Switching Protocols to compute-node JSON-RPC 2.0 WebSocket"),
        (status = 400, description = "Invalid compute node slug", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden (requires editor/admin role and node ownership)", body = ErrorBody)
    )
)]
pub async fn compute_node_ws(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(slug): Path<String>,
    Query(_query): Query<ComputeNodeWsQuery>,
    RawQuery(raw_query): RawQuery,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    let services = state.require_services()?;
    let clean_slug = validate_compute_node_slug(&slug)?;
    let mut authorized_space_ids = Vec::new();
    if let Some(qs) = raw_query.as_deref() {
        for pair in qs.split('&') {
            let Some((key, raw_val)) = pair.split_once('=') else {
                continue;
            };
            if key == "space_id" || key == "space_ids" {
                for part in raw_val
                    .split([',', '%'])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let cleaned = part
                        .strip_prefix("2C")
                        .or_else(|| part.strip_prefix("2c"))
                        .unwrap_or(part);
                    if cleaned.is_empty() {
                        continue;
                    }
                    let sid = SpaceId::from_str(cleaned).map_err(|err| {
                        AppError::BadRequest(format!(
                            "invalid space_id '{cleaned}' in query: {err}"
                        ))
                    })?;
                    if !authorized_space_ids.contains(&sid) {
                        authorized_space_ids.push(sid);
                    }
                }
            }
        }
    }
    if authorized_space_ids.is_empty() && !matches!(principal.role, Role::Owner | Role::Admin) {
        return Err(AppError::Forbidden(
            "non-admin compute node connections must specify authorized space_id(s)".into(),
        )
        .into());
    }
    for sid in &authorized_space_ids {
        services
            .core
            .spaces
            .require_space_access(&principal, *sid, SpaceRole::Editor)
            .await?;
    }
    state
        .compat
        .check_ws_connect_allowed(&principal, &clean_slug)
        .await?;
    let compat = Arc::clone(&state.compat);
    let shutdown = state.shutdown.child_token();

    Ok(ws
        .max_frame_size(MAX_COMPUTE_WS_FRAME_BYTES)
        .max_message_size(MAX_COMPUTE_WS_FRAME_BYTES)
        .on_upgrade(move |socket| {
            handle_compute_node_socket(
                socket,
                compat,
                principal,
                authorized_space_ids,
                clean_slug,
                shutdown,
            )
        }))
}

#[derive(Debug, Deserialize)]
struct InboundRpcResponseFrame {
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<InboundRpcErrorFrame>,
}

#[derive(Debug, Deserialize)]
struct InboundRpcErrorFrame {
    code: i32,
    message: String,
    #[serde(default)]
    data: Option<Value>,
}

async fn handle_compute_node_socket(
    socket: WebSocket,
    compat: Arc<CompatRuntimeState>,
    principal: Principal,
    authorized_space_ids: Vec<SpaceId>,
    slug: String,
    shutdown: CancellationToken,
) {
    let org_id = principal.org_id;
    let (out_tx, mut out_rx) = mpsc::channel::<String>(64);
    let (mut ws_tx, mut ws_rx) = socket.split();
    let Ok(session_id) = compat
        .register_ws_session(&principal, &slug, authorized_space_ids, out_tx)
        .await
    else {
        let _ = ws_tx.send(Message::Close(None)).await;
        return;
    };

    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => {
                let _ = ws_tx.send(Message::Close(None)).await;
                break;
            }
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(frame_text) => {
                        if ws_tx.send(Message::Text(frame_text.into())).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            maybe_in = ws_rx.next() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        if try_resolve_inbound_rpc_response(&compat, org_id, &slug, session_id, &text).await {
                            continue;
                        }
                        let reply = dispatch_compute_rpc(&compat, org_id, &slug, session_id, &text).await;
                        if let Ok(serialized) = serde_json::to_string(&reply)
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
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }
    }

    compat
        .unregister_ws_session(org_id, &slug, session_id)
        .await;
}

async fn try_resolve_inbound_rpc_response(
    compat: &CompatRuntimeState,
    org_id: OrgId,
    slug: &str,
    session_id: u64,
    raw_text: &str,
) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
        return false;
    };
    if val.get("method").is_some() {
        return false;
    }
    let Ok(resp) = serde_json::from_value::<InboundRpcResponseFrame>(val) else {
        return false;
    };
    let Some(id_val) = resp.id else {
        return false;
    };
    let req_id = id_val
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| id_val.to_string());
    compat.touch_ws_node(org_id, slug, session_id, None).await;
    let body = NodeRpcResponse {
        result: resp.result,
        error: resp.error.map(|e| NodeRpcErrorBody {
            code: e.code,
            message: e.message,
            data: e.data,
        }),
    };
    compat
        .resolve_ws_response(org_id, slug, Some(session_id), &req_id, body)
        .await
}

async fn dispatch_compute_rpc(
    compat: &CompatRuntimeState,
    org_id: OrgId,
    slug: &str,
    session_id: u64,
    raw_text: &str,
) -> ComputeRpcResponse {
    if raw_text.len() > MAX_COMPUTE_WS_FRAME_BYTES {
        return ComputeRpcResponse::err(
            None,
            -32600,
            format!("frame exceeds maximum size of {MAX_COMPUTE_WS_FRAME_BYTES} bytes"),
        );
    }

    let req: ComputeRpcRequest = match serde_json::from_str(raw_text) {
        Ok(parsed) => parsed,
        Err(err) => {
            return ComputeRpcResponse::err(None, -32700, format!("invalid JSON-RPC frame: {err}"));
        }
    };

    if req.jsonrpc.as_deref().is_some_and(|v| v != "2.0") {
        return ComputeRpcResponse::err(req.id, -32600, "jsonrpc version must be \"2.0\"");
    }

    let now = Utc::now();
    match req.method.as_str() {
        "ping" | "node.ping" => {
            compat.touch_ws_node(org_id, slug, session_id, None).await;
            ComputeRpcResponse::ok(
                req.id,
                json!({
                    "pong": true,
                    "slug": slug,
                    "server_time": now,
                }),
            )
        }
        "heartbeat" | "node.heartbeat" => {
            compat.touch_ws_node(org_id, slug, session_id, None).await;
            ComputeRpcResponse::ok(
                req.id,
                json!({
                    "ok": true,
                    "slug": slug,
                    "status": "online",
                    "protocol_version": COMPUTE_NODE_PROTOCOL_VERSION,
                    "server_time": now,
                    "heartbeat_interval_secs": COMPUTE_NODE_HEARTBEAT_INTERVAL_SECS,
                }),
            )
        }
        "echo" | "node.echo" => {
            compat.touch_ws_node(org_id, slug, session_id, None).await;
            ComputeRpcResponse::ok(
                req.id,
                json!({
                    "slug": slug,
                    "echo": req.params,
                }),
            )
        }
        "node.register_capabilities" => {
            let tags = req
                .params
                .get("capabilities")
                .and_then(|c| c.get("tags"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect::<Vec<_>>()
                });
            compat.touch_ws_node(org_id, slug, session_id, tags).await;
            ComputeRpcResponse::ok(
                req.id,
                json!({
                    "ok": true,
                    "slug": slug,
                    "protocol_version": COMPUTE_NODE_PROTOCOL_VERSION,
                }),
            )
        }
        other => ComputeRpcResponse::err(req.id, -32601, format!("method '{other}' not found")),
    }
}
