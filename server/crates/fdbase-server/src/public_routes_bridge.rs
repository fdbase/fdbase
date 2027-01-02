//! Unauthenticated `host.public_routes` HTTP bridge (`/p/{plugin_slug}` and
//! `/p/{plugin_slug}/{*rest}`) mounted outside authenticated user extractors (ADR-0013 P2b).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::{Bytes, to_bytes};
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use chrono::{DateTime, Utc};
use fdbase_core::plugins::PluginService;
use fdbase_ext::{WireHttpInvokeParams, WireHttpInvokeResult, WireHub};
use fdbase_platform::db::DbPool;
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::public_routes::{
    BindingStatus, BoxFuture, MatchedRouteCandidate, PreflightDecision, PublicExtensionRecord,
    PublicRateLimiter, PublicRouteBinding, PublicRouteError, PublicRouteGuardConfig,
    PublicRouteInvoker, PublicRouteStore, RateLimitDecision, RateLimitPolicy, RateLimitProfile,
    build_sanitized_forward_headers, classify_preflight_and_crawler,
    compute_sliding_window_decision, extract_client_ip, extract_manifest_public_route_prefixes,
    hash_client_ip, is_valid_plugin_slug, match_public_route_candidates, sanitize_public_subpath,
    sanitize_upstream_response, sliding_window_slots,
};
use crate::state::AppState;

/// Clock hook enabling deterministic time control in sliding-window tests.
pub type ClockFn = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

fn col_err(table: &str, col: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("read {table}.{col}: {err}"))
}

fn internal_503(context: &str, target: &str, err: &AppError) -> Response {
    tracing::error!(error = format!("{err:#}"), target, context);
    PublicRouteError::ServiceUnavailable.into_response()
}

/// Atomic PG17 sliding-window rate limiter backed by `plugin_public_rate_limits`.
#[derive(Debug, Clone)]
pub struct PgPublicRateLimiter {
    db: DbPool,
}

impl PgPublicRateLimiter {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }
}

impl PublicRateLimiter for PgPublicRateLimiter {
    fn check_and_record<'a>(
        &'a self,
        scope_key: &'a str,
        policy: RateLimitPolicy,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<RateLimitDecision, AppError>> {
        Box::pin(async move {
            let (curr_key, prev_key, curr_start, curr_expires, elapsed_secs) =
                sliding_window_slots(scope_key, policy, now);
            let cap = i32::try_from(policy.max_requests.saturating_add(1)).unwrap_or(i32::MAX);
            let row = sqlx::query(
                r#"
                WITH prev AS (
                    SELECT hit_count FROM plugin_public_rate_limits
                    WHERE bucket_key = $1 AND expires_at > $2
                ),
                curr AS (
                    INSERT INTO plugin_public_rate_limits (bucket_key, window_start, hit_count, expires_at)
                    VALUES ($3, $4, 1, $5)
                    ON CONFLICT (bucket_key) DO UPDATE SET
                        hit_count = CASE
                            WHEN plugin_public_rate_limits.expires_at <= $2 THEN 1
                            ELSE LEAST(plugin_public_rate_limits.hit_count + 1, $6)
                        END,
                        window_start = CASE
                            WHEN plugin_public_rate_limits.expires_at <= $2 THEN EXCLUDED.window_start
                            ELSE plugin_public_rate_limits.window_start
                        END,
                        expires_at = EXCLUDED.expires_at
                    RETURNING hit_count
                )
                SELECT
                    (SELECT hit_count FROM curr) AS curr_hits,
                    COALESCE((SELECT hit_count FROM prev), 0) AS prev_hits
                "#,
            )
            .bind(&prev_key)
            .bind(now)
            .bind(&curr_key)
            .bind(curr_start)
            .bind(curr_expires)
            .bind(cap)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| AppError::Internal(format!("rate-limit upsert: {e}")))?;

            let curr_i32: i32 = row
                .try_get("curr_hits")
                .map_err(|e| col_err("plugin_public_rate_limits", "curr_hits", e))?;
            let prev_i32: i32 = row
                .try_get("prev_hits")
                .map_err(|e| col_err("plugin_public_rate_limits", "prev_hits", e))?;
            Ok(compute_sliding_window_decision(
                u32::try_from(curr_i32.max(0)).unwrap_or(u32::MAX),
                u32::try_from(prev_i32.max(0)).unwrap_or(u32::MAX),
                elapsed_secs,
                policy,
            ))
        })
    }
}

