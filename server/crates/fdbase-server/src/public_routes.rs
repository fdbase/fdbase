//! Core 4-layer security guard engine for `host.public_routes` anonymous plugin endpoints
//! (ADR-0013 P2b): trusted-proxy IP extraction + SHA-256 hashing, sliding-window rate limiting,
//! crawler/preflight blocking, and strict respondent error redaction.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::OnceLock;

use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use fdbase_core::auth::AuthService;
use fdbase_ext::{WireHttpInvokeParams, WireHttpInvokeResult};
use fdbase_proto::{AppError, OrgId, SpaceId};
use rand::RngCore;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use uuid::Uuid;

pub const DEFAULT_PUBLIC_MAX_BODY_BYTES: usize = 1024 * 1024;
pub const DEFAULT_PUBLIC_MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_SPACE_HOURLY_QUOTA: u32 = 10_000;

pub const HEADER_PUBLIC_SPACE_ID: &str = "X-FDBase-Public-Space-Id";
pub const HEADER_CLIENT_IP_HASH: &str = "X-FDBase-Client-Ip-Hash";
pub const HEADER_PUBLIC_RESOURCE_SLUG: &str = "X-FDBase-Public-Resource-Slug";
pub const HEADER_PUBLIC_ROUTE_PREFIX: &str = "X-FDBase-Public-Route-Prefix";

/// Boxed `Send` future alias used by async public-route traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const ALLOWED_FORWARD_REQUEST_HEADERS: &[&str] = &[
    "accept",
    "accept-language",
    "content-type",
    "if-modified-since",
    "if-none-match",
    "x-idempotency-key",
    "x-request-id",
];

const ALLOWED_FORWARD_RESPONSE_HEADERS: &[&str] = &[
    "cache-control",
    "content-language",
    "content-type",
    "etag",
    "last-modified",
    "vary",
];

const CRAWLER_UA_SIGNATURES: &[&str] = &[
    "slackbot",
    "twitterbot",
    "discordbot",
    "whatsapp",
    "telegrambot",
    "facebookexternalhit",
    "linkedinbot",
    "bot",
    "spider",
    "crawler",
];

/// IPv4 or IPv6 CIDR block used to authenticate trusted reverse proxies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpCidr {
    V4 { network: u32, prefix_len: u8 },
    V6 { network: u128, prefix_len: u8 },
}

fn parse_cidr_prefix(raw: &str, opt: Option<&str>, max: u8) -> Result<u8, AppError> {
    let prefix = match opt {
        Some(p) => p
            .parse::<u8>()
            .map_err(|e| AppError::Config(format!("invalid CIDR prefix in '{raw}': {e}")))?,
        None => max,
    };
    if prefix > max {
        return Err(AppError::Config(format!(
            "CIDR prefix out of range in '{raw}'"
        )));
    }
    Ok(prefix)
}

const fn ipv4_mask(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

const fn ipv6_mask(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

impl IpCidr {
    /// Parses a bare IP address (`/32` or `/128`) or CIDR range (`ip/prefix`).
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(AppError::Config(
                "trusted proxy CIDR must not be empty".into(),
            ));
        }
        let (ip_str, prefix_opt) = match trimmed.split_once('/') {
            Some((ip_part, p)) => (ip_part.trim(), Some(p.trim())),
            None => (trimmed, None),
        };
        let ip = IpAddr::from_str(ip_str)
            .map_err(|e| AppError::Config(format!("invalid trusted proxy IP '{trimmed}': {e}")))?;
        match normalize_ip(ip) {
            IpAddr::V4(v4) => {
                let prefix_len = parse_cidr_prefix(trimmed, prefix_opt, 32)?;
                Ok(Self::V4 {
                    network: u32::from(v4) & ipv4_mask(prefix_len),
                    prefix_len,
                })
            }
            IpAddr::V6(v6) => {
                let prefix_len = parse_cidr_prefix(trimmed, prefix_opt, 128)?;
                Ok(Self::V6 {
                    network: u128::from(v6) & ipv6_mask(prefix_len),
                    prefix_len,
                })
            }
        }
    }

    #[must_use]
    pub fn contains(&self, ip: IpAddr) -> bool {
        match (*self, normalize_ip(ip)) {
            (
                Self::V4 {
                    network,
                    prefix_len,
                },
                IpAddr::V4(v4),
            ) => (u32::from(v4) & ipv4_mask(prefix_len)) == network,
            (
                Self::V6 {
                    network,
                    prefix_len,
                },
                IpAddr::V6(v6),
            ) => (u128::from(v6) & ipv6_mask(prefix_len)) == network,
            _ => false,
        }
    }
}

