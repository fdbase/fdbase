//! Slot 3 (`AgentMemoryProvider`) bridge connecting local ZeroClaw sessions to
//! FDBase's Space `MemoryHub` over pure-Rust `rustls/ring` HTTP (`GET /api/v1/spaces/{space_id}/memory`).
//!
//! Enforces ADR-0006 prompt-cache freeze & Redline 5 (zero host-file mutation):
//! - `opening_memory()` fetches the Space's hot-tier (`tier=hot_index`) memories ONCE per session
//!   and freezes them into `<memory rev="...">` inside the leading `<system>` prompt.
//! - `warm_patch()` polls `GET /api/v1/spaces/{space_id}/memory?tier=hot_index&limit=...&since=<rev>`
//!   on subsequent turns and formats newly added/updated hot-tier entries as concise lines
//!   injected strictly outside `<system>` inside `<warm_patch kind="memory">`.
//! - Offline, unbound, 401/403/503, timeout, or parse failures degrade smoothly to
//!   `NoopMemoryProvider` / `Ok(None)` with structured `tracing::warn!` (zero panics,
//!   zero local SQLite/disk persistence, never touches `~/.claude` or `~/.codex`).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentMemoryProvider, AgentResult, MemoryOpening, MemoryWarmPatch,
    NoopMemoryProvider,
};
use reqwest::header::{ACCEPT, AUTHORIZATION};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

use crate::error::EdgeResult;
use crate::harness::own_memory::MemoryHubMcpBridgeConfig;
use crate::tls::build_http_client;

use super::provider::validate_llm_base_url;

/// Default HTTP timeout for Space `MemoryHub` requests (5 seconds).
pub const DEFAULT_MEMORY_TIMEOUT_MS: u64 = 5_000;
/// Minimum allowed HTTP timeout for `MemoryHub` requests (100 milliseconds).
const MIN_MEMORY_TIMEOUT_MS: u64 = 100;
/// Maximum allowed HTTP timeout for `MemoryHub` requests (30 seconds).
const MAX_MEMORY_TIMEOUT_MS: u64 = 30_000;
/// Default number of hot-tier memory entries fetched per Space.
pub const DEFAULT_MEMORY_LIMIT: usize = 32;
/// Hard ceiling matching server `ListMemoryQuery` max limit (200).
const MAX_MEMORY_LIMIT: usize = 200;
/// Per-entry content byte cap to keep opening and `<warm_patch>` prompts compact.
const MAX_MEMORY_ENTRY_BYTES: usize = 512;

/// Active memory driver backing local ZeroClaw sessions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalMemoryDriverKind {
    #[default]
    Pg17Builtin,
    ExternalMcp,
}

impl LocalMemoryDriverKind {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Pg17Builtin => "pg17_builtin",
            Self::ExternalMcp => "external_mcp",
        }
    }

    #[must_use]
    pub const fn label(&self) -> &'static str {
        match self {
            Self::Pg17Builtin => "PostgreSQL 17 内置（Space MemoryHub）",
            Self::ExternalMcp => "外部 MCP 记忆驱动",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pg17_builtin" | "pg17" | "builtin" => Some(Self::Pg17Builtin),
            "external_mcp" | "mcp" | "external" => Some(Self::ExternalMcp),
            _ => None,
        }
    }
}

/// Connection mode reported for local ZeroClaw `MemoryHub` driver health.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalMemoryConnectionMode {
    Online,
    OfflineDegraded,
}

/// Wire status DTO aligned 1:1 with NSH `MemoryDriverStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalMemoryDriverStatus {
    pub driver: LocalMemoryDriverKind,
    pub healthy: bool,
    pub mode: LocalMemoryConnectionMode,
    pub degraded: bool,
    pub provider: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Probes the Space `MemoryHub` endpoint over pure-Rust `rustls/ring` HTTP and returns a