/// Production PG17 implementation of [`PublicRouteStore`].
#[derive(Debug, Clone)]
pub struct PgPublicRouteStore {
    db: DbPool,
    plugins: PluginService,
}

impl PgPublicRouteStore {
    #[must_use]
    pub const fn new(db: DbPool, plugins: PluginService) -> Self {
        Self { db, plugins }
    }
}

impl PublicRouteStore for PgPublicRouteStore {
    fn find_extension_by_slug<'a>(
        &'a self,
        slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicExtensionRecord>, AppError>> {
        Box::pin(async move {
            let row = sqlx::query(
                "SELECT id, slug, manifest_json FROM installed_extensions WHERE slug = $1 LIMIT 1",
            )
            .bind(slug)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| AppError::Internal(format!("query installed_extensions: {e}")))?;
            let Some(row) = row else { return Ok(None) };
            Ok(Some(PublicExtensionRecord {
                id: row
                    .try_get("id")
                    .map_err(|e| col_err("installed_extensions", "id", e))?,
                slug: row
                    .try_get("slug")
                    .map_err(|e| col_err("installed_extensions", "slug", e))?,
                manifest_json: row
                    .try_get("manifest_json")
                    .map_err(|e| col_err("installed_extensions", "manifest_json", e))?,
            }))
        })
    }

    fn find_binding<'a>(
        &'a self,
        plugin_id: &'a str,
        plugin_slug: &'a str,
        route_prefix: &'a str,
        resource_slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicRouteBinding>, AppError>> {
        Box::pin(async move {
            let with_slash = if route_prefix == "/" {
                "/".to_string()
            } else {
                format!("{route_prefix}/")
            };
            let row = sqlx::query(
                r#"
                SELECT id, plugin_id, route_prefix, resource_slug, org_id, space_id,
                       rate_limit_profile, status
                FROM plugin_public_route_bindings
                WHERE (plugin_id = $1 OR plugin_id = $2)
                  AND (route_prefix = $3 OR route_prefix = $4)
                  AND resource_slug = $5
                LIMIT 1
                "#,
            )
            .bind(plugin_id)
            .bind(plugin_slug)
            .bind(route_prefix)
            .bind(&with_slash)
            .bind(resource_slug)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| AppError::Internal(format!("query plugin_public_route_bindings: {e}")))?;
            let Some(row) = row else { return Ok(None) };
            let t = "plugin_public_route_bindings";
            let org_uuid: Uuid = row.try_get("org_id").map_err(|e| col_err(t, "org_id", e))?;
            let space_uuid: Uuid = row
                .try_get("space_id")
                .map_err(|e| col_err(t, "space_id", e))?;
            let profile: String = row
                .try_get("rate_limit_profile")
                .map_err(|e| col_err(t, "rate_limit_profile", e))?;
            let status: String = row.try_get("status").map_err(|e| col_err(t, "status", e))?;
            Ok(Some(PublicRouteBinding {
                id: row.try_get("id").map_err(|e| col_err(t, "id", e))?,
                plugin_id: row
                    .try_get("plugin_id")
                    .map_err(|e| col_err(t, "plugin_id", e))?,
                route_prefix: row
                    .try_get("route_prefix")
                    .map_err(|e| col_err(t, "route_prefix", e))?,
                resource_slug: row
                    .try_get("resource_slug")
                    .map_err(|e| col_err(t, "resource_slug", e))?,
                org_id: OrgId::from_uuid(org_uuid),
                space_id: SpaceId::from_uuid(space_uuid),
                rate_limit_profile: RateLimitProfile::from_db_str(&profile),
                status: BindingStatus::from_db_str(&status),
            }))
        })
    }

    fn is_plugin_enabled<'a>(
        &'a self,
        org_id: OrgId,
        space_id: SpaceId,
        plugin_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async move {
            self.plugins
                .is_plugin_enabled(org_id, Some(space_id), plugin_id)
                .await
        })
    }
}

