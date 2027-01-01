//! In-memory single-use SHA-256 pairing/web-ticket store, SemVer client compatibility
//! evaluation, and compute-node presence tracking for `fdbase-server`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::http::HeaderMap;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::compat::{ComputeNodeHeartbeatRequest, MinClientVersion};
use fdbase_proto::{AppError, OrgId, Principal, Role, SpaceId, UserId};
use rand::RngCore;
use serde_json::{Value, json};
use tokio::sync::{RwLock, mpsc, oneshot};
use uuid::Uuid;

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
/// JSON-RPC method dispatched from `fdbase-server` to an online compute node for `node_run_task`.
pub const NODE_TASK_METHOD: &str = "node.run_task";
/// Default timeout (in seconds) for `node_run_task` RPC dispatch.
pub const DEFAULT_NODE_DISPATCH_TIMEOUT_SECS: u64 = 60;
/// Strict upper bound (in seconds) for `node_run_task` RPC dispatch.
pub const MAX_NODE_DISPATCH_TIMEOUT_SECS: u64 = 300;
/// Safe UTF-8 byte ceiling for stdout/summary returned by `node_run_task`.
pub const MAX_NODE_OUTPUT_BYTES: usize = 32 * 1024;
/// Safe UTF-8 byte ceiling for total diff patches returned by `node_run_task`.
pub const MAX_NODE_DIFF_PATCH_BYTES: usize = 64 * 1024;
const MAX_PENDING_GRANTS: usize = 4096;
const MAX_PENDING_NODE_RPCS: usize = 1024;

pub(crate) const HEADER_CLIENT_VERSION: &str = "x-client-version";
pub(crate) const HEADER_CLIENT_PLATFORM: &str = "x-client-platform";

/// Single-use authentication grant stored solely under its SHA-256 digest.
#[derive(Debug, Clone)]
pub struct SingleUseGrant {
    pub user_id: UserId,
    pub org_id: OrgId,
    pub expires_at: DateTime<Utc>,
}

/// JSON-RPC 2.0 error payload returned by a compute node over the Reverse WS bridge.
#[derive(Debug, Clone)]
pub struct NodeRpcErrorBody {
    pub code: i32,
    pub message: String,
    pub data: Option<Value>,
}

/// Correlated JSON-RPC 2.0 response returned by a compute node.
#[derive(Debug, Clone)]
pub struct NodeRpcResponse {
    pub result: Option<Value>,
    pub error: Option<NodeRpcErrorBody>,
}

#[derive(Debug, Clone)]
enum ComputeNodeSpaceScope {
    AllOrgSpaces,
    Explicit(Vec<SpaceId>),
}

/// Read-only snapshot of an organization's compute node presence and advertised metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgComputeNodeSnapshot {
    pub slug: String,
    pub name: String,
    pub online: bool,
    pub protocol_version: String,
    pub capabilities: Vec<String>,
    pub allowed_roots: Vec<String>,
    pub installed_harnesses: Vec<String>,
    pub last_seen_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
struct ComputeNodeState {
    name: Option<String>,
    protocol_version: String,
    capabilities: Vec<String>,
    allowed_roots: Vec<String>,
    installed_harnesses: Vec<String>,
    connected_ws: bool,
    session_id: Option<u64>,
    owner_user_id: Option<UserId>,
    space_scope: ComputeNodeSpaceScope,
    outbound_tx: Option<mpsc::Sender<String>>,
    last_seen_at: DateTime<Utc>,
}

fn extract_harnesses_from_capabilities(capabilities: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in capabilities {
        let lower = raw.trim().to_ascii_lowercase();
        let candidate = lower
            .strip_prefix("harness:")
            .or_else(|| lower.strip_prefix("agent:"))
            .or_else(|| lower.strip_prefix("cli:"))
            .unwrap_or(lower.as_str());
        let canonical = match candidate {
            "zeroclaw" | "claude" | "codex" | "pi" | "acp" => Some(candidate.to_string()),
            _ => None,
        };
        if let Some(h) = canonical
            && !out.contains(&h)
        {
            out.push(h);
        }
    }
    out
}

fn extract_roots_from_capabilities(capabilities: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in capabilities {
        let trimmed = raw.trim();
        let maybe_root = trimmed
            .strip_prefix("root:")
            .or_else(|| trimmed.strip_prefix("allowed_root:"))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(root) = maybe_root {
            let root_owned = root.to_string();
            if !out.contains(&root_owned) {
                out.push(root_owned);
            }
        }
    }
    out
}