/// structured driver status DTO. Offline, unbound, timeout, or non-2xx responses degrade
/// smoothly to `OfflineDegraded` + `NoopMemoryProvider` without blocking local execution.
pub async fn probe_local_memory_driver(
    driver: LocalMemoryDriverKind,
    config: Option<&SpaceMemoryConfig>,
) -> LocalMemoryDriverStatus {
    let Some(cfg) = config else {
        return LocalMemoryDriverStatus {
            driver,
            healthy: false,
            mode: LocalMemoryConnectionMode::OfflineDegraded,
            degraded: true,
            provider: "noop".to_string(),
            label: driver.label().to_string(),
            latency_ms: None,
            endpoint: None,
            detail: Some(
                "未绑定 FDBase Space 或处于离线模式，已平滑降级至 NoopMemoryProvider".to_string(),
            ),
        };
    };

    let timeout = Duration::from_millis(
        cfg.timeout_ms
            .clamp(MIN_MEMORY_TIMEOUT_MS, MAX_MEMORY_TIMEOUT_MS),
    );
    let http = match build_http_client(cfg.pinned_spki_sha256.as_deref(), timeout, true) {
        Ok(client) => client,
        Err(err) => {
            return LocalMemoryDriverStatus {
                driver,
                healthy: false,
                mode: LocalMemoryConnectionMode::OfflineDegraded,
                degraded: true,
                provider: "noop".to_string(),
                label: driver.label().to_string(),
                latency_ms: None,
                endpoint: Some(cfg.server_url.clone()),
                detail: Some(format!(
                    "TLS 客户端初始化失败，已降级至 NoopMemoryProvider：{err}"
                )),
            };
        }
    };

    let url = format!(
        "{}/api/v1/spaces/{}/memory?tier=hot_index&limit=1",
        cfg.server_url, cfg.space_id
    );
    let started = Instant::now();
    let send_res = tokio::time::timeout(
        timeout,
        http.get(&url)
            .header(ACCEPT, "application/json")
            .header(AUTHORIZATION, format!("Bearer {}", cfg.auth_token))
            .send(),
    )
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;

    match send_res {
        Ok(Ok(resp)) if resp.status().is_success() => LocalMemoryDriverStatus {
            driver,
            healthy: true,
            mode: LocalMemoryConnectionMode::Online,
            degraded: false,
            provider: "space_memory_hub".to_string(),
            label: driver.label().to_string(),
            latency_ms: Some(elapsed_ms),
            endpoint: Some(cfg.server_url.clone()),
            detail: None,
        },
        Ok(Ok(resp)) => LocalMemoryDriverStatus {
            driver,
            healthy: false,
            mode: LocalMemoryConnectionMode::OfflineDegraded,
            degraded: true,
            provider: "noop".to_string(),
            label: driver.label().to_string(),
            latency_ms: Some(elapsed_ms),
            endpoint: Some(cfg.server_url.clone()),
            detail: Some(format!(
                "Space MemoryHub 返回 HTTP {}，已平滑降级至 NoopMemoryProvider",
                resp.status().as_u16()
            )),
        },
        Ok(Err(err)) => LocalMemoryDriverStatus {
            driver,
            healthy: false,
            mode: LocalMemoryConnectionMode::OfflineDegraded,
            degraded: true,
            provider: "noop".to_string(),
            label: driver.label().to_string(),
            latency_ms: Some(elapsed_ms),
            endpoint: Some(cfg.server_url.clone()),
            detail: Some(format!(
                "无法连接 Space MemoryHub（已降级至 NoopMemoryProvider）：{err}"
            )),
        },
        Err(_) => LocalMemoryDriverStatus {
            driver,
            healthy: false,
            mode: LocalMemoryConnectionMode::OfflineDegraded,
            degraded: true,
            provider: "noop".to_string(),
            label: driver.label().to_string(),
            latency_ms: Some(elapsed_ms),
            endpoint: Some(cfg.server_url.clone()),
            detail: Some(format!(
                "Space MemoryHub 探测超时（{}ms），已平滑降级至 NoopMemoryProvider",
                timeout.as_millis()
            )),
        },
    }
}

