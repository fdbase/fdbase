//! In-memory single-use SHA-256 pairing/web-ticket store, SemVer client compatibility
//! evaluation, and compute-node presence tracking for `fdbase-server`.

use std::collections::HashMap;

use axum::http::HeaderMap;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::compat::{ComputeNodeHeartbeatRequest, MinClientVersion};
use fdbase_proto::{AppError, OrgId, UserId};
use rand::RngCore;
use tokio::sync::RwLock;

/// Canonical API version advertised by `/api/v1/capabilities`.
pub const API_VERSION: &str = "v1";
/// Oldest desktop client version compatible with this server release.
pub const MIN_CLIENT_VERSION_DESKTOP: &str = "0.1.0";
/// Oldest iOS client version compatible with this server release.
pub const MIN_CLIENT_VERSION_IOS: &str = "0.1.0";
/// Oldest Android client version compatible with this server release.
pub const MIN_CLIENT_VERSION_ANDROID: &str = "0.1.0";
/// Strict time-to-live (in seconds) for single-use pair codes and web tickets.
pub const SINGLE_USE_TTL_SECS: i64 = 120;
/// Default compute-node bridge protocol version.
pub const COMPUTE_NODE_PROTOCOL_VERSION: &str = "1.0";
/// Recommended heartbeat cadence (in seconds) for compute nodes.
pub const COMPUTE_NODE_HEARTBEAT_INTERVAL_SECS: u64 = 30;
const MAX_PENDING_GRANTS: usize = 4096;

pub(crate) const HEADER_CLIENT_VERSION: &str = "x-client-version";
pub(crate) const HEADER_CLIENT_PLATFORM: &str = "x-client-platform";

/// Single-use authentication grant stored solely under its SHA-256 digest.
#[derive(Debug, Clone)]
pub struct SingleUseGrant {
    pub user_id: UserId,
    pub org_id: OrgId,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
struct ComputeNodeState {
    protocol_version: String,
    capabilities: Vec<String>,
    connected_ws: bool,
    last_seen_at: DateTime<Utc>,
}

/// In-memory store for single-use SHA-256 pair codes, web tickets, and compute-node presence.
///
/// Plaintext codes and tickets are never persisted; lookups hash incoming secrets with SHA-256
/// and atomically remove the matching entry on first consumption.
#[derive(Debug, Default)]
pub struct CompatRuntimeState {
    pair_codes: RwLock<HashMap<String, SingleUseGrant>>,
    web_tickets: RwLock<HashMap<String, SingleUseGrant>>,
    compute_nodes: RwLock<HashMap<(OrgId, String), ComputeNodeState>>,
}

impl CompatRuntimeState {
    /// Creates an empty compatibility runtime state store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Stores a pairing code grant keyed exclusively by its lowercase SHA-256 hex digest.
    pub async fn store_pair_code(
        &self,
        raw_code: &str,
        grant: SingleUseGrant,
    ) -> Result<(), AppError> {
        Self::store_grant(&self.pair_codes, raw_code, grant).await
    }

    /// Atomically consumes a pairing code grant once, rejecting unknown, replayed, or expired codes.
    pub async fn consume_pair_code(&self, raw_code: &str) -> Result<SingleUseGrant, AppError> {
        Self::consume_grant(&self.pair_codes, raw_code, "pair code").await
    }

    /// Stores a web ticket grant keyed exclusively by its lowercase SHA-256 hex digest.
    pub async fn store_web_ticket(
        &self,
        raw_ticket: &str,
        grant: SingleUseGrant,
    ) -> Result<(), AppError> {
        Self::store_grant(&self.web_tickets, raw_ticket, grant).await
    }

    /// Atomically consumes a web ticket grant once, rejecting unknown, replayed, or expired tickets.
    pub async fn consume_web_ticket(&self, raw_ticket: &str) -> Result<SingleUseGrant, AppError> {
        Self::consume_grant(&self.web_tickets, raw_ticket, "web ticket").await
    }