type PendingRpcMap = HashMap<(OrgId, String, String), (u64, oneshot::Sender<NodeRpcResponse>)>;

/// In-memory store for single-use SHA-256 pair codes, web tickets, and compute-node presence.
///
/// Plaintext codes and tickets are never persisted; lookups hash incoming secrets with SHA-256
/// and atomically remove the matching entry on first consumption.
#[derive(Debug, Default)]
pub struct CompatRuntimeState {
    pair_codes: RwLock<HashMap<String, SingleUseGrant>>,
    web_tickets: RwLock<HashMap<String, SingleUseGrant>>,
    compute_nodes: RwLock<HashMap<(OrgId, String), ComputeNodeState>>,
    pending_node_rpcs: RwLock<PendingRpcMap>,
    next_ws_session_id: AtomicU64,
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

    /// Read-only, non-consuming lookup for a pairing code grant (`POST /api/v1/auth/pair-codes/preview`).
    /// Calling this repeatedly never consumes or mutates the stored code.
    pub async fn peek_pair_code(&self, raw_code: &str) -> Result<SingleUseGrant, AppError> {
        let trimmed = raw_code.trim();
        if trimmed.is_empty() {
            return Err(AppError::Unauthorized("missing pair code".into()));
        }
        let digest = AuthService::hash_token(trimmed);
        let now = Utc::now();
        let guard = self.pair_codes.read().await;
        let Some(grant) = guard.get(&digest) else {
            return Err(AppError::Unauthorized(
                "invalid, expired, or already redeemed pair code".into(),
            ));
        };
        if grant.expires_at <= now {
            return Err(AppError::Unauthorized("pair code has expired".into()));
        }
        Ok(grant.clone())
    }

    /// Derives a deterministic 6-digit verification fingerprint for out-of-band pairing preview.
    #[must_use]
    pub fn pair_code_verification_fingerprint(raw_code: &str) -> String {
        let tagged = format!("fdbase:pair-preview:v1:{}", raw_code.trim());
        let hex_digest = AuthService::hash_token(&tagged);
        let prefix_u32 = u32::from_str_radix(&hex_digest[..8], 16).unwrap_or(0);
        format!("{:06}", prefix_u32 % 1_000_000)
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

    fn check_owner_access(
        existing: Option<&ComputeNodeState>,
        principal: &Principal,
        slug: &str,
        is_ws: bool,
    ) -> Result<(), AppError> {
        if let Some(n) = existing
            && n.owner_user_id.is_some_and(|o| o != principal.user_id)
        {
            if !matches!(principal.role, Role::Owner | Role::Admin) {
                return Err(AppError::Forbidden(format!(
                    "node '{slug}' owned by another user"
                )));
            }
            if is_ws && n.connected_ws {
                return Err(AppError::Conflict(format!(
                    "node '{slug}' has active WS session"
                )));
            }
        }
        Ok(())
    }

    /// Upserts compute-node heartbeat metadata for `(principal.org_id, slug)`.
    pub async fn record_heartbeat(
        &self,
        principal: &Principal,
        slug: String,
        req: &ComputeNodeHeartbeatRequest,
        now: DateTime<Utc>,
    ) -> Result<String, AppError> {
        let protocol_version = req
            .protocol_version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(COMPUTE_NODE_PROTOCOL_VERSION)
            .to_string();
        let mut guard = self.compute_nodes.write().await;
        let existing = guard.get(&(principal.org_id, slug.clone())).cloned();
        Self::check_owner_access(existing.as_ref(), principal, &slug, false)?;
        let owner_user_id = existing
            .as_ref()
            .and_then(|node| node.owner_user_id)
            .or(Some(principal.user_id));
        let name = req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.as_ref().and_then(|node| node.name.clone()));
        let parsed_harnesses = extract_harnesses_from_capabilities(&req.capabilities);
        let installed_harnesses = if !parsed_harnesses.is_empty() {
            parsed_harnesses
        } else {
            existing
                .as_ref()
                .map(|node| node.installed_harnesses.clone())
                .unwrap_or_default()
        };
        let parsed_roots = extract_roots_from_capabilities(&req.capabilities);
        let allowed_roots = if !parsed_roots.is_empty() {
            parsed_roots
        } else {
            existing
                .as_ref()
                .map(|node| node.allowed_roots.clone())
                .unwrap_or_default()
        };
        guard.insert(
            (principal.org_id, slug),
            ComputeNodeState {
                name,
                protocol_version: protocol_version.clone(),
                capabilities: req.capabilities.clone(),
                allowed_roots,
                installed_harnesses,
                connected_ws: existing.as_ref().is_some_and(|node| node.connected_ws),
                session_id: existing.as_ref().and_then(|node| node.session_id),
                owner_user_id,
                space_scope: existing
                    .as_ref()
                    .map(|node| node.space_scope.clone())
                    .unwrap_or_else(|| ComputeNodeSpaceScope::Explicit(Vec::new())),
                outbound_tx: existing.and_then(|node| node.outbound_tx),
                last_seen_at: now,
            },
        );
        Ok(protocol_version)
    }