/// Resolved binding configuration for fetching Space `MemoryHub` entries from an FDBase instance.
#[derive(Debug, Clone)]
pub struct SpaceMemoryConfig {
    pub server_url: String,
    pub auth_token: String,
    pub space_id: String,
    pub limit: usize,
    pub timeout_ms: u64,
    pub pinned_spki_sha256: Option<String>,
}

impl SpaceMemoryConfig {
    /// Creates a `SpaceMemoryConfig` after validating `server_url` (`https://` or loopback `http://`).
    pub fn new(
        server_url: impl AsRef<str>,
        auth_token: impl Into<String>,
        space_id: impl Into<String>,
    ) -> EdgeResult<Self> {
        let validated_url = validate_llm_base_url(server_url.as_ref())?;
        Ok(Self {
            server_url: validated_url,
            auth_token: auth_token.into(),
            space_id: space_id.into(),
            limit: DEFAULT_MEMORY_LIMIT,
            timeout_ms: DEFAULT_MEMORY_TIMEOUT_MS,
            pinned_spki_sha256: None,
        })
    }

    /// Resolves a Space `MemoryHub` binding from the caller-provided `extra_env` (falling back
    /// to process env).
    ///
    /// Note: unlike child-process env maps (which scrub `FDBASE_TOKEN` via
    /// `apply_sanitized_extra_env`), Space `MemoryHub` credentials stay strictly in-process inside
    /// `SpaceMemoryHubProvider` and are never forwarded to spawned tools.
    ///
    /// Returns `None` when the session is not bound to an FDBase instance + Space or when
    /// the configured URL fails origin validation (never blocks local execution).
    pub fn resolve(extra_env: &HashMap<String, String>) -> Option<Self> {
        Self::resolve_with_mcp(extra_env, None)
    }

    /// Resolves a Space `MemoryHub` binding from `extra_env`, falling back to an optional
    /// `MemoryHubMcpBridgeConfig` supplied on `LocalHarnessRunRequest`.
    pub fn resolve_with_mcp(
        extra_env: &HashMap<String, String>,
        mcp_bridge: Option<&MemoryHubMcpBridgeConfig>,
    ) -> Option<Self> {
        let get_nonempty = |k: &str| -> Option<String> {
            let raw = extra_env
                .get(k)
                .cloned()
                .or_else(|| std::env::var(k).ok())?;
            sanitize_env_value(&raw)
        };

        let limit = get_nonempty("FDBASE_MEMORY_LIMIT")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(DEFAULT_MEMORY_LIMIT)
            .clamp(1, MAX_MEMORY_LIMIT);
        let timeout_ms = get_nonempty("FDBASE_MEMORY_TIMEOUT_MS")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(DEFAULT_MEMORY_TIMEOUT_MS)
            .clamp(MIN_MEMORY_TIMEOUT_MS, MAX_MEMORY_TIMEOUT_MS);
        let pinned_spki_sha256 = get_nonempty("FDBASE_TLS_PIN_SHA256");

        let env_url = get_nonempty("FDBASE_SERVER_URL")
            .or_else(|| get_nonempty("FDBASE_INSTANCE_URL"))
            .or_else(|| get_nonempty("FDBASE_BASE_URL"));
        let env_token = get_nonempty("FDBASE_TOKEN")
            .or_else(|| get_nonempty("FDBASE_API_TOKEN"))
            .or_else(|| get_nonempty("FDBASE_AUTH_TOKEN"));
        let env_space = get_nonempty("FDBASE_SPACE_ID");

        let (raw_url, auth_token, space_id) = match (env_url, env_token, env_space) {
            (Some(u), Some(t), Some(s)) => (u, t, s),
            _ => {
                let bridge = mcp_bridge?;
                let derived_url = derive_server_base_url_from_mcp(&bridge.endpoint_url)?;
                let token = bridge
                    .bearer_token
                    .as_deref()
                    .and_then(sanitize_env_value)
                    .or_else(|| {
                        get_nonempty("FDBASE_TOKEN")
                            .or_else(|| get_nonempty("FDBASE_API_TOKEN"))
                            .or_else(|| get_nonempty("FDBASE_AUTH_TOKEN"))
                    })?;
                let space = sanitize_env_value(&bridge.space_id)?;
                (derived_url, token, space)
            }
        };

        let server_url = match validate_llm_base_url(&raw_url) {
            Ok(u) => u,
            Err(err) => {
                tracing::warn!(
                    space_id = %space_id,
                    error = %err,
                    "ignoring invalid FDBase MemoryHub server URL; degrading to noop"
                );
                return None;
            }
        };

        Some(Self {
            server_url,
            auth_token,
            space_id,
            limit,
            timeout_ms,
            pinned_spki_sha256,
        })
    }
}