/// Normalizes IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) to plain IPv4.
#[must_use]
pub const fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
    }
}

/// Parses a comma-separated list of trusted proxy IPs/CIDRs, skipping blank entries.
pub fn parse_trusted_proxies(raw: &str) -> Result<Vec<IpCidr>, AppError> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(IpCidr::parse)
        .collect()
}

/// Runtime guard configuration for `host.public_routes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicRouteGuardConfig {
    pub trusted_proxies: Vec<IpCidr>,
    pub ip_hash_salt: String,
    pub space_hourly_quota: u32,
    pub max_body_bytes: usize,
    pub max_response_bytes: usize,
}

impl PublicRouteGuardConfig {
    /// Loads fail-closed configuration from `FDBASE_PUBLIC_TRUSTED_PROXIES` (default empty),
    /// `FDBASE_PUBLIC_IP_HASH_SALT` (default per-process CSPRNG), and
    /// `FDBASE_PUBLIC_SPACE_HOURLY_QUOTA` (default 10,000).
    #[must_use]
    pub fn from_env() -> Self {
        let trusted_proxies = std::env::var("FDBASE_PUBLIC_TRUSTED_PROXIES")
            .ok()
            .and_then(|raw| {
                parse_trusted_proxies(&raw)
                    .map_err(|e| {
                        tracing::error!(
                            error = format!("{e:#}"),
                            "invalid FDBASE_PUBLIC_TRUSTED_PROXIES; defaulting empty"
                        );
                    })
                    .ok()
            })
            .unwrap_or_default();
        let ip_hash_salt = std::env::var("FDBASE_PUBLIC_IP_HASH_SALT")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| process_ephemeral_salt().to_string());
        let space_hourly_quota = std::env::var("FDBASE_PUBLIC_SPACE_HOURLY_QUOTA")
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .unwrap_or(DEFAULT_SPACE_HOURLY_QUOTA);
        Self {
            trusted_proxies,
            ip_hash_salt,
            space_hourly_quota,
            max_body_bytes: DEFAULT_PUBLIC_MAX_BODY_BYTES,
            max_response_bytes: DEFAULT_PUBLIC_MAX_RESPONSE_BYTES,
        }
    }
}

fn process_ephemeral_salt() -> &'static str {
    static SALT: OnceLock<String> = OnceLock::new();
    SALT.get_or_init(|| {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let mut hex = String::with_capacity(64);
        for b in bytes {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        hex
    })
}

/// Layer 1: Extracts the real client IP from `peer_addr` and proxy headers.
/// Never trusts `X-Forwarded-For` / `X-Real-IP` unless `peer_addr` matches `trusted_proxies`.
#[must_use]
pub fn extract_client_ip(
    peer_addr: Option<SocketAddr>,
    headers: &HeaderMap,
    trusted_proxies: &[IpCidr],
) -> Option<IpAddr> {
    let peer_ip = normalize_ip(peer_addr?.ip());
    if trusted_proxies.is_empty() || !trusted_proxies.iter().any(|c| c.contains(peer_ip)) {
        return Some(peer_ip);
    }
    let hops: Vec<&str> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|raw| raw.split(',').map(str::trim).filter(|s| !s.is_empty()))
        .collect();
    if !hops.is_empty() {
        let mut last_trusted = peer_ip;
        for raw_hop in hops.iter().rev() {
            let Ok(parsed) = IpAddr::from_str(raw_hop) else {
                return Some(last_trusted);
            };
            let norm = normalize_ip(parsed);
            if trusted_proxies.iter().any(|c| c.contains(norm)) {
                last_trusted = norm;
            } else {
                return Some(norm);
            }
        }
        return Some(last_trusted);
    }
    if let Some(real_ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| IpAddr::from_str(s.trim()).ok())
    {
        return Some(normalize_ip(real_ip));
    }
    Some(peer_ip)
}

