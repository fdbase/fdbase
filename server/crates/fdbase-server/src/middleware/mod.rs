//! HTTP security middleware: allowlist CORS and response security / SPA CSP headers.

use std::sync::Arc;

use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, Method, header};
use axum::middleware::Next;
use axum::response::Response;
use tower_http::cors::{AllowOrigin, CorsLayer};

const SPA_CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";

const LOCAL_EXACT_ORIGINS: &[&str] = &[
    "http://localhost",
    "https://localhost",
    "http://127.0.0.1",
    "http://[::1]",
    "tauri://localhost",
    "app://localhost",
    "capacitor://localhost",
    "fdb-app://workbench",
    "fdb-app://shell",
];

const LOCAL_PORT_PREFIXES: &[&str] = &[
    "http://localhost:",
    "https://localhost:",
    "http://127.0.0.1:",
    "http://[::1]:",
];

/// Builds a strict allowlist [`CorsLayer`] permitting common local development / desktop app
/// origins plus any explicitly configured `extra_origins` (normalized by trimming whitespace and
/// trailing slashes). Unknown origins receive no `Access-Control-Allow-Origin` header.
pub fn build_cors_layer(extra_origins: &[String]) -> CorsLayer {
    let normalized_extra: Arc<Vec<String>> = Arc::new(
        extra_origins
            .iter()
            .map(|origin| origin.trim().trim_end_matches('/').to_string())
            .filter(|origin| !origin.is_empty())
            .collect(),
    );

    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin: &HeaderValue, _req| {
            let Ok(raw) = origin.to_str() else {
                return false;
            };
            let normalized = raw.trim().trim_end_matches('/');
            is_allowed_local_origin(normalized)
                || normalized_extra.iter().any(|allowed| allowed == normalized)
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderName::from_static("last-event-id"),
            HeaderName::from_static("x-request-id"),
            HeaderName::from_static("x-fdbase-plugin-token"),
            HeaderName::from_static("x-fdbase-bootstrap-token"),
        ])
        .allow_credentials(true)
}

fn is_allowed_local_origin(origin: &str) -> bool {
    if LOCAL_EXACT_ORIGINS.contains(&origin) {
        return true;
    }
    for prefix in LOCAL_PORT_PREFIXES {
        if let Some(port) = origin.strip_prefix(prefix)
            && !port.is_empty()
            && port.parse::<u16>().is_ok()
        {
            return true;
        }
    }
    false
}

/// Attaches baseline HTTP security headers to every response and a strict SPA
/// `Content-Security-Policy` to `text/html` responses.
pub async fn security_headers(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    let headers = response.headers_mut();

    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );

    let is_html = headers
        .get(header::CONTENT_TYPE)
        .and_then(|val| val.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/html"));
    if is_html {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(SPA_CONTENT_SECURITY_POLICY),
        );
    }

    response
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use fdbase_platform::PlatformConfig;
    use tower::ServiceExt;

    use crate::build_router_stateless;

    fn router_with_cors(
        cors_env: Option<&str>,
    ) -> Result<axum::Router, Box<dyn std::error::Error>> {
        let config = PlatformConfig::from_lookup(|key| {
            if key == "FDBASE_CORS_ORIGINS" {
                cors_env.map(str::to_string)
            } else {
                None
            }
        })?;
        Ok(build_router_stateless(config))
    }

    #[tokio::test]
    async fn cors_blocks_unknown_origins_on_simple_and_preflight_requests()
    -> Result<(), Box<dyn std::error::Error>> {
        let app = router_with_cors(None)?;

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .header(header::ORIGIN, "https://evil.example")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none()
        );

        let preflight = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/api/v1/auth/login")
                    .header(header::ORIGIN, "https://evil.example")
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                    .body(Body::empty())?,
            )
            .await?;
        assert!(
            preflight
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none()
        );

        let spoofed = app
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .header(header::ORIGIN, "http://localhost.evil.example")
                    .body(Body::empty())?,
            )
            .await?;
        assert!(
            spoofed
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none()
        );

        Ok(())
    }

    #[tokio::test]
    async fn cors_allows_local_and_configured_origins() -> Result<(), Box<dyn std::error::Error>> {
        let app = router_with_cors(Some("https://app.fdbase.example/"))?;

        let local_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .header(header::ORIGIN, "http://localhost:5173")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(
            local_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("http://localhost:5173")
        );
        assert_eq!(
            local_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );

        for desktop_origin in ["fdb-app://workbench", "fdb-app://shell"] {
            let desktop_resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri("/healthz")
                        .header(header::ORIGIN, desktop_origin)
                        .body(Body::empty())?,
                )
                .await?;
            assert_eq!(
                desktop_resp
                    .headers()
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|v| v.to_str().ok()),
                Some(desktop_origin)
            );
        }

        let configured_resp = app
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .header(header::ORIGIN, "https://app.fdbase.example")
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(
            configured_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("https://app.fdbase.example")
        );

        Ok(())
    }

    #[tokio::test]
    async fn security_headers_applied_to_json_and_csp_applied_to_html()
    -> Result<(), Box<dyn std::error::Error>> {
        let app = router_with_cors(None)?;

        let health = app
            .clone()
            .oneshot(Request::builder().uri("/healthz").body(Body::empty())?)
            .await?;
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(
            health
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            health
                .headers()
                .get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        assert_eq!(
            health
                .headers()
                .get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );
        assert_eq!(
            health
                .headers()
                .get("permissions-policy")
                .and_then(|v| v.to_str().ok()),
            Some("camera=(), microphone=(), geolocation=()")
        );
        assert!(
            health
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .is_none()
        );

        let html = app
            .oneshot(Request::builder().uri("/").body(Body::empty())?)
            .await?;
        assert_eq!(html.status(), StatusCode::OK);
        let csp = html
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(csp.contains("object-src 'none'"));

        Ok(())
    }
}