fn sanitize_env_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Derives the base FDBase HTTP origin (plus any reverse-proxy path prefix) from a
/// `MemoryHubMcpBridgeConfig::endpoint_url` by stripping trailing `/api/v1/mcp` or `/mcp`.
fn derive_server_base_url_from_mcp(endpoint_url: &str) -> Option<String> {
    let trimmed = sanitize_env_value(endpoint_url)?;
    let mut base = Url::parse(&trimmed).ok()?;
    let stripped_path = {
        let path = base.path().trim_end_matches('/');
        path.strip_suffix("/api/v1/mcp/memory")
            .or_else(|| path.strip_suffix("/api/v1/mcp"))
            .or_else(|| path.strip_suffix("/mcp"))
            .unwrap_or(path)
            .to_string()
    };
    base.set_query(None);
    base.set_fragment(None);
    base.set_path(&stripped_path);
    Some(base.as_str().trim_end_matches('/').to_string())
}

/// Wire DTO aligned 1:1 with `fdbase_proto::dto::memory::MemoryEntryView`.
#[derive(Debug, Clone, Deserialize)]
struct SpaceMemoryEntryDto {
    id: Uuid,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    tier: String,
    #[serde(default)]
    topic_path: String,
    #[serde(default)]
    version_rev: i64,
    content: String,
    #[serde(default)]
    source_uri: String,
    #[serde(default)]
    source_label: String,
    #[serde(default)]
    created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    updated_at: Option<DateTime<Utc>>,
}

impl SpaceMemoryEntryDto {
    fn version_millis(&self) -> i64 {
        self.updated_at
            .or(self.created_at)
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0)
    }

    fn version_tuple(&self) -> (i64, i64) {
        (self.version_rev, self.version_millis())
    }

    fn is_hot_tier(&self) -> bool {
        let trimmed = self.tier.trim();
        trimmed.is_empty() || trimmed.eq_ignore_ascii_case("hot_index")
    }
}

#[derive(Debug)]
struct FetchedMemoryBatch {
    entries: Vec<SpaceMemoryEntryDto>,
    header_rev: Option<u64>,
}

#[derive(Debug, Default)]
struct SessionMemoryState {
    opening: Option<MemoryOpening>,
    seen_versions: HashMap<Uuid, (i64, i64)>,
    current_revision: u64,
}

/// Pure-Rust `rustls/ring` `AgentMemoryProvider` pulling Space `MemoryHub` hot-tier
/// entries in-memory only (zero SQLite, zero disk cache).
pub struct SpaceMemoryHubProvider {
    config: SpaceMemoryConfig,
    http: reqwest::Client,
    sessions: Mutex<HashMap<String, SessionMemoryState>>,
}