/// Production [`WireHub`] adapter implementing [`PublicRouteInvoker`].
#[derive(Debug, Clone)]
pub struct WirePublicRouteInvoker {
    wire: Arc<WireHub>,
}

impl WirePublicRouteInvoker {
    #[must_use]
    pub const fn new(wire: Arc<WireHub>) -> Self {
        Self { wire }
    }
}

impl PublicRouteInvoker for WirePublicRouteInvoker {
    fn invoke_http<'a>(
        &'a self,
        plugin_id: &'a str,
        plugin_slug: &'a str,
        req: WireHttpInvokeParams,
    ) -> BoxFuture<'a, Result<WireHttpInvokeResult, AppError>> {
        Box::pin(async move {
            match self.wire.invoke_http(plugin_id, req.clone()).await {
                Ok(res) => Ok(res),
                Err(AppError::NotFound(_)) if plugin_slug != plugin_id => {
                    self.wire.invoke_http(plugin_slug, req).await
                }
                Err(err) => Err(err),
            }
        })
    }
}

/// Orchestrates the 4-layer security pipeline and forwards allowed anonymous public route
/// requests to the target plugin via [`PublicRouteInvoker`].
pub struct PublicRouteBridge {
    config: PublicRouteGuardConfig,
    store: Arc<dyn PublicRouteStore>,
    limiter: Arc<dyn PublicRateLimiter>,
    invoker: Arc<dyn PublicRouteInvoker>,
    clock: ClockFn,
}

impl PublicRouteBridge {
    #[must_use]
    pub fn new(
        config: PublicRouteGuardConfig,
        store: Arc<dyn PublicRouteStore>,
        limiter: Arc<dyn PublicRateLimiter>,
        invoker: Arc<dyn PublicRouteInvoker>,
    ) -> Self {
        Self {
            config,
            store,
            limiter,
            invoker,
            clock: Arc::new(Utc::now),
        }
    }

    #[must_use]
    pub fn with_clock(mut self, clock: ClockFn) -> Self {
        self.clock = clock;
        self
    }