/// Layer 1: Computes the salted one-way SHA-256 hex digest (`ip_hash`) of a client IP.
#[must_use]
pub fn hash_client_ip(ip: Option<IpAddr>, salt: &str) -> String {
    let subject = ip
        .map(|addr| normalize_ip(addr).to_string())
        .unwrap_or_else(|| "unknown".to_string());
    AuthService::hash_token(&format!("{salt}:fdbase-public-ip-v1:{subject}"))
}

/// Named rate-limit profile configured on `plugin_public_route_bindings.rate_limit_profile`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RateLimitProfile {
    PublicForm,
    PublicApi,
    Strict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitPolicy {
    pub max_requests: u32,
    pub window_secs: u32,
}

impl RateLimitProfile {
    #[must_use]
    pub fn from_db_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "public_form" => Self::PublicForm,
            "public_api" => Self::PublicApi,
            _ => Self::Strict,
        }
    }

    #[must_use]
    pub const fn policy(&self) -> RateLimitPolicy {
        let max_requests = match self {
            Self::PublicForm => 60,
            Self::PublicApi => 120,
            Self::Strict => 10,
        };
        RateLimitPolicy {
            max_requests,
            window_secs: 60,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitDecision {
    pub allowed: bool,
    pub limit: u32,
    pub remaining: u32,
    pub retry_after_secs: u64,
}

/// Pure sliding-window decision formula shared by PG17 and in-memory rate limiters.
#[must_use]
pub fn compute_sliding_window_decision(
    curr_hits: u32,
    prev_hits: u32,
    elapsed_secs: i64,
    policy: RateLimitPolicy,
) -> RateLimitDecision {
    let window_secs = i64::from(policy.window_secs.max(1));
    let remaining_window = (window_secs - elapsed_secs.clamp(0, window_secs)).max(0);
    let prev_weight = (remaining_window as f64) / (window_secs as f64);
    let weighted_prev =
        (f64::from(prev_hits.min(policy.max_requests)) * prev_weight).floor() as u32;
    let effective_hits = curr_hits.saturating_add(weighted_prev);
    let allowed = effective_hits <= policy.max_requests;
    RateLimitDecision {
        allowed,
        limit: policy.max_requests,
        remaining: policy.max_requests.saturating_sub(effective_hits),
        retry_after_secs: if allowed {
            0
        } else {
            u64::try_from(remaining_window.max(1)).unwrap_or(1)
        },
    }
}

pub(crate) fn sliding_window_slots(
    scope_key: &str,
    policy: RateLimitPolicy,
    now: DateTime<Utc>,
) -> (String, String, DateTime<Utc>, DateTime<Utc>, i64) {
    let window_secs = i64::from(policy.window_secs.max(1));
    let now_secs = now.timestamp();
    let idx = now_secs.div_euclid(window_secs);
    let start_secs = idx.saturating_mul(window_secs);
    let start = DateTime::from_timestamp(start_secs, 0).unwrap_or(now);
    let expires = start + chrono::Duration::seconds(window_secs.saturating_mul(2));
    (
        format!("{scope_key}:w:{idx}"),
        format!("{scope_key}:w:{}", idx.saturating_sub(1)),
        start,
        expires,
        now_secs - start_secs,
    )
}

/// Layer 2: Abstract sliding-window rate limiter (PG17 in prod, in-memory in unit tests).
pub trait PublicRateLimiter: Send + Sync {
    fn check_and_record<'a>(
        &'a self,
        scope_key: &'a str,
        policy: RateLimitPolicy,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<RateLimitDecision, AppError>>;
}

/// Deterministic in-memory sliding-window rate limiter for pure unit and router tests.
#[derive(Debug, Default)]
pub struct InMemoryPublicRateLimiter {
    buckets: Mutex<HashMap<String, (u32, DateTime<Utc>)>>,
}

impl InMemoryPublicRateLimiter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn bucket_keys(&self) -> Vec<String> {
        self.buckets.lock().await.keys().cloned().collect()
    }
}

impl PublicRateLimiter for InMemoryPublicRateLimiter {
    fn check_and_record<'a>(
        &'a self,
        scope_key: &'a str,
        policy: RateLimitPolicy,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<RateLimitDecision, AppError>> {
        Box::pin(async move {
            let (curr_key, prev_key, _, curr_expires, elapsed_secs) =
                sliding_window_slots(scope_key, policy, now);
            let cap = policy.max_requests.saturating_add(1);
            let (curr_hits, prev_hits) = {
                let mut guard = self.buckets.lock().await;
                let prev = guard
                    .get(&prev_key)
                    .filter(|(_, exp)| *exp > now)
                    .map_or(0, |(c, _)| *c);
                let entry = guard.entry(curr_key).or_insert((0, curr_expires));
                entry.0 = if entry.1 <= now {
                    1
                } else {
                    entry.0.saturating_add(1).min(cap)
                };
                entry.1 = curr_expires;
                (entry.0, prev)
            };
            Ok(compute_sliding_window_decision(
                curr_hits,
                prev_hits,
                elapsed_secs,
                policy,
            ))
        })
    }
}

/// Layer 3: Detects known link-preview bots, web crawlers, and browser prefetch hints.
#[must_use]
pub fn is_crawler_or_preview_bot(headers: &HeaderMap) -> bool {
    let ua_bot = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase)
        .is_some_and(|l| CRAWLER_UA_SIGNATURES.iter().any(|sig| l.contains(sig)));
    let prefetch = ["purpose", "sec-purpose", "x-purpose", "x-moz"]
        .iter()
        .any(|h| {
            headers
                .get(*h)
                .and_then(|v| v.to_str().ok())
                .map(str::to_ascii_lowercase)
                .is_some_and(|l| l.contains("prefetch") || l.contains("preview"))
        });
    ua_bot || prefetch
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreflightDecision {
    Forward,
    OptionsNoContent,
    HeadReadOnly,
    CrawlerReadOnlyMetadata,
    BlockCrawlerMutation,
}

/// Layer 3: Classifies a request for crawler and preflight protection.
#[must_use]
pub fn classify_preflight_and_crawler(method: &Method, headers: &HeaderMap) -> PreflightDecision {
    match *method {
        Method::OPTIONS => PreflightDecision::OptionsNoContent,
        Method::HEAD => PreflightDecision::HeadReadOnly,
        _ if is_crawler_or_preview_bot(headers) => {
            if *method == Method::GET {
                PreflightDecision::CrawlerReadOnlyMetadata
            } else {
                PreflightDecision::BlockCrawlerMutation
            }
        }
        _ => PreflightDecision::Forward,
    }
}

/// Layer 4: Opaque respondent-facing public error enum (zero internal detail leakage).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicRouteError {
    BadRequest,
    Forbidden,
    NotFound,
    MethodNotAllowed,
    PayloadTooLarge,
    RateLimited { retry_after_secs: u64 },
    ServiceUnavailable,
}