impl SpaceMemoryHubProvider {
    pub fn new(config: SpaceMemoryConfig) -> EdgeResult<Self> {
        let timeout = Duration::from_millis(
            config
                .timeout_ms
                .clamp(MIN_MEMORY_TIMEOUT_MS, MAX_MEMORY_TIMEOUT_MS),
        );
        let http = build_http_client(config.pinned_spki_sha256.as_deref(), timeout, true)?;
        Ok(Self {
            config,
            http,
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub fn config(&self) -> &SpaceMemoryConfig {
        &self.config
    }

    /// Returns the last observed revision cursor for `session_id` (0 if not yet initialized).
    pub async fn session_revision(&self, session_id: &str) -> u64 {
        self.sessions
            .lock()
            .await
            .get(session_id)
            .map(|s| s.current_revision)
            .unwrap_or(0)
    }

    fn list_memory_url(&self, since_rev: Option<u64>) -> String {
        match since_rev {
            Some(rev) => format!(
                "{}/api/v1/spaces/{}/memory?tier=hot_index&limit={}&since={}",
                self.config.server_url, self.config.space_id, self.config.limit, rev
            ),
            None => format!(
                "{}/api/v1/spaces/{}/memory?tier=hot_index&limit={}",
                self.config.server_url, self.config.space_id, self.config.limit
            ),
        }
    }

    async fn fetch_entries(&self, since_rev: Option<u64>) -> Option<FetchedMemoryBatch> {
        let url = self.list_memory_url(since_rev);
        let timeout = Duration::from_millis(
            self.config
                .timeout_ms
                .clamp(MIN_MEMORY_TIMEOUT_MS, MAX_MEMORY_TIMEOUT_MS),
        );

        let send_res = tokio::time::timeout(
            timeout,
            self.http
                .get(&url)
                .header(ACCEPT, "application/json")
                .header(AUTHORIZATION, format!("Bearer {}", self.config.auth_token))
                .send(),
        )
        .await;

        let resp = match send_res {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                tracing::warn!(
                    space_id = %self.config.space_id,
                    error = %err,
                    "space memory hub request failed; degrading to noop"
                );
                return None;
            }
            Err(_) => {
                tracing::warn!(
                    space_id = %self.config.space_id,
                    timeout_ms = timeout.as_millis() as u64,
                    "space memory hub request timed out; degrading to noop"
                );
                return None;
            }
        };

        let status = resp.status();
        if !status.is_success() {
            tracing::warn!(
                space_id = %self.config.space_id,
                status = status.as_u16(),
                "space memory hub returned non-success status; degrading to noop"
            );
            return None;
        }

        let header_rev = resp
            .headers()
            .get("x-memory-rev")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());

        match tokio::time::timeout(timeout, resp.json::<Vec<SpaceMemoryEntryDto>>()).await {
            Ok(Ok(entries)) => Some(FetchedMemoryBatch {
                entries,
                header_rev,
            }),
            Ok(Err(err)) => {
                tracing::warn!(
                    space_id = %self.config.space_id,
                    error = %err,
                    "space memory hub returned invalid JSON; degrading to noop"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    space_id = %self.config.space_id,
                    timeout_ms = timeout.as_millis() as u64,
                    "space memory hub body read timed out; degrading to noop"
                );
                None
            }
        }
    }
}

impl AgentMemoryProvider for SpaceMemoryHubProvider {
    fn opening_memory<'a>(
        &'a self,
        session_id: &'a str,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryOpening>>> {
        Box::pin(async move {
            // Return frozen opening if this session already initialized.
            {
                let guard = self.sessions.lock().await;
                if let Some(state) = guard.get(session_id) {
                    return Ok(state.opening.clone());
                }
            }

            let Some(batch) = self.fetch_entries(None).await else {
                return Ok(None);
            };

            let mut guard = self.sessions.lock().await;
            if let Some(state) = guard.get(session_id) {
                return Ok(state.opening.clone());
            }

            let mut state = SessionMemoryState::default();
            let mut max_entry_rev = 0u64;
            let mut lines = Vec::new();
            for entry in &batch.entries {
                if !entry.is_hot_tier() {
                    continue;
                }
                state.seen_versions.insert(entry.id, entry.version_tuple());
                if entry.version_rev > 0 {
                    max_entry_rev = max_entry_rev.max(entry.version_rev as u64);
                }
                if let Some(line) = format_memory_entry_line(entry) {
                    lines.push(line);
                }
            }

            let initial_rev = batch.header_rev.unwrap_or(0).max(max_entry_rev).max(1);
            state.current_revision = initial_rev;
            if lines.is_empty() {
                guard.insert(session_id.to_string(), state);
                return Ok(None);
            }

            let opening = MemoryOpening {
                content: lines.join("\n"),
                revision: initial_rev,
            };
            state.opening = Some(opening.clone());
            guard.insert(session_id.to_string(), state);
            Ok(Some(opening))
        })
    }