    /// Reads the bounded request body and runs the fail-closed 4-layer guard pipeline.
    pub async fn handle_axum_request(
        &self,
        plugin_slug: &str,
        rest: Option<&str>,
        req: Request,
    ) -> Response {
        let peer_addr = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0);
        let (parts, body) = req.into_parts();
        let Ok(bytes) = to_bytes(body, self.config.max_body_bytes.saturating_add(1)).await else {
            return PublicRouteError::PayloadTooLarge.into_response();
        };
        if bytes.len() > self.config.max_body_bytes {
            return PublicRouteError::PayloadTooLarge.into_response();
        }
        self.handle_request(
            plugin_slug,
            rest,
            parts.method,
            &parts.uri,
            &parts.headers,
            peer_addr,
            bytes,
        )
        .await
    }

    // reason: central security pipeline accepts explicit request parts for direct unit testing
    #[allow(clippy::too_many_arguments)]
    pub async fn handle_request(
        &self,
        plugin_slug: &str,
        rest: Option<&str>,
        method: Method,
        uri: &Uri,
        headers: &HeaderMap,
        peer_addr: Option<SocketAddr>,
        body: Bytes,
    ) -> Response {
        if !is_valid_plugin_slug(plugin_slug) {
            return PublicRouteError::NotFound.into_response();
        }
        let Some(normalized_path) = sanitize_public_subpath(rest) else {
            return PublicRouteError::NotFound.into_response();
        };
        if !matches!(
            method,
            Method::GET
                | Method::HEAD
                | Method::OPTIONS
                | Method::POST
                | Method::PUT
                | Method::PATCH
                | Method::DELETE
        ) {
            return PublicRouteError::MethodNotAllowed.into_response();
        }
        if body.len() > self.config.max_body_bytes {
            return PublicRouteError::PayloadTooLarge.into_response();
        }

        let ext = match self.store.find_extension_by_slug(plugin_slug).await {
            Ok(Some(record)) => record,
            Ok(None) => return PublicRouteError::NotFound.into_response(),
            Err(err) => return internal_503("extension lookup failed", plugin_slug, &err),
        };

        let prefixes = extract_manifest_public_route_prefixes(&ext.manifest_json);
        let candidates = match_public_route_candidates(&normalized_path, &prefixes);
        if candidates.is_empty() {
            return PublicRouteError::NotFound.into_response();
        }

        let binding = match self
            .resolve_open_binding(&ext.id, &ext.slug, &candidates)
            .await
        {
            Ok(Some(b)) => b,
            Ok(None) => return PublicRouteError::NotFound.into_response(),
            Err(err) => return internal_503("binding lookup failed", &ext.id, &err),
        };

        match self
            .store
            .is_plugin_enabled(binding.org_id, binding.space_id, &ext.id)
            .await
        {
            Ok(true) => {}
            Ok(false) => return PublicRouteError::NotFound.into_response(),
            Err(err) => return internal_503("enablement check failed", &ext.id, &err),
        }

        // Layer 1: Trusted-proxy client IP extraction + salted SHA-256 one-way hash.
        let ip_hash = hash_client_ip(
            extract_client_ip(peer_addr, headers, &self.config.trusted_proxies),
            &self.config.ip_hash_salt,
        );

        // Layer 3 (pre-check): Block crawler state-changing requests immediately.
        let preflight = classify_preflight_and_crawler(&method, headers);
        if preflight == PreflightDecision::BlockCrawlerMutation {
            return PublicRouteError::Forbidden.into_response();
        }

        // Layer 2: Per-IP-hash sliding-window rate limit on plugin_public_rate_limits.
        let now = (self.clock)();
        let ip_scope = format!("pub:{}:{}:{ip_hash}", ext.id, binding.resource_slug);
        match self
            .limiter
            .check_and_record(&ip_scope, binding.rate_limit_profile.policy(), now)
            .await
        {
            Ok(d) if d.allowed => {}
            Ok(d) => {
                return PublicRouteError::RateLimited {
                    retry_after_secs: d.retry_after_secs,
                }
                .into_response();
            }
            Err(err) => return internal_503("rate limiter failed", &ext.id, &err),
        }

        // Layer 3 (read-only preflights & link-preview bots): never invoke plugin / create session.
        match preflight {
            PreflightDecision::OptionsNoContent => return build_options_preflight_response(),
            PreflightDecision::HeadReadOnly => return build_head_read_only_response(),
            PreflightDecision::CrawlerReadOnlyMetadata => {
                return build_crawler_metadata_response(headers, &ext.slug, &binding.resource_slug);
            }
            PreflightDecision::BlockCrawlerMutation => {
                return PublicRouteError::Forbidden.into_response();
            }
            PreflightDecision::Forward => {}
        }

        // Layer 3 (Space quota breaker): enforce per-Space hourly request budget.
        let quota_scope = format!("quota:space:{}:{}", binding.org_id, binding.space_id);
        let quota_policy = RateLimitPolicy {
            max_requests: self.config.space_hourly_quota,
            window_secs: 3600,
        };
        match self
            .limiter
            .check_and_record(&quota_scope, quota_policy, now)
            .await
        {
            Ok(d) if d.allowed => {}
            Ok(_) => {
                tracing::warn!(plugin_id = %ext.id, space_id = %binding.space_id, "space public quota exceeded");
                return PublicRouteError::ServiceUnavailable.into_response();
            }
            Err(err) => return internal_503("space quota check failed", &ext.id, &err),
        }

        let body_str = if body.is_empty() {
            None
        } else {
            match String::from_utf8(body.to_vec()) {
                Ok(s) => Some(s),
                Err(_) => return PublicRouteError::BadRequest.into_response(),
            }
        };

        let invoke_req = WireHttpInvokeParams {
            method: method.as_str().to_string(),
            path: normalized_path,
            query: parse_query_params(uri.query()),
            headers: build_sanitized_forward_headers(
                headers,
                binding.space_id,
                &ip_hash,
                &binding.route_prefix,
                &binding.resource_slug,
            ),
            body: body_str,
        };

        // Layer 4: Strictly redact any upstream/Wire error or non-2xx response.
        match self
            .invoker
            .invoke_http(&ext.id, &ext.slug, invoke_req)
            .await
        {
            Ok(upstream) => sanitize_upstream_response(upstream, self.config.max_response_bytes),
            Err(err) => internal_503("upstream Wire invocation failed", &ext.id, &err),
        }
    }

    async fn resolve_open_binding(
        &self,
        plugin_id: &str,
        plugin_slug: &str,
        candidates: &[MatchedRouteCandidate],
    ) -> Result<Option<PublicRouteBinding>, AppError> {
        for cand in candidates {
            if let Some(binding) = self
                .store
                .find_binding(
                    plugin_id,
                    plugin_slug,
                    &cand.route_prefix,
                    &cand.resource_slug,
                )
                .await?
                && binding.status == BindingStatus::Open
            {
                return Ok(Some(binding));
            }
        }
        Ok(None)
    }
}