    async fn store_grant(
        store: &RwLock<HashMap<String, SingleUseGrant>>,
        raw_secret: &str,
        grant: SingleUseGrant,
    ) -> Result<(), AppError> {
        let digest = AuthService::hash_token(raw_secret);
        let now = Utc::now();
        let mut guard = store.write().await;
        guard.retain(|_, entry| entry.expires_at > now);
        if guard.len() >= MAX_PENDING_GRANTS {
            return Err(AppError::RateLimited(
                "too many active single-use authentication codes; try again shortly".into(),
            ));
        }
        guard.insert(digest, grant);
        Ok(())
    }

    async fn consume_grant(
        store: &RwLock<HashMap<String, SingleUseGrant>>,
        raw_secret: &str,
        label: &str,
    ) -> Result<SingleUseGrant, AppError> {
        let trimmed = raw_secret.trim();
        if trimmed.is_empty() {
            return Err(AppError::Unauthorized(format!("missing {label}")));
        }
        let digest = AuthService::hash_token(trimmed);
        let now = Utc::now();
        let mut guard = store.write().await;
        guard.retain(|_, entry| entry.expires_at > now);
        let Some(grant) = guard.remove(&digest) else {
            return Err(AppError::Unauthorized(format!(
                "invalid, expired, or already redeemed {label}"
            )));
        };
        if grant.expires_at <= now {
            return Err(AppError::Unauthorized(format!("{label} has expired")));
        }
        Ok(grant)
    }

    /// Upserts compute-node heartbeat metadata for `(org_id, slug)`.
    pub async fn record_heartbeat(
        &self,
        org_id: OrgId,
        slug: String,
        req: &ComputeNodeHeartbeatRequest,
        now: DateTime<Utc>,
    ) -> String {
        let protocol_version = req
            .protocol_version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(COMPUTE_NODE_PROTOCOL_VERSION)
            .to_string();
        let mut guard = self.compute_nodes.write().await;
        let existing_ws = guard
            .get(&(org_id, slug.clone()))
            .is_some_and(|node| node.connected_ws);
        guard.insert(
            (org_id, slug),
            ComputeNodeState {
                protocol_version: protocol_version.clone(),
                capabilities: req.capabilities.clone(),
                connected_ws: existing_ws,
                last_seen_at: now,
            },
        );
        protocol_version
    }

    /// Updates WebSocket connection state for a compute node.
    pub async fn set_ws_connected(&self, org_id: OrgId, slug: &str, connected: bool) {
        let now = Utc::now();
        let mut guard = self.compute_nodes.write().await;
        let entry = guard
            .entry((org_id, slug.to_string()))
            .or_insert_with(|| ComputeNodeState {
                protocol_version: COMPUTE_NODE_PROTOCOL_VERSION.to_string(),
                capabilities: Vec::new(),
                connected_ws: connected,
                last_seen_at: now,
            });
        entry.connected_ws = connected;
        entry.last_seen_at = now;
    }

    /// Returns whether a compute node currently has an active WebSocket bridge session.
    pub async fn is_node_ws_connected(&self, org_id: OrgId, slug: &str) -> bool {
        let guard = self.compute_nodes.read().await;
        guard
            .get(&(org_id, slug.to_string()))
            .is_some_and(|node| node.connected_ws)
    }

    /// Returns the last recorded protocol version and capability tags for a compute node.
    pub async fn node_summary(
        &self,
        org_id: OrgId,
        slug: &str,
    ) -> Option<(String, Vec<String>, DateTime<Utc>)> {
        let guard = self.compute_nodes.read().await;
        guard.get(&(org_id, slug.to_string())).map(|node| {
            (
                node.protocol_version.clone(),
                node.capabilities.clone(),
                node.last_seen_at,
            )
        })
    }