    fn warm_patch<'a>(
        &'a self,
        session_id: &'a str,
        after_revision: u64,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryWarmPatch>>> {
        Box::pin(async move {
            let since_rev = {
                let guard = self.sessions.lock().await;
                guard
                    .get(session_id)
                    .map(|s| s.current_revision)
                    .unwrap_or(0)
                    .max(after_revision)
            };

            let Some(batch) = self.fetch_entries(Some(since_rev)).await else {
                return Ok(None);
            };

            let mut guard = self.sessions.lock().await;
            let state = guard.entry(session_id.to_string()).or_default();

            let mut delta_lines = Vec::new();
            let mut max_entry_rev = 0u64;
            for entry in &batch.entries {
                if !entry.is_hot_tier() {
                    continue;
                }
                if entry.version_rev > 0 {
                    max_entry_rev = max_entry_rev.max(entry.version_rev as u64);
                }
                let ver = entry.version_tuple();
                let is_new_or_updated = match state.seen_versions.get(&entry.id) {
                    None => true,
                    Some(&prev) => ver.0 > prev.0 || ver.1 > prev.1,
                };
                if is_new_or_updated {
                    state.seen_versions.insert(entry.id, ver);
                    if let Some(line) = format_memory_entry_line(entry) {
                        delta_lines.push(line);
                    }
                }
            }

            if delta_lines.is_empty() {
                if let Some(hrev) = batch.header_rev {
                    state.current_revision = state.current_revision.max(hrev);
                }
                return Ok(None);
            }

            let floor_rev = state.current_revision.max(after_revision).saturating_add(1);
            let next_rev = batch
                .header_rev
                .unwrap_or(0)
                .max(max_entry_rev)
                .max(floor_rev);
            state.current_revision = next_rev;
            Ok(Some(MemoryWarmPatch {
                content: delta_lines.join("\n"),
                revision: next_rev,
            }))
        })
    }
}

/// Resolves the appropriate `AgentMemoryProvider` for a local ZeroClaw session:
/// returns `SpaceMemoryHubProvider` when FDBase Space binding env vars are present and valid,
/// otherwise degrades silently to `NoopMemoryProvider`.
pub fn resolve_space_memory_provider(
    extra_env: &HashMap<String, String>,
) -> Arc<dyn AgentMemoryProvider> {
    resolve_space_memory_provider_with_status_and_mcp(extra_env, None, false).0
}

/// Resolves the appropriate `AgentMemoryProvider` from `extra_env` or an optional
/// `MemoryHubMcpBridgeConfig`, degrading silently to `NoopMemoryProvider` when unbound or invalid.
pub fn resolve_space_memory_provider_with_mcp(
    extra_env: &HashMap<String, String>,
    mcp_bridge: Option<&MemoryHubMcpBridgeConfig>,
) -> Arc<dyn AgentMemoryProvider> {
    resolve_space_memory_provider_with_status_and_mcp(extra_env, mcp_bridge, false).0
}

