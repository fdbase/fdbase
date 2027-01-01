//! Slot 3 (`AgentMemoryProvider`) bridge connecting local ZeroClaw sessions to
//! FDBase's Space `MemoryHub` over pure-Rust `rustls/ring` HTTP (`GET /api/v1/spaces/{space_id}/memory`).
//!
//! Enforces ADR-0006 prompt-cache freeze:
//! - `opening_memory()` fetches the Space's hot-tier memories ONCE per session and freezes them.
//! - `warm_patch()` fetches incremental additions/updates on subsequent turns and formats them
//!   as concise single-line entries injected strictly outside `<system>`.
//! - Offline, unbound, 401/403/503, timeout, or parse failures degrade smoothly to `Noop`
//!   with structured `tracing::warn!` (zero panics, zero local SQLite/disk persistence).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentMemoryProvider, AgentResult, MemoryOpening, MemoryWarmPatch,
    NoopMemoryProvider,
};
use reqwest::header::{ACCEPT, AUTHORIZATION};
use serde::Deserialize;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::error::EdgeResult;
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
        let get_nonempty = |k: &str| -> Option<String> {
            let raw = extra_env
                .get(k)
                .cloned()
                .or_else(|| std::env::var(k).ok())?;
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.len() > 4096
                || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
            {
                return None;
            }
            Some(trimmed.to_string())
        };

        let raw_url = get_nonempty("FDBASE_SERVER_URL")
            .or_else(|| get_nonempty("FDBASE_INSTANCE_URL"))
            .or_else(|| get_nonempty("FDBASE_BASE_URL"))?;
        let auth_token = get_nonempty("FDBASE_TOKEN")
            .or_else(|| get_nonempty("FDBASE_API_TOKEN"))
            .or_else(|| get_nonempty("FDBASE_AUTH_TOKEN"))?;
        let space_id = get_nonempty("FDBASE_SPACE_ID")?;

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

        let limit = get_nonempty("FDBASE_MEMORY_LIMIT")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(DEFAULT_MEMORY_LIMIT)
            .clamp(1, MAX_MEMORY_LIMIT);
        let timeout_ms = get_nonempty("FDBASE_MEMORY_TIMEOUT_MS")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(DEFAULT_MEMORY_TIMEOUT_MS)
            .clamp(MIN_MEMORY_TIMEOUT_MS, MAX_MEMORY_TIMEOUT_MS);
        let pinned_spki_sha256 = get_nonempty("FDBASE_TLS_PIN_SHA256");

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

/// Wire DTO aligned 1:1 with `fdbase_proto::dto::memory::MemoryEntryView`.
#[derive(Debug, Clone, Deserialize)]
struct SpaceMemoryEntryDto {
    id: Uuid,
    #[serde(default)]
    kind: String,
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
}

#[derive(Debug, Default)]
struct SessionMemoryState {
    opening: Option<MemoryOpening>,
    seen_versions: HashMap<Uuid, i64>,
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

    fn list_memory_url(&self) -> String {
        format!(
            "{}/api/v1/spaces/{}/memory?limit={}",
            self.config.server_url, self.config.space_id, self.config.limit
        )
    }

    async fn fetch_entries(&self) -> Option<Vec<SpaceMemoryEntryDto>> {
        let url = self.list_memory_url();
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

        match tokio::time::timeout(timeout, resp.json::<Vec<SpaceMemoryEntryDto>>()).await {
            Ok(Ok(entries)) => Some(entries),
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

            let Some(entries) = self.fetch_entries().await else {
                return Ok(None);
            };

            let mut guard = self.sessions.lock().await;
            if let Some(state) = guard.get(session_id) {
                return Ok(state.opening.clone());
            }

            let mut state = SessionMemoryState::default();
            for entry in &entries {
                state.seen_versions.insert(entry.id, entry.version_millis());
            }

            let lines: Vec<String> = entries
                .iter()
                .filter_map(format_memory_entry_line)
                .collect();
            if lines.is_empty() {
                guard.insert(session_id.to_string(), state);
                return Ok(None);
            }

            let opening = MemoryOpening {
                content: lines.join("\n"),
                revision: 1,
            };
            state.current_revision = 1;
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
            let Some(entries) = self.fetch_entries().await else {
                return Ok(None);
            };

            let mut guard = self.sessions.lock().await;
            let state = guard.entry(session_id.to_string()).or_default();

            let mut delta_lines = Vec::new();
            for entry in &entries {
                let ver = entry.version_millis();
                let is_new_or_updated = match state.seen_versions.get(&entry.id) {
                    None => true,
                    Some(&prev) => ver > prev,
                };
                if is_new_or_updated {
                    state.seen_versions.insert(entry.id, ver);
                    if let Some(line) = format_memory_entry_line(entry) {
                        delta_lines.push(line);
                    }
                }
            }

            if delta_lines.is_empty() {
                return Ok(None);
            }

            let next_rev = state.current_revision.max(after_revision).saturating_add(1);
            state.current_revision = next_rev;
            Ok(Some(MemoryWarmPatch {
                content: delta_lines.join(" | "),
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
    resolve_space_memory_provider_with_status(extra_env, false).0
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
    let Some(cfg) = SpaceMemoryConfig::resolve(extra_env) else {
        let had_space = extra_env
            .get("FDBASE_SPACE_ID")
            .is_some_and(|v| !v.trim().is_empty());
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
    let source = if !entry.source_label.trim().is_empty() {
        Some(escape_xml_fence(&collapse_single_line(&entry.source_label)))
    } else if !entry.source_uri.trim().is_empty() {
        Some(escape_xml_fence(&collapse_single_line(&entry.source_uri)))
    } else {
        None
    };

    match source {
        Some(src) if !src.is_empty() => Some(format!("- [{kind}] {safe_content} (source: {src})")),
        _ => Some(format!("- [{kind}] {safe_content}")),
    }
}

fn collapse_single_line(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn escape_xml_fence(raw: &str) -> String {
    raw.replace('<', "&lt;").replace('>', "&gt;")
}