impl PublicRouteError {
    #[must_use]
    pub const fn status_and_code(&self) -> (StatusCode, &'static str) {
        match self {
            Self::BadRequest => (StatusCode::BAD_REQUEST, "bad_request"),
            Self::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found"),
            Self::MethodNotAllowed => (StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"),
            Self::PayloadTooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
            Self::RateLimited { .. } => (StatusCode::TOO_MANY_REQUESTS, "rate_limited"),
            Self::ServiceUnavailable => (StatusCode::SERVICE_UNAVAILABLE, "service_unavailable"),
        }
    }

    #[must_use]
    pub fn into_response(self) -> Response {
        let (status, code) = self.status_and_code();
        let mut resp = (status, axum::Json(json!({ "error": code }))).into_response();
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Self::RateLimited { retry_after_secs } = self
            && let Ok(val) = HeaderValue::from_str(&retry_after_secs.max(1).to_string())
        {
            resp.headers_mut().insert(header::RETRY_AFTER, val);
        }
        resp
    }
}

/// Layer 4: Sanitizes a Wire v2 plugin HTTP response for external anonymous respondents.
#[must_use]
pub fn sanitize_upstream_response(
    upstream: WireHttpInvokeResult,
    max_response_bytes: usize,
) -> Response {
    match upstream.status {
        200..=299 if upstream.body.len() > max_response_bytes => {
            tracing::warn!(
                body_len = upstream.body.len(),
                "public route response exceeded cap"
            );
            PublicRouteError::ServiceUnavailable.into_response()
        }
        200..=299 => {
            let status = StatusCode::from_u16(upstream.status).unwrap_or(StatusCode::OK);
            let mut resp = (status, upstream.body).into_response();
            let headers = resp.headers_mut();
            let mut has_cc = false;
            for (k, v) in &upstream.headers {
                let lower = k.trim().to_ascii_lowercase();
                if ALLOWED_FORWARD_RESPONSE_HEADERS.contains(&lower.as_str())
                    && let (Ok(name), Ok(val)) = (
                        HeaderName::from_bytes(lower.as_bytes()),
                        HeaderValue::from_str(v.trim()),
                    )
                {
                    has_cc |= lower == "cache-control";
                    headers.insert(name, val);
                }
            }
            if !has_cc {
                headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            }
            resp
        }
        400 | 422 => PublicRouteError::BadRequest.into_response(),
        404 => PublicRouteError::NotFound.into_response(),
        405 => PublicRouteError::MethodNotAllowed.into_response(),
        413 => PublicRouteError::PayloadTooLarge.into_response(),
        429 => PublicRouteError::RateLimited {
            retry_after_secs: 60,
        }
        .into_response(),
        other => {
            tracing::warn!(
                upstream_status = other,
                "redacting upstream status on public route"
            );
            PublicRouteError::ServiceUnavailable.into_response()
        }
    }
}

fn has_unsafe_path_chars(raw: &str) -> bool {
    raw.contains("..")
        || raw.contains("//")
        || raw.contains('\\')
        || raw.contains('\0')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// Validates and normalizes an incoming `/p/{plugin_slug}/{*rest}` path, rejecting traversal.
#[must_use]
pub fn sanitize_public_subpath(rest: Option<&str>) -> Option<String> {
    let raw = match rest {
        None | Some("") => return Some("/".to_string()),
        Some(s) => s,
    };
    let lower = raw.to_ascii_lowercase();
    if has_unsafe_path_chars(raw)
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return None;
    }
    let trimmed = raw.trim_start_matches('/').trim_end_matches('/');
    if trimmed.is_empty() {
        return Some("/".to_string());
    }
    if trimmed
        .split('/')
        .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return None;
    }
    Some(format!("/{trimmed}"))
}