/// Resolves the `AgentMemoryProvider` together with its [`MemoryHubBridgeState`] and optional
/// fallback reason so callers can surface whether Space `MemoryHub` is active or degraded to
/// `NoopMemoryProvider` (`ZC-11`).
pub fn resolve_space_memory_provider_with_status(
    extra_env: &HashMap<String, String>,
    offline_mode: bool,
) -> (
    Arc<dyn AgentMemoryProvider>,
    crate::harness::own_memory::MemoryHubBridgeState,
    Option<String>,
) {
    resolve_space_memory_provider_with_status_and_mcp(extra_env, None, offline_mode)
}

/// Resolves the `AgentMemoryProvider` from `extra_env` or an optional `MemoryHubMcpBridgeConfig`,
/// together with its [`MemoryHubBridgeState`] and optional fallback reason.
pub fn resolve_space_memory_provider_with_status_and_mcp(
    extra_env: &HashMap<String, String>,
    mcp_bridge: Option<&MemoryHubMcpBridgeConfig>,
    offline_mode: bool,
) -> (
    Arc<dyn AgentMemoryProvider>,
    crate::harness::own_memory::MemoryHubBridgeState,
    Option<String>,
) {
    use crate::harness::own_memory::MemoryHubBridgeState;

    if offline_mode {
        return (
            Arc::new(NoopMemoryProvider),
            MemoryHubBridgeState::DegradedNoop,
            Some("offline_mode_noop_fallback".to_string()),
        );
    }
    if extra_env
        .get("FDBASE_MEMORY_HUB_DISABLED")
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
    {
        return (
            Arc::new(NoopMemoryProvider),
            MemoryHubBridgeState::Disabled,
            Some("memory_hub_bridge_disabled".to_string()),
        );
    }
    let Some(cfg) = SpaceMemoryConfig::resolve_with_mcp(extra_env, mcp_bridge) else {
        let had_space = extra_env
            .get("FDBASE_SPACE_ID")
            .is_some_and(|v| !v.trim().is_empty())
            || mcp_bridge.is_some();
        return (
            Arc::new(NoopMemoryProvider),
            if had_space {
                MemoryHubBridgeState::DegradedNoop
            } else {
                MemoryHubBridgeState::Unbound
            },
            if had_space {
                Some("missing_or_invalid_memory_hub_credentials".to_string())
            } else {
                None
            },
        );
    };
    match SpaceMemoryHubProvider::new(cfg) {
        Ok(provider) => (Arc::new(provider), MemoryHubBridgeState::Active, None),
        Err(err) => {
            tracing::warn!(
                error = %err,
                "failed to initialize SpaceMemoryHubProvider HTTP client; degrading to noop"
            );
            (
                Arc::new(NoopMemoryProvider),
                MemoryHubBridgeState::DegradedNoop,
                Some(format!("http_client_init_failed: {err}")),
            )
        }
    }
}

fn format_memory_entry_line(entry: &SpaceMemoryEntryDto) -> Option<String> {
    let collapsed = collapse_single_line(&entry.content);
    if collapsed.is_empty() {
        return None;
    }
    let truncated = crate::compute_node::truncate_utf8_bytes(&collapsed, MAX_MEMORY_ENTRY_BYTES);
    let safe_content = escape_xml_fence(truncated);
    let kind = if entry.kind.trim().is_empty() {
        "fact"
    } else {
        entry.kind.trim()
    };
    let topic_tag = {
        let t = collapse_single_line(&entry.topic_path);
        if t.is_empty() {
            String::new()
        } else {
            format!(" ({})", escape_xml_fence(&t))
        }
    };
    let source = if !entry.source_label.trim().is_empty() {
        Some(escape_xml_fence(&collapse_single_line(&entry.source_label)))
    } else if !entry.source_uri.trim().is_empty() {
        Some(escape_xml_fence(&collapse_single_line(&entry.source_uri)))
    } else {
        None
    };

    match source {
        Some(src) if !src.is_empty() => Some(format!(
            "- [{kind}]{topic_tag} {safe_content} (source: {src})"
        )),
        _ => Some(format!("- [{kind}]{topic_tag} {safe_content}")),
    }
}