    /// Touches `last_seen_at` and optionally updates capability tags for a connected node.
    pub async fn touch_ws_node(
        &self,
        org_id: OrgId,
        slug: &str,
        capabilities: Option<Vec<String>>,
    ) {
        let now = Utc::now();
        let mut guard = self.compute_nodes.write().await;
        if let Some(entry) = guard.get_mut(&(org_id, slug.to_string())) {
            entry.last_seen_at = now;
            if let Some(caps) = capabilities {
                entry.capabilities = caps;
            }
        }
    }
}

/// Parses `major.minor.patch` leniently (ignoring leading `v` and pre-release/build suffixes).
/// Returns `None` for unreadable version strings so dev builds are never locked out.
#[must_use]
pub fn parse_semver(version: &str) -> Option<(u64, u64, u64)> {
    let core = version.trim().trim_start_matches(['v', 'V']);
    let core = core.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let mut next = |required: bool| match parts.next() {
        Some(part) if !part.is_empty() => part.parse::<u64>().ok(),
        Some(_) => None,
        None if required => None,
        None => Some(0),
    };
    let parsed = (next(true)?, next(false)?, next(false)?);
    parts.next().is_none().then_some(parsed)
}

/// Returns `true` strictly when both versions parse and `version < minimum`.
#[must_use]
pub fn is_version_below(version: &str, minimum: &str) -> bool {
    matches!(
        (parse_semver(version), parse_semver(minimum)),
        (Some(v), Some(m)) if v < m
    )
}

/// Returns `true` when `version` satisfies `minimum` (unreadable versions count as compatible).
#[must_use]
pub fn is_version_at_least(version: &str, minimum: &str) -> bool {
    !is_version_below(version, minimum)
}

/// Returns the server's minimum required client versions per native platform.
#[must_use]
pub fn current_min_client_version() -> MinClientVersion {
    MinClientVersion {
        desktop: MIN_CLIENT_VERSION_DESKTOP.to_string(),
        ios: MIN_CLIENT_VERSION_IOS.to_string(),
        android: MIN_CLIENT_VERSION_ANDROID.to_string(),
    }
}

/// Evaluates `X-Client-Version` and `X-Client-Platform` headers against `min_versions`.
///
/// Returns `(client_compatible, update_required, required_min_version)`.
#[must_use]
pub fn evaluate_client_headers(
    headers: &HeaderMap,
    min_versions: &MinClientVersion,
) -> (bool, bool, Option<String>) {
    let client_version = headers
        .get(HEADER_CLIENT_VERSION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(version) = client_version else {
        return (true, false, None);
    };

    let platform = headers
        .get(HEADER_CLIENT_PLATFORM)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());

    let floor = match platform.as_deref() {
        Some("ios" | "iphone" | "ipad") => min_versions.ios.as_str(),
        Some("android") => min_versions.android.as_str(),
        Some("desktop" | "macos" | "darwin" | "windows" | "win32" | "linux") | None | Some(_) => {
            min_versions.desktop.as_str()
        }
    };

    if is_version_below(version, floor) {
        (false, true, Some(floor.to_string()))
    } else {
        (true, false, None)
    }
}

/// Validates and normalizes a compute-node slug (`[a-z0-9][a-z0-9-_]{0,63}`).
pub fn validate_compute_node_slug(raw: &str) -> Result<String, AppError> {
    let slug = raw.trim().to_ascii_lowercase();
    if slug.is_empty() || slug.len() > 64 {
        return Err(AppError::BadRequest(
            "compute node slug must be between 1 and 64 characters".into(),
        ));
    }
    let valid_chars = slug
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    let starts_alnum = slug
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if !valid_chars || !starts_alnum {
        return Err(AppError::BadRequest(
            "compute node slug must start with [a-z0-9] and contain only [a-z0-9-_]".into(),
        ));
    }
    Ok(slug)
}

/// Generates a cryptographically random URL-safe secret using `OsRng`.
#[must_use]
pub fn generate_random_secret(prefix: &str, byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;
    use chrono::Duration;

    use super::*;

    #[test]
    fn min_client_floors_never_exceed_server_version() {
        let own = env!("CARGO_PKG_VERSION");
        let min = current_min_client_version();
        assert!(!is_version_below(own, &min.desktop));
        assert!(!is_version_below(own, &min.ios));
        assert!(!is_version_below(own, &min.android));
        assert!(parse_semver(&min.desktop).is_some());
        assert!(parse_semver(&min.ios).is_some());
        assert!(parse_semver(&min.android).is_some());
    }

    #[test]
    fn semver_parsing_matches_codync_lenience() {
        assert_eq!(parse_semver("2.4.1"), Some((2, 4, 1)));
        assert_eq!(parse_semver(" v2.4 "), Some((2, 4, 0)));
        assert_eq!(parse_semver("3"), Some((3, 0, 0)));
        assert_eq!(parse_semver("2.4.0-beta.1+77"), Some((2, 4, 0)));
        assert!(is_version_below("0.0.9", "0.1.0"));
        assert!(!is_version_below("0.1.0", "0.1.0"));
        assert!(!is_version_below("0.1.0-rc.1", "0.1.0"));
        assert!(!is_version_below("dev", "0.1.0"));
        for bad in ["", "abc", "2.x", "2.4.0.1", "-1.0.0", "2..0"] {
            assert_eq!(parse_semver(bad), None, "expected None for {bad}");
            assert!(is_version_at_least(bad, "0.1.0"));
        }
    }

    #[test]
    fn evaluate_client_headers_checks_platform_floors() {
        let min = MinClientVersion {
            desktop: "1.2.0".to_string(),
            ios: "1.5.0".to_string(),
            android: "1.4.0".to_string(),
        };

        let mut headers = HeaderMap::new();
        headers.insert(HEADER_CLIENT_PLATFORM, HeaderValue::from_static("ios"));
        headers.insert(HEADER_CLIENT_VERSION, HeaderValue::from_static("1.4.9"));
        assert_eq!(
            evaluate_client_headers(&headers, &min),
            (false, true, Some("1.5.0".to_string()))
        );

        headers.insert(HEADER_CLIENT_VERSION, HeaderValue::from_static("1.5.0"));
        assert_eq!(evaluate_client_headers(&headers, &min), (true, false, None));

        headers.insert(HEADER_CLIENT_PLATFORM, HeaderValue::from_static("android"));
        headers.insert(HEADER_CLIENT_VERSION, HeaderValue::from_static("1.3.9"));
        assert_eq!(
            evaluate_client_headers(&headers, &min),
            (false, true, Some("1.4.0".to_string()))
        );

        headers.insert(HEADER_CLIENT_VERSION, HeaderValue::from_static("dev-local"));
        assert_eq!(evaluate_client_headers(&headers, &min), (true, false, None));
    }

    #[tokio::test]
    async fn single_use_grant_stores_sha256_only_and_rejects_replay_and_expiry()
    -> Result<(), Box<dyn std::error::Error>> {
        let state = CompatRuntimeState::new();
        let raw = generate_random_secret("fdb_pc_", 24);
        let grant = SingleUseGrant {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            expires_at: Utc::now() + Duration::seconds(SINGLE_USE_TTL_SECS),
        };
        state.store_pair_code(&raw, grant).await?;

        {
            let guard = state.pair_codes.read().await;
            assert!(!guard.contains_key(&raw), "plaintext must never be stored");
            assert!(guard.contains_key(&AuthService::hash_token(&raw)));
        }

        let first = state.consume_pair_code(&raw).await;
        assert!(first.is_ok());

        let replay = state.consume_pair_code(&raw).await;
        assert!(matches!(replay, Err(AppError::Unauthorized(_))));

        let expired_raw = generate_random_secret("fdb_wt_", 32);
        let expired_grant = SingleUseGrant {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            expires_at: Utc::now() - Duration::seconds(1),
        };
        state.store_web_ticket(&expired_raw, expired_grant).await?;
        let expired_res = state.consume_web_ticket(&expired_raw).await;
        assert!(matches!(expired_res, Err(AppError::Unauthorized(_))));
        Ok(())
    }

    #[test]
    fn compute_node_slug_validation_blocks_traversal() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            validate_compute_node_slug("Mac-Studio_01")?,
            "mac-studio_01"
        );
        for bad in ["", "../etc", "a/b", "-leading-dash", "has space"] {
            assert!(
                validate_compute_node_slug(bad).is_err(),
                "should reject {bad}"
            );
        }
        Ok(())
    }
}