#[must_use]
pub fn is_valid_plugin_slug(slug: &str) -> bool {
    let b = slug.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

/// Extracts normalized `public_routes` allowlist prefixes from Manifest v2 or v3 JSON.
#[must_use]
pub fn extract_manifest_public_route_prefixes(manifest_json: &Value) -> Vec<String> {
    let mut normalized = Vec::new();
    for container in [Some(manifest_json), manifest_json.get("contributes")]
        .into_iter()
        .flatten()
    {
        for key in ["public_routes", "publicRoutes"] {
            let Some(arr) = container.get(key).and_then(Value::as_array) else {
                continue;
            };
            for entry in arr {
                let raw = entry.as_str().or_else(|| {
                    entry.as_object().and_then(|o| {
                        ["prefix", "route_prefix", "routePrefix", "path"]
                            .iter()
                            .find_map(|f| o.get(*f).and_then(Value::as_str))
                    })
                });
                if let Some(clean) = raw.and_then(normalize_manifest_route_prefix)
                    && !normalized.contains(&clean)
                {
                    normalized.push(clean);
                }
            }
        }
    }
    normalized.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    normalized
}

fn normalize_manifest_route_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('/')
        || has_unsafe_path_chars(trimmed)
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return None;
    }
    let kept: Vec<&str> = trimmed
        .trim_start_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .take_while(|seg| {
            *seg != "*" && !seg.starts_with(':') && !(seg.starts_with('{') && seg.ends_with('}'))
        })
        .collect();
    Some(if kept.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", kept.join("/"))
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchedRouteCandidate {
    pub route_prefix: String,
    pub resource_slug: String,
}

/// Matches `normalized_path` against manifest allowlist `prefixes` (strict segment boundary).
#[must_use]
pub fn match_public_route_candidates(
    normalized_path: &str,
    prefixes: &[String],
) -> Vec<MatchedRouteCandidate> {
    prefixes
        .iter()
        .filter_map(|prefix| {
            let remainder = if prefix == "/" {
                normalized_path.trim_start_matches('/')
            } else if normalized_path == prefix {
                ""
            } else {
                normalized_path.strip_prefix(prefix)?.strip_prefix('/')?
            };
            Some(MatchedRouteCandidate {
                route_prefix: prefix.clone(),
                resource_slug: remainder.split('/').next().unwrap_or("").trim().to_string(),
            })
        })
        .collect()
}

/// Keeps only allowlisted safe client headers and injects trusted host context headers.
#[must_use]
pub fn build_sanitized_forward_headers(
    incoming: &HeaderMap,
    space_id: SpaceId,
    ip_hash: &str,
    route_prefix: &str,
    resource_slug: &str,
) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = incoming
        .iter()
        .filter_map(|(k, v)| {
            let lower = k.as_str().to_ascii_lowercase();
            ALLOWED_FORWARD_REQUEST_HEADERS
                .contains(&lower.as_str())
                .then(|| v.to_str().ok().map(|s| (lower, s.trim().to_string())))
                .flatten()
        })
        .collect();
    out.insert(HEADER_PUBLIC_SPACE_ID.to_string(), space_id.to_string());
    out.insert(HEADER_CLIENT_IP_HASH.to_string(), ip_hash.to_string());
    out.insert(
        HEADER_PUBLIC_ROUTE_PREFIX.to_string(),
        route_prefix.to_string(),
    );
    out.insert(
        HEADER_PUBLIC_RESOURCE_SLUG.to_string(),
        resource_slug.to_string(),
    );
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicExtensionRecord {
    pub id: String,
    pub slug: String,
    pub manifest_json: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindingStatus {
    Open,
    Closed,
}

impl BindingStatus {
    #[must_use]
    pub fn from_db_str(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("open") {
            Self::Open
        } else {
            Self::Closed
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicRouteBinding {
    pub id: Uuid,
    pub plugin_id: String,
    pub route_prefix: String,
    pub resource_slug: String,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub rate_limit_profile: RateLimitProfile,
    pub status: BindingStatus,
}

pub trait PublicRouteStore: Send + Sync {
    fn find_extension_by_slug<'a>(
        &'a self,
        slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicExtensionRecord>, AppError>>;
    fn find_binding<'a>(
        &'a self,
        plugin_id: &'a str,
        plugin_slug: &'a str,
        route_prefix: &'a str,
        resource_slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicRouteBinding>, AppError>>;
    fn is_plugin_enabled<'a>(
        &'a self,
        org_id: OrgId,
        space_id: SpaceId,
        plugin_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, AppError>>;
}

pub trait PublicRouteInvoker: Send + Sync {
    fn invoke_http<'a>(
        &'a self,
        plugin_id: &'a str,
        plugin_slug: &'a str,
        req: WireHttpInvokeParams,
    ) -> BoxFuture<'a, Result<WireHttpInvokeResult, AppError>>;
}

#[cfg(test)]
#[path = "public_routes_test.rs"]
mod tests;
