//! Axum authentication extractors for Bearer tokens and SSE query-parameter tokens.

use axum::extract::FromRequestParts;
use axum::http::HeaderMap;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use fdbase_proto::{AppError, Principal};

use crate::error::ApiError;
use crate::state::AppState;

const EVENTS_STREAM_PATH: &str = "/api/v1/events/stream";
const WIRE_WS_PATH: &str = "/api/v1/ext/wire/ws";
const COMPUTE_NODES_PREFIX: &str = "/api/v1/compute-nodes/";
const COMPUTE_NODES_WS_SUFFIX: &str = "/ws";
const INBOUND_MCP_PATH: &str = "/api/v1/mcp";
const PLUGIN_TOKEN_HEADER: &str = "x-fdbase-plugin-token";

fn is_compute_node_ws_path(path: &str) -> bool {
    path.starts_with(COMPUTE_NODES_PREFIX) && path.ends_with(COMPUTE_NODES_WS_SUFFIX)
}

/// Authenticated [`Principal`] extracted from `Authorization: Bearer <token>`,
/// `X-FDBase-Plugin-Token` on `GET /api/v1/ext/wire/ws`, or `?token=<token>`
/// on `GET /api/v1/events/stream` and `GET /api/v1/ext/wire/ws`.
#[derive(Debug, Clone)]
pub struct AuthPrincipal(pub Principal);

/// Raw bearer token extracted from the request (used by `POST /api/v1/auth/logout`).
#[derive(Debug, Clone)]
pub struct AuthToken(pub String);

impl FromRequestParts<AppState> for AuthPrincipal {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let services = state.require_services()?;
        let token = extract_token_from_parts(parts)?;
        // Reverse inbound MCP (`POST /api/v1/mcp`) accepts read-only API tokens for
        // `initialize`, `ping`, `tools/list`, and read-only `tools/call`; write-risk
        // `tools/call` re-validates write scope inside the handler.
        let is_write = if parts.uri.path() == INBOUND_MCP_PATH {
            false
        } else {
            parts.uri.path() == WIRE_WS_PATH
                || is_compute_node_ws_path(parts.uri.path())
                || !matches!(
                    parts.method,
                    axum::http::Method::GET
                        | axum::http::Method::HEAD
                        | axum::http::Method::OPTIONS
                )
        };
        let principal = services
            .core
            .auth
            .authenticate_token_for_method(&token, is_write)
            .await?;
        Ok(Self(principal))
    }
}

impl FromRequestParts<AppState> for AuthToken {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_token_from_parts(parts)?;
        Ok(Self(token))
    }
}

fn extract_token_from_parts(parts: &Parts) -> Result<String, AppError> {
    if let Some(raw_header) = parts
        .headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        && let Some(token) = parse_bearer_header(raw_header)
    {
        return Ok(token.to_string());
    }

    if parts.uri.path() == WIRE_WS_PATH
        && let Some(raw_plugin_header) = parts
            .headers
            .get(PLUGIN_TOKEN_HEADER)
            .and_then(|v| v.to_str().ok())
        && let Some(token) = parse_plugin_token_header(raw_plugin_header)
    {
        return Ok(token.to_string());
    }

    if (matches!(parts.uri.path(), EVENTS_STREAM_PATH | WIRE_WS_PATH)
        || is_compute_node_ws_path(parts.uri.path()))
        && let Some(query) = parts.uri.query()
        && let Some(token) = extract_query_param(query, "token")
        && !token.is_empty()
    {
        return Ok(token);
    }

    Err(AppError::Unauthorized(
        "missing or invalid bearer token".into(),
    ))
}

fn parse_plugin_token_header(header_value: &str) -> Option<&str> {
    let trimmed = header_value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(token) = parse_bearer_header(trimmed) {
        return Some(token);
    }
    (!trimmed.contains(char::is_whitespace)).then_some(trimmed)
}

fn parse_bearer_header(header_value: &str) -> Option<&str> {
    let trimmed = header_value.trim();
    let (scheme, token) = trimmed.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let clean = token.trim();
    (!clean.is_empty()).then_some(clean)
}

fn extract_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k == key {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Extracts optional `(user_agent, ip_addr)` metadata from incoming HTTP request headers.
#[must_use]
pub fn extract_client_metadata(headers: &HeaderMap) -> (Option<String>, Option<String>) {
    let user_agent = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let ip_addr = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    (user_agent, ip_addr)
}