    /// Updates WebSocket connection state for a compute node.
    pub async fn set_ws_connected(&self, org_id: OrgId, slug: &str, connected: bool) {
        let now = Utc::now();
        let mut guard = self.compute_nodes.write().await;
        let entry = guard
            .entry((org_id, slug.to_string()))
            .or_insert_with(|| ComputeNodeState {
                name: None,
                protocol_version: COMPUTE_NODE_PROTOCOL_VERSION.to_string(),
                capabilities: Vec::new(),
                allowed_roots: Vec::new(),
                installed_harnesses: Vec::new(),
                connected_ws: connected,
                session_id: None,
                owner_user_id: None,
                space_scope: ComputeNodeSpaceScope::Explicit(Vec::new()),
                outbound_tx: None,
                last_seen_at: now,
            });
        entry.connected_ws = connected;
        if !connected {
            entry.session_id = None;
            entry.outbound_tx = None;
        }
        entry.last_seen_at = now;
    }

    pub async fn check_ws_connect_allowed(
        &self,
        p: &Principal,
        slug: &str,
    ) -> Result<(), AppError> {
        let g = self.compute_nodes.read().await;
        Self::check_owner_access(g.get(&(p.org_id, slug.to_string())), p, slug, true)
    }

    pub async fn register_ws_session(
        &self,
        principal: &Principal,
        slug: &str,
        authorized_space_ids: Vec<SpaceId>,
        outbound_tx: mpsc::Sender<String>,
    ) -> Result<u64, AppError> {
        let space_scope = if authorized_space_ids.is_empty() {
            if !matches!(principal.role, Role::Owner | Role::Admin) {
                return Err(AppError::Forbidden(
                    "non-admin nodes require space_id(s)".into(),
                ));
            }
            ComputeNodeSpaceScope::AllOrgSpaces
        } else {
            ComputeNodeSpaceScope::Explicit(authorized_space_ids)
        };
        let mut guard = self.compute_nodes.write().await;
        let key = (principal.org_id, slug.to_string());
        Self::check_owner_access(guard.get(&key), principal, slug, true)?;
        let session_id = self.next_ws_session_id.fetch_add(1, Ordering::Relaxed) + 1;
        let prev = guard.get(&key);
        let name = prev.and_then(|n| n.name.clone());
        let protocol_version = prev
            .map(|n| n.protocol_version.clone())
            .unwrap_or_else(|| COMPUTE_NODE_PROTOCOL_VERSION.to_string());
        let capabilities = prev.map(|n| n.capabilities.clone()).unwrap_or_default();
        let allowed_roots = prev.map(|n| n.allowed_roots.clone()).unwrap_or_default();
        let installed_harnesses = prev
            .map(|n| n.installed_harnesses.clone())
            .unwrap_or_default();
        guard.insert(
            key,
            ComputeNodeState {
                name,
                protocol_version,
                capabilities,
                allowed_roots,
                installed_harnesses,
                connected_ws: true,
                session_id: Some(session_id),
                owner_user_id: Some(principal.user_id),
                space_scope,
                outbound_tx: Some(outbound_tx),
                last_seen_at: Utc::now(),
            },
        );
        Ok(session_id)
    }

    pub async fn unregister_ws_session(&self, org_id: OrgId, slug: &str, session_id: u64) {
        let mut guard = self.compute_nodes.write().await;
        if let Some(e) = guard.get_mut(&(org_id, slug.to_string()))
            && e.session_id == Some(session_id)
        {
            (e.connected_ws, e.session_id, e.outbound_tx, e.last_seen_at) =
                (false, None, None, Utc::now());
        }
        drop(guard);
        self.pending_node_rpcs
            .write()
            .await
            .retain(|(o, s, _), (sid, _)| !(*o == org_id && s == slug && *sid == session_id));
    }