fn parse_query_params(raw_query: Option<&str>) -> HashMap<String, String> {
    raw_query.map_or_else(HashMap::new, |q| {
        url::form_urlencoded::parse(q.as_bytes())
            .into_owned()
            .collect()
    })
}

fn build_options_preflight_response() -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut().insert(
        header::ALLOW,
        HeaderValue::from_static("GET, HEAD, POST, OPTIONS"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn build_head_read_only_response() -> Response {
    let mut resp = StatusCode::OK.into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn build_crawler_metadata_response(
    headers: &HeaderMap,
    plugin_slug: &str,
    resource_slug: &str,
) -> Response {
    let wants_html = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|accept| accept.to_ascii_lowercase().contains("text/html"));
    if wants_html {
        let html = format!(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\" />\
             <meta property=\"og:type\" content=\"website\" />\
             <meta property=\"og:title\" content=\"FDBase Public Link\" />\
             <meta name=\"robots\" content=\"noindex, nofollow\" />\
             <title>{} / {}</title></head>\
             <body><main><p>Open this link in a browser to continue.</p></main></body></html>",
            escape_html(plugin_slug),
            escape_html(resource_slug)
        );
        let mut resp = (StatusCode::OK, html).into_response();
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=300"),
        );
        return resp;
    }
    let mut resp = (
        StatusCode::OK,
        axum::Json(json!({"status": "open", "read_only": true})),
    )
        .into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    resp
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Mounts `/p/{plugin_slug}` and `/p/{plugin_slug}/{*rest}` onto [`AppState`] outside auth.
pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/p/{plugin_slug}", any(handle_app_root))
        .route("/p/{plugin_slug}/{*rest}", any(handle_app_sub))
}

/// Builds a standalone Axum [`Router`] backed by a custom [`PublicRouteBridge`] (for router tests).
pub fn build_public_routes_router(bridge: Arc<PublicRouteBridge>) -> Router {
    Router::new()
        .route("/p/{plugin_slug}", any(handle_bridge_root))
        .route("/p/{plugin_slug}/{*rest}", any(handle_bridge_sub))
        .with_state(bridge)
}

async fn handle_bridge_root(
    State(b): State<Arc<PublicRouteBridge>>,
    Path(slug): Path<String>,
    req: Request,
) -> Response {
    b.handle_axum_request(&slug, None, req).await
}

async fn handle_bridge_sub(
    State(b): State<Arc<PublicRouteBridge>>,
    Path((slug, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    b.handle_axum_request(&slug, Some(&rest), req).await
}

async fn handle_app_root(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    req: Request,
) -> Response {
    dispatch_app_request(&state, &slug, None, req).await
}

async fn handle_app_sub(
    State(state): State<AppState>,
    Path((slug, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    dispatch_app_request(&state, &slug, Some(&rest), req).await
}

async fn dispatch_app_request(
    state: &AppState,
    plugin_slug: &str,
    rest: Option<&str>,
    req: Request,
) -> Response {
    let Ok(services) = state.require_services() else {
        return PublicRouteError::NotFound.into_response();
    };
    let bridge = PublicRouteBridge::new(
        PublicRouteGuardConfig::from_env(),
        Arc::new(PgPublicRouteStore::new(
            services.core.db.clone(),
            services.core.plugins.clone(),
        )),
        Arc::new(PgPublicRateLimiter::new(services.core.db.clone())),
        Arc::new(WirePublicRouteInvoker::new(Arc::clone(&services.wire))),
    );
    bridge.handle_axum_request(plugin_slug, rest, req).await
}
