//! Local desktop zero-config bootstrap session endpoint (`POST /api/v1/local/bootstrap-session`).

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use fdbase_proto::dto::auth::AuthResponse;
use fdbase_proto::{AppError, ErrorBody};

use crate::auth::extract_client_metadata;
use crate::error::ApiResult;
use crate::state::AppState;

const BOOTSTRAP_TOKEN_HEADER: &str = "x-fdbase-bootstrap-token";

/// Exchanges the one-time local desktop bootstrap token for a standard Owner JWT session.
///
/// Only enabled when the server is running in `fdbase local` mode with a configured bootstrap
/// token. Enforces loopback-only `Host` header validation (anti-DNS-Rebinding) and constant-time
/// token verification.
#[utoipa::path(
    post,
    path = "/api/v1/local/bootstrap-session",
    tag = "Local",
    responses(
        (status = 200, description = "Issued local owner JWT session", body = AuthResponse),
        (status = 401, description = "Missing or invalid bootstrap token", body = ErrorBody),
        (status = 403, description = "Non-loopback Host header rejected", body = ErrorBody),
        (status = 404, description = "Local bootstrap endpoint disabled", body = ErrorBody)
    )
)]
pub async fn bootstrap_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<AuthResponse>> {
    let Some(expected_token) = state.local_bootstrap_token.as_deref() else {
        return Err(AppError::NotFound("local bootstrap endpoint is disabled".into()).into());
    };

    let host_header = headers
        .get(header::HOST)
        .and_then(|val| val.to_str().ok())
        .unwrap_or("");
    if !is_loopback_host(host_header) {
        return Err(AppError::Forbidden(
            "Host header must be a loopback address (127.0.0.1, [::1], or localhost)".into(),
        )
        .into());
    }

    let provided_token = headers
        .get(BOOTSTRAP_TOKEN_HEADER)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if provided_token.is_empty()
        || !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes())
    {
        return Err(AppError::Unauthorized("invalid local bootstrap token".into()).into());
    }

    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .auth
        .issue_local_owner_session(user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok(Json(resp))
}

/// Validates that an HTTP `Host` header strictly targets a loopback authority
/// (`127.0.0.1`, `127.0.0.1:<port>`, `[::1]`, `[::1]:<port>`, `localhost`, `localhost:<port>`).
pub(crate) fn is_loopback_host(raw_host: &str) -> bool {
    let host = raw_host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if host == "127.0.0.1" || host == "[::1]" || host == "localhost" {
        return true;
    }
    for prefix in ["127.0.0.1:", "[::1]:", "localhost:"] {
        if let Some(port_str) = host.strip_prefix(prefix) {
            return !port_str.is_empty() && port_str.parse::<u16>().is_ok();
        }
    }
    false
}

/// Constant-time byte slice equality check to prevent timing side-channels on token verification.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use fdbase_platform::PlatformConfig;
    use tower::ServiceExt;

    use super::*;
    use crate::build_router;

    #[test]
    fn loopback_host_check_blocks_dns_rebinding_hosts() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.0.0.1:8080"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("[::1]:54321"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("localhost:3000"));
        assert!(is_loopback_host("LOCALHOST:8080"));

        assert!(!is_loopback_host(""));
        assert!(!is_loopback_host("evil.example"));
        assert!(!is_loopback_host("127.0.0.1.evil.example:8080"));
        assert!(!is_loopback_host("localhost.evil.example"));
        assert!(!is_loopback_host("192.168.1.10:8080"));
        assert!(!is_loopback_host("127.0.0.1:notaport"));
        assert!(!is_loopback_host("127.0.0.1:"));
    }

    #[test]
    fn constant_time_eq_compares_bytes_accurately() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
        assert!(constant_time_eq(b"", b""));
    }

    #[tokio::test]
    async fn bootstrap_endpoint_enforces_disabled_host_and_token_guards()
    -> Result<(), Box<dyn std::error::Error>> {
        let config = PlatformConfig::from_lookup(|_| None)?;

        // 1. Disabled by default (non-local mode) -> 404.
        let disabled_app = build_router(AppState::stateless(config.clone()));
        let resp = disabled_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "127.0.0.1:8080")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);

        // 2. Enabled in local mode -> non-loopback Host rejected with 403.
        let token = "a".repeat(64);
        let enabled_app =
            build_router(AppState::stateless(config).with_local_bootstrap_token(Some(token)));
        let bad_host = enabled_app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "rebind.evil.example:8080")
                    .header(BOOTSTRAP_TOKEN_HEADER, "a".repeat(64))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

        // 3. Valid loopback Host + wrong token -> 401.
        let bad_token = enabled_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/local/bootstrap-session")
                    .header(header::HOST, "127.0.0.1:8080")
                    .header(BOOTSTRAP_TOKEN_HEADER, "b".repeat(64))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(bad_token.status(), StatusCode::UNAUTHORIZED);

        Ok(())
    }
}