    pub async fn resolve_ws_response(
        &self,
        org_id: OrgId,
        slug: &str,
        session_id: Option<u64>,
        req_id: &str,
        response: NodeRpcResponse,
    ) -> bool {
        let mut pending = self.pending_node_rpcs.write().await;
        let key = (org_id, slug.to_string(), req_id.to_string());
        if let Some(exp) = session_id
            && pending.get(&key).is_some_and(|(sid, _)| *sid != exp)
        {
            return false;
        }
        let waiter = pending.remove(&key).map(|(_, tx)| tx);
        drop(pending);
        waiter.is_some_and(|tx| tx.send(response).is_ok())
    }

    /// Dispatches a JSON-RPC 2.0 request to an authenticated, online compute node belonging to
    /// `principal.org_id` and authorized for `(principal, space_id)`, enforcing a strict timeout.
    pub async fn dispatch_node_rpc(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        slug: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AppError> {
        let clean_slug = validate_compute_node_slug(slug)?;
        let (session_id, outbound_tx) = {
            let guard = self.compute_nodes.read().await;
            let Some(node) = guard.get(&(principal.org_id, clean_slug.clone())) else {
                return Err(AppError::NotFound(format!(
                    "compute node '{clean_slug}' is not online or not authorized in your organization"
                )));
            };
            if !node.connected_ws {
                return Err(AppError::NotFound(format!(
                    "compute node '{clean_slug}' is offline"
                )));
            }
            let space_allowed = match &node.space_scope {
                ComputeNodeSpaceScope::AllOrgSpaces => true,
                ComputeNodeSpaceScope::Explicit(spaces) => spaces.contains(&space_id),
            };
            if !space_allowed {
                return Err(AppError::Forbidden(format!(
                    "compute node '{clean_slug}' is not authorized for space '{space_id}'"
                )));
            }
            if let Some(owner_id) = node.owner_user_id
                && owner_id != principal.user_id
                && !matches!(principal.role, Role::Owner | Role::Admin)
            {
                return Err(AppError::Forbidden(format!(
                    "compute node '{clean_slug}' is bound to another user"
                )));
            }
            let sid = node.session_id.ok_or_else(|| {
                AppError::NotFound(format!("compute node '{clean_slug}' has no active session"))
            })?;
            let tx = node.outbound_tx.clone().ok_or_else(|| {
                AppError::NotFound(format!(
                    "compute node '{clean_slug}' does not have an active RPC channel"
                ))
            })?;
            (sid, tx)
        };

        let req_id = format!("srv-rpc-{}", Uuid::new_v4());
        let pending_key = (principal.org_id, clean_slug.clone(), req_id.clone());
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending_node_rpcs.write().await;
            if pending.len() >= MAX_PENDING_NODE_RPCS {
                return Err(AppError::RateLimited(
                    "too many concurrent compute node RPC requests; try again shortly".into(),
                ));
            }
            pending.insert(pending_key.clone(), (session_id, tx));
        }

        let frame = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let serialized = serde_json::to_string(&frame).map_err(|err| {
            AppError::Internal(format!("failed serializing node RPC frame: {err}"))
        })?;
        if outbound_tx.send(serialized).await.is_err() {
            self.pending_node_rpcs.write().await.remove(&pending_key);
            return Err(AppError::NotFound(format!(
                "compute node '{clean_slug}' disconnected before accepting request"
            )));
        }

        let resp = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(resp)) => resp,
            Ok(Err(_)) => {
                self.pending_node_rpcs.write().await.remove(&pending_key);
                return Err(AppError::Internal(format!(
                    "compute node '{clean_slug}' disconnected while executing '{method}'"
                )));
            }
            Err(_) => {
                self.pending_node_rpcs.write().await.remove(&pending_key);
                return Err(AppError::Internal(format!(
                    "compute node '{clean_slug}' timed out after {}s executing '{method}'",
                    timeout.as_secs()
                )));
            }
        };

        if let Some(err) = resp.error {
            return Err(map_node_rpc_error(&clean_slug, err));
        }
        Ok(resp.result.unwrap_or(Value::Null))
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

    /// Returns a read-only snapshot of all compute nodes registered for `org_id`,
    /// ordered online-first, then most recently seen, then by slug ascending.
    pub async fn list_org_nodes(&self, org_id: OrgId) -> Vec<OrgComputeNodeSnapshot> {
        let guard = self.compute_nodes.read().await;
        let mut nodes: Vec<OrgComputeNodeSnapshot> = guard
            .iter()
            .filter(|((entry_org, _), _)| *entry_org == org_id)
            .map(|((_, slug), state)| OrgComputeNodeSnapshot {
                slug: slug.clone(),
                name: state.name.clone().unwrap_or_else(|| slug.clone()),
                online: state.connected_ws,
                protocol_version: state.protocol_version.clone(),
                capabilities: state.capabilities.clone(),
                allowed_roots: state.allowed_roots.clone(),
                installed_harnesses: state.installed_harnesses.clone(),
                last_seen_at: state.last_seen_at,
            })
            .collect();
        nodes.sort_by(|a, b| {
            b.online
                .cmp(&a.online)
                .then_with(|| b.last_seen_at.cmp(&a.last_seen_at))
                .then_with(|| a.slug.cmp(&b.slug))
        });
        nodes
    }

    /// Resolves the first online compute node slug in `org_id` (most recently seen, then slug asc).
    pub async fn resolve_first_online_node_slug(&self, org_id: OrgId) -> Option<String> {
        self.list_org_nodes(org_id)
            .await
            .into_iter()
            .find(|node| node.online)
            .map(|node| node.slug)
    }

    /// Updates optional display name, allowed roots, and installed harness metadata for a node.
    pub async fn update_node_metadata(
        &self,
        org_id: OrgId,
        slug: &str,
        name: Option<String>,
        allowed_roots: Option<Vec<String>>,
        installed_harnesses: Option<Vec<String>>,
    ) {
        let mut guard = self.compute_nodes.write().await;
        if let Some(entry) = guard.get_mut(&(org_id, slug.to_string())) {
            if let Some(n) = name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                entry.name = Some(n);
            }
            if let Some(roots) = allowed_roots {
                entry.allowed_roots = roots;
            }
            if let Some(harnesses) = installed_harnesses {
                entry.installed_harnesses = harnesses;
            }
        }
    }

    /// Touches `last_seen_at` and optionally updates capability tags for a connected node.
    pub async fn touch_ws_node(
        &self,
        org_id: OrgId,
        slug: &str,
        session_id: u64,
        capabilities: Option<Vec<String>>,
    ) {
        let now = Utc::now();
        let mut guard = self.compute_nodes.write().await;
        if let Some(entry) = guard.get_mut(&(org_id, slug.to_string()))
            && entry.session_id == Some(session_id)
        {
            entry.last_seen_at = now;
            if let Some(caps) = capabilities {
                let harnesses = extract_harnesses_from_capabilities(&caps);
                if !harnesses.is_empty() {
                    entry.installed_harnesses = harnesses;
                }
                let roots = extract_roots_from_capabilities(&caps);
                if !roots.is_empty() {
                    entry.allowed_roots = roots;
                }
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

pub async fn require_any_editor_space_for_org(
    pool: &sqlx::PgPool,
    p: &Principal,
) -> Result<(), AppError> {
    if matches!(p.role, Role::Owner | Role::Admin) {
        return Ok(());
    }
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM space_members sm INNER JOIN spaces s ON s.id = sm.space_id \
         WHERE s.org_id = $1 AND sm.user_id = $2 AND sm.role IN ('editor', 'admin'))",
    )
    .bind(p.org_id.as_uuid())
    .bind(p.user_id.as_uuid())
    .fetch_one(pool)
    .await
    .map_err(|e| AppError::Internal(format!("space role check failed: {e}")))?;
    if !ok {
        return Err(AppError::Forbidden("editor/admin role required".into()));
    }
    Ok(())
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

fn map_node_rpc_error(slug: &str, err: NodeRpcErrorBody) -> AppError {
    let detail = format!(
        "compute node '{slug}' rejected task ({}): {}",
        err.code, err.message
    );
    match err.code {
        -32010 | -32012 | -32014 | -32019 => AppError::Forbidden(detail),
        -32602 | -32011 => AppError::BadRequest(detail),
        -32017 => AppError::RateLimited(detail),
        _ => AppError::Internal(detail),
    }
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

        // Non-consuming preview can be called repeatedly without consuming the grant,
        // and redeem still succeeds once and fails with 401 on the 2nd attempt.
        let preview_raw = generate_random_secret("fdb_pc_", 24);
        let preview_grant = SingleUseGrant {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            expires_at: Utc::now() + Duration::seconds(SINGLE_USE_TTL_SECS),
        };
        state
            .store_pair_code(&preview_raw, preview_grant.clone())
            .await?;
        let peek1 = state.peek_pair_code(&preview_raw).await?;
        let peek2 = state.peek_pair_code(&preview_raw).await?;
        assert_eq!(peek1.user_id, preview_grant.user_id);
        assert_eq!(peek2.org_id, preview_grant.org_id);
        let fp = CompatRuntimeState::pair_code_verification_fingerprint(&preview_raw);
        assert_eq!(fp.len(), 6);
        assert!(fp.chars().all(|c| c.is_ascii_digit()));
        assert!(state.consume_pair_code(&preview_raw).await.is_ok());
        assert!(matches!(
            state.consume_pair_code(&preview_raw).await,
            Err(AppError::Unauthorized(_))
        ));
        assert!(matches!(
            state.peek_pair_code(&preview_raw).await,
            Err(AppError::Unauthorized(_))
        ));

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

    #[tokio::test]
    async fn list_org_nodes_and_resolve_first_online_node_slug_respects_org_and_online_status()
    -> Result<(), Box<dyn std::error::Error>> {
        let state = CompatRuntimeState::new();
        let org_a = OrgId::new();
        let org_b = OrgId::new();
        let owner_a = Principal {
            user_id: UserId::new(),
            org_id: org_a,
            role: Role::Owner,
            email: "a@example.com".to_string(),
            display_name: "Owner A".to_string(),
            session_id: fdbase_proto::SessionId::new(),
        };
        let owner_b = Principal {
            user_id: UserId::new(),
            org_id: org_b,
            role: Role::Owner,
            email: "b@example.com".to_string(),
            display_name: "Owner B".to_string(),
            session_id: fdbase_proto::SessionId::new(),
        };

        // Offline heartbeat-only node in org_a
        state
            .record_heartbeat(
                &owner_a,
                "offline-box".to_string(),
                &ComputeNodeHeartbeatRequest {
                    slug: "offline-box".to_string(),
                    name: Some("Offline Box".to_string()),
                    kind: None,
                    protocol_version: Some("1.0".to_string()),
                    max_slots: 2,
                    active_slots: 0,
                    capabilities: vec![
                        "local_files".to_string(),
                        "harness:claude".to_string(),
                        "root:/Users/dev/repo".to_string(),
                    ],
                },
                Utc::now(),
            )
            .await?;

        assert_eq!(state.resolve_first_online_node_slug(org_a).await, None);

        // Online node in org_b must not leak into org_a
        let (tx_b, _rx_b) = mpsc::channel(4);
        state
            .register_ws_session(&owner_b, "other-org-node", Vec::new(), tx_b)
            .await?;
        assert_eq!(state.resolve_first_online_node_slug(org_a).await, None);
        assert_eq!(
            state.resolve_first_online_node_slug(org_b).await.as_deref(),
            Some("other-org-node")
        );

        // Online node in org_a with heartbeat metadata
        state
            .record_heartbeat(
                &owner_a,
                "mac-studio".to_string(),
                &ComputeNodeHeartbeatRequest {
                    slug: "mac-studio".to_string(),
                    name: Some("Mac Studio".to_string()),
                    kind: None,
                    protocol_version: Some("1.0".to_string()),
                    max_slots: 4,
                    active_slots: 1,
                    capabilities: vec![
                        "local_cli_agents".to_string(),
                        "codex".to_string(),
                        "claude".to_string(),
                        "allowed_root:/workspace/app".to_string(),
                    ],
                },
                Utc::now(),
            )
            .await?;
        let (tx_a, _rx_a) = mpsc::channel(4);
        state
            .register_ws_session(&owner_a, "mac-studio", Vec::new(), tx_a)
            .await?;

        assert_eq!(
            state.resolve_first_online_node_slug(org_a).await.as_deref(),
            Some("mac-studio")
        );

        let nodes_a = state.list_org_nodes(org_a).await;
        assert_eq!(nodes_a.len(), 2);
        assert_eq!(nodes_a[0].slug, "mac-studio");
        assert_eq!(nodes_a[0].name, "Mac Studio");
        assert!(nodes_a[0].online);
        assert_eq!(nodes_a[0].installed_harnesses, vec!["codex", "claude"]);
        assert_eq!(nodes_a[0].allowed_roots, vec!["/workspace/app"]);
        assert_eq!(nodes_a[1].slug, "offline-box");
        assert!(!nodes_a[1].online);
        assert_eq!(nodes_a[1].installed_harnesses, vec!["claude"]);
        assert_eq!(nodes_a[1].allowed_roots, vec!["/Users/dev/repo"]);

        Ok(())
    }
}

#[cfg(test)]
#[path = "compat_state_test.rs"]
mod security_tests;