fn collapse_single_line(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn escape_xml_fence(raw: &str) -> String {
    raw.replace('<', "&lt;").replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_space_memory_config_from_mcp_bridge_and_strips_mcp_suffix() {
        let local_endpoint = concat!("http://", "127.0.0.1:8787/api/v1/mcp");
        let expected_base = concat!("http://", "127.0.0.1:8787");
        let bridge = MemoryHubMcpBridgeConfig {
            endpoint_url: local_endpoint.to_string(),
            bearer_token: Some("tok-mcp-123".to_string()),
            space_id: "space-42".to_string(),
        };
        let cfg = SpaceMemoryConfig::resolve_with_mcp(&HashMap::new(), Some(&bridge));
        assert!(cfg.is_some());
        if let Some(c) = cfg {
            assert_eq!(c.server_url, expected_base);
            assert_eq!(c.auth_token, "tok-mcp-123");
            assert_eq!(c.space_id, "space-42");
        }

        // Plaintext non-loopback HTTP MUST be rejected and degrade to None.
        let insecure = MemoryHubMcpBridgeConfig {
            endpoint_url: concat!("http://", "192.0.2.10:8080/mcp").to_string(),
            bearer_token: Some("tok".to_string()),
            space_id: "space-42".to_string(),
        };
        assert!(SpaceMemoryConfig::resolve_with_mcp(&HashMap::new(), Some(&insecure)).is_none());
    }

    #[test]
    fn list_memory_url_includes_hot_tier_and_optional_since_revision() {
        let base = concat!("http://", "127.0.0.1:9000");
        let cfg = SpaceMemoryConfig {
            server_url: base.to_string(),
            auth_token: "tok".to_string(),
            space_id: "sp-1".to_string(),
            limit: 40,
            timeout_ms: 2_000,
            pinned_spki_sha256: None,
        };
        let Ok(provider) = SpaceMemoryHubProvider::new(cfg) else {
            panic!("provider init failed");
        };
        assert_eq!(
            provider.list_memory_url(None),
            format!("{base}/api/v1/spaces/sp-1/memory?tier=hot_index&limit=40")
        );
        assert_eq!(
            provider.list_memory_url(Some(7)),
            format!("{base}/api/v1/spaces/sp-1/memory?tier=hot_index&limit=40&since=7")
        );
    }

    #[tokio::test]
    async fn probe_local_memory_driver_reports_online_and_offline_degraded_cleanly() {
        let unbound = probe_local_memory_driver(LocalMemoryDriverKind::Pg17Builtin, None).await;
        assert!(!unbound.healthy);
        assert!(unbound.degraded);
        assert_eq!(unbound.mode, LocalMemoryConnectionMode::OfflineDegraded);
        assert_eq!(unbound.provider, "noop");

        let app = axum::Router::new().route(
            "/api/v1/spaces/{space_id}/memory",
            axum::routing::get(|| async { axum::Json(serde_json::json!([])) }),
        );
        let Ok(listener) = tokio::net::TcpListener::bind("127.0.0.1:0").await else {
            panic!("bind failed");
        };
        let Ok(addr) = listener.local_addr() else {
            panic!("local_addr failed");
        };
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = SpaceMemoryConfig {
            server_url: format!("http://{addr}"),
            auth_token: "tok-probe".to_string(),
            space_id: "sp-probe".to_string(),
            limit: 16,
            timeout_ms: 2_000,
            pinned_spki_sha256: None,
        };
        let online =
            probe_local_memory_driver(LocalMemoryDriverKind::ExternalMcp, Some(&cfg)).await;
        assert!(online.healthy);
        assert!(!online.degraded);
        assert_eq!(online.driver, LocalMemoryDriverKind::ExternalMcp);
        assert_eq!(online.mode, LocalMemoryConnectionMode::Online);
        assert_eq!(online.provider, "space_memory_hub");

        srv.abort();
    }
}
