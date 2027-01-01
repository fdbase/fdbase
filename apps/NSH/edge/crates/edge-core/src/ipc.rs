//! Native local IPC control plane over Tokio Unix Domain Sockets (`0700` dir, `0600` socket,
//! `SO_PEERCRED`/`getpeereid` peer UID check) and Windows Named Pipes (`first_pipe_instance(true)`,
//! `pipe_mode(Byte)` BEFORE `reject_remote_clients(true)` avoiding `RUSTSEC-2023-0001`,
//! and custom current-user SID DACL).
//!
//! Zero `interprocess` crate dependency! Serves `axum` HTTP/1.1 + SSE directly over the OS IPC stream,
//! authenticated by a 256-bit random IPC token read from the first JSON line of `stdin` with
//! constant-time comparison and `app_version` handshake verification.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::convert::Infallible;
use std::io::BufRead;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::StreamExt;
use http_body_util::Limited;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, RwLock, Semaphore, broadcast, mpsc};
use tokio_stream::wrappers::BroadcastStream;
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};
use zeroize::Zeroizing;

use crate::compute_node::{
    ComputeNodeClient, ComputeNodeConfig, LocalCapabilities, normalize_node_slug,
    read_reqwest_body_bounded,
};
#[cfg(unix)]
use crate::credentials::ensure_private_dir;
use crate::credentials::{
    CredentialStore, atomic_write_file_preserving_dir_mode, atomic_write_private_file,
    delete_secret_async, get_secret_async, read_regular_file_nofollow, set_secret_async,
};
use crate::desktop_ops::{
    DesktopAssetCachePutRequest, DesktopAssetCacheQuery, DesktopDropIngestRequest,
    DesktopSnapshotCompute, DesktopSnapshotLocalModels, DesktopSnapshotResponse,
    DesktopSnapshotWatchFolders, FileCacheDownloadRequest, FileCacheStatsQuery,
    QuickCaptureSubmitRequest, ResolveUiRouteRequest, clear_file_cache, count_audio_spool_entries,
    delete_desktop_asset_cache, desktop_drop_ingest_metrics_snapshot, download_and_cache_file,
    get_desktop_asset_cache_stats, get_file_cache_stats, get_or_revalidate_desktop_asset,
    lookup_server_bearer_async, put_desktop_asset_cache_entry, resolve_server_ui_route,
    stream_drop_ingest_to_vfs, submit_quick_capture,
};
use crate::diagnostics::{
    DiagnosticsManager, DiagnosticsPreferencesPatch, FeedbackRequest, RecordCrashInput,
    SubmitCrashInput, TelemetryFlushRequest,
};
use crate::discovery::{
    LOCAL_ASR_CLI_BINARY, LOCAL_ASR_ENGINE_ID, LocalImportDryRunRequest, apply_sanitized_extra_env,
    build_sanitized_env, cached_local_intelligence_snapshot, discover_cli_diagnostics,
    discover_lan_fdbase_services, discover_local_intelligence_with_options, home_dir_fallback,
    is_forbidden_env_key, is_scrubbed_secret_env_key, probe_local_import_candidates,
    redact_secret_preview, resolve_binary_in_path,
};
use crate::fallback::{
    FailureClass, FallbackAttemptRecord, FallbackDecision, FallbackProfile, FallbackRouter,
    HandoffContext, HandoverLedger, OFFLINE_PROBE_TIMEOUT_MS, OFFLINE_RECOVERY_WAIT_MS,
    classify_edge_error, classify_failure, detect_streaming_quota_or_limit_text,
    probe_network_connectivity,
};
use crate::ssh_node::{SshNodeManager, SshNodeRegistry, SshNodeTarget, validate_ssh_target};
use crate::usage_limits::{UsageLedger, UsageLedgerRecord, UsageLimitsCollector};
use base64::Engine as _;

use crate::agent_shim::{AgentShimHost, ShimRegistry, ShimSignalKind, ShimSpawnConfig};
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore, PermissionRuleKind};
use crate::harness::acp_registry::{
    UpsertCustomHarnessRequest, acp_registry_path_for,
    discover_unified_harness_agents_for_data_dir, probe_custom_harness_agent,
    remove_custom_acp_agent_in_path, upsert_custom_acp_agent_in_path,
};
use crate::harness::own_memory::{
    MemoryHubMcpBridgeConfig, OwnMemoryMode, describe_harness_own_memory, merge_acp_mcp_servers,
    plan_own_memory_isolation, resolve_default_memory_hub_bridge,
};
use crate::harness::sandbox::{SandboxConfig, plan_confined_command};
use crate::harness::types::{
    BlockedEnvEntry, ConfigEffectScope, EffectiveExecutionPolicy, EffectiveMcpServerSummary,
    EffectiveRuntimeSnapshot, ExecutionPermissionMode, LocalHarnessBillingMode, LocalHarnessEvent,
    LocalHarnessEventPayload, LocalHarnessMcpServerConfig, LocalHarnessProtocol,
    LocalHarnessRunRequest, LocalHarnessSession, LocalHarnessUsage, PermissionDecision,
    SanitizedEnvEntry, default_runtime_effect_scopes, normalize_reasoning_effort,
    resolve_sandboxed_cwd, sanitize_extra_args,
};
use crate::harness::zeroclaw_local::{
    cancel_background_shell, list_background_shells, read_background_shell_tail,
};
use crate::harness::{
    HarnessStartOptions, resolve_engine_protocol_and_binary_owned,
    start_harness_session_with_options,
};
use crate::lifecycle::{ShutdownController, ShutdownReason};
use crate::pty::{PtyManager, PtySpawnConfig};
use crate::quick_ask::{
    QuickAskClarifyRequest, QuickAskClearRequest, QuickAskContextRequest, QuickAskEmitFn,
    QuickAskManager, QuickAskSnapshotQuery, QuickAskStreamRequest, QuickAskStreamResponse,
};
use crate::task_executor::{
    LocalTaskExecutor, LocalTaskRequest, normalize_and_validate_allowed_root,
};
use crate::tls::{
    TrustedNetworkProxyConfig, build_http_client, build_trusted_proxy_env,
    bump_runtime_config_epoch, current_runtime_config_epoch, get_active_network_proxy_config,
    inspect_server_tls_certificate, load_network_proxy_config, save_network_proxy_config,
    set_active_network_proxy_config,
};
use crate::watch_folder::{
    AddWatchFolderInput, BoxFuture, SpaceVfsUploader, StreamingUploadMeta, UploadPayload,
    WatchFolderManager, WatchUploader, tencent_meeting_watch_preset,
};
use crate::worktree::{
    WORKTREES_DIR_NAME, WorktreeCreateOptions, WorktreeManager, WorktreeRemovalGate,
};

pub const IPC_PROTOCOL_VERSION: u32 = 1;
pub const MIN_IPC_TOKEN_LEN: usize = 32; // >= 256-bit (32 raw bytes / 64 hex chars / 43 b64url)
/// Maximum length of the initial stdin JSON handshake line (prevents unbounded heap growth).
pub const MAX_IPC_HANDSHAKE_BYTES: u64 = 16 * 1024;
/// Hard ceiling on every standard local IPC HTTP request body (2 MiB).
pub const MAX_IPC_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Extended body ceiling exclusively for `/v1/diagnostics/feedback` (up to 3 screenshots <= 8 MiB decoded).
pub const MAX_IPC_FEEDBACK_BODY_BYTES: usize = 12 * 1024 * 1024;
/// Maximum time allowed for a local IPC client to transmit HTTP/1.1 request headers.
pub const IPC_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Maximum concurrent local IPC connections accepted simultaneously.
pub const MAX_CONCURRENT_IPC_CONNS: usize = 64;
/// Maximum HTTP/1.1 read buffer per IPC connection (256 KiB).
const IPC_HTTP1_MAX_BUF_BYTES: usize = 256 * 1024;
/// Bounded replay ring capacity for `/v1/events` SSE `Last-Event-ID` / `?after_seq=` recovery.
pub const SSE_REPLAY_RING_CAPACITY: usize = 512;

/// First-line JSON handshake read from `stdin` when launched as a desktop sidecar.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IpcHandshake {
    pub token: String,
    pub app_version: String,
    #[serde(default = "default_proto")]
    pub protocol_version: u32,
}

fn default_proto() -> u32 {
    IPC_PROTOCOL_VERSION
}

impl IpcHandshake {
    /// Reads and validates the first JSON line from `reader` (typically locked `stdin`),
    /// enforcing a strict `MAX_IPC_HANDSHAKE_BYTES` ceiling and zeroizing the raw line buffer.
    pub fn read_from_reader<R: BufRead>(reader: &mut R) -> EdgeResult<Self> {
        use std::io::Read;
        let mut line = Zeroizing::new(String::new());
        let mut limited = reader.take(MAX_IPC_HANDSHAKE_BYTES + 1);
        let n = limited.read_line(&mut line)?;
        if n == 0 {
            return Err(EdgeError::Ipc(
                "stdin closed before IPC handshake line was received".to_string(),
            ));
        }
        if (n as u64) > MAX_IPC_HANDSHAKE_BYTES {
            return Err(EdgeError::Ipc(format!(
                "IPC handshake line exceeded {MAX_IPC_HANDSHAKE_BYTES} byte ceiling"
            )));
        }
        let hs: Self = serde_json::from_str(line.trim())
            .map_err(|e| EdgeError::Ipc(format!("invalid IPC handshake JSON: {e}")))?;
        hs.validate()?;
        Ok(hs)
    }

    pub fn validate(&self) -> EdgeResult<()> {
        let tok = self.token.trim();
        if tok.len() < MIN_IPC_TOKEN_LEN || tok.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::Auth(
                "IPC handshake token must be a 256-bit secret (>= 32 printable chars)".to_string(),
            ));
        }
        let ver = self.app_version.trim();
        if ver.is_empty() || ver.len() > 64 || ver.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::Ipc(
                "IPC handshake missing valid app_version".to_string(),
            ));
        }
        if self.protocol_version != IPC_PROTOCOL_VERSION {
            return Err(EdgeError::Ipc(format!(
                "unsupported IPC protocol_version {} (expected {IPC_PROTOCOL_VERSION})",
                self.protocol_version
            )));
        }
        Ok(())
    }
}

/// Constant-time token verification (`SHA-256` digest + `subtle::ConstantTimeEq`)
/// eliminating both byte-comparison and token-length timing oracles.
pub fn verify_ipc_token_ct(expected: &str, provided: &str) -> bool {
    if expected.is_empty() || provided.is_empty() {
        return false;
    }
    let expected_hash = Sha256::digest(expected.as_bytes());
    let provided_hash = Sha256::digest(provided.as_bytes());
    bool::from(expected_hash.as_slice().ct_eq(provided_hash.as_slice()))
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

/// Event pushed over `/v1/events` SSE stream to desktop clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeEvent {
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub event_seq: u64,
    pub kind: String,
    pub timestamp: String,
    pub payload: serde_json::Value,
}

impl EdgeEvent {
    pub fn new(kind: impl Into<String>, payload: serde_json::Value) -> Self {
        Self {
            event_seq: 0,
            kind: kind.into(),
            timestamp: Utc::now().to_rfc3339(),
            payload,
        }
    }
}

/// Monotonic sequence generator and bounded replay ring for `/v1/events` SSE reconnects.
pub struct EdgeEventReplayRing {
    next_seq: AtomicU64,
    ring: std::sync::Mutex<VecDeque<EdgeEvent>>,
    capacity: usize,
}

impl Default for EdgeEventReplayRing {
    fn default() -> Self {
        Self::new(SSE_REPLAY_RING_CAPACITY)
    }
}

impl EdgeEventReplayRing {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(8);
        Self {
            next_seq: AtomicU64::new(1),
            ring: std::sync::Mutex::new(VecDeque::with_capacity(cap)),
            capacity: cap,
        }
    }

    pub fn allocate_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Assigns the next monotonic `event_seq`, records the event in the bounded replay ring
    /// (coalescing ephemeral `audio_level` meter frames so they never evict control events),
    /// and broadcasts it to active subscribers.
    pub fn emit(
        &self,
        tx: &broadcast::Sender<EdgeEvent>,
        kind: impl Into<String>,
        payload: serde_json::Value,
    ) -> EdgeEvent {
        let kind_str = kind.into();
        let timestamp = Utc::now().to_rfc3339();
        let ev = if let Ok(mut guard) = self.ring.lock() {
            let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
            let ev = EdgeEvent {
                event_seq: seq,
                kind: kind_str,
                timestamp,
                payload,
            };
            if ev.kind == "audio_level" {
                guard.retain(|existing| existing.kind != "audio_level");
            }
            while guard.len() >= self.capacity {
                guard.pop_front();
            }
            guard.push_back(ev.clone());
            ev
        } else {
            let seq = self.allocate_seq();
            EdgeEvent {
                event_seq: seq,
                kind: kind_str,
                timestamp,
                payload,
            }
        };
        let _ = tx.send(ev.clone());
        ev
    }

    pub fn events_after(&self, after_seq: u64) -> Vec<EdgeEvent> {
        let Ok(guard) = self.ring.lock() else {
            return Vec::new();
        };
        guard
            .iter()
            .filter(|ev| ev.event_seq > after_seq)
            .cloned()
            .collect()
    }
}

/// Stored multi-server profile managed via `/v1/servers/*`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_cert_spki_sha256: Option<String>,
    pub has_token: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddServerRequest {
    pub id: Option<String>,
    pub name: String,
    pub url: String,
    pub api_token: Option<String>,
    pub pinned_cert_spki_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectCertRequest {
    pub url: String,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeServerRequest {
    pub url: String,
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
    #[serde(default, alias = "pinned_cert_spki_sha256")]
    pub pinned_cert_spki_sha256: Option<String>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPairRequest {
    pub url: String,
    pub code: String,
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
    #[serde(default, alias = "pinned_cert_spki_sha256")]
    pub pinned_cert_spki_sha256: Option<String>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverLanQuery {
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAllowedRootsRequest {
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
    pub allowed_roots: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCapabilitiesRequest {
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
    #[serde(default, alias = "local_capabilities")]
    pub local_capabilities: Option<LocalCapabilities>,
    #[serde(default, alias = "local_files")]
    pub local_files: Option<bool>,
    #[serde(default, alias = "browser_automation")]
    pub browser_automation: Option<bool>,
    #[serde(default, alias = "local_cli_agents")]
    pub local_cli_agents: Option<bool>,
    #[serde(default, alias = "local_model_bridge")]
    pub local_model_bridge: Option<bool>,
}

/// Per-server isolated capabilities, allowed roots, and compute-node enablement state
/// persisted atomically in `<data_dir>/server-policies.json` (`0600`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedServerPolicy {
    #[serde(default)]
    pub local_capabilities: LocalCapabilities,
    #[serde(default)]
    pub allowed_roots: Vec<String>,
    #[serde(default)]
    pub compute_enabled: bool,
}

pub struct ActiveServerComputeNode {
    pub client: Arc<ComputeNodeClient>,
    pub cancel: CancellationToken,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleWatchFolderRequest {
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNodeBinding {
    pub server_id: String,
    pub server_url: String,
    pub node_slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_cert_spki_sha256: Option<String>,
    pub bound_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindNodeRequest {
    pub server_id: String,
    pub server_url: Option<String>,
    pub slug: String,
    pub node_token: String,
    pub pinned_cert_spki_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerIdQuery {
    pub server_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetNodeEnabledRequest {
    pub server_id: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionTargetStatus {
    pub id: String,
    pub display_name: String,
    pub name: String,
    pub detected: bool,
    pub synced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_url: Option<String>,
    pub has_backup: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStatusResponse {
    pub active_server_url: Option<String>,
    pub active_server_name: Option<String>,
    pub fdbase_binary_found: bool,
    pub targets: Vec<CompanionTargetStatus>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionSyncRequest {
    pub server_id: Option<String>,
    pub targets: Option<Vec<String>>,
    pub pat_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartLocalRunRequest {
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
    #[serde(default = "default_local_run_id", alias = "run_id")]
    pub run_id: String,
    #[serde(default, alias = "conversation_id")]
    pub conversation_id: Option<String>,
    pub engine: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default, alias = "billing_mode")]
    pub billing_mode: Option<String>,
    #[serde(default, alias = "allow_personal_cli_opt_in")]
    pub allow_personal_cli_opt_in: bool,
    #[serde(default, alias = "lease_epoch")]
    pub lease_epoch: Option<u64>,
    #[serde(default, alias = "external_message_id")]
    pub external_message_id: Option<String>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default, alias = "mcp_servers")]
    pub mcp_servers: Vec<LocalHarnessMcpServerConfig>,
    #[serde(default, alias = "external_session_id")]
    pub external_session_id: Option<String>,
    #[serde(default, alias = "own_memory_mode")]
    pub own_memory_mode: OwnMemoryMode,
    #[serde(default, alias = "strict_setting_sources")]
    pub strict_setting_sources: bool,
    #[serde(default, alias = "memory_hub_mcp")]
    pub memory_hub_mcp: Option<MemoryHubMcpBridgeConfig>,
    #[serde(default, alias = "space_id")]
    pub space_id: Option<String>,
    #[serde(default, alias = "memory_hub_enabled")]
    pub memory_hub_enabled: Option<bool>,
    #[serde(default, alias = "reasoning_effort")]
    pub reasoning_effort: Option<String>,
    #[serde(default, alias = "permission_mode")]
    pub permission_mode: Option<ExecutionPermissionMode>,
    #[serde(default, alias = "plan_mode")]
    pub plan_mode: bool,
    #[serde(default, alias = "keepalive_via_shim")]
    pub keepalive_via_shim: bool,
    #[serde(default, alias = "profile_id")]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, alias = "enable_fallback")]
    pub enable_fallback: bool,
    #[serde(
        default = "default_require_folder_trust",
        alias = "require_folder_trust"
    )]
    pub require_folder_trust: bool,
}

fn default_require_folder_trust() -> bool {
    true
}

fn default_local_run_id() -> String {
    format!("inspect-{}", uuid::Uuid::new_v4().simple())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerLocalRunRequest {
    pub prompt: String,
    pub mode: Option<String>,
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelLocalRunRequest {
    pub reason: Option<String>,
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondLocalPermissionRequest {
    pub request_id: String,
    pub decision: String,
    #[serde(default, alias = "note")]
    pub reason: Option<String>,
    #[serde(default, alias = "server_id")]
    pub server_id: Option<String>,
}

#[derive(Clone)]
pub struct ActiveLocalRun {
    pub session: Arc<LocalHarnessSession>,
    pub server_id: Option<String>,
}

static ACTIVE_RUN_CWDS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, PathBuf>>> =
    std::sync::OnceLock::new();

fn active_run_cwds() -> &'static std::sync::Mutex<HashMap<String, PathBuf>> {
    ACTIVE_RUN_CWDS.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn record_active_run_cwd(run_id: &str, cwd: PathBuf) {
    if let Ok(mut guard) = active_run_cwds().lock() {
        guard.insert(run_id.to_string(), cwd);
    }
}

fn remove_active_run_cwd(run_id: &str) {
    if let Ok(mut guard) = active_run_cwds().lock() {
        guard.remove(run_id);
    }
}

fn lookup_active_run_cwd(run_id: &str) -> Option<PathBuf> {
    active_run_cwds()
        .lock()
        .ok()
        .and_then(|guard| guard.get(run_id).cloned())
}

impl ActiveLocalRun {
    pub async fn cancel(&self, reason: &str) {
        self.session.cancel(reason).await;
    }
}

struct PooledServerClient {
    pinned_spki: Option<String>,
    client: reqwest::Client,
}

/// Real Space VFS uploader backed by the sidecar's configured servers and credential store.
/// Pools `reqwest::Client` (TCP keep-alive + TLS session cache) per `server_id` to avoid
/// reloading the OS TLS trust store on every file upload.
pub struct ServerBackedWatchUploader {
    servers: Arc<RwLock<Vec<ServerProfile>>>,
    credentials: Arc<dyn CredentialStore>,
    clients: RwLock<HashMap<String, PooledServerClient>>,
}

impl ServerBackedWatchUploader {
    pub fn new(
        servers: Arc<RwLock<Vec<ServerProfile>>>,
        credentials: Arc<dyn CredentialStore>,
    ) -> Self {
        Self {
            servers,
            credentials,
            clients: RwLock::new(HashMap::new()),
        }
    }

    /// Returns a pooled `reqwest::Client` for `server_id`, rebuilding only if missing
    /// or if the server's pinned SPKI fingerprint changed.
    pub async fn get_or_build_client(
        &self,
        server_id: &str,
        pinned_spki: Option<&str>,
    ) -> EdgeResult<reqwest::Client> {
        {
            let guard = self.clients.read().await;
            if let Some(entry) = guard.get(server_id)
                && entry.pinned_spki.as_deref() == pinned_spki
            {
                return Ok(entry.client.clone());
            }
        }
        let client = build_http_client(pinned_spki, Duration::from_secs(30), false)?;
        let mut guard = self.clients.write().await;
        guard.insert(
            server_id.to_string(),
            PooledServerClient {
                pinned_spki: pinned_spki.map(ToString::to_string),
                client: client.clone(),
            },
        );
        Ok(client)
    }

    pub async fn cached_client_count(&self) -> usize {
        self.clients.read().await.len()
    }

    async fn resolve_server_uploader(&self, server_id: &str) -> EdgeResult<SpaceVfsUploader> {
        let profile = {
            let guard = self.servers.read().await;
            guard
                .iter()
                .find(|s| s.id == server_id)
                .cloned()
                .ok_or_else(|| {
                    EdgeError::WatchFolder(format!(
                        "target server '{server_id}' is not registered in fdbase-edge"
                    ))
                })?
        };
        let bearer = get_secret_async(&self.credentials, &format!("server:{}:token", profile.id))
            .await?
            .map(|z| z.as_str().to_string());
        let client = self
            .get_or_build_client(&profile.id, profile.pinned_cert_spki_sha256.as_deref())
            .await?;
        Ok(SpaceVfsUploader::new(client, profile.url, bearer))
    }
}

impl WatchUploader for ServerBackedWatchUploader {
    fn upload<'a>(&'a self, payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let uploader = self.resolve_server_uploader(&payload.server_id).await?;
            uploader.upload(payload).await
        })
    }

    fn upload_file<'a>(&'a self, meta: StreamingUploadMeta) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let uploader = self.resolve_server_uploader(&meta.server_id).await?;
            uploader.upload_file(meta).await
        })
    }

    fn delete_remote<'a>(
        &'a self,
        server_id: &'a str,
        space_slug: &'a str,
        rel_path: &'a str,
        previous_blake3_hex: Option<&'a str>,
    ) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let uploader = self.resolve_server_uploader(server_id).await?;
            uploader
                .delete_remote(server_id, space_slug, rel_path, previous_blake3_hex)
                .await
        })
    }
}

/// Shared state mounted inside the local IPC `axum::Router`.
pub struct IpcAppState {
    pub data_dir: Option<PathBuf>,
    pub file_cache_dir: Option<PathBuf>,
    pub ipc_token: Zeroizing<String>,
    pub app_version: String,
    pub shutdown: ShutdownController,
    pub credentials: Arc<dyn CredentialStore>,
    pub task_executor: Arc<LocalTaskExecutor>,
    pub watch_manager: Arc<WatchFolderManager>,
    pub diagnostics: Option<Arc<DiagnosticsManager>>,
    pub compute_node: RwLock<Option<Arc<ComputeNodeClient>>>,
    pub compute_node_cancel: Mutex<Option<CancellationToken>>,
    pub local_capabilities: RwLock<LocalCapabilities>,
    pub server_policies: RwLock<HashMap<String, PersistedServerPolicy>>,
    pub server_compute_nodes: RwLock<HashMap<String, ActiveServerComputeNode>>,
    pub node_bindings: RwLock<HashMap<String, StoredNodeBinding>>,
    pub servers: Arc<RwLock<Vec<ServerProfile>>>,
    pub active_runs: Mutex<HashMap<String, ActiveLocalRun>>,
    pub quick_ask: Arc<QuickAskManager>,
    pub folder_trust: Arc<FolderTrustStore>,
    pub pty_manager: Arc<PtyManager>,
    pub shim_registry: Arc<ShimRegistry>,
    pub fallback_router: Arc<RwLock<FallbackRouter>>,
    pub usage_ledger: Arc<UsageLedger>,
    pub usage_collector: Arc<UsageLimitsCollector>,
    pub ssh_nodes: Arc<SshNodeRegistry>,
    pub events_tx: broadcast::Sender<EdgeEvent>,
    pub event_replay: Arc<EdgeEventReplayRing>,
}

impl IpcAppState {
    pub fn emit_event(&self, kind: impl Into<String>, payload: serde_json::Value) {
        self.event_replay.emit(&self.events_tx, kind, payload);
    }

    pub fn resolve_file_cache_dir(&self) -> Option<PathBuf> {
        self.file_cache_dir
            .clone()
            .or_else(|| self.data_dir.as_ref().map(|d| d.join("file-cache")))
    }

    pub fn resolve_diagnostics(&self) -> EdgeResult<Arc<DiagnosticsManager>> {
        if let Some(ref mgr) = self.diagnostics {
            return Ok(mgr.clone());
        }
        let dir = self
            .data_dir
            .clone()
            .ok_or_else(|| EdgeError::Diagnostics {
                code: "DIAGNOSTICS_UNAVAILABLE",
                message: "diagnostics manager is not initialized".to_string(),
            })?;
        DiagnosticsManager::open(dir, &self.app_version)
    }

    pub fn persist_servers_sync(&self, servers: &[ServerProfile]) {
        let Some(ref dir) = self.data_dir else { return };
        if let Ok(mut text) = serde_json::to_string_pretty(servers) {
            text.push('\n');
            let _ = atomic_write_private_file(&dir.join("servers.json"), text.as_bytes());
        }
    }

    pub async fn persist_servers_async(&self, servers: Vec<ServerProfile>) {
        let Some(dir) = self.data_dir.clone() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(mut text) = serde_json::to_string_pretty(&servers) {
                text.push('\n');
                let _ = atomic_write_private_file(&dir.join("servers.json"), text.as_bytes());
            }
        })
        .await;
    }

    pub fn persist_bindings_sync(&self, bindings: &HashMap<String, StoredNodeBinding>) {
        let Some(ref dir) = self.data_dir else { return };
        if let Ok(mut text) = serde_json::to_string_pretty(bindings) {
            text.push('\n');
            let _ = atomic_write_private_file(&dir.join("node-bindings.json"), text.as_bytes());
        }
    }

    pub async fn persist_bindings_async(&self, bindings: HashMap<String, StoredNodeBinding>) {
        let Some(dir) = self.data_dir.clone() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(mut text) = serde_json::to_string_pretty(&bindings) {
                text.push('\n');
                let _ = atomic_write_private_file(&dir.join("node-bindings.json"), text.as_bytes());
            }
        })
        .await;
    }

    pub async fn persist_server_policies_async(
        &self,
        policies: HashMap<String, PersistedServerPolicy>,
    ) {
        let Some(dir) = self.data_dir.clone() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(mut text) = serde_json::to_string_pretty(&policies) {
                text.push('\n');
                let _ =
                    atomic_write_private_file(&dir.join("server-policies.json"), text.as_bytes());
            }
        })
        .await;
    }
}

pub fn load_persisted_servers(data_dir: &std::path::Path) -> Vec<ServerProfile> {
    let p = data_dir.join("servers.json");
    read_regular_file_nofollow(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn load_persisted_bindings(data_dir: &std::path::Path) -> HashMap<String, StoredNodeBinding> {
    let p = data_dir.join("node-bindings.json");
    read_regular_file_nofollow(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn load_persisted_server_policies(
    data_dir: &std::path::Path,
) -> HashMap<String, PersistedServerPolicy> {
    let p = data_dir.join("server-policies.json");
    read_regular_file_nofollow(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Returns true iff `raw_url` uses `https://` or targets a local loopback origin (`127.0.0.1`,
/// `localhost`, `[::1]`) over `http://`. Non-loopback plaintext `http://` servers are blocked
/// from executing local CLI agents or proxying local LLM inference (`P0-3`).
pub fn is_secure_server_origin(raw_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() == "https" {
        return true;
    }
    if parsed.scheme() == "http" {
        return matches!(
            parsed.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        );
    }
    false
}

/// Auto-resumes any bound compute nodes that had `compute_enabled: true` persisted in
/// `<data_dir>/server-policies.json` prior to a daemon/sidecar restart (`P1-6`).
pub async fn resume_persisted_compute_nodes(state: &Arc<IpcAppState>) {
    let enabled_sids: Vec<String> = {
        let policies = state.server_policies.read().await;
        policies
            .iter()
            .filter(|(_, p)| p.compute_enabled)
            .map(|(sid, _)| sid.clone())
            .collect()
    };
    for sid in enabled_sids {
        let _ = start_or_stop_server_compute_node(state, Some(sid), true).await;
    }
}

/// Builds the authenticated `axum::Router` for local IPC, optionally nesting an external
/// `/v1/audio/*` router (supplied exclusively by `fdbase-edge` so `edge-core` stays audio-free).
pub fn build_ipc_router(state: Arc<IpcAppState>, audio_router: Option<Router>) -> Router {
    let mut v1 = Router::new()
        .route("/shutdown", post(handle_shutdown))
        .route("/servers", get(handle_list_servers).post(handle_add_server))
        .route("/servers/{id}", delete(handle_delete_server))
        .route(
            "/servers/{id}/ui-route",
            post(handle_resolve_server_ui_route),
        )
        .route("/servers/inspect-cert", post(handle_inspect_cert))
        .route("/quick-capture/submit", post(handle_quick_capture_submit))
        .route("/desktop/quick-ask/context", post(handle_quick_ask_context))
        .route("/desktop/quick-ask/stream", post(handle_quick_ask_stream))
        .route(
            "/desktop/quick-ask/snapshot",
            get(handle_quick_ask_snapshot),
        )
        .route("/desktop/quick-ask/clarify", post(handle_quick_ask_clarify))
        .route("/desktop/quick-ask/clear", post(handle_quick_ask_clear))
        .route("/desktop/snapshot", get(handle_desktop_snapshot))
        .route(
            "/desktop/asset-cache",
            get(handle_desktop_asset_cache_get)
                .put(handle_desktop_asset_cache_put)
                .delete(handle_desktop_asset_cache_delete),
        )
        .route("/desktop/drop-ingest", post(handle_desktop_drop_ingest))
        .route("/file-cache/stats", get(handle_file_cache_stats))
        .route("/file-cache/clear", post(handle_file_cache_clear))
        .route("/file-cache/download", post(handle_file_cache_download))
        .route("/servers/probe", post(handle_probe_server))
        .route("/servers/preview-pair", post(handle_preview_pair))
        .route("/servers/pair-preview", post(handle_preview_pair))
        .route("/servers/discover-lan", get(handle_discover_lan))
        .route("/node/status", get(handle_node_status))
        .route("/node/bind", post(handle_node_bind))
        .route("/node/binding", get(handle_node_binding))
        .route("/node/enabled", post(handle_node_enabled))
        .route(
            "/node/capabilities",
            get(handle_get_capabilities).post(handle_set_capabilities),
        )
        .route(
            "/node/allowed-roots",
            get(handle_get_allowed_roots).post(handle_set_allowed_roots),
        )
        .route("/node/task", post(handle_execute_task))
        .route("/node/discover", post(handle_discover))
        .route(
            "/watch/folders",
            get(handle_list_watch_folders).post(handle_add_watch_folder),
        )
        .route("/watch/folders/{id}", delete(handle_delete_watch_folder))
        .route("/watch/folders/{id}/sync", post(handle_sync_watch_folder))
        .route(
            "/watch/folders/{id}/toggle",
            post(handle_toggle_watch_folder),
        )
        .route(
            "/watch/presets/tencent-meeting",
            get(handle_tencent_meeting_watch_preset),
        )
        .route("/companion/status", get(handle_companion_status))
        .route("/companion/sync", post(handle_companion_sync))
        .route("/companion/unsync", post(handle_companion_unsync))
        .route("/runs/start", post(handle_start_local_run))
        .route("/runs/{run_id}/steer", post(handle_steer_local_run))
        .route("/runs/{run_id}/cancel", post(handle_cancel_local_run))
        .route(
            "/runs/{run_id}/permission",
            post(handle_respond_local_permission),
        )
        .route(
            "/diagnostics/preferences",
            get(handle_get_diagnostics_preferences).patch(handle_patch_diagnostics_preferences),
        )
        .route(
            "/diagnostics/reset-id",
            post(handle_reset_diagnostics_install_id),
        )
        .route(
            "/diagnostics/crashes/pending",
            get(handle_list_pending_crashes),
        )
        .route("/diagnostics/crashes/record", post(handle_record_crash))
        .route(
            "/diagnostics/crashes/{id}/submit",
            post(handle_submit_pending_crash),
        )
        .route(
            "/diagnostics/crashes/{id}",
            delete(handle_dismiss_pending_crash),
        )
        .route(
            "/diagnostics/feedback",
            post(handle_submit_feedback).layer(DefaultBodyLimit::max(MAX_IPC_FEEDBACK_BODY_BYTES)),
        )
        .route("/diagnostics/telemetry/flush", post(handle_flush_telemetry))
        .route("/harness/registry", get(handle_harness_registry))
        .route("/harness/diagnostics", get(handle_harness_diagnostics))
        .route(
            "/harness/inspect-runtime",
            post(handle_inspect_effective_runtime),
        )
        .route(
            "/harness/registry/agents",
            post(handle_upsert_harness_agent),
        )
        .route(
            "/harness/registry/agents/{id}",
            delete(handle_delete_harness_agent),
        )
        .route(
            "/network/proxy",
            get(handle_get_network_proxy).put(handle_set_network_proxy),
        )
        .route(
            "/discovery/import-probe",
            post(handle_discovery_import_probe),
        )
        .route("/shells/background", get(handle_background_shells_list))
        .route(
            "/shells/background/{task_id}/tail",
            get(handle_background_shell_tail),
        )
        .route(
            "/shells/background/{task_id}/cancel",
            post(handle_background_shell_cancel),
        )
        .route("/trust/folders", get(handle_list_trusted_folders))
        .route("/trust/folders/grant", post(handle_grant_trusted_folder))
        .route("/trust/folders/revoke", post(handle_revoke_trusted_folder))
        .route("/trust/folders/check", post(handle_check_trusted_folder))
        .route(
            "/trust/permission-rules",
            get(handle_list_permission_rules).post(handle_add_permission_rule),
        )
        .route(
            "/trust/permission-rules/{id}",
            delete(handle_remove_permission_rule),
        )
        .route("/worktrees/create", post(handle_worktree_create))
        .route("/worktrees", get(handle_worktree_list))
        .route("/worktrees/audit", get(handle_worktree_audit))
        .route("/worktrees/diff", post(handle_worktree_diff))
        .route("/worktrees/cleanup", post(handle_worktree_cleanup))
        .route(
            "/worktrees/cleanup-orphans",
            post(handle_worktree_cleanup_orphans),
        )
        .route("/pty/spawn", post(handle_pty_spawn))
        .route("/pty/sessions", get(handle_pty_list_sessions))
        .route("/pty/{session_id}/input", post(handle_pty_input))
        .route("/pty/{session_id}/resize", post(handle_pty_resize))
        .route("/pty/{session_id}", delete(handle_pty_close))
        .route("/shim/spawn", post(handle_shim_spawn))
        .route("/shim/sessions", get(handle_shim_list_sessions))
        .route(
            "/shim/{session_id}/hitl/resolve",
            post(handle_shim_resolve_hitl),
        )
        .route("/shim/{session_id}/signal", post(handle_shim_signal))
        .route("/fallback/status", get(handle_fallback_status))
        .route("/fallback/profiles", post(handle_fallback_set_profiles))
        .route("/fallback/clear-health", post(handle_fallback_clear_health))
        .route("/usage/limits", get(handle_usage_limits))
        .route("/usage/record", post(handle_usage_record))
        .route(
            "/ssh/nodes",
            get(handle_ssh_list_nodes).post(handle_ssh_upsert_node),
        )
        .route("/ssh/nodes/{id}", delete(handle_ssh_delete_node))
        .route("/ssh/nodes/{id}/probe", post(handle_ssh_probe_node))
        .route(
            "/voice/dictation/status",
            get(handle_voice_dictation_status),
        )
        .route(
            "/voice/dictation/dispatch",
            post(handle_voice_dictation_dispatch),
        )
        .route("/events", get(handle_events_sse))
        .with_state(state.clone());

    if let Some(audio) = audio_router {
        v1 = v1.nest("/audio", audio);
    }

    let protected_v1 = v1.layer(middleware::from_fn_with_state(
        state.clone(),
        ipc_auth_middleware,
    ));

    Router::new()
        .route("/health", get(handle_health))
        .with_state(state)
        .nest("/v1", protected_v1)
        .layer(DefaultBodyLimit::max(MAX_IPC_BODY_BYTES))
        .layer(middleware::from_fn(ipc_body_limit_middleware))
}

async fn ipc_body_limit_middleware(req: Request, next: Next) -> Response {
    let max_bytes = if req.uri().path() == "/v1/diagnostics/feedback" {
        MAX_IPC_FEEDBACK_BODY_BYTES
    } else {
        MAX_IPC_BODY_BYTES
    };
    if let Some(len) = req
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
        && len > max_bytes
    {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(serde_json::json!({
                "error": "payload_too_large",
                "message": format!("IPC request body exceeds {max_bytes} byte limit")
            })),
        )
            .into_response();
    }
    let req = req.map(|body| axum::body::Body::new(Limited::new(body, max_bytes)));
    next.run(req).await
}

async fn ipc_auth_middleware(
    State(state): State<Arc<IpcAppState>>,
    req: Request,
    next: Next,
) -> Response {
    let provided = extract_ipc_token(req.headers());
    match provided {
        Some(tok) if verify_ipc_token_ct(&state.ipc_token, tok) => next.run(req).await,
        _ => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "unauthorized",
                "message": "missing or invalid IPC bearer token"
            })),
        )
            .into_response(),
    }
}

fn extract_ipc_token(headers: &HeaderMap) -> Option<&str> {
    if let Some(val) = headers.get("authorization").and_then(|v| v.to_str().ok())
        && let Some(token) = val
            .strip_prefix("Bearer ")
            .or_else(|| val.strip_prefix("bearer "))
    {
        return Some(token.trim());
    }
    headers
        .get("x-fdbase-ipc-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
}

async fn handle_health(State(state): State<Arc<IpcAppState>>) -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "protocol_version": IPC_PROTOCOL_VERSION,
        "app_version": state.app_version,
        "sidecar_version": env!("CARGO_PKG_VERSION"),
        "tls_provider": "ring",
        "credential_backend": state.credentials.backend_name(),
    }))
}

async fn handle_shutdown(State(state): State<Arc<IpcAppState>>) -> impl IntoResponse {
    state.emit_event("shutdown", serde_json::json!({ "reason": "ipc_request" }));
    // Give active /v1/events SSE subscribers a brief window to flush the shutdown frame
    // over UDS before the accept loop and Tokio runtime tear down.
    tokio::time::sleep(Duration::from_millis(30)).await;
    state.shutdown.trigger(ShutdownReason::IpcRequest);
    Json(serde_json::json!({ "ok": true, "shutting_down": true }))
}

async fn handle_list_servers(State(state): State<Arc<IpcAppState>>) -> impl IntoResponse {
    let list = state.servers.read().await.clone();
    Json(serde_json::json!({ "servers": list }))
}

async fn handle_add_server(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<AddServerRequest>,
) -> Response {
    let id = req
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut has_token = false;
    if let Some(tok) = req
        .api_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Err(err) =
            set_secret_async(&state.credentials, &format!("server:{id}:token"), tok).await
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
        has_token = true;
    } else if get_secret_async(&state.credentials, &format!("server:{id}:token"))
        .await
        .ok()
        .flatten()
        .is_some()
    {
        has_token = true;
    }
    let clean_url = req.url.trim().trim_end_matches('/').to_string();
    let profile = ServerProfile {
        id: id.clone(),
        name: req.name.trim().to_string(),
        url: clean_url.clone(),
        pinned_cert_spki_sha256: req.pinned_cert_spki_sha256,
        has_token,
        created_at: Utc::now().to_rfc3339(),
    };
    let snapshot = {
        let mut servers = state.servers.write().await;
        if let Some(existing) = servers.iter_mut().find(|s| s.id == id) {
            let created = existing.created_at.clone();
            *existing = ServerProfile {
                created_at: created,
                ..profile.clone()
            };
        } else {
            servers.push(profile.clone());
        }
        servers.clone()
    };
    state.persist_servers_async(snapshot).await;

    // P0-3: If an existing server URL was downgraded to non-loopback plaintext http://,
    // immediately disable dangerous local capabilities and stop any active compute node for it.
    if !is_secure_server_origin(&clean_url) {
        let policies_snap = {
            let mut policies = state.server_policies.write().await;
            if let Some(pol) = policies.get_mut(&id) {
                pol.local_capabilities.local_cli_agents = false;
                pol.local_capabilities.local_model_bridge = false;
                pol.compute_enabled = false;
                Some(policies.clone())
            } else {
                None
            }
        };
        if let Some(snap) = policies_snap {
            state.persist_server_policies_async(snap).await;
        }
        if state.server_compute_nodes.read().await.contains_key(&id) {
            let _ = start_or_stop_server_compute_node(&state, Some(id), false).await;
        }
    }

    (StatusCode::CREATED, Json(profile)).into_response()
}

async fn handle_delete_server(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    if state.server_compute_nodes.read().await.contains_key(&id) {
        let _ = start_or_stop_server_compute_node(&state, Some(id.clone()), false).await;
    }
    let (deleted, servers_snap) = {
        let mut servers = state.servers.write().await;
        let before = servers.len();
        servers.retain(|s| s.id != id);
        let deleted = servers.len() != before;
        (deleted, deleted.then(|| servers.clone()))
    };
    if let Some(snap) = servers_snap {
        state.persist_servers_async(snap).await;
    }
    let _ = delete_secret_async(&state.credentials, &format!("server:{id}:token")).await;
    let _ = delete_secret_async(&state.credentials, &format!("node:{id}:token")).await;
    let _ = delete_secret_async(&state.credentials, &format!("companion:{id}:token")).await;
    let bindings_snap = {
        let mut bindings = state.node_bindings.write().await;
        bindings.remove(&id).map(|_| bindings.clone())
    };
    if let Some(snap) = bindings_snap {
        state.persist_bindings_async(snap).await;
    }
    let policies_snap = {
        let mut policies = state.server_policies.write().await;
        policies.remove(&id).map(|_| policies.clone())
    };
    if let Some(snap) = policies_snap {
        state.persist_server_policies_async(snap).await;
    }
    state.quick_ask.clear_server(&id).await;
    Json(serde_json::json!({ "deleted": deleted }))
}

async fn handle_inspect_cert(Json(req): Json<InspectCertRequest>) -> Response {
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(500, 15_000));
    match inspect_server_tls_certificate(&req.url, timeout).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

/// Validates and normalizes a workspace HTTP(S) origin URL (`scheme://host[:port]`),
/// rejecting non-HTTP(S) schemes, missing hosts, or embedded URL credentials.
pub fn normalize_probe_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("server URL must not be empty".to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("invalid server URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "unsupported URL scheme '{}' (expected http or https)",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("embedded credentials in server URL are forbidden".to_string());
    }
    if parsed.host_str().unwrap_or_default().is_empty() {
        return Err("server URL is missing hostname".to_string());
    }
    let serialized = parsed.origin().ascii_serialization();
    if serialized == "null" || serialized.is_empty() {
        return Err("unable to derive HTTP(S) origin".to_string());
    }
    Ok(serialized)
}

/// Classifies a `reqwest::Error` (including nested `rustls` / `SpkiPinMismatchMarker` sources)
/// into the canonical `DesktopErrorCode` taxonomy expected by the desktop shell.
pub fn classify_reqwest_probe_error(
    err: &reqwest::Error,
    has_spki_pin: bool,
) -> (&'static str, bool, String) {
    let mut chain = err.to_string();
    let mut cur = std::error::Error::source(err);
    while let Some(src) = cur {
        chain.push_str(": ");
        chain.push_str(&src.to_string());
        cur = src.source();
    }
    let lower = chain.to_ascii_lowercase();

    if err.is_timeout() || lower.contains("timed out") || lower.contains("deadline has elapsed") {
        return ("TIMEOUT", false, chain);
    }
    if lower.contains("tls spki fingerprint mismatch")
        || lower.contains("certificate expired")
        || lower.contains("notvalidyet")
        || lower.contains("not valid yet")
        || lower.contains("badencoding")
        || (has_spki_pin
            && (lower.contains("certificate")
                || lower.contains("tls")
                || lower.contains("ssl")
                || lower.contains("handshake")))
    {
        return ("CERT_INVALID", true, chain);
    }
    if lower.contains("unknownissuer")
        || lower.contains("self-signed")
        || lower.contains("self signed")
        || lower.contains("untrusted")
        || lower.contains("invalid peer certificate")
        || lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("ssl")
    {
        return ("CERT_SELF_SIGNED", true, chain);
    }
    if lower.contains("connection refused")
        || lower.contains("actively refused")
        || lower.contains("econnrefused")
    {
        return ("ECONNREFUSED", false, chain);
    }
    if lower.contains("dns error")
        || lower.contains("failed to lookup address")
        || lower.contains("no such host")
        || lower.contains("nodename nor servname")
        || lower.contains("name or service not known")
    {
        return ("ENOTFOUND", false, chain);
    }
    ("SERVER_UNREACHABLE", false, chain)
}

async fn resolve_effective_server_pin(
    state: &IpcAppState,
    explicit_pin: Option<&str>,
    server_id: Option<&str>,
    origin: &str,
) -> Option<String> {
    if let Some(pin) = explicit_pin.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(pin.to_string());
    }
    let servers = state.servers.read().await;
    if let Some(sid) = server_id.map(str::trim).filter(|s| !s.is_empty())
        && let Some(srv) = servers.iter().find(|s| s.id == sid)
        && let Some(ref pin) = srv.pinned_cert_spki_sha256
        && !pin.trim().is_empty()
    {
        return Some(pin.trim().to_string());
    }
    servers
        .iter()
        .find(|s| s.url.trim_end_matches('/') == origin)
        .and_then(|s| s.pinned_cert_spki_sha256.clone())
        .filter(|s| !s.trim().is_empty())
}

async fn handle_probe_server(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<ProbeServerRequest>,
) -> impl IntoResponse {
    let t0 = std::time::Instant::now();
    let origin = match normalize_probe_origin(&req.url) {
        Ok(u) => u,
        Err(detail) => {
            return Json(serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": req.url.trim(),
                "latencyMs": 0,
                "errorCode": "INVALID_URL",
                "rawDetail": detail,
            }));
        }
    };
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(300, 30_000));
    let pinned = resolve_effective_server_pin(
        &state,
        req.pinned_cert_spki_sha256.as_deref(),
        req.server_id.as_deref(),
        &origin,
    )
    .await;
    let client = match build_http_client(pinned.as_deref(), timeout, true) {
        Ok(c) => c,
        Err(err) => {
            return Json(serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": origin,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "errorCode": "CERT_INVALID",
                "certError": true,
                "rawDetail": err.to_string(),
            }));
        }
    };

    let cap_url = format!("{origin}/api/v1/capabilities");
    let mut resp = match client
        .get(&cap_url)
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let (code, cert_err, detail) = classify_reqwest_probe_error(&err, pinned.is_some());
            let mut out = serde_json::json!({
                "ok": false,
                "reachable": false,
                "healthy": false,
                "url": origin,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "errorCode": code,
                "rawDetail": detail,
            });
            if cert_err && let Some(obj) = out.as_object_mut() {
                obj.insert("certError".to_string(), serde_json::Value::Bool(true));
            }
            return Json(out);
        }
    };

    if resp.status().is_redirection() {
        return Json(serde_json::json!({
            "ok": false,
            "reachable": false,
            "healthy": false,
            "url": origin,
            "status": resp.status().as_u16(),
            "latencyMs": t0.elapsed().as_millis() as u64,
            "errorCode": "ORIGIN_MISMATCH",
            "rawDetail": "redirect_origin_mismatch",
        }));
    }

    if !resp.status().is_success() {
        let health_url = format!("{origin}/api/v1/health");
        if let Ok(fallback) = client
            .get(&health_url)
            .header("Accept", "application/json")
            .send()
            .await
        {
            if fallback.status().is_redirection() {
                return Json(serde_json::json!({
                    "ok": false,
                    "reachable": false,
                    "healthy": false,
                    "url": origin,
                    "status": fallback.status().as_u16(),
                    "latencyMs": t0.elapsed().as_millis() as u64,
                    "errorCode": "ORIGIN_MISMATCH",
                    "rawDetail": "redirect_origin_mismatch",
                }));
            }
            resp = fallback;
        }
    }

    let status_code = resp.status().as_u16();
    let is_ok = resp.status().is_success();
    let raw_body = read_reqwest_body_bounded(resp, 256 * 1024)
        .await
        .unwrap_or_default();
    let parsed_opt = serde_json::from_slice::<serde_json::Value>(&raw_body).ok();
    if is_ok {
        let is_valid_fdbase = parsed_opt
            .as_ref()
            .and_then(|v| v.as_object())
            .is_some_and(|obj| {
                const FDBASE_PROBE_KEYS: &[&str] = &[
                    "status",
                    "ok",
                    "healthy",
                    "version",
                    "server_version",
                    "serverVersion",
                    "api_version",
                    "apiVersion",
                    "min_desktop_version",
                    "minDesktopVersion",
                    "protocol_version",
                    "protocolVersion",
                    "service",
                    "brand_name",
                    "brandName",
                ];
                FDBASE_PROBE_KEYS.iter().any(|k| obj.contains_key(*k))
            });
        if !is_valid_fdbase {
            return Json(serde_json::json!({
                "ok": false,
                "reachable": true,
                "healthy": false,
                "url": origin,
                "status": status_code,
                "latencyMs": t0.elapsed().as_millis() as u64,
                "code": "NOT_FDBASE",
                "errorCode": "NOT_FDBASE",
                "message": "Server responded with HTTP 200 but did not return a valid FDBase JSON capabilities/health payload",
                "rawDetail": "not_fdbase_json",
            }));
        }
    }
    let parsed = parsed_opt.unwrap_or_default();

    let str_field = |snake: &str, camel: &str| -> Option<String> {
        parsed
            .get(snake)
            .or_else(|| parsed.get(camel))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let server_version =
        str_field("server_version", "serverVersion").or_else(|| str_field("version", "version"));
    let brand_name = str_field("brand_name", "brandName");
    let min_desktop_version = str_field("min_desktop_version", "minDesktopVersion");
    let hard_block_below = str_field("hard_block_below", "hardBlockBelow");
    let desktop_update_feed_url = str_field("desktop_update_feed_url", "desktopUpdateFeedUrl");

    let mut out = serde_json::json!({
        "ok": is_ok,
        "reachable": true,
        "healthy": is_ok,
        "url": origin,
        "status": status_code,
        "latencyMs": t0.elapsed().as_millis() as u64,
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(b) = brand_name {
            obj.insert("brandName".to_string(), serde_json::Value::String(b));
        }
        if let Some(v) = server_version {
            obj.insert("version".to_string(), serde_json::Value::String(v.clone()));
            obj.insert("serverVersion".to_string(), serde_json::Value::String(v));
        }
        if let Some(m) = min_desktop_version {
            obj.insert(
                "minDesktopVersion".to_string(),
                serde_json::Value::String(m),
            );
        }
        if let Some(h) = hard_block_below {
            obj.insert("hardBlockBelow".to_string(), serde_json::Value::String(h));
        }
        if let Some(f) = desktop_update_feed_url {
            obj.insert(
                "desktopUpdateFeedUrl".to_string(),
                serde_json::Value::String(f),
            );
        }
        if !is_ok {
            obj.insert(
                "errorCode".to_string(),
                serde_json::Value::String(format!("HTTP_{status_code}")),
            );
            obj.insert(
                "rawDetail".to_string(),
                serde_json::Value::String(format!("HTTP {status_code}")),
            );
        }
    }
    Json(out)
}

async fn handle_preview_pair(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<PreviewPairRequest>,
) -> impl IntoResponse {
    let origin = match normalize_probe_origin(&req.url) {
        Ok(u) => u,
        Err(detail) => {
            return Json(serde_json::json!({
                "ok": false,
                "previewError": "INVALID_URL",
                "rawDetail": detail,
            }));
        }
    };
    let code = req.code.trim();
    if code.is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "previewError": "INVALID_INPUT",
            "rawDetail": "pair code is required",
        }));
    }
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(300, 30_000));
    let pinned = resolve_effective_server_pin(
        &state,
        req.pinned_cert_spki_sha256.as_deref(),
        req.server_id.as_deref(),
        &origin,
    )
    .await;
    let client = match build_http_client(pinned.as_deref(), timeout, true) {
        Ok(c) => c,
        Err(err) => {
            return Json(serde_json::json!({
                "ok": false,
                "previewError": "CERT_INVALID",
                "rawDetail": err.to_string(),
            }));
        }
    };

    let preview_url = format!("{origin}/api/v1/auth/pair-codes/preview");
    let resp = match client
        .post(&preview_url)
        .header("Accept", "application/json")
        .header("Origin", &origin)
        .json(&serde_json::json!({ "code": code }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let (err_code, _cert_err, detail) =
                classify_reqwest_probe_error(&err, pinned.is_some());
            return Json(serde_json::json!({
                "ok": false,
                "previewError": err_code,
                "rawDetail": detail,
            }));
        }
    };

    if resp.status().is_redirection() {
        return Json(serde_json::json!({
            "ok": false,
            "previewError": "ORIGIN_MISMATCH",
            "rawDetail": "redirect_origin_mismatch",
        }));
    }
    if !resp.status().is_success() {
        let sc = resp.status().as_u16();
        return Json(serde_json::json!({
            "ok": false,
            "previewError": format!("HTTP_{sc}"),
            "rawDetail": format!("HTTP {sc}"),
        }));
    }

    let raw_body = read_reqwest_body_bounded(resp, 128 * 1024)
        .await
        .unwrap_or_default();
    let parsed: serde_json::Value = serde_json::from_slice(&raw_body).unwrap_or_default();
    let str_field = |snake: &str, camel: &str| -> Option<String> {
        parsed
            .get(snake)
            .or_else(|| parsed.get(camel))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };

    let mut preview = serde_json::Map::new();
    if let Some(v) = str_field("org_name", "orgName") {
        preview.insert("orgName".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("username", "username") {
        preview.insert("username".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("display_name", "displayName") {
        preview.insert("displayName".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("origin", "origin") {
        preview.insert("origin".to_string(), serde_json::Value::String(v));
    }
    if let Some(v) = str_field("expires_at", "expiresAt") {
        preview.insert("expiresAt".to_string(), serde_json::Value::String(v));
    }

    Json(serde_json::json!({
        "ok": true,
        "preview": serde_json::Value::Object(preview),
    }))
}

async fn handle_discover_lan(Query(query): Query<DiscoverLanQuery>) -> impl IntoResponse {
    let timeout = Duration::from_millis(query.timeout_ms.unwrap_or(1_200).clamp(200, 10_000));
    let services = discover_lan_fdbase_services(timeout)
        .await
        .unwrap_or_default();
    Json(serde_json::json!({ "services": services }))
}

async fn resolve_server_ws_state(state: &IpcAppState, server_id: Option<&str>) -> String {
    if let Some(sid) = server_id.map(str::trim).filter(|s| !s.is_empty())
        && let Some(active) = state.server_compute_nodes.read().await.get(sid)
    {
        return active.client.status_snapshot().await.ws_state;
    }
    match state.compute_node.read().await.as_ref() {
        Some(n) => n.status_snapshot().await.ws_state,
        None => "disconnected".to_string(),
    }
}

async fn resolve_server_url_for_policy(state: &IpcAppState, server_id: &str) -> Option<String> {
    if let Some(srv) = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == server_id)
    {
        return Some(srv.url.clone());
    }
    state
        .node_bindings
        .read()
        .await
        .get(server_id)
        .map(|b| b.server_url.clone())
}

async fn handle_node_status(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> impl IntoResponse {
    if let Some(sid) = query
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let roots = state
            .server_policies
            .read()
            .await
            .get(sid)
            .map(|p| p.allowed_roots.clone())
            .unwrap_or_default();
        let node_snap = match state.server_compute_nodes.read().await.get(sid) {
            Some(active) => Some(active.client.status_snapshot().await),
            None => None,
        };
        return Json(serde_json::json!({
            "serverId": sid,
            "taskExecutor": {
                "allowedRoots": roots,
                "failClosed": roots.is_empty(),
                "maxConcurrency": 4,
            },
            "computeNode": node_snap,
        }));
    }

    let exec_snap = state.task_executor.snapshot().await;
    let node_snap = match state.compute_node.read().await.as_ref() {
        Some(node) => Some(node.status_snapshot().await),
        None => None,
    };
    Json(serde_json::json!({
        "taskExecutor": exec_snap,
        "computeNode": node_snap,
    }))
}

async fn handle_get_capabilities(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> impl IntoResponse {
    if let Some(sid) = query
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let policy = state
            .server_policies
            .read()
            .await
            .get(sid)
            .cloned()
            .unwrap_or_default();
        let secure_origin = resolve_server_url_for_policy(&state, sid)
            .await
            .map(|u| is_secure_server_origin(&u))
            .unwrap_or(true);
        let has_binding = state.node_bindings.read().await.contains_key(sid)
            && get_secret_async(&state.credentials, &format!("node:{sid}:token"))
                .await
                .ok()
                .flatten()
                .is_some();
        let ws_state = resolve_server_ws_state(&state, Some(sid)).await;
        return Json(serde_json::json!({
            "ok": true,
            "serverId": sid,
            "bound": has_binding,
            "wsState": ws_state,
            "computeEnabled": policy.compute_enabled && secure_origin,
            "secureOrigin": secure_origin,
            "localCapabilities": policy.local_capabilities,
            "allowedRoots": policy.allowed_roots,
        }));
    }

    let caps = *state.local_capabilities.read().await;
    let exec_snap = state.task_executor.snapshot().await;
    Json(serde_json::json!({
        "ok": true,
        "localCapabilities": caps,
        "allowedRoots": exec_snap.allowed_roots,
    }))
}

async fn handle_set_capabilities(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<SetCapabilitiesRequest>,
) -> Response {
    let mut caps = req.local_capabilities.unwrap_or_default();
    if let Some(v) = req.local_files {
        caps.local_files = v;
    }
    if let Some(v) = req.browser_automation {
        caps.browser_automation = v;
    }
    if let Some(v) = req.local_cli_agents {
        caps.local_cli_agents = v;
    }
    if let Some(v) = req.local_model_bridge {
        caps.local_model_bridge = v;
    }

    if let Some(sid) = req
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if (caps.local_cli_agents || caps.local_model_bridge)
            && let Some(url) = resolve_server_url_for_policy(&state, sid).await
            && !is_secure_server_origin(&url)
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "ok": false,
                    "code": "INSECURE_ORIGIN",
                    "error": "localCliAgents and localModelBridge require https:// or loopback http://",
                })),
            )
                .into_response();
        }
        let policies_snap = {
            let mut policies = state.server_policies.write().await;
            let entry = policies.entry(sid.to_string()).or_default();
            entry.local_capabilities = caps;
            policies.clone()
        };
        state.persist_server_policies_async(policies_snap).await;
        if let Some(active) = state.server_compute_nodes.read().await.get(sid) {
            active.client.set_local_capabilities(caps).await;
        }
        return Json(serde_json::json!({
            "ok": true,
            "serverId": sid,
            "localCapabilities": caps,
        }))
        .into_response();
    }

    *state.local_capabilities.write().await = caps;
    if let Some(node) = state.compute_node.read().await.as_ref() {
        node.set_local_capabilities(caps).await;
    }
    Json(serde_json::json!({ "ok": true, "localCapabilities": caps })).into_response()
}

async fn handle_node_bind(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<BindNodeRequest>,
) -> Response {
    let server_id = req.server_id.trim().to_string();
    let slug = normalize_node_slug(&req.slug, "desktop");
    let token = req.node_token.trim().to_string();
    if server_id.is_empty() || token.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "serverId and nodeToken are required" })),
        )
            .into_response();
    }
    let (resolved_url, resolved_pin) = {
        let servers = state.servers.read().await;
        let found = servers.iter().find(|s| s.id == server_id);
        let url = req
            .server_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string())
            .or_else(|| found.map(|s| s.url.clone()))
            .unwrap_or_default();
        let pin = req
            .pinned_cert_spki_sha256
            .or_else(|| found.and_then(|s| s.pinned_cert_spki_sha256.clone()));
        (url, pin)
    };
    if let Err(err) = set_secret_async(
        &state.credentials,
        &format!("node:{server_id}:token"),
        &token,
    )
    .await
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    let binding = StoredNodeBinding {
        server_id: server_id.clone(),
        server_url: resolved_url,
        node_slug: slug.clone(),
        pinned_cert_spki_sha256: resolved_pin,
        bound_at: Utc::now().to_rfc3339(),
    };
    let bindings_snap = {
        let mut bindings = state.node_bindings.write().await;
        bindings.insert(server_id.clone(), binding);
        bindings.clone()
    };
    state.persist_bindings_async(bindings_snap).await;
    let ws_state = resolve_server_ws_state(&state, Some(&server_id)).await;
    Json(serde_json::json!({
        "bound": true,
        "serverId": server_id,
        "nodeSlug": slug,
        "slug": slug,
        "wsState": ws_state,
    }))
    .into_response()
}

async fn handle_node_binding(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> impl IntoResponse {
    let found = {
        let bindings = state.node_bindings.read().await;
        if let Some(ref sid) = query.server_id {
            bindings.get(sid).cloned()
        } else {
            bindings.values().next().cloned()
        }
    };
    match found {
        Some(b) => {
            let ws_state = resolve_server_ws_state(&state, Some(&b.server_id)).await;
            let has_tok =
                get_secret_async(&state.credentials, &format!("node:{}:token", b.server_id))
                    .await
                    .ok()
                    .flatten()
                    .is_some();
            Json(serde_json::json!({
                "bound": has_tok,
                "serverId": b.server_id,
                "nodeSlug": b.node_slug,
                "slug": b.node_slug,
                "wsState": ws_state,
            }))
        }
        None => {
            let ws_state = resolve_server_ws_state(&state, query.server_id.as_deref()).await;
            Json(serde_json::json!({
                "bound": false,
                "serverId": query.server_id,
                "wsState": ws_state,
            }))
        }
    }
}

async fn start_or_stop_server_compute_node(
    state: &Arc<IpcAppState>,
    requested_server_id: Option<String>,
    enabled: bool,
) -> Response {
    let explicit_sid = requested_server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if !enabled {
        if let Some(ref sid) = explicit_sid {
            let removed = state.server_compute_nodes.write().await.remove(sid);
            if let Some(ref active) = removed {
                active.cancel.cancel();
                let mut legacy = state.compute_node.write().await;
                if legacy
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &active.client))
                {
                    *legacy = None;
                }
            }
            let policies_snap = {
                let mut policies = state.server_policies.write().await;
                if let Some(pol) = policies.get_mut(sid) {
                    pol.compute_enabled = false;
                    Some(policies.clone())
                } else {
                    None
                }
            };
            if let Some(snap) = policies_snap {
                state.persist_server_policies_async(snap).await;
            }
        } else {
            if let Some(cancel) = state.compute_node_cancel.lock().await.take() {
                cancel.cancel();
            }
            *state.compute_node.write().await = None;
            let drained: Vec<_> = state
                .server_compute_nodes
                .write()
                .await
                .drain()
                .map(|(_, active)| active)
                .collect();
            for active in drained {
                active.cancel.cancel();
            }
        }
        let payload = serde_json::json!({
            "serverId": explicit_sid,
            "state": "stopped",
            "enabled": false,
            "status": "offline",
            "wsState": "disconnected",
            "maxSlots": 4,
            "activeSlots": 0,
        });
        state.emit_event("compute_node_state", payload.clone());
        return Json(payload).into_response();
    }

    let binding = {
        let bindings = state.node_bindings.read().await;
        if let Some(ref sid) = explicit_sid {
            bindings.get(sid).cloned()
        } else {
            bindings.values().next().cloned()
        }
    };
    let Some(binding) = binding else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "code": "NODE_UNBOUND",
                "error": "NODE_UNBOUND",
                "message": "No compute node credentials bound for this server"
            })),
        )
            .into_response();
    };

    let (effective_url, effective_pin) = {
        let servers = state.servers.read().await;
        let profile = servers.iter().find(|s| s.id == binding.server_id);
        let url = profile
            .map(|s| s.url.clone())
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| binding.server_url.clone());
        let pin = profile
            .and_then(|s| s.pinned_cert_spki_sha256.clone())
            .or_else(|| binding.pinned_cert_spki_sha256.clone());
        (url, pin)
    };

    if !is_secure_server_origin(&effective_url) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "code": "INSECURE_ORIGIN",
                "error": "INSECURE_ORIGIN",
                "message": "Compute node requires https:// or loopback http://"
            })),
        )
            .into_response();
    }

    let token = match get_secret_async(
        &state.credentials,
        &format!("node:{}:token", binding.server_id),
    )
    .await
    {
        Ok(Some(z)) => z.as_str().to_string(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "code": "NODE_UNBOUND",
                    "error": "NODE_UNBOUND",
                    "message": "Missing stored node token"
                })),
            )
                .into_response();
        }
    };

    if let Some(prev) = state
        .server_compute_nodes
        .write()
        .await
        .remove(&binding.server_id)
    {
        prev.cancel.cancel();
    }
    if explicit_sid.is_none()
        && let Some(prev) = state.compute_node_cancel.lock().await.take()
    {
        prev.cancel();
    }

    let mut cfg = ComputeNodeConfig::default_for_server(&effective_url, "desktop_local");
    cfg.slug = binding.node_slug.clone();
    cfg.pinned_cert_spki_sha256 = effective_pin;

    let client = match ComputeNodeClient::new(cfg.clone(), token) {
        Ok(c) => c,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    };

    let (caps, root_strings) = {
        let policies = state.server_policies.read().await;
        if let Some(pol) = policies.get(&binding.server_id) {
            (pol.local_capabilities, pol.allowed_roots.clone())
        } else if explicit_sid.is_none() {
            (
                *state.local_capabilities.read().await,
                state.task_executor.snapshot().await.allowed_roots,
            )
        } else {
            (LocalCapabilities::default(), Vec::new())
        }
    };

    let per_server_executor = match tokio::task::spawn_blocking(move || {
        LocalTaskExecutor::new(&root_strings, 4, None)
    })
    .await
    {
        Ok(Ok(exec)) => exec,
        Ok(Err(err)) => {
            warn!(
                server_id = %binding.server_id,
                %err,
                "stored allowed_roots failed validation on startup; falling back to fail-closed empty roots"
            );
            match LocalTaskExecutor::new(&[], 4, None) {
                Ok(exec) => exec,
                Err(fatal) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": fatal.to_string() })),
                    )
                        .into_response();
                }
            }
        }
        Err(join_err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("task executor init failed: {join_err}") })),
            )
                .into_response();
        }
    };

    let root_paths = per_server_executor.get_allowed_roots().await;
    client.set_local_capabilities(caps).await;
    client.set_allowed_roots(root_paths).await;
    client.attach_task_executor(per_server_executor).await;
    if let Some(ref dir) = state.data_dir {
        let _ = client
            .attach_run_spool(&binding.server_id, dir.join("run-spool"))
            .await;
    }
    let discovery = discover_local_intelligence_with_options(false).await;
    client.set_discovery_snapshot(discovery).await;
    client.attach_default_harness_dispatcher().await;

    let run_cancel = state.shutdown.token().child_token();
    let sid_wipe = binding.server_id.clone();
    let cancel_offboard = run_cancel.clone();
    let state_offboard = state.clone();
    client
        .set_offboard_handler(Arc::new(move |code, reason| {
            cancel_offboard.cancel();
            let st = state_offboard.clone();
            let sid = sid_wipe.clone();
            tokio::spawn(async move {
                let _ = delete_secret_async(&st.credentials, &format!("node:{sid}:token")).await;
                st.server_compute_nodes.write().await.remove(&sid);
                let policies_snap = {
                    let mut policies = st.server_policies.write().await;
                    if let Some(pol) = policies.get_mut(&sid) {
                        pol.compute_enabled = false;
                        Some(policies.clone())
                    } else {
                        None
                    }
                };
                if let Some(snap) = policies_snap {
                    st.persist_server_policies_async(snap).await;
                }
                st.emit_event(
                    "compute_node_state",
                    serde_json::json!({
                        "serverId": sid,
                        "state": "stopped",
                        "enabled": false,
                        "wsState": "disconnected",
                        "lastError": format!("offboarded ({code}): {reason}"),
                    }),
                );
            });
        }))
        .await;

    state.server_compute_nodes.write().await.insert(
        binding.server_id.clone(),
        ActiveServerComputeNode {
            client: client.clone(),
            cancel: run_cancel.clone(),
        },
    );
    *state.compute_node.write().await = Some(client.clone());
    *state.compute_node_cancel.lock().await = Some(run_cancel.clone());

    let policies_snap = {
        let mut policies = state.server_policies.write().await;
        let entry = policies.entry(binding.server_id.clone()).or_default();
        entry.compute_enabled = true;
        policies.clone()
    };
    state.persist_server_policies_async(policies_snap).await;

    let hb_client = client.clone();
    let hb_tok = run_cancel.clone();
    tokio::spawn(async move {
        hb_client.run_heartbeat_loop(hb_tok).await;
    });
    let ws_client = client.clone();
    let ws_tok = run_cancel.clone();
    tokio::spawn(async move {
        let _ = ws_client.run_ws_loop(ws_tok).await;
    });

    let snap = client.status_snapshot().await;
    let payload = serde_json::json!({
        "serverId": binding.server_id,
        "state": "running",
        "enabled": true,
        "slug": snap.slug,
        "status": "online",
        "wsState": snap.ws_state,
        "maxSlots": snap.max_slots,
        "activeSlots": snap.active_slots,
    });
    state.emit_event("compute_node_state", payload.clone());
    Json(payload).into_response()
}

async fn handle_node_enabled(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<SetNodeEnabledRequest>,
) -> Response {
    start_or_stop_server_compute_node(&state, req.server_id, req.enabled).await
}

async fn handle_get_allowed_roots(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> impl IntoResponse {
    if let Some(sid) = query
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let roots = state
            .server_policies
            .read()
            .await
            .get(sid)
            .map(|p| p.allowed_roots.clone())
            .unwrap_or_default();
        return Json(serde_json::json!({
            "ok": true,
            "serverId": sid,
            "allowedRoots": roots,
            "count": roots.len(),
            "failClosed": roots.is_empty(),
        }));
    }
    let snap = state.task_executor.snapshot().await;
    Json(serde_json::json!({
        "ok": true,
        "allowedRoots": snap.allowed_roots,
        "count": snap.allowed_roots.len(),
        "failClosed": snap.fail_closed,
    }))
}

async fn handle_set_allowed_roots(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<SetAllowedRootsRequest>,
) -> Response {
    if let Some(sid) = req
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    {
        let raw_roots = req.allowed_roots.clone();
        let validated = tokio::task::spawn_blocking(move || -> EdgeResult<Vec<PathBuf>> {
            let mut canonical = Vec::new();
            for raw in &raw_roots {
                let canon = normalize_and_validate_allowed_root(raw)?;
                if !canonical.contains(&canon) {
                    canonical.push(canon);
                }
            }
            Ok(canonical)
        })
        .await;

        let canonical_paths = match validated {
            Ok(Ok(paths)) => paths,
            Ok(Err(err)) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
            Err(join_err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({
                        "error": format!("allowed roots validation task failed: {join_err}")
                    })),
                )
                    .into_response();
            }
        };

        let root_strings: Vec<String> = canonical_paths
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        let policies_snap = {
            let mut policies = state.server_policies.write().await;
            let entry = policies.entry(sid.clone()).or_default();
            entry.allowed_roots = root_strings.clone();
            policies.clone()
        };
        state.persist_server_policies_async(policies_snap).await;

        if let Some(active) = state.server_compute_nodes.read().await.get(&sid) {
            let rs_clone = root_strings.clone();
            if let Ok(Ok(exec)) =
                tokio::task::spawn_blocking(move || LocalTaskExecutor::new(&rs_clone, 4, None))
                    .await
            {
                active.client.attach_task_executor(exec).await;
            }
            active.client.set_allowed_roots(canonical_paths).await;
        }

        return Json(serde_json::json!({
            "ok": true,
            "serverId": sid,
            "allowedRoots": root_strings,
        }))
        .into_response();
    }

    match state
        .task_executor
        .set_allowed_roots(&req.allowed_roots)
        .await
    {
        Ok(roots) => {
            if let Some(node) = state.compute_node.read().await.as_ref() {
                let paths = state.task_executor.get_allowed_roots().await;
                node.set_allowed_roots(paths).await;
            }
            Json(serde_json::json!({
                "ok": true,
                "allowedRoots": roots,
            }))
            .into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_execute_task(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<LocalTaskRequest>,
) -> Response {
    match state.task_executor.execute(req).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverRequest {
    #[serde(default, alias = "force_refresh")]
    force_refresh: bool,
}

async fn handle_discover(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<DiscoverRequest>,
    body: bytes::Bytes,
) -> impl IntoResponse {
    let body_force = if body.is_empty() {
        false
    } else {
        serde_json::from_slice::<DiscoverRequest>(&body)
            .map(|r| r.force_refresh)
            .unwrap_or(false)
    };
    let result = discover_local_intelligence_with_options(query.force_refresh || body_force).await;
    if let Some(node) = state.compute_node.read().await.as_ref() {
        node.set_discovery_snapshot(result.clone()).await;
    }
    let active_clients: Vec<_> = state
        .server_compute_nodes
        .read()
        .await
        .values()
        .map(|a| a.client.clone())
        .collect();
    for client in active_clients {
        client.set_discovery_snapshot(result.clone()).await;
    }
    Json(result)
}

async fn handle_list_watch_folders(State(state): State<Arc<IpcAppState>>) -> impl IntoResponse {
    let folders = state.watch_manager.list().await;
    Json(serde_json::json!({ "folders": folders }))
}

async fn handle_add_watch_folder(
    State(state): State<Arc<IpcAppState>>,
    Json(input): Json<AddWatchFolderInput>,
) -> Response {
    match state.watch_manager.add(input).await {
        Ok(cfg) => (StatusCode::CREATED, Json(cfg)).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_delete_watch_folder(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.watch_manager.remove(&id).await {
        Ok(deleted) => Json(serde_json::json!({ "deleted": deleted })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_sync_watch_folder(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.watch_manager.sync_folder(&id).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_toggle_watch_folder(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ToggleWatchFolderRequest>,
) -> Response {
    match state.watch_manager.toggle(&id, req.enabled).await {
        Ok(Some(cfg)) => Json(cfg).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("watch folder '{id}' not found") })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_tencent_meeting_watch_preset() -> Response {
    match tokio::task::spawn_blocking(tencent_meeting_watch_preset).await {
        Ok(Some(preset)) => Json(preset).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "user home directory unavailable for Tencent Meeting preset" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("preset lookup failed: {err}") })),
        )
            .into_response(),
    }
}

fn companion_target_paths_for_home(
    home: Option<PathBuf>,
) -> Vec<(&'static str, &'static str, Option<PathBuf>)> {
    vec![
        (
            "claude-desktop",
            "Claude Desktop",
            home.as_ref().map(|h| {
                #[cfg(target_os = "macos")]
                {
                    h.join("Library/Application Support/Claude/claude_desktop_config.json")
                }
                #[cfg(target_os = "windows")]
                {
                    std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| h.join("AppData/Roaming"))
                        .join("Claude/claude_desktop_config.json")
                }
                #[cfg(all(unix, not(target_os = "macos")))]
                {
                    h.join(".config/Claude/claude_desktop_config.json")
                }
            }),
        ),
        (
            "cursor",
            "Cursor",
            home.as_ref().map(|h| h.join(".cursor/mcp.json")),
        ),
        (
            "windsurf",
            "Windsurf",
            home.as_ref()
                .map(|h| h.join(".codeium/windsurf/mcp_config.json")),
        ),
    ]
}

pub fn inspect_companion_targets_in_home(home: Option<PathBuf>) -> Vec<CompanionTargetStatus> {
    companion_target_paths_for_home(home)
        .into_iter()
        .map(|(id, name, path_opt)| {
            let detected = path_opt
                .as_ref()
                .is_some_and(|p| p.exists() || p.parent().is_some_and(|d| d.exists()));
            let mut synced = false;
            let mut server_url = None;
            if let Some(ref p) = path_opt
                && let Ok(raw) = read_regular_file_nofollow(p)
                && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
                && let Some(entry) = val.get("mcpServers").and_then(|m| m.get("fdbase"))
            {
                synced = true;
                server_url = entry
                    .get("env")
                    .and_then(|e| e.get("FDBASE_SERVER_URL"))
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
            }
            let has_backup = path_opt.as_ref().is_some_and(|p| {
                std::fs::symlink_metadata(p.with_extension("json.fdbase.bak"))
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
            });
            CompanionTargetStatus {
                id: id.to_string(),
                display_name: name.to_string(),
                name: name.to_string(),
                detected,
                synced,
                config_path: path_opt.map(|p| p.to_string_lossy().to_string()),
                server_url,
                has_backup,
                error: None,
            }
        })
        .collect()
}

fn inspect_companion_targets() -> Vec<CompanionTargetStatus> {
    inspect_companion_targets_in_home(home_dir_fallback())
}

/// Synchronizes third-party companion MCP config files (`claude_desktop_config.json`,
/// `~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json`) WITHOUT ever persisting
/// plaintext PATs on disk (`P0-8`) and WITHOUT altering existing parent directory permissions.
pub fn sync_companion_configs_for_server_in_home(
    home: Option<PathBuf>,
    srv_id: Option<&str>,
    srv_url: &str,
    wanted: &[String],
) -> (Vec<String>, Vec<CompanionTargetStatus>) {
    let mut errors = Vec::new();
    for (id, _name, path_opt) in companion_target_paths_for_home(home.clone()) {
        if !wanted.is_empty() && !wanted.iter().any(|w| w == id) {
            continue;
        }
        let Some(cfg_path) = path_opt else { continue };
        let cfg_exists = std::fs::symlink_metadata(&cfg_path).is_ok();
        let parent_exists = cfg_path
            .parent()
            .is_some_and(|d| std::fs::symlink_metadata(d).is_ok());
        if !cfg_exists && !parent_exists {
            continue;
        }
        if let Ok(meta) = std::fs::symlink_metadata(&cfg_path)
            && meta.file_type().is_symlink()
        {
            errors.push(format!("{id}: refusing to modify symlink config path"));
            continue;
        }
        let bak_path = cfg_path.with_extension("json.fdbase.bak");
        if let Ok(bmeta) = std::fs::symlink_metadata(&bak_path)
            && bmeta.file_type().is_symlink()
        {
            errors.push(format!("{id}: refusing to touch symlink backup path"));
            continue;
        }
        let raw_existing = if cfg_exists {
            match read_regular_file_nofollow(&cfg_path) {
                Ok(s) => Some(s),
                Err(err) => {
                    errors.push(format!("{id}: {err}"));
                    continue;
                }
            }
        } else {
            None
        };
        let mut root: serde_json::Value = raw_existing
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        if !root.is_object() {
            root = serde_json::json!({});
        }
        if let Some(ref orig_text) = raw_existing
            && std::fs::symlink_metadata(&bak_path).is_err()
            && let Err(err) = atomic_write_file_preserving_dir_mode(&bak_path, orig_text.as_bytes())
        {
            errors.push(format!("{id}: backup failed: {err}"));
            continue;
        }
        // P0-8: NEVER write FDBASE_API_TOKEN or any plaintext PAT into third-party JSON configs.
        // `fdbase mcp serve` resolves credentials at runtime from the OS Keychain / encrypted vault.
        let env_obj = serde_json::json!({ "FDBASE_SERVER_URL": srv_url });
        let args = match srv_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(sid) => serde_json::json!(["mcp", "serve", "--server-id", sid]),
            None => serde_json::json!(["mcp", "serve"]),
        };
        if let Some(root_obj) = root.as_object_mut() {
            let mcp_servers = root_obj
                .entry("mcpServers")
                .or_insert_with(|| serde_json::json!({}));
            if let Some(obj) = mcp_servers.as_object_mut() {
                obj.insert(
                    "fdbase".to_string(),
                    serde_json::json!({
                        "command": "fdbase",
                        "args": args,
                        "env": env_obj,
                    }),
                );
            }
        }
        if let Ok(mut text) = serde_json::to_string_pretty(&root) {
            text.push('\n');
            if let Err(err) = atomic_write_file_preserving_dir_mode(&cfg_path, text.as_bytes()) {
                errors.push(format!("{id}: {err}"));
            }
        }
    }
    (errors, inspect_companion_targets_in_home(home))
}

pub fn sync_companion_configs_in_home(
    home: Option<PathBuf>,
    srv_url: &str,
    wanted: &[String],
    pat_token: Option<&str>,
) -> (Vec<String>, Vec<CompanionTargetStatus>) {
    let _ = pat_token;
    sync_companion_configs_for_server_in_home(home, None, srv_url, wanted)
}

pub fn unsync_companion_configs_in_home(
    home: Option<PathBuf>,
    wanted: &[String],
) -> (Vec<String>, Vec<CompanionTargetStatus>) {
    let mut errors = Vec::new();
    for (id, _name, path_opt) in companion_target_paths_for_home(home.clone()) {
        if !wanted.is_empty() && !wanted.iter().any(|w| w == id) {
            continue;
        }
        let Some(cfg_path) = path_opt else { continue };
        let Ok(meta) = std::fs::symlink_metadata(&cfg_path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            errors.push(format!("{id}: refusing to modify symlink config path"));
            continue;
        }
        let Ok(raw) = read_regular_file_nofollow(&cfg_path) else {
            continue;
        };
        let Ok(mut root) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if let Some(obj) = root.get_mut("mcpServers").and_then(|m| m.as_object_mut())
            && obj.remove("fdbase").is_some()
            && let Ok(mut text) = serde_json::to_string_pretty(&root)
        {
            text.push('\n');
            if let Err(err) = atomic_write_file_preserving_dir_mode(&cfg_path, text.as_bytes()) {
                errors.push(format!("{id}: {err}"));
            }
        }
    }
    (errors, inspect_companion_targets_in_home(home))
}

async fn handle_companion_status(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> impl IntoResponse {
    let servers = state.servers.read().await;
    let srv = query
        .server_id
        .as_deref()
        .and_then(|id| servers.iter().find(|s| s.id == id))
        .or_else(|| servers.first())
        .cloned();
    drop(servers);
    let (targets, fdbase_binary_found) = tokio::task::spawn_blocking(|| {
        (
            inspect_companion_targets(),
            resolve_binary_in_path("fdbase").is_some(),
        )
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), false));
    Json(CompanionStatusResponse {
        active_server_url: srv.as_ref().map(|s| s.url.clone()),
        active_server_name: srv.as_ref().map(|s| s.name.clone()),
        fdbase_binary_found,
        targets,
    })
}

async fn handle_companion_sync(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<CompanionSyncRequest>,
) -> impl IntoResponse {
    let servers = state.servers.read().await;
    let srv = req
        .server_id
        .as_deref()
        .and_then(|id| servers.iter().find(|s| s.id == id))
        .or_else(|| servers.first())
        .cloned();
    drop(servers);

    let Some(srv) = srv else {
        let targets = tokio::task::spawn_blocking(inspect_companion_targets)
            .await
            .unwrap_or_default();
        return Json(serde_json::json!({
            "ok": false,
            "targets": targets,
            "errors": ["No active server registered"]
        }));
    };

    // P0-8: Store any supplied companion PAT strictly inside the OS Keychain / encrypted vault,
    // never writing it into third-party plaintext JSON files.
    if let Some(pat) = req
        .pat_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Err(err) = set_secret_async(
            &state.credentials,
            &format!("companion:{}:token", srv.id),
            pat,
        )
        .await
        {
            return Json(serde_json::json!({
                "ok": false,
                "targets": [],
                "errors": [format!("failed to store companion credential in vault: {err}")],
            }));
        }
        if get_secret_async(&state.credentials, &format!("server:{}:token", srv.id))
            .await
            .ok()
            .flatten()
            .is_none()
        {
            let _ = set_secret_async(&state.credentials, &format!("server:{}:token", srv.id), pat)
                .await;
        }
    }

    let wanted = req.targets.unwrap_or_default();
    let srv_id = srv.id;
    let srv_url = srv.url;
    let (errors, targets) = tokio::task::spawn_blocking(move || {
        sync_companion_configs_for_server_in_home(
            home_dir_fallback(),
            Some(&srv_id),
            &srv_url,
            &wanted,
        )
    })
    .await
    .unwrap_or_else(|e| (vec![format!("companion sync task failed: {e}")], Vec::new()));

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "targets": targets,
        "errors": errors,
    }))
}

async fn handle_companion_unsync(
    Json(req): Json<Option<CompanionSyncRequest>>,
) -> impl IntoResponse {
    let wanted = req.and_then(|r| r.targets).unwrap_or_default();
    let (errors, targets) = tokio::task::spawn_blocking(move || {
        unsync_companion_configs_in_home(home_dir_fallback(), &wanted)
    })
    .await
    .unwrap_or_else(|e| {
        (
            vec![format!("companion unsync task failed: {e}")],
            Vec::new(),
        )
    });

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "targets": targets,
        "errors": errors,
    }))
}

struct PlannedLocalRun {
    explicit_sid: Option<String>,
    roots: Vec<PathBuf>,
    cwd: String,
    h_req: LocalHarnessRunRequest,
    start_options: HarnessStartOptions,
    snapshot: EffectiveRuntimeSnapshot,
    active_profile_id: Option<String>,
    active_model: Option<String>,
    enabled_profile_count: usize,
}

fn is_secret_preview_key(key: &str) -> bool {
    let up = key.trim().to_ascii_uppercase();
    is_scrubbed_secret_env_key(&up)
        || up.ends_with("_API_KEY")
        || up.ends_with("_KEY")
        || up.ends_with("_TOKEN")
        || up.ends_with("_SECRET")
        || up.ends_with("_PASSWORD")
        || up == "AUTHORIZATION"
}

fn format_env_preview(key: &str, value: &str) -> (String, bool) {
    if is_secret_preview_key(key) {
        (redact_secret_preview(value), true)
    } else {
        let preview = crate::compute_node::truncate_utf8_bytes(value, 160).to_string();
        (preview, false)
    }
}

fn protocol_label(protocol: LocalHarnessProtocol) -> &'static str {
    match protocol {
        LocalHarnessProtocol::ZeroClawBuiltin => "zeroclaw-builtin",
        LocalHarnessProtocol::PiRpc => "pi-rpc",
        LocalHarnessProtocol::CodexAppServer => "codex-app-server",
        LocalHarnessProtocol::ClaudeByok => "claude-byok",
        LocalHarnessProtocol::AcpStdio => "acp-stdio",
    }
}

/// Single-source-of-truth runtime planner shared by `POST /v1/runs/start` (`ZC-11`/`ZC-12`)
/// and `POST /v1/harness/inspect-runtime` (`ZC-32`) so the inspected env, blocked keys,
/// MCP servers, MemoryHub bridge, sandbox roots, and permission policy match the real spawn 1:1.
async fn plan_local_run_runtime(
    state: &Arc<IpcAppState>,
    req: &StartLocalRunRequest,
) -> Result<PlannedLocalRun, Response> {
    let explicit_sid = req
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let permission_mode = req
        .permission_mode
        .unwrap_or(ExecutionPermissionMode::Guarded);
    let exec_policy = EffectiveExecutionPolicy::new(permission_mode, req.plan_mode);
    let required_trust = if exec_policy.is_plan_only() {
        FolderTrustLevel::ReadOnly
    } else {
        FolderTrustLevel::Standard
    };

    let (mut cli_enabled, mut roots) = if let Some(ref sid) = explicit_sid {
        if let Some(url) = resolve_server_url_for_policy(state, sid).await
            && !is_secure_server_origin(&url)
        {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "local run rejected: workspace requires https:// or loopback http://",
                    "code": "INSECURE_ORIGIN",
                })),
            )
                .into_response());
        }
        let policy_opt = state.server_policies.read().await.get(sid).cloned();
        match policy_opt {
            Some(pol) => {
                let raw_roots = pol.allowed_roots;
                let canon_roots = tokio::task::spawn_blocking(move || {
                    raw_roots
                        .iter()
                        .filter_map(|r| normalize_and_validate_allowed_root(r).ok())
                        .collect::<Vec<PathBuf>>()
                })
                .await
                .unwrap_or_default();
                (pol.local_capabilities.local_cli_agents, canon_roots)
            }
            None => (false, Vec::new()),
        }
    } else {
        (
            state.local_capabilities.read().await.local_cli_agents,
            state.task_executor.get_allowed_roots().await,
        )
    };

    let local_sid_is_loopback = if explicit_sid.as_deref() == Some("local") {
        match resolve_server_url_for_policy(state, "local").await {
            None => true,
            Some(url) => url::Url::parse(url.trim()).ok().is_some_and(|parsed| {
                matches!(parsed.scheme(), "http" | "https")
                    && match parsed.host() {
                        Some(url::Host::Domain(h)) => h.eq_ignore_ascii_case("localhost"),
                        Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
                        Some(url::Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
                        None => false,
                    }
            }),
        }
    } else {
        false
    };

    if local_sid_is_loopback
        && let Some(raw_cwd) = req.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty())
        && let Ok(trusted) = state
            .folder_trust
            .check_access(std::path::Path::new(raw_cwd), required_trust)
    {
        cli_enabled = true;
        let trusted_root = PathBuf::from(&trusted.canonical_path);
        if !roots.iter().any(|r| r == &trusted_root) {
            roots.push(trusted_root);
        }
    }

    if !cli_enabled {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "local run rejected: localCapabilities.localCliAgents is disabled",
                "code": "TOOL_GROUP_DISABLED",
            })),
        )
            .into_response());
    }
    if req.args.len() > 64 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "local run args exceed maximum argument count (64)",
                "code": "INJECTION_BLOCKED",
            })),
        )
            .into_response());
    }
    if let Err(err) = sanitize_extra_args(&req.args) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": err.to_string(),
                "code": "INJECTION_BLOCKED",
            })),
        )
            .into_response());
    }

    let reasoning_effort = match req.reasoning_effort.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => match normalize_reasoning_effort(raw) {
            Ok(norm) => Some(norm),
            Err(err) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": err.to_string(),
                        "code": "INVALID_REQUEST",
                    })),
                )
                    .into_response());
            }
        },
        _ => None,
    };

    let cwd = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| roots.first().map(|p| p.to_string_lossy().to_string()))
        .unwrap_or_default();
    let trusted_entry = match state
        .folder_trust
        .check_access(std::path::Path::new(&cwd), required_trust)
    {
        Ok(entry) => entry,
        Err(err) => {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": err.to_string(),
                    "code": "FOLDER_UNTRUSTED",
                })),
            )
                .into_response());
        }
    };
    if exec_policy.is_plan_only() {
        let trusted_root = PathBuf::from(&trusted_entry.canonical_path);
        if !roots.iter().any(|r| r == &trusted_root) {
            roots.push(trusted_root);
        }
    }

    let (protocol, _binary) = match resolve_engine_protocol_and_binary_owned(&req.engine) {
        Ok(pair) => pair,
        Err(err) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": err.to_string(),
                    "code": "UNSUPPORTED_ENGINE",
                })),
            )
                .into_response());
        }
    };

    let billing_mode = match req.billing_mode.as_deref() {
        Some("byos_local") => Some(LocalHarnessBillingMode::ByosLocal),
        Some("byok") | Some("api") | Some("byok_api") => Some(LocalHarnessBillingMode::ByokApi),
        Some("auto") => Some(LocalHarnessBillingMode::Auto),
        _ => None,
    };

    let (active_profile_id, active_model, enabled_profile_count) = {
        let router = state.fallback_router.read().await;
        let profiles = router.profiles();
        let enabled_count = profiles.iter().filter(|p| p.enabled).count();
        let req_pid = req
            .profile_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let matched = if let Some(pid) = req_pid {
            profiles.iter().find(|p| p.id == pid)
        } else {
            profiles
                .iter()
                .find(|p| p.enabled && p.engine.eq_ignore_ascii_case(req.engine.trim()))
        };
        let pid = matched
            .map(|p| p.id.clone())
            .or_else(|| req_pid.map(ToString::to_string));
        let model = req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| matched.and_then(|p| p.model.clone()));
        (pid, model, enabled_count)
    };

    // Resolve offline mode from diagnostics manager if initialized.
    let offline_mode = match state.resolve_diagnostics() {
        Ok(mgr) => mgr.get_preferences().await.offline_mode,
        Err(_) => false,
    };

    // Resolve server URL + in-memory bearer token (never written to disk) for default Space MemoryHub bridge.
    let server_profile = if let Some(ref sid) = explicit_sid {
        state
            .servers
            .read()
            .await
            .iter()
            .find(|s| s.id == *sid)
            .cloned()
    } else {
        None
    };
    let server_url = server_profile.as_ref().map(|s| s.url.clone());
    let server_pin = server_profile
        .as_ref()
        .and_then(|s| s.pinned_cert_spki_sha256.clone());
    let server_bearer = if let Some(ref sp) = server_profile {
        get_secret_async(&state.credentials, &format!("server:{}:token", sp.id))
            .await
            .ok()
            .flatten()
            .map(|z| z.as_str().to_string())
    } else {
        None
    };

    let (resolved_memory_hub, memory_hub_status) = resolve_default_memory_hub_bridge(
        &req.engine,
        req.own_memory_mode,
        req.strict_setting_sources,
        req.memory_hub_mcp.as_ref(),
        server_url.as_deref(),
        server_bearer.as_deref(),
        req.space_id.as_deref(),
        req.memory_hub_enabled,
        offline_mode,
    );

    // Load trusted network proxy config (internal-only; external caller proxy keys remain blocked!).
    let proxy_cfg = {
        let active = get_active_network_proxy_config();
        if active.enabled || active.updated_at.is_some() {
            active
        } else if let Some(ref dir) = state.data_dir {
            let loaded = load_network_proxy_config(dir);
            if loaded.enabled {
                let _ = set_active_network_proxy_config(loaded.clone());
            }
            loaded
        } else {
            active
        }
    };
    let trusted_proxy_env = build_trusted_proxy_env(&proxy_cfg);

    // Evaluate caller-supplied env against FORBIDDEN_HARNESS_ENV_KEYS so blocked keys are recorded.
    let extra_scrub: &[&str] = match protocol {
        LocalHarnessProtocol::ClaudeByok | LocalHarnessProtocol::ZeroClawBuiltin => {
            &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"]
        }
        _ => &[],
    };
    let mut blocked_env = Vec::new();
    let mut caller_sanitized_env = HashMap::new();
    for (k, v) in &req.env {
        if is_forbidden_env_key(k) {
            blocked_env.push(BlockedEnvEntry {
                key: k.clone(),
                reason: "blocked by FORBIDDEN_HARNESS_ENV_KEYS or secret scrub policy".to_string(),
            });
            continue;
        }
        let up = k.to_ascii_uppercase();
        if extra_scrub.iter().any(|s| s.eq_ignore_ascii_case(&up)) {
            blocked_env.push(BlockedEnvEntry {
                key: k.clone(),
                reason: "blocked by adapter OAuth/credential scrub policy".to_string(),
            });
            continue;
        }
        if v.len() > 4096 || v.bytes().any(|b| b < 0x20 || b == 0x7f) {
            blocked_env.push(BlockedEnvEntry {
                key: k.clone(),
                reason: "rejected control characters or value exceeding 4096 bytes".to_string(),
            });
            continue;
        }
        caller_sanitized_env.insert(k.clone(), v.clone());
    }
    blocked_env.sort_by(|a, b| a.key.cmp(&b.key));

    // Build effective spawn env map (matching adapter spawn logic 1:1).
    let mut effective_env = build_sanitized_env(extra_scrub);
    apply_sanitized_extra_env(&mut effective_env, &caller_sanitized_env, extra_scrub);

    let isolation =
        plan_own_memory_isolation(&req.engine, req.own_memory_mode, req.strict_setting_sources);
    for (k, v) in &isolation.env_overrides {
        effective_env.insert(k.clone(), v.clone());
    }
    effective_env.insert(
        "FDBASE_PERMISSION_MODE".to_string(),
        exec_policy.effective_mode().as_str().to_string(),
    );
    if exec_policy.is_plan_only() {
        effective_env.insert("FDBASE_PLAN_MODE".to_string(), "1".to_string());
    }
    if let Some(ref effort) = reasoning_effort {
        effective_env.insert("FDBASE_REASONING_EFFORT".to_string(), effort.clone());
    }
    for (k, v) in &trusted_proxy_env {
        effective_env.insert(k.clone(), v.clone());
    }

    // Build caller env passed to LocalHarnessRunRequest; for ZeroClaw in-process MemoryHub,
    // also supply Space binding keys strictly in-memory so `SpaceMemoryConfig::resolve` connects.
    let mut req_env = caller_sanitized_env.clone();
    if protocol == LocalHarnessProtocol::ZeroClawBuiltin
        && let Some(ref mem_cfg) = resolved_memory_hub
    {
        if let Some(ref url) = server_url {
            req_env
                .entry("FDBASE_SERVER_URL".to_string())
                .or_insert_with(|| url.clone());
        }
        if let Some(ref tok) = mem_cfg.bearer_token {
            req_env
                .entry("FDBASE_TOKEN".to_string())
                .or_insert_with(|| tok.clone());
        }
        req_env
            .entry("FDBASE_SPACE_ID".to_string())
            .or_insert_with(|| mem_cfg.space_id.clone());
        if let Some(ref pin) = server_pin {
            req_env
                .entry("FDBASE_TLS_PIN_SHA256".to_string())
                .or_insert_with(|| pin.clone());
        }
    }

    // Build redacted appliedEnv summary list (deterministic sorted keys).
    let mut applied_env: Vec<SanitizedEnvEntry> = effective_env
        .iter()
        .map(|(k, v)| {
            let source = if trusted_proxy_env.contains_key(k) {
                "trusted_proxy"
            } else if isolation.env_overrides.iter().any(|(ik, _)| ik == k) {
                "own_memory_isolation"
            } else if matches!(
                k.as_str(),
                "FDBASE_PERMISSION_MODE" | "FDBASE_PLAN_MODE" | "FDBASE_REASONING_EFFORT"
            ) {
                "harness_policy"
            } else if caller_sanitized_env.contains_key(k) {
                "request"
            } else {
                "inherited_sanitized"
            };
            let (value_preview, redacted) = format_env_preview(k, v);
            SanitizedEnvEntry {
                key: k.clone(),
                value_preview,
                redacted,
                source: source.to_string(),
            }
        })
        .collect();
    applied_env.sort_by(|a, b| a.key.cmp(&b.key));

    // Summarize mounted MCP servers (caller MCP servers + MemoryHub MCP bridge).
    let merged_mcps = merge_acp_mcp_servers(&req.mcp_servers, resolved_memory_hub.as_ref());
    let mcp_summaries: Vec<EffectiveMcpServerSummary> = merged_mcps
        .iter()
        .map(|srv| {
            let transport = srv.server_type.clone().unwrap_or_else(|| {
                if srv.url.is_some() {
                    "http".to_string()
                } else {
                    "stdio".to_string()
                }
            });
            let is_mem = srv.name == crate::harness::own_memory::MEMORY_HUB_MCP_SERVER_NAME;
            EffectiveMcpServerSummary {
                name: srv.name.clone(),
                transport,
                tool_count: if is_mem { Some(4) } else { None },
                source: if is_mem {
                    "space_memory_hub".to_string()
                } else {
                    "request".to_string()
                },
            }
        })
        .collect();
    let total_mcp_tools: usize = mcp_summaries.iter().filter_map(|s| s.tool_count).sum();

    let sandbox_backend = {
        let cwd_path = PathBuf::from(&cwd);
        let cfg = SandboxConfig::new(roots.clone(), &cwd_path, home_dir_fallback());
        let probe_bin = if _binary.is_empty() {
            "zeroclaw"
        } else {
            _binary.as_str()
        };
        match plan_confined_command(std::path::Path::new(probe_bin), &[], &cfg) {
            Ok(plan) => format!("{:?}", plan.backend),
            Err(_) => "InProcessCapStd".to_string(),
        }
    };

    let snapshot = EffectiveRuntimeSnapshot {
        engine: req.engine.clone(),
        protocol: protocol_label(protocol).to_string(),
        model: active_model.clone(),
        reasoning_effort: reasoning_effort.clone(),
        cwd: cwd.clone(),
        allowed_roots: roots
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
        sandbox_backend,
        permission_mode: exec_policy.effective_mode(),
        plan_mode: exec_policy.is_plan_only(),
        applied_env,
        blocked_env,
        mcp_servers: mcp_summaries,
        total_mcp_tools,
        own_memory_mode: req.own_memory_mode,
        memory_hub: memory_hub_status,
        trusted_proxy_active: !trusted_proxy_env.is_empty(),
        config_epoch: current_runtime_config_epoch(),
        effect_scopes: default_runtime_effect_scopes(),
    };

    let h_req = LocalHarnessRunRequest {
        run_id: req.run_id.clone(),
        server_id: explicit_sid.clone(),
        conversation_id: req.conversation_id.clone(),
        lease_epoch: req.lease_epoch,
        external_message_id: req.external_message_id.clone(),
        engine: req.engine.clone(),
        prompt: req.prompt.clone(),
        cwd: cwd.clone(),
        model: active_model.clone(),
        external_session_id: req.external_session_id.clone(),
        args: req.args.clone(),
        env: req_env,
        mcp_servers: req.mcp_servers.clone(),
        billing_mode,
        allow_personal_cli_opt_in: req.allow_personal_cli_opt_in,
        timeout_ms: req.timeout_ms,
        own_memory_mode: req.own_memory_mode,
        strict_setting_sources: req.strict_setting_sources,
        memory_hub_mcp: resolved_memory_hub,
    };

    let start_options = HarnessStartOptions {
        trust_store: Some(state.folder_trust.clone()),
        policy: exec_policy,
        reasoning_effort,
        trusted_proxy_env,
        data_dir: state.data_dir.clone(),
        offline_mode,
    };

    Ok(PlannedLocalRun {
        explicit_sid,
        roots,
        cwd,
        h_req,
        start_options,
        snapshot,
        active_profile_id,
        active_model,
        enabled_profile_count,
    })
}

async fn handle_inspect_effective_runtime(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<StartLocalRunRequest>,
) -> Response {
    match plan_local_run_runtime(&state, &req).await {
        Ok(planned) => Json(planned.snapshot).into_response(),
        Err(resp) => resp,
    }
}

async fn handle_start_local_run(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<StartLocalRunRequest>,
) -> Response {
    const MAX_AUTO_FALLBACK_HOPS: u32 = 2;

    let planned = match plan_local_run_runtime(&state, &req).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let explicit_sid = planned.explicit_sid;
    let roots = planned.roots;
    let cwd = planned.cwd;
    let mut h_req = planned.h_req;
    let start_options = planned.start_options;
    let runtime_snapshot = planned.snapshot;
    let mut active_profile_id = planned.active_profile_id;
    let mut active_model = planned.active_model;
    let enabled_profile_count = planned.enabled_profile_count;

    {
        let active = state.active_runs.lock().await;
        if active.contains_key(&h_req.run_id) {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!("run '{}' is already active", h_req.run_id)
                })),
            )
                .into_response();
        }
    }

    // Optional agent-shim detached keepalive registration for external CLI runs (`ZC-28`).
    let mut shim_session_id: Option<String> = None;
    #[cfg(unix)]
    if req.keepalive_via_shim
        && !h_req.engine.eq_ignore_ascii_case("zeroclaw")
        && let Ok((_proto, binary_name)) = resolve_engine_protocol_and_binary_owned(&h_req.engine)
        && let Ok(resolved_cwd) = resolve_sandboxed_cwd(&cwd, &roots)
        && let Some(binary_path) = resolve_binary_in_path(&binary_name)
    {
        let sid = format!("shim-{}", uuid::Uuid::new_v4().simple());
        let sock_path = resolve_agent_shim_socket_path(state.data_dir.as_deref(), &sid);
        let spool_path = state
            .data_dir
            .as_ref()
            .map(|d| d.join("shims").join(format!("{sid}.jsonl")));
        let mut env_btree: BTreeMap<String, String> =
            build_sanitized_env(&[]).into_iter().collect();
        for (k, v) in &h_req.env {
            if !is_forbidden_env_key(k) {
                env_btree.insert(k.clone(), v.clone());
            }
        }
        for (k, v) in &start_options.trusted_proxy_env {
            env_btree.insert(k.clone(), v.clone());
        }
        let mut cfg = ShimSpawnConfig::new(
            binary_path.to_string_lossy().to_string(),
            h_req.args.clone(),
            sock_path,
        );
        cfg.session_id = sid.clone();
        cfg.cwd = Some(resolved_cwd);
        cfg.env = env_btree;
        cfg.spool_path = spool_path;
        match AgentShimHost::spawn(cfg).await {
            Ok(host) => {
                let host = Arc::new(host);
                let info = host.info();
                let _ = state.shim_registry.register(host);
                shim_session_id = Some(info.session_id);
            }
            Err(err) => {
                warn!(
                    run_id = %h_req.run_id,
                    error = %err,
                    "keepaliveViaShim spawn failed; continuing with standard harness session"
                );
            }
        }
    }

    let mut handoff_ctx = HandoffContext {
        thread_id: req
            .conversation_id
            .clone()
            .unwrap_or_else(|| req.run_id.clone()),
        original_prompt: req.prompt.clone(),
        conversation_summary: None,
        worktree_path: if cwd.is_empty() {
            None
        } else {
            Some(cwd.clone())
        },
        last_diff_summary: None,
        attempt_history: Vec::new(),
        handover_ledger: Some(HandoverLedger::default()),
    };
    let can_auto_fallback =
        req.enable_fallback || (enabled_profile_count >= 2 && active_profile_id.is_some());
    let mut hop: u32 = 0;
    let mut pending_fallback_notices: Vec<serde_json::Value> = Vec::new();
    let (session, ev_rx) = loop {
        let (ev_tx, ev_rx) = mpsc::channel(128);
        match start_harness_session_with_options(
            h_req.clone(),
            &roots,
            ev_tx,
            start_options.clone(),
        )
        .await
        {
            Ok(session) => {
                // Emit `local_run_fallback` after the new engine session is ready.
                for notice in pending_fallback_notices.drain(..) {
                    state.emit_event("local_run_fallback", notice);
                }
                break (session, ev_rx);
            }
            Err(err) => {
                if can_auto_fallback
                    && hop < MAX_AUTO_FALLBACK_HOPS
                    && let Some(failed_pid) = active_profile_id.clone()
                {
                    let now = Utc::now();
                    let failure_class = classify_edge_error(&err, now);
                    let decision = state.fallback_router.write().await.record_failure(
                        &failed_pid,
                        failure_class.clone(),
                        hop,
                        &handoff_ctx,
                        now,
                    );
                    if let Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt,
                        recorded_global_cooldown,
                        skipped_reason,
                    }) = decision
                    {
                        handoff_ctx.attempt_history.push(FallbackAttemptRecord {
                            profile_id: failed_pid.clone(),
                            engine: h_req.engine.clone(),
                            model: h_req.model.clone(),
                            attempt: hop + 1,
                            failure: failure_class,
                            occurred_at: now,
                        });
                        pending_fallback_notices.push(serde_json::json!({
                            "runId": h_req.run_id,
                            "fromEngine": h_req.engine,
                            "fromProfileId": failed_pid,
                            "toEngine": next_profile.engine,
                            "toProfileId": next_profile.id,
                            "reason": skipped_reason,
                            "recordedGlobalCooldown": recorded_global_cooldown,
                        }));
                        h_req.engine = next_profile.engine.clone();
                        h_req.model = next_profile.model.clone();
                        h_req.prompt = handoff_prompt;
                        active_profile_id = Some(next_profile.id);
                        active_model = h_req.model.clone();
                        hop += 1;
                        continue;
                    }
                }
                // Flush attempted fallback handoff notices before returning the terminal error
                // so the replay ring and subscribers record every hop even when all profiles fail.
                for notice in pending_fallback_notices.drain(..) {
                    state.emit_event("local_run_fallback", notice);
                }
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        }
    };
    let run_id = session.run_id.clone();
    let engine = session.engine.clone();
    let session = Arc::new(session);
    let cwd_path = std::fs::canonicalize(&cwd).unwrap_or_else(|_| PathBuf::from(&cwd));
    {
        let mut active = state.active_runs.lock().await;
        if active.contains_key(&run_id) {
            drop(active);
            session.cancel("duplicate run_id").await;
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": format!("run '{run_id}' is already active")
                })),
            )
                .into_response();
        }
        active.insert(
            run_id.clone(),
            ActiveLocalRun {
                session: session.clone(),
                server_id: explicit_sid.clone(),
            },
        );
        record_active_run_cwd(&run_id, cwd_path);
    }
    // Emit frozen effective runtime snapshot event for live inspector UI (`ZC-32`).
    state.emit_event(
        "local_run_runtime_snapshot",
        serde_json::json!({
            "runId": run_id,
            "serverId": explicit_sid,
            "conversationId": h_req.conversation_id,
            "shimSessionId": shim_session_id,
            "snapshot": runtime_snapshot,
        }),
    );

    let runtime_fallback_ctx = can_auto_fallback.then_some(RuntimeFallbackContext {
        base_request: h_req,
        roots,
        start_options,
        handoff_ctx,
        hop,
        max_hops: MAX_AUTO_FALLBACK_HOPS,
    });
    let state_ev = state.clone();
    let rid_ev = run_id.clone();
    let engine_ev = engine.clone();
    let profile_ev = active_profile_id.clone();
    let model_ev = active_model;
    let sess_ev = session.clone();
    let sid_ev = explicit_sid;
    tokio::spawn(async move {
        pump_local_run_events_with_fallback(
            state_ev,
            ev_rx,
            rid_ev,
            engine_ev,
            profile_ev,
            model_ev,
            sid_ev,
            Some(sess_ev),
            runtime_fallback_ctx,
        )
        .await;
    });
    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "runId": run_id,
            "engine": engine,
            "profileId": active_profile_id,
            "cwd": cwd,
            "started": true,
            "configEpoch": runtime_snapshot.config_epoch,
            "shimKeepaliveActive": shim_session_id.is_some(),
            "shimSessionId": shim_session_id,
            "effectiveRuntime": runtime_snapshot,
        })),
    )
        .into_response()
}

#[cfg(unix)]
fn resolve_agent_shim_socket_path(data_dir: Option<&std::path::Path>, sid: &str) -> PathBuf {
    if let Some(dir) = data_dir {
        let preferred = dir.join("shims").join(format!("{sid}.sock"));
        if preferred.as_os_str().len() < 96 {
            return preferred;
        }
    }
    let uid = unsafe { libc::geteuid() };
    let short = &sid[..sid.len().min(20)];
    PathBuf::from(format!("/tmp/fdbase-shim-{uid}/{short}.sock"))
}

fn canonical_usage_provider(engine: &str) -> String {
    match engine.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" | "claude_code" => "claude".to_string(),
        "codex" | "codex-cli" | "codex_cli" => "codex".to_string(),
        "pi" | "pi-cli" | "pi_cli" => "pi".to_string(),
        other => other.to_string(),
    }
}

fn usage_has_nonzero_tokens(usage: &LocalHarnessUsage) -> bool {
    usage.input_tokens.unwrap_or(0) > 0
        || usage.output_tokens.unwrap_or(0) > 0
        || usage.cache_read_tokens.unwrap_or(0) > 0
        || usage.cache_write_tokens.unwrap_or(0) > 0
}

struct RuntimeFallbackContext {
    base_request: LocalHarnessRunRequest,
    roots: Vec<PathBuf>,
    start_options: HarnessStartOptions,
    handoff_ctx: HandoffContext,
    hop: u32,
    max_hops: u32,
}

fn extract_command_from_tool_call(
    tool_name: &str,
    input: Option<&serde_json::Value>,
) -> Option<String> {
    let name_lower = tool_name.trim().to_ascii_lowercase();
    if !matches!(
        name_lower.as_str(),
        "bash" | "shell" | "exec" | "run_command" | "terminal"
    ) {
        return None;
    }
    let obj = input?.as_object()?;
    obj.get("command")
        .or_else(|| obj.get("cmd"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// Pumps harness events from a local run into the IPC SSE broadcast ring while
/// automatically recording usage into `state.usage_ledger` (deduplicated per run)
/// and marking fallback profile success on clean completion.
#[allow(clippy::too_many_arguments)]
pub async fn pump_local_run_events(
    state: Arc<IpcAppState>,
    ev_rx: mpsc::Receiver<LocalHarnessEvent>,
    run_id: String,
    engine: String,
    profile_id: Option<String>,
    model: Option<String>,
    server_id: Option<String>,
    session: Option<Arc<LocalHarnessSession>>,
) {
    pump_local_run_events_with_fallback(
        state, ev_rx, run_id, engine, profile_id, model, server_id, session, None,
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn pump_local_run_events_with_fallback(
    state: Arc<IpcAppState>,
    mut ev_rx: mpsc::Receiver<LocalHarnessEvent>,
    run_id: String,
    mut engine: String,
    mut profile_id: Option<String>,
    mut model: Option<String>,
    server_id: Option<String>,
    mut session: Option<Arc<LocalHarnessSession>>,
    mut fallback_ctx: Option<RuntimeFallbackContext>,
) {
    let mut usage_provider = canonical_usage_provider(&engine);
    let mut recorded_usage = false;
    let mut had_error = false;
    let mut pending_commands: HashMap<String, String> = HashMap::new();

    while let Some(ev) = ev_rx.recv().await {
        let mut runtime_failure: Option<FailureClass> = None;
        match &ev.payload {
            LocalHarnessEventPayload::DiffPatch { path, .. } => {
                if let Some(ref mut fb) = fallback_ctx {
                    fb.handoff_ctx
                        .handover_ledger
                        .get_or_insert_with(HandoverLedger::default)
                        .record_modified_file(path);
                }
            }
            LocalHarnessEventPayload::ToolCall {
                tool_call_id,
                tool_name,
                input,
                ..
            } => {
                if let Some(cmd) = extract_command_from_tool_call(tool_name, input.as_ref()) {
                    pending_commands.insert(tool_call_id.clone(), cmd);
                }
            }
            LocalHarnessEventPayload::ToolResult {
                tool_call_id,
                is_error,
                output,
                ..
            } => {
                if let Some(cmd) = pending_commands.remove(tool_call_id)
                    && let Some(ref mut fb) = fallback_ctx
                {
                    let err_snippet = if is_error.unwrap_or(false) {
                        output.as_ref().and_then(|v| {
                            v.as_str()
                                .map(ToString::to_string)
                                .or_else(|| serde_json::to_string(v).ok())
                        })
                    } else {
                        None
                    };
                    fb.handoff_ctx
                        .handover_ledger
                        .get_or_insert_with(HandoverLedger::default)
                        .record_command(&cmd, is_error.unwrap_or(false), err_snippet.as_deref());
                }
            }
            LocalHarnessEventPayload::TextDelta { text, .. } => {
                if fallback_ctx.is_some()
                    && let Some(matched) = detect_streaming_quota_or_limit_text(text)
                {
                    let class = classify_failure(None, None, &matched, Utc::now());
                    if !matches!(class, FailureClass::Fatal { .. }) {
                        runtime_failure = Some(class);
                    }
                }
            }
            LocalHarnessEventPayload::Usage {
                usage,
                billing_mode,
            } => {
                if !recorded_usage && usage_has_nonzero_tokens(usage) {
                    let record = UsageLedgerRecord::from_harness_usage(
                        Utc::now().timestamp_millis(),
                        usage_provider.clone(),
                        profile_id.clone(),
                        model.clone(),
                        billing_mode.clone(),
                        usage,
                        None,
                    );
                    let ledger = state.usage_ledger.clone();
                    let run_id_log = run_id.clone();
                    if let Ok(Err(err)) =
                        tokio::task::spawn_blocking(move || ledger.record(&record)).await
                    {
                        warn!(
                            run_id = %run_id_log,
                            error = %err,
                            "failed to append automatic usage ledger record from Usage event"
                        );
                    }
                    recorded_usage = true;
                }
            }
            LocalHarnessEventPayload::Done {
                usage,
                billing_mode,
                ..
            } => {
                if !recorded_usage
                    && let Some(u) = usage
                    && usage_has_nonzero_tokens(u)
                {
                    let record = UsageLedgerRecord::from_harness_usage(
                        Utc::now().timestamp_millis(),
                        usage_provider.clone(),
                        profile_id.clone(),
                        model.clone(),
                        billing_mode.clone(),
                        u,
                        None,
                    );
                    let ledger = state.usage_ledger.clone();
                    let run_id_log = run_id.clone();
                    if let Ok(Err(err)) =
                        tokio::task::spawn_blocking(move || ledger.record(&record)).await
                    {
                        warn!(
                            run_id = %run_id_log,
                            error = %err,
                            "failed to append automatic usage ledger record from Done event"
                        );
                    }
                    recorded_usage = true;
                }
                if !had_error
                    && let Some(ref pid) = profile_id
                    && let Err(err) = state.fallback_router.read().await.record_success(pid)
                {
                    warn!(
                        run_id = %run_id,
                        profile_id = %pid,
                        error = %err,
                        "failed to record fallback profile success"
                    );
                }
            }
            LocalHarnessEventPayload::Error { code, message, .. } => {
                had_error = true;
                if fallback_ctx.is_some() {
                    let class = classify_failure(Some(code), None, message, Utc::now());
                    if !matches!(class, FailureClass::Fatal { .. }) {
                        runtime_failure = Some(class);
                    }
                }
            }
            _ => {}
        }

        if let Some(failure_class) = runtime_failure
            && let Some(ref mut fb) = fallback_ctx
            && fb.hop < fb.max_hops
            && let Some(failed_pid) = profile_id.clone()
        {
            let now = Utc::now();
            let online =
                probe_network_connectivity(Duration::from_millis(OFFLINE_PROBE_TIMEOUT_MS)).await;
            let next_target: Option<(FallbackProfile, String, bool, String)> = if !online {
                // Offline: record ZERO cooldown, wait 5s for recovery, then resend from top of chain.
                tokio::time::sleep(Duration::from_millis(OFFLINE_RECOVERY_WAIT_MS)).await;
                let recovered_at = Utc::now();
                let top = state
                    .fallback_router
                    .write()
                    .await
                    .handle_offline_recovery(now, recovered_at)
                    .ok()
                    .flatten();
                top.map(|p| {
                    (
                        p,
                        fb.handoff_ctx.render_handoff_prompt(),
                        false,
                        "network offline detected; zero cooldown recorded and retrying from top of chain".to_string(),
                    )
                })
            } else {
                let decision = state.fallback_router.write().await.record_failure(
                    &failed_pid,
                    failure_class.clone(),
                    fb.hop,
                    &fb.handoff_ctx,
                    now,
                );
                match decision {
                    Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt,
                        recorded_global_cooldown,
                        skipped_reason,
                    }) => Some((
                        next_profile,
                        handoff_prompt,
                        recorded_global_cooldown,
                        skipped_reason,
                    )),
                    _ => None,
                }
            };

            if let Some((next_profile, handoff_prompt, recorded_global_cooldown, skipped_reason)) =
                next_target
            {
                let mut next_req = fb.base_request.clone();
                next_req.engine = next_profile.engine.clone();
                next_req.model = next_profile.model.clone();
                next_req.prompt = handoff_prompt;
                let (next_tx, next_rx) = mpsc::channel(128);
                if let Ok(next_session) = start_harness_session_with_options(
                    next_req.clone(),
                    &fb.roots,
                    next_tx,
                    fb.start_options.clone(),
                )
                .await
                {
                    let next_session = Arc::new(next_session);
                    if let Some(old_sess) = session.replace(next_session.clone()) {
                        old_sess.cancel("runtime_fallback_handoff").await;
                    }
                    {
                        let mut active = state.active_runs.lock().await;
                        active.insert(
                            run_id.clone(),
                            ActiveLocalRun {
                                session: next_session,
                                server_id: server_id.clone(),
                            },
                        );
                        record_active_run_cwd(&run_id, PathBuf::from(&next_req.cwd));
                    }
                    // Emit `local_run_fallback` ONLY after the new engine session is ready.
                    state.emit_event(
                        "local_run_fallback",
                        serde_json::json!({
                            "runId": run_id,
                            "fromEngine": engine,
                            "fromProfileId": failed_pid,
                            "toEngine": next_profile.engine,
                            "toProfileId": next_profile.id,
                            "reason": skipped_reason,
                            "recordedGlobalCooldown": recorded_global_cooldown,
                        }),
                    );
                    fb.handoff_ctx.attempt_history.push(FallbackAttemptRecord {
                        profile_id: failed_pid,
                        engine: engine.clone(),
                        model: model.clone(),
                        attempt: fb.hop + 1,
                        failure: failure_class,
                        occurred_at: now,
                    });
                    fb.base_request = next_req;
                    fb.hop += 1;
                    engine = next_profile.engine;
                    model = next_profile.model;
                    profile_id = Some(next_profile.id);
                    usage_provider = canonical_usage_provider(&engine);
                    recorded_usage = false;
                    had_error = false;
                    ev_rx = next_rx;
                    continue;
                }
            }
        }

        if let Ok(mut val) = serde_json::to_value(&ev) {
            if let Some(ref sid) = server_id
                && let Some(obj) = val.as_object_mut()
            {
                obj.entry("serverId".to_string())
                    .or_insert_with(|| serde_json::Value::String(sid.clone()));
            }
            state.emit_event("local_run_event", val);
        }
    }
    if let Some(sess_ev) = session {
        let mut active = state.active_runs.lock().await;
        if active
            .get(&run_id)
            .is_some_and(|cur| Arc::ptr_eq(&cur.session, &sess_ev))
        {
            active.remove(&run_id);
            remove_active_run_cwd(&run_id);
        }
    }
}

fn run_owner_mismatch(owner_server_id: Option<&str>, requested_server_id: Option<&str>) -> bool {
    let Some(req_sid) = requested_server_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    owner_server_id != Some(req_sid)
}

fn run_owner_mismatch_response(run_id: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "error": format!("run '{run_id}' does not belong to the requested serverId"),
            "code": "RUN_OWNER_MISMATCH",
        })),
    )
        .into_response()
}

async fn handle_steer_local_run(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(run_id): AxumPath<String>,
    Json(req): Json<SteerLocalRunRequest>,
) -> Response {
    let entry = state.active_runs.lock().await.get(&run_id).cloned();
    let Some(entry) = entry else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("run '{run_id}' not active") })),
        )
            .into_response();
    };
    if run_owner_mismatch(entry.server_id.as_deref(), req.server_id.as_deref()) {
        return run_owner_mismatch_response(&run_id);
    }
    let mode = req.mode.as_deref().unwrap_or("steer");
    match entry.session.steer(req.prompt, mode).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_cancel_local_run(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(run_id): AxumPath<String>,
    Json(req): Json<Option<CancelLocalRunRequest>>,
) -> Response {
    let req_sid = req.as_ref().and_then(|r| r.server_id.as_deref());
    let entry = {
        let mut active = state.active_runs.lock().await;
        if let Some(existing) = active.get(&run_id) {
            if run_owner_mismatch(existing.server_id.as_deref(), req_sid) {
                return run_owner_mismatch_response(&run_id);
            }
            active.remove(&run_id)
        } else {
            None
        }
    };
    if let Some(entry) = entry {
        remove_active_run_cwd(&run_id);
        let reason = req
            .and_then(|r| r.reason)
            .unwrap_or_else(|| "cancelled".to_string());
        entry.cancel(&reason).await;
        return Json(serde_json::json!({ "ok": true, "cancelled": true })).into_response();
    }
    Json(serde_json::json!({ "ok": true, "cancelled": false })).into_response()
}

async fn handle_respond_local_permission(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(run_id): AxumPath<String>,
    Json(req): Json<RespondLocalPermissionRequest>,
) -> Response {
    let entry = state.active_runs.lock().await.get(&run_id).cloned();
    let Some(entry) = entry else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("run '{run_id}' not active") })),
        )
            .into_response();
    };
    if run_owner_mismatch(entry.server_id.as_deref(), req.server_id.as_deref()) {
        return run_owner_mismatch_response(&run_id);
    }
    let (behavior, scope, option_id) = match req.decision.as_str() {
        "allow_workspace" => (
            "allow",
            Some("workspace".to_string()),
            Some("allow_workspace".to_string()),
        ),
        "allow_always" | "allow_session" => (
            "allow",
            Some("session".to_string()),
            Some("allow_session".to_string()),
        ),
        "allow" | "allow_once" | "approve_once" => (
            "allow",
            Some("once".to_string()),
            Some("allow_once".to_string()),
        ),
        _ => ("deny", None, Some("deny".to_string())),
    };
    let resolved = entry
        .session
        .respond_permission(PermissionDecision {
            request_id: req.request_id,
            behavior: behavior.to_string(),
            option_id,
            scope,
            reason: req.reason,
            updated_input: None,
        })
        .await;
    Json(serde_json::json!({ "ok": resolved })).into_response()
}

#[derive(Debug, Clone, Default, Deserialize)]
struct EventsSseQuery {
    #[serde(default, alias = "afterSeq")]
    after_seq: Option<u64>,
}

fn format_sse_edge_event(ev: EdgeEvent, fallback_ring: &EdgeEventReplayRing) -> (u64, bool, Event) {
    let seq = if ev.event_seq > 0 {
        ev.event_seq
    } else {
        fallback_ring.allocate_seq()
    };
    let mut normalized = ev;
    normalized.event_seq = seq;
    let is_shutdown = normalized.kind == "shutdown";
    let kind = normalized.kind.clone();
    let data = serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".to_string());
    let event = Event::default().id(seq.to_string()).event(kind).data(data);
    (seq, is_shutdown, event)
}

async fn handle_events_sse(
    State(state): State<Arc<IpcAppState>>,
    headers: HeaderMap,
    Query(query): Query<EventsSseQuery>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let header_after_seq = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let after_seq = match (header_after_seq, query.after_seq) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    // Subscribe to live broadcast BEFORE snapshotting replay ring so zero concurrent events are lost.
    let rx = state.events_tx.subscribe();
    let replayed: VecDeque<EdgeEvent> = after_seq
        .map(|seq| VecDeque::from(state.event_replay.events_after(seq)))
        .unwrap_or_default();
    let shutdown_tok = state.shutdown.token();
    let replay_ring = state.event_replay.clone();

    let stream = futures_util::stream::unfold(
        (
            replayed,
            BroadcastStream::new(rx),
            shutdown_tok,
            replay_ring,
            after_seq.unwrap_or(0),
            false,
        ),
        |(mut pending, mut rx, tok, ring, mut last_sent_seq, ended)| async move {
            if ended {
                return None;
            }
            if let Some(ev) = pending.pop_front() {
                let (seq, is_shutdown, item) = format_sse_edge_event(ev, &ring);
                last_sent_seq = last_sent_seq.max(seq);
                return Some((
                    Ok(item),
                    (pending, rx, tok, ring, last_sent_seq, is_shutdown),
                ));
            }
            loop {
                tokio::select! {
                    biased;
                    maybe_item = rx.next() => {
                        match maybe_item {
                            Some(Ok(ev)) => {
                                if ev.event_seq > 0 && ev.event_seq <= last_sent_seq {
                                    continue;
                                }
                                let (seq, is_shutdown, item) = format_sse_edge_event(ev, &ring);
                                last_sent_seq = last_sent_seq.max(seq);
                                return Some((Ok(item), (pending, rx, tok, ring, last_sent_seq, is_shutdown)));
                            }
                            Some(Err(tokio_stream::wrappers::errors::BroadcastStreamRecvError::Lagged(skipped))) => {
                                warn!(
                                    skipped,
                                    "IPC SSE subscriber lagged; dropped older events cleanly"
                                );
                                continue;
                            }
                            None => return None,
                        }
                    }
                    _ = tok.cancelled() => return None,
                }
            }
        },
    );
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}

async fn handle_resolve_server_ui_route(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ResolveUiRouteRequest>,
) -> Response {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == id)
        .cloned();
    let Some(server) = server else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "code": "SERVER_NOT_FOUND",
                "error": format!("server '{id}' is not registered")
            })),
        )
            .into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let res = resolve_server_ui_route(
        &server,
        bearer.as_deref(),
        req.cookie_header.as_deref(),
        req.kind,
    )
    .await;
    Json(res).into_response()
}

async fn handle_quick_capture_submit(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<QuickCaptureSubmitRequest>,
) -> Response {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return Json(serde_json::json!({
            "ok": false,
            "errorCode": "NO_ACTIVE_SERVER",
        }))
        .into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    Json(submit_quick_capture(&server, bearer.as_deref(), req).await).into_response()
}

async fn handle_quick_ask_context(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<QuickAskContextRequest>,
) -> Response {
    Json(state.quick_ask.capture_context(req).await).into_response()
}

async fn handle_quick_ask_stream(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<QuickAskStreamRequest>,
) -> Response {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return Json(QuickAskStreamResponse::err("NO_ACTIVE_SERVER", None)).into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_emit = state.clone();
    let emit_fn: QuickAskEmitFn = Arc::new(move |kind, val| {
        st_emit.emit_event(kind, val);
    });
    Json(
        state
            .quick_ask
            .start_or_steer_stream(&server, bearer.as_deref(), req, emit_fn)
            .await,
    )
    .into_response()
}

async fn handle_quick_ask_snapshot(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<QuickAskSnapshotQuery>,
) -> Response {
    let sid = match query.server_id {
        Some(s) if !s.trim().is_empty() => s,
        _ => state
            .servers
            .read()
            .await
            .first()
            .map(|s| s.id.clone())
            .unwrap_or_default(),
    };
    Json(state.quick_ask.snapshot(&sid).await).into_response()
}

async fn handle_quick_ask_clarify(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<QuickAskClarifyRequest>,
) -> Response {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return Json(serde_json::json!({
            "ok": false,
            "errorCode": "NO_ACTIVE_SERVER",
        }))
        .into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_emit = state.clone();
    let emit_fn: QuickAskEmitFn = Arc::new(move |kind, val| {
        st_emit.emit_event(kind, val);
    });
    Json(
        state
            .quick_ask
            .submit_clarify(&server, bearer.as_deref(), req, emit_fn)
            .await,
    )
    .into_response()
}

async fn handle_quick_ask_clear(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<QuickAskClearRequest>,
) -> Response {
    state.quick_ask.clear_server(&req.server_id).await;
    Json(serde_json::json!({ "ok": true, "cleared": true })).into_response()
}

async fn handle_file_cache_stats(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<FileCacheStatsQuery>,
) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "file cache directory not configured" })),
        )
            .into_response();
    };
    let max_bytes = query.max_bytes;
    match tokio::task::spawn_blocking(move || get_file_cache_stats(&cache_dir, max_bytes)).await {
        Ok(stats) => Json(stats).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("file cache stats task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_file_cache_clear(State(state): State<Arc<IpcAppState>>) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "file cache directory not configured" })),
        )
            .into_response();
    };
    match tokio::task::spawn_blocking(move || clear_file_cache(&cache_dir)).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("file cache clear task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_file_cache_download(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<FileCacheDownloadRequest>,
) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return Json(crate::desktop_ops::FileCacheDownloadResponse::fail(
            "DOWNLOAD_FAILED",
            Some("cache_dir_unavailable"),
        ))
        .into_response();
    };
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return Json(crate::desktop_ops::FileCacheDownloadResponse::fail(
            "SERVER_NOT_FOUND",
            Some("server_not_registered"),
        ))
        .into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    Json(download_and_cache_file(&cache_dir, &server, bearer.as_deref(), req).await).into_response()
}

async fn handle_desktop_snapshot(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<ServerIdQuery>,
) -> Response {
    let started = std::time::Instant::now();
    let sid = query
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let compute = {
        let bindings = state.node_bindings.read().await;
        let nodes = state.server_compute_nodes.read().await;
        let active_client = if let Some(s) = sid {
            nodes.get(s).map(|n| n.client.clone())
        } else {
            nodes.values().next().map(|n| n.client.clone())
        };
        let bound = if let Some(s) = sid {
            bindings.contains_key(s)
        } else {
            !bindings.is_empty()
        };
        if let Some(client) = active_client {
            let snap = client.status_snapshot().await;
            let state_str = if snap.ws_state == "connected" {
                "running".to_string()
            } else {
                snap.ws_state.clone()
            };
            DesktopSnapshotCompute {
                enabled: true,
                bound,
                state: state_str,
                ws_state: snap.ws_state,
                active_slots: snap.active_slots,
                max_slots: snap.max_slots,
            }
        } else {
            DesktopSnapshotCompute {
                enabled: false,
                bound,
                state: "stopped".to_string(),
                ws_state: "disconnected".to_string(),
                active_slots: 0,
                max_slots: 4,
            }
        }
    };

    let local_models = match cached_local_intelligence_snapshot().await {
        Some(disc) => {
            let healthy_engines = disc
                .local_models
                .iter()
                .filter(|m| {
                    m.status.eq_ignore_ascii_case("healthy")
                        || m.status.eq_ignore_ascii_case("online")
                })
                .count();
            let models_count: usize = disc.local_models.iter().map(|m| m.models.len()).sum();
            DesktopSnapshotLocalModels {
                engines: disc.local_models.len(),
                healthy_engines,
                models_count,
                discovered_at: Some(disc.discovered_at),
            }
        }
        None => DesktopSnapshotLocalModels {
            engines: 0,
            healthy_engines: 0,
            models_count: 0,
            discovered_at: None,
        },
    };

    let folders = state.watch_manager.list().await;
    let filtered_folders: Vec<_> = match sid {
        Some(s) => folders.into_iter().filter(|f| f.server_id == s).collect(),
        None => folders,
    };
    let watch_folders = DesktopSnapshotWatchFolders {
        total: filtered_folders.len(),
        enabled: filtered_folders.iter().filter(|f| f.enabled).count(),
        synced_count: filtered_folders
            .iter()
            .fold(0u64, |acc, f| acc.saturating_add(f.synced_count)),
        conflict_count: filtered_folders
            .iter()
            .fold(0u64, |acc, f| acc.saturating_add(f.conflict_count)),
        last_synced_at: filtered_folders
            .iter()
            .filter_map(|f| f.last_synced_at.as_ref())
            .max()
            .cloned(),
    };

    let data_dir = state.data_dir.clone();
    let cache_dir = state.resolve_file_cache_dir();
    let (audio_capture, asset_cache) = tokio::task::spawn_blocking(move || {
        let audio = count_audio_spool_entries(data_dir.as_deref());
        let cache = match cache_dir.as_deref() {
            Some(dir) => get_desktop_asset_cache_stats(dir, None),
            None => crate::desktop_ops::DesktopSnapshotAssetCache {
                entry_count: 0,
                total_bytes: 0,
                max_bytes: crate::desktop_ops::DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES,
            },
        };
        (audio, cache)
    })
    .await
    .unwrap_or((
        crate::desktop_ops::DesktopSnapshotAudioCapture {
            spooled_count: 0,
            spooled_bytes: 0,
        },
        crate::desktop_ops::DesktopSnapshotAssetCache {
            entry_count: 0,
            total_bytes: 0,
            max_bytes: crate::desktop_ops::DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES,
        },
    ));

    Json(DesktopSnapshotResponse {
        ok: true,
        generated_at: Utc::now().to_rfc3339(),
        app_version: state.app_version.clone(),
        sidecar_version: env!("CARGO_PKG_VERSION").to_string(),
        latency_ms: started.elapsed().as_millis() as u64,
        compute,
        local_models,
        watch_folders,
        audio_capture,
        asset_cache,
        drop_ingest: desktop_drop_ingest_metrics_snapshot(),
    })
    .into_response()
}

async fn handle_desktop_asset_cache_get(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<DesktopAssetCacheQuery>,
) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "errorCode": "CACHE_UNAVAILABLE" })),
        )
            .into_response();
    };
    if query
        .asset_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        let max_bytes = query.max_bytes;
        return match tokio::task::spawn_blocking(move || {
            get_desktop_asset_cache_stats(&cache_dir, max_bytes)
        })
        .await
        {
            Ok(stats) => Json(stats).into_response(),
            Err(err) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "ok": false, "error": err.to_string() })),
            )
                .into_response(),
        };
    }

    let server = match query.server_id.as_deref().map(str::trim) {
        Some(sid) if !sid.is_empty() => state
            .servers
            .read()
            .await
            .iter()
            .find(|s| s.id == sid)
            .cloned(),
        _ => None,
    };
    let bearer = match server.as_ref() {
        Some(srv) => lookup_server_bearer_async(&state.credentials, &srv.id).await,
        None => None,
    };
    Json(
        get_or_revalidate_desktop_asset(&cache_dir, server.as_ref(), bearer.as_deref(), query)
            .await,
    )
    .into_response()
}

async fn handle_desktop_asset_cache_put(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<DesktopAssetCachePutRequest>,
) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "errorCode": "CACHE_UNAVAILABLE" })),
        )
            .into_response();
    };
    match tokio::task::spawn_blocking(move || put_desktop_asset_cache_entry(&cache_dir, req)).await
    {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_desktop_asset_cache_delete(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<DesktopAssetCacheQuery>,
) -> Response {
    let Some(cache_dir) = state.resolve_file_cache_dir() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "errorCode": "CACHE_UNAVAILABLE" })),
        )
            .into_response();
    };
    let sid = query.server_id;
    let ap = query.asset_path;
    match tokio::task::spawn_blocking(move || {
        delete_desktop_asset_cache(&cache_dir, sid.as_deref(), ap.as_deref())
    })
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_desktop_drop_ingest(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<DesktopDropIngestRequest>,
) -> Response {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "ok": false, "errorCode": "SERVER_NOT_FOUND" })),
        )
            .into_response();
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_ev = state.clone();
    let res = stream_drop_ingest_to_vfs(&server, bearer.as_deref(), req, move |ev| {
        if let Ok(payload) = serde_json::to_value(ev) {
            st_ev.emit_event("desktop_drop_ingest_progress", payload);
        }
    })
    .await;
    Json(res).into_response()
}

fn diagnostics_error_response(err: EdgeError) -> Response {
    let (status, code, msg) = match &err {
        EdgeError::Diagnostics { code, message } => {
            let st = match *code {
                "OFFLINE_MODE" => StatusCode::SERVICE_UNAVAILABLE,
                "CRASH_NOT_FOUND" => StatusCode::NOT_FOUND,
                "INVALID_CRASH_ID"
                | "INVALID_INPUT"
                | "INVALID_EXPORT_PATH"
                | "INVALID_INGEST_URL"
                | "INSECURE_INGEST_URL"
                | "INVALID_SCREENSHOT_BASE64" => StatusCode::BAD_REQUEST,
                "TOO_MANY_SCREENSHOTS" | "SCREENSHOT_TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
                "INGEST_UNREACHABLE" | "INGEST_HTTP_ERROR" => StatusCode::BAD_GATEWAY,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            (st, *code, message.clone())
        }
        other => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_ERROR",
            other.to_string(),
        ),
    };
    (
        status,
        Json(serde_json::json!({
            "ok": false,
            "code": code,
            "error": msg,
            "message": msg,
        })),
    )
        .into_response()
}

async fn handle_get_diagnostics_preferences(State(state): State<Arc<IpcAppState>>) -> Response {
    match state.resolve_diagnostics() {
        Ok(mgr) => Json(mgr.get_preferences().await).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_patch_diagnostics_preferences(
    State(state): State<Arc<IpcAppState>>,
    Json(patch): Json<DiagnosticsPreferencesPatch>,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.update_preferences(patch).await {
        Ok(prefs) => Json(prefs).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_reset_diagnostics_install_id(State(state): State<Arc<IpcAppState>>) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.reset_install_id().await {
        Ok(prefs) => Json(prefs).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_list_pending_crashes(State(state): State<Arc<IpcAppState>>) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.list_pending_crashes().await {
        Ok(crashes) => Json(serde_json::json!({ "crashes": crashes })).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_record_crash(
    State(state): State<Arc<IpcAppState>>,
    Json(input): Json<RecordCrashInput>,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.record_crash(input).await {
        Ok(Some(crash)) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "ok": true, "recorded": true, "crash": crash })),
        )
            .into_response(),
        Ok(None) => Json(serde_json::json!({ "ok": true, "recorded": false, "crash": null }))
            .into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_submit_pending_crash(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
    body: bytes::Bytes,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    let input: SubmitCrashInput = if body.is_empty() {
        SubmitCrashInput::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(e) => {
                return diagnostics_error_response(EdgeError::Diagnostics {
                    code: "INVALID_INPUT",
                    message: format!("invalid crash submit JSON: {e}"),
                });
            }
        }
    };
    match mgr.submit_crash(&id, input.user_note, input.contact).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_dismiss_pending_crash(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.dismiss_crash(&id).await {
        Ok(dismissed) => {
            Json(serde_json::json!({ "ok": true, "dismissed": dismissed })).into_response()
        }
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_submit_feedback(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<FeedbackRequest>,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    match mgr.submit_feedback(req).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

async fn handle_flush_telemetry(
    State(state): State<Arc<IpcAppState>>,
    body: bytes::Bytes,
) -> Response {
    let mgr = match state.resolve_diagnostics() {
        Ok(m) => m,
        Err(err) => return diagnostics_error_response(err),
    };
    let req: TelemetryFlushRequest = if body.is_empty() {
        TelemetryFlushRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(e) => {
                return diagnostics_error_response(EdgeError::Diagnostics {
                    code: "INVALID_INPUT",
                    message: format!("invalid telemetry flush JSON: {e}"),
                });
            }
        }
    };
    match mgr.maybe_send_telemetry(req.counts, req.force).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => diagnostics_error_response(err),
    }
}

/// Endpoint descriptor for the platform-native IPC listener.
#[derive(Debug, Clone)]
pub enum IpcEndpoint {
    #[cfg(unix)]
    UnixSocket(PathBuf),
    #[cfg(windows)]
    NamedPipe(String),
}

/// Resolves the default Unix domain socket path for `data_dir`, automatically falling back to
/// a short UID-scoped `/tmp/fdbase-ipc-<uid>/<hash16>.sock` path when `data_dir/ipc/fdbase-edge.sock`
/// would approach the 104-byte macOS/BSD `sun_path` ceiling.
#[cfg(unix)]
pub fn resolve_default_unix_socket_path(data_dir: &std::path::Path) -> PathBuf {
    let preferred = data_dir.join("ipc").join("fdbase-edge.sock");
    if preferred.as_os_str().len() < 96 {
        return preferred;
    }
    let uid = unsafe { libc::geteuid() };
    let hash = blake3::hash(data_dir.to_string_lossy().as_bytes())
        .to_hex()
        .to_string();
    PathBuf::from(format!("/tmp/fdbase-ipc-{uid}/{}.sock", &hash[..16]))
}

/// Process-wide mutex serializing temporary `umask(0o077)` during Unix socket creation so
/// concurrent UDS binds across `ipc` and `agent_shim` never race on process-global `umask`.
#[cfg(unix)]
static UDS_UMASK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(unix)]
struct UmaskGuard {
    prev: libc::mode_t,
}

#[cfg(unix)]
impl UmaskGuard {
    fn set_owner_only() -> Self {
        let prev = unsafe { libc::umask(0o077) };
        Self { prev }
    }
}

#[cfg(unix)]
impl Drop for UmaskGuard {
    fn drop(&mut self) {
        unsafe {
            libc::umask(self.prev);
        }
    }
}

/// Binds a Unix domain socket under the single process-wide `UDS_UMASK_LOCK`, tightening the
/// socket inode to `0600` and non-blocking mode before releasing the lock.
#[cfg(unix)]
pub(crate) fn bind_private_unix_listener(
    bind_path: &std::path::Path,
) -> EdgeResult<std::os::unix::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;
    let _lock = UDS_UMASK_LOCK
        .lock()
        .map_err(|_| EdgeError::Ipc("UDS umask mutex poisoned".to_string()))?;
    let _umask = UmaskGuard::set_owner_only();
    let listener = std::os::unix::net::UnixListener::bind(bind_path)?;
    if let Err(err) = std::fs::set_permissions(bind_path, std::fs::Permissions::from_mode(0o600))
        .and_then(|()| listener.set_nonblocking(true))
    {
        let _ = std::fs::remove_file(bind_path);
        return Err(EdgeError::Io(err));
    }
    Ok(listener)
}

/// Serves the `axum::Router` over a Unix Domain Socket (`0700` dir, `0600` socket, peer UID check)
/// until `shutdown` is cancelled.
#[cfg(unix)]
pub async fn serve_unix_ipc(
    socket_path: PathBuf,
    router: Router,
    shutdown: ShutdownController,
) -> EdgeResult<()> {
    serve_unix_ipc_with_ready(socket_path, router, shutdown, || {}).await
}

/// Same as `serve_unix_ipc`, invoking `on_ready` strictly AFTER the UDS listener has bound and
/// `0600` permissions are set (eliminating readiness-before-bind startup races).
#[cfg(unix)]
pub async fn serve_unix_ipc_with_ready<F>(
    socket_path: PathBuf,
    router: Router,
    shutdown: ShutdownController,
    on_ready: F,
) -> EdgeResult<()>
where
    F: FnOnce(),
{
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    use tokio::net::UnixListener;

    let expected_uid = unsafe { libc::geteuid() };
    if socket_path.as_os_str().len() >= 104 {
        return Err(EdgeError::Ipc(format!(
            "Unix domain socket path '{}' is {} bytes (>= 104-byte SUN_LEN limit); use resolve_default_unix_socket_path or a shorter directory",
            socket_path.display(),
            socket_path.as_os_str().len()
        )));
    }
    let bind_path = socket_path.clone();
    let listener =
        tokio::task::spawn_blocking(move || -> EdgeResult<std::os::unix::net::UnixListener> {
            if let Some(parent) = bind_path.parent() {
                // P2-1: Refuse binding a UDS socket directly inside a root-owned world-writable
                // sticky directory (/tmp or /private/tmp), where another local UID could pre-squat
                // the filename and prevent unlink/bind (local DoS). Callers MUST use a dedicated
                // 0700 UID-owned subdirectory (such as `/tmp/fdbase-ipc-<uid>/...` or `<data_dir>/ipc/`).
                let is_sticky_system_tmp = std::fs::metadata(parent)
                    .map(|m| {
                        m.is_dir()
                            && m.uid() == 0
                            && (m.permissions().mode() & 0o1000) != 0
                            && (parent == std::path::Path::new("/tmp")
                                || parent == std::path::Path::new("/private/tmp"))
                    })
                    .unwrap_or(false);
                if is_sticky_system_tmp {
                    return Err(EdgeError::Ipc(format!(
                        "refusing to bind IPC socket directly in shared sticky temp root '{}'; use a 0700 UID-owned subdirectory",
                        parent.display()
                    )));
                }
                ensure_private_dir(parent)?;
                let pmeta = std::fs::symlink_metadata(parent)?;
                if pmeta.file_type().is_symlink()
                    || !pmeta.is_dir()
                    || pmeta.uid() != expected_uid
                {
                    return Err(EdgeError::Ipc(format!(
                        "refusing to bind IPC socket in untrusted directory '{}'",
                        parent.display()
                    )));
                }
            }
            if let Ok(smeta) = std::fs::symlink_metadata(&bind_path) {
                if smeta.file_type().is_symlink() {
                    return Err(EdgeError::Ipc(format!(
                        "refusing to unlink symlink at IPC socket path '{}'",
                        bind_path.display()
                    )));
                }
                if smeta.file_type().is_socket() || smeta.is_file() {
                    std::fs::remove_file(&bind_path)?;
                }
            }

            // Bind under the shared process-wide umask(0o077) guard so socket inodes are created
            // atomically with zero group/other bits and tightened to strict 0600 before unlock.
            bind_private_unix_listener(&bind_path)
        })
        .await
        .map_err(|e| EdgeError::Ipc(format!("UDS bind task failed: {e}")))??;

    let listener = UnixListener::from_std(listener)?;
    info!(path = %socket_path.display(), uid = expected_uid, "UDS IPC server listening (atomic 0600)");
    on_ready();

    let token = shutdown.token();
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_IPC_CONNS));
    loop {
        tokio::select! {
            _ = token.cancelled() => break,
            accept_res = listener.accept() => {
                let (stream, _) = match accept_res {
                    Ok(pair) => pair,
                    Err(err) => {
                        warn!(%err, "UDS accept failed");
                        continue;
                    }
                };
                // Enforce SO_PEERCRED (Linux) / getpeereid (macOS) UID equality before serving HTTP.
                match stream.peer_cred() {
                    Ok(cred) if cred.uid() == expected_uid => {}
                    Ok(cred) => {
                        warn!(peer_uid = cred.uid(), expected_uid, "rejected UDS connection from foreign UID");
                        continue;
                    }
                    Err(err) => {
                        warn!(%err, "failed to verify UDS peer_cred; dropping connection");
                        continue;
                    }
                }

                let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() else {
                    warn!(max = MAX_CONCURRENT_IPC_CONNS, "IPC connection limit reached; dropping UDS connection");
                    continue;
                };

                let svc = TowerToHyperService::new(router.clone());
                let conn_shutdown = token.clone();
                let drain_timeout = shutdown.flush_grace().clamp(
                    Duration::from_millis(200),
                    Duration::from_millis(2_000),
                );
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let conn = http1::Builder::new()
                        .keep_alive(true)
                        .timer(TokioTimer::new())
                        .header_read_timeout(IPC_HEADER_READ_TIMEOUT)
                        .max_buf_size(IPC_HTTP1_MAX_BUF_BYTES)
                        .serve_connection(io, svc);
                    tokio::pin!(conn);
                    tokio::select! {
                        _ = conn.as_mut() => {}
                        _ = conn_shutdown.cancelled() => {
                            conn.as_mut().graceful_shutdown();
                            let _ = tokio::time::timeout(drain_timeout, conn).await;
                        }
                    }
                });
            }
        }
    }

    // Drain active IPC HTTP/SSE connections bounded by `shutdown.flush_grace()` before unlinking
    // the socket and returning, ensuring in-flight responses (including `/v1/shutdown` and SSE
    // `shutdown` frames) flush cleanly.
    let _ = tokio::time::timeout(
        shutdown.flush_grace(),
        conn_sem.acquire_many(MAX_CONCURRENT_IPC_CONNS as u32),
    )
    .await;

    let _ = tokio::fs::remove_file(&socket_path).await;
    Ok(())
}

/// Serves the `axum::Router` over a Windows Named Pipe with:
/// - `.first_pipe_instance(true)` on initial pipe creation
/// - `.pipe_mode(PipeMode::Byte)` called BEFORE `.reject_remote_clients(true)` (mitigating `RUSTSEC-2023-0001`)
/// - Custom current-user SID DACL (`SECURITY_ATTRIBUTES`) blocking all other local/remote users.
#[cfg(windows)]
pub async fn serve_windows_named_pipe_ipc(
    pipe_name: String,
    router: Router,
    shutdown: ShutdownController,
) -> EdgeResult<()> {
    serve_windows_named_pipe_ipc_with_ready(pipe_name, router, shutdown, || {}).await
}

#[cfg(windows)]
pub async fn serve_windows_named_pipe_ipc_with_ready<F>(
    pipe_name: String,
    router: Router,
    shutdown: ShutdownController,
    on_ready: F,
) -> EdgeResult<()>
where
    F: FnOnce(),
{
    use tokio::net::windows::named_pipe::{PipeMode, ServerOptions};

    let mut is_first = true;
    let mut ready_cb = Some(on_ready);
    let token = shutdown.token();
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_IPC_CONNS));
    info!(%pipe_name, "Windows Named Pipe IPC server listening");

    loop {
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(is_first);
        // CRITICAL: `pipe_mode` MUST be called BEFORE `reject_remote_clients(true)` (RUSTSEC-2023-0001).
        opts.pipe_mode(PipeMode::Byte);
        opts.reject_remote_clients(true);
        is_first = false;

        let server = create_pipe_with_owner_dacl(&opts, &pipe_name)?;
        if let Some(cb) = ready_cb.take() {
            cb();
        }

        tokio::select! {
            _ = token.cancelled() => break,
            res = server.connect() => {
                if let Err(err) = res {
                    warn!(%err, "Named Pipe connect failed");
                    continue;
                }
                let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() else {
                    warn!(max = MAX_CONCURRENT_IPC_CONNS, "IPC connection limit reached; dropping Named Pipe connection");
                    continue;
                };
                let svc = TowerToHyperService::new(router.clone());
                let conn_shutdown = token.clone();
                let drain_timeout = shutdown.flush_grace().clamp(
                    Duration::from_millis(200),
                    Duration::from_millis(2_000),
                );
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(server);
                    let conn = http1::Builder::new()
                        .keep_alive(true)
                        .timer(TokioTimer::new())
                        .header_read_timeout(IPC_HEADER_READ_TIMEOUT)
                        .max_buf_size(IPC_HTTP1_MAX_BUF_BYTES)
                        .serve_connection(io, svc);
                    tokio::pin!(conn);
                    tokio::select! {
                        _ = conn.as_mut() => {}
                        _ = conn_shutdown.cancelled() => {
                            conn.as_mut().graceful_shutdown();
                            let _ = tokio::time::timeout(drain_timeout, conn).await;
                        }
                    }
                });
            }
        }
    }
    let _ = tokio::time::timeout(
        shutdown.flush_grace(),
        conn_sem.acquire_many(MAX_CONCURRENT_IPC_CONNS as u32),
    )
    .await;
    Ok(())
}

#[cfg(windows)]
fn create_pipe_with_owner_dacl(
    opts: &tokio::net::windows::named_pipe::ServerOptions,
    pipe_name: &str,
) -> EdgeResult<tokio::net::windows::named_pipe::NamedPipeServer> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token_handle: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_handle) == 0 {
            return Err(EdgeError::Ipc("OpenProcessToken failed".into()));
        }

        let mut needed: u32 = 0;
        let _ = GetTokenInformation(
            token_handle,
            TokenUser,
            std::ptr::null_mut(),
            0,
            &mut needed,
        );
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token_handle,
            TokenUser,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        );
        CloseHandle(token_handle);
        if ok == 0 {
            return Err(EdgeError::Ipc(
                "GetTokenInformation(TokenUser) failed".into(),
            ));
        }

        let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid_wide: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wide) == 0 || sid_wide.is_null() {
            return Err(EdgeError::Ipc("ConvertSidToStringSidW failed".into()));
        }

        let mut len = 0usize;
        while *sid_wide.add(len) != 0 {
            len += 1;
        }
        let sid_str = String::from_utf16_lossy(std::slice::from_raw_parts(sid_wide, len));
        LocalFree(sid_wide.cast());

        // Protected DACL granting GENERIC_ALL exclusively to the current user's SID.
        let sddl = format!("D:P(A;;GA;;;{sid_str})\0");
        let sddl_wide: Vec<u16> = sddl.encode_utf16().collect();
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        ) == 0
        {
            return Err(EdgeError::Ipc(
                "ConvertStringSecurityDescriptorToSecurityDescriptorW failed".into(),
            ));
        }

        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let created = opts.create_with_security_attributes_raw(
            pipe_name,
            (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
        );
        LocalFree(sd);
        created.map_err(EdgeError::Io)
    }
}

/// Platform-dispatched IPC entrypoint.
pub async fn serve_ipc(
    endpoint: IpcEndpoint,
    router: Router,
    shutdown: ShutdownController,
) -> EdgeResult<()> {
    serve_ipc_with_ready(endpoint, router, shutdown, || {}).await
}

/// Platform-dispatched IPC entrypoint invoking `on_ready` strictly after the listener is bound.
pub async fn serve_ipc_with_ready<F>(
    endpoint: IpcEndpoint,
    router: Router,
    shutdown: ShutdownController,
    on_ready: F,
) -> EdgeResult<()>
where
    F: FnOnce(),
{
    match endpoint {
        #[cfg(unix)]
        IpcEndpoint::UnixSocket(path) => {
            serve_unix_ipc_with_ready(path, router, shutdown, on_ready).await
        }
        #[cfg(windows)]
        IpcEndpoint::NamedPipe(name) => {
            serve_windows_named_pipe_ipc_with_ready(name, router, shutdown, on_ready).await
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustFolderGrantRequest {
    path: String,
    trust_level: FolderTrustLevel,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    granted_by: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustFolderRevokeRequest {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustFolderCheckRequest {
    path: String,
    #[serde(default)]
    required_level: Option<FolderTrustLevel>,
}

fn default_true_ipc() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeCreateRequest {
    repo_root: String,
    thread_id: String,
    #[serde(default)]
    base_ref: Option<String>,
    #[serde(default, alias = "carry_changes")]
    carry_changes: bool,
    #[serde(default = "default_true_ipc", alias = "apply_worktree_include")]
    apply_worktree_include: bool,
}

#[derive(Debug, Deserialize)]
struct WorktreeListQuery {
    #[serde(alias = "repoRoot")]
    repo_root: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeDiffRequest {
    repo_root: String,
    thread_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeCleanupRequest {
    repo_root: String,
    thread_id: String,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    delete_branch: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeOrphanCleanupRequest {
    repo_root: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarnessDiagnosticsQuery {
    #[serde(default, alias = "force_refresh")]
    force_refresh: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionRulesQuery {
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddPermissionRuleRequest {
    #[serde(alias = "workspace_path")]
    workspace_path: String,
    kind: PermissionRuleKind,
    pattern: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundShellTailQuery {
    #[serde(default, alias = "max_bytes")]
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtySpawnRequest {
    cwd: String,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cols: Option<u16>,
    #[serde(default)]
    rows: Option<u16>,
    #[serde(default)]
    env: HashMap<String, String>,
    #[serde(default)]
    worktree_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyInputRequest {
    #[serde(default)]
    data_b64: Option<String>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyResizeRequest {
    cols: u16,
    rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShimSpawnRequest {
    #[serde(default, alias = "session_id")]
    session_id: Option<String>,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: String,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default, alias = "socket_path")]
    socket_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShimResolveHitlRequest {
    request_id: String,
    decision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShimSignalRequest {
    signal: ShimSignalKind,
}

fn phase1_edge_error_response(err: EdgeError) -> Response {
    let status = match &err {
        EdgeError::InvalidConfig(_) => StatusCode::BAD_REQUEST,
        EdgeError::Auth(_) => StatusCode::UNAUTHORIZED,
        EdgeError::Sandbox { code, .. } => {
            if matches!(
                *code,
                "INVALID_PATH"
                    | "INVALID_THREAD_ID"
                    | "INVALID_BASE_REF"
                    | "INVALID_ENV"
                    | "INVALID_PTY_SIZE"
            ) {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::FORBIDDEN
            }
        }
        EdgeError::Harness { code, .. } => match *code {
            "FOLDER_UNTRUSTED" | "FOLDER_TRUST_DENIED" => StatusCode::FORBIDDEN,
            "PTY_NOT_FOUND" | "SESSION_NOT_FOUND" | "WORKTREE_NOT_FOUND" => StatusCode::NOT_FOUND,
            "INVALID_TRUST_PATH"
            | "PTY_INVALID_CWD"
            | "PTY_INPUT_TOO_LARGE"
            | "INVALID_PTY_SIZE"
            | "INVALID_INPUT"
            | "UNSUPPORTED_ENGINE" => StatusCode::BAD_REQUEST,
            "PTY_DUPLICATE_SESSION" | "PTY_CLOSED" => StatusCode::CONFLICT,
            "PTY_LIMIT_REACHED" => StatusCode::TOO_MANY_REQUESTS,
            "PTY_UNSUPPORTED" => StatusCode::NOT_IMPLEMENTED,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        },
        EdgeError::TaskExecutor { code, .. } => match *code {
            "WORKTREE_NOT_FOUND" | "NOT_FOUND" => StatusCode::NOT_FOUND,
            "INVALID_THREAD_ID" | "INVALID_BASE_REF" | "INVALID_REPO" => StatusCode::BAD_REQUEST,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        },
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(serde_json::json!({ "error": err.to_string() })),
    )
        .into_response()
}

async fn handle_harness_registry(State(state): State<Arc<IpcAppState>>) -> Response {
    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || {
        discover_unified_harness_agents_for_data_dir(data_dir.as_deref())
    })
    .await
    {
        Ok((agents, acp_agents)) => {
            let installed_count = agents.iter().filter(|a| a.available).count();
            let total_count = agents.len();
            let own_memory_descriptors: Vec<_> = agents
                .iter()
                .map(|a| describe_harness_own_memory(&a.id))
                .collect();
            Json(serde_json::json!({
                "updatedAt": Utc::now().to_rfc3339(),
                "source": "edge-registry",
                "l1Engines": ["zeroclaw", "claude", "codex", "pi"],
                "acpAgents": acp_agents,
                "agents": agents,
                "ownMemoryDescriptors": own_memory_descriptors,
                "installedCount": installed_count,
                "totalCount": total_count,
            }))
            .into_response()
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("failed to discover harness registry: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_harness_diagnostics(Query(query): Query<HarnessDiagnosticsQuery>) -> Response {
    let diagnostics = discover_cli_diagnostics(query.force_refresh).await;
    let own_memory_descriptors: Vec<_> = diagnostics
        .iter()
        .map(|d| describe_harness_own_memory(&d.id))
        .collect();
    Json(serde_json::json!({
        "updatedAt": Utc::now().to_rfc3339(),
        "diagnostics": diagnostics,
        "ownMemoryDescriptors": own_memory_descriptors,
    }))
    .into_response()
}

async fn handle_get_network_proxy(State(state): State<Arc<IpcAppState>>) -> Response {
    let cfg = {
        let active = get_active_network_proxy_config();
        if active.enabled || active.updated_at.is_some() {
            active
        } else if let Some(ref dir) = state.data_dir {
            let loaded = load_network_proxy_config(dir);
            if loaded.enabled {
                let _ = set_active_network_proxy_config(loaded.clone());
            }
            loaded
        } else {
            active
        }
    };
    Json(serde_json::json!({
        "config": cfg,
        "configEpoch": current_runtime_config_epoch(),
        "effectScope": ConfigEffectScope::ReconnectRequired,
    }))
    .into_response()
}

async fn handle_set_network_proxy(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<TrustedNetworkProxyConfig>,
) -> Response {
    let saved = match state.data_dir.clone() {
        Some(dir) => {
            match tokio::task::spawn_blocking(move || save_network_proxy_config(&dir, req)).await {
                Ok(res) => res,
                Err(err) => {
                    return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": format!("network proxy save task failed: {err}") })),
                )
                    .into_response();
                }
            }
        }
        None => set_active_network_proxy_config(req),
    };
    match saved {
        Ok(cfg) => {
            let epoch = bump_runtime_config_epoch();
            state.emit_event(
                "runtime_config_changed",
                serde_json::json!({
                    "configEpoch": epoch,
                    "effectScope": ConfigEffectScope::ReconnectRequired,
                    "reason": "network_proxy_updated",
                    "changedKeys": ["networkProxy", "customCaPath"],
                }),
            );
            Json(serde_json::json!({
                "config": cfg,
                "configEpoch": epoch,
                "effectScope": ConfigEffectScope::ReconnectRequired,
            }))
            .into_response()
        }
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_discovery_import_probe(body: bytes::Bytes) -> Response {
    let req: LocalImportDryRunRequest = if body.is_empty() {
        LocalImportDryRunRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": format!("invalid import probe JSON: {e}") })),
                )
                    .into_response();
            }
        }
    };
    let result = probe_local_import_candidates(&req).await;
    Json(result).into_response()
}

async fn handle_background_shells_list() -> Response {
    Json(serde_json::json!({ "tasks": list_background_shells() })).into_response()
}

async fn handle_background_shell_tail(
    AxumPath(task_id): AxumPath<String>,
    Query(query): Query<BackgroundShellTailQuery>,
) -> Response {
    match tokio::task::spawn_blocking(move || read_background_shell_tail(&task_id, query.max_bytes))
        .await
    {
        Ok(Ok(tail)) => Json(tail).into_response(),
        Ok(Err(err)) => {
            let status = if matches!(
                &err,
                EdgeError::Harness {
                    code: "TASK_NOT_FOUND",
                    ..
                }
            ) {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (
                status,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response()
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("tail read task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_background_shell_cancel(AxumPath(task_id): AxumPath<String>) -> Response {
    match cancel_background_shell(&task_id).await {
        Ok(cancelled) => {
            Json(serde_json::json!({ "ok": true, "cancelled": cancelled })).into_response()
        }
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_list_permission_rules(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<PermissionRulesQuery>,
) -> Response {
    let filter_path = query
        .workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let rules = state
        .folder_trust
        .list_permission_rules(filter_path.as_deref());
    Json(serde_json::json!({ "rules": rules })).into_response()
}

async fn handle_add_permission_rule(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<AddPermissionRuleRequest>,
) -> Response {
    match state.folder_trust.add_permission_rule(
        std::path::Path::new(&req.workspace_path),
        req.kind,
        &req.pattern,
        req.note,
    ) {
        Ok(rule) => (StatusCode::CREATED, Json(rule)).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_remove_permission_rule(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.folder_trust.remove_permission_rule(&id) {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_upsert_harness_agent(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<UpsertCustomHarnessRequest>,
) -> Response {
    let reg_path = acp_registry_path_for(state.data_dir.as_deref());
    match tokio::task::spawn_blocking(move || {
        let entry = upsert_custom_acp_agent_in_path(&reg_path, req)?;
        Ok::<_, EdgeError>(probe_custom_harness_agent(entry))
    })
    .await
    {
        Ok(Ok(agent)) => (StatusCode::CREATED, Json(agent)).into_response(),
        Ok(Err(err)) => harness_registry_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("failed saving custom agent: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_delete_harness_agent(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    let reg_path = acp_registry_path_for(state.data_dir.as_deref());
    match tokio::task::spawn_blocking(move || remove_custom_acp_agent_in_path(&reg_path, &id)).await
    {
        Ok(Ok(deleted)) => Json(serde_json::json!({ "deleted": deleted })).into_response(),
        Ok(Err(err)) => harness_registry_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("failed removing custom agent: {err}") })),
        )
            .into_response(),
    }
}

fn harness_registry_error_response(err: EdgeError) -> Response {
    let status = match &err {
        EdgeError::Harness { code, .. }
            if matches!(
                *code,
                "INVALID_REGISTRY" | "INJECTION_BLOCKED" | "BUILTIN_IMMUTABLE"
            ) =>
        {
            StatusCode::BAD_REQUEST
        }
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(serde_json::json!({ "error": err.to_string() })),
    )
        .into_response()
}

async fn handle_list_trusted_folders(State(state): State<Arc<IpcAppState>>) -> Response {
    let folders = state.folder_trust.list();
    Json(serde_json::json!({ "folders": folders })).into_response()
}

async fn handle_grant_trusted_folder(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<TrustFolderGrantRequest>,
) -> Response {
    match state.folder_trust.grant(
        std::path::Path::new(&req.path),
        req.trust_level,
        req.label,
        req.granted_by.unwrap_or_else(|| "ipc".to_string()),
    ) {
        Ok(entry) => (StatusCode::CREATED, Json(entry)).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_revoke_trusted_folder(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<TrustFolderRevokeRequest>,
) -> Response {
    match state.folder_trust.revoke(std::path::Path::new(&req.path)) {
        Ok(revoked) => Json(serde_json::json!({ "revoked": revoked })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_check_trusted_folder(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<TrustFolderCheckRequest>,
) -> Response {
    let required = req.required_level.unwrap_or(FolderTrustLevel::Standard);
    match state
        .folder_trust
        .check_access(std::path::Path::new(&req.path), required)
    {
        Ok(entry) => Json(serde_json::json!({
            "trusted": true,
            "entry": entry,
        }))
        .into_response(),
        Err(err) => Json(serde_json::json!({
            "trusted": false,
            "error": err.to_string(),
        }))
        .into_response(),
    }
}

async fn handle_worktree_create(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<WorktreeCreateRequest>,
) -> Response {
    if let Err(err) = state.folder_trust.check_access(
        std::path::Path::new(&req.repo_root),
        FolderTrustLevel::Standard,
    ) {
        return phase1_edge_error_response(err);
    }
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let opts = WorktreeCreateOptions {
        base_ref: req.base_ref,
        carry_changes: req.carry_changes,
        apply_worktree_include: req.apply_worktree_include,
    };
    match WorktreeManager::create_thread_with_options(
        std::path::Path::new(&req.repo_root),
        &req.thread_id,
        opts,
        &allowed_roots,
    )
    .await
    {
        Ok(outcome) => (StatusCode::CREATED, Json(outcome)).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_worktree_list(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<WorktreeListQuery>,
) -> Response {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    match WorktreeManager::list_threads(std::path::Path::new(&query.repo_root), &allowed_roots)
        .await
    {
        Ok(worktrees) => Json(serde_json::json!({ "worktrees": worktrees })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_worktree_audit(
    State(state): State<Arc<IpcAppState>>,
    Query(query): Query<WorktreeListQuery>,
) -> Response {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    match WorktreeManager::audit_worktrees(std::path::Path::new(&query.repo_root), &allowed_roots)
        .await
    {
        Ok(report) => Json(report).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_worktree_diff(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<WorktreeDiffRequest>,
) -> Response {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    match WorktreeManager::diff_thread(
        std::path::Path::new(&req.repo_root),
        &req.thread_id,
        &allowed_roots,
    )
    .await
    {
        Ok(diff) => Json(diff).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_worktree_cleanup(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<WorktreeCleanupRequest>,
) -> Response {
    let allowed_roots = state.task_executor.get_allowed_roots().await;

    // WorktreeRemovalGate: block removal while any active local run or PTY holds the worktree (`ZC-24`).
    let target_wt = PathBuf::from(&req.repo_root)
        .join(WORKTREES_DIR_NAME)
        .join(&req.thread_id);
    let active_runs: Vec<(String, PathBuf)> = state
        .active_runs
        .lock()
        .await
        .keys()
        .filter_map(|rid| lookup_active_run_cwd(rid).map(|cwd| (rid.clone(), cwd)))
        .collect();
    let active_ptys: Vec<(String, PathBuf, Option<String>, bool)> = state
        .pty_manager
        .list_sessions()
        .into_iter()
        .map(|p| (p.session_id, p.cwd, p.worktree_id, p.alive))
        .collect();
    if let Err(occ) =
        WorktreeRemovalGate::check(&target_wt, &req.thread_id, &active_runs, &active_ptys)
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "code": "WORKTREE_IN_USE",
                "error": format!(
                    "cannot remove worktree '{}': occupied by {} active run(s) and {} active PTY session(s)",
                    req.thread_id,
                    occ.active_run_ids.len(),
                    occ.active_pty_ids.len()
                ),
                "activeRunIds": occ.active_run_ids,
                "activePtyIds": occ.active_pty_ids,
                "worktreePath": occ.worktree_path,
            })),
        )
            .into_response();
    }

    match WorktreeManager::cleanup_thread(
        std::path::Path::new(&req.repo_root),
        &req.thread_id,
        req.force,
        req.delete_branch,
        &allowed_roots,
    )
    .await
    {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_worktree_cleanup_orphans(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<WorktreeOrphanCleanupRequest>,
) -> Response {
    if let Err(err) = state.folder_trust.check_access(
        std::path::Path::new(&req.repo_root),
        FolderTrustLevel::Standard,
    ) {
        return phase1_edge_error_response(err);
    }
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let mut occupied_paths: Vec<PathBuf> = state
        .active_runs
        .lock()
        .await
        .keys()
        .filter_map(|rid| lookup_active_run_cwd(rid))
        .collect();
    for pty in state.pty_manager.list_sessions() {
        if pty.alive {
            occupied_paths.push(pty.cwd);
        }
    }
    match WorktreeManager::cleanup_orphans(
        std::path::Path::new(&req.repo_root),
        &allowed_roots,
        &occupied_paths,
    )
    .await
    {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_pty_spawn(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<PtySpawnRequest>,
) -> Response {
    let config = PtySpawnConfig {
        session_id: req.session_id,
        cwd: PathBuf::from(req.cwd),
        command: req.command,
        args: req.args,
        cols: req.cols.unwrap_or(120),
        rows: req.rows.unwrap_or(36),
        env: req.env,
        worktree_id: req.worktree_id,
    };
    let pty_manager = state.pty_manager.clone();
    let folder_trust = state.folder_trust.clone();
    match tokio::task::spawn_blocking(move || pty_manager.spawn(config, &folder_trust)).await {
        Ok(Ok(info)) => (StatusCode::CREATED, Json(info)).into_response(),
        Ok(Err(err)) => phase1_edge_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("failed to spawn PTY task: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_pty_list_sessions(State(state): State<Arc<IpcAppState>>) -> Response {
    let sessions = state.pty_manager.list_sessions();
    Json(serde_json::json!({ "sessions": sessions })).into_response()
}

async fn handle_pty_input(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
    Json(req): Json<PtyInputRequest>,
) -> Response {
    let bytes = if let Some(b64) = req.data_b64 {
        match base64::engine::general_purpose::STANDARD.decode(&b64) {
            Ok(decoded) => decoded,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": format!("invalid base64 payload: {err}") })),
                )
                    .into_response();
            }
        }
    } else if let Some(text) = req.text {
        text.into_bytes()
    } else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "either 'dataB64' or 'text' must be provided" })),
        )
            .into_response();
    };

    match state.pty_manager.write_input(&session_id, &bytes) {
        Ok(()) => Json(serde_json::json!({
            "ok": true,
            "bytesWritten": bytes.len(),
        }))
        .into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_pty_resize(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
    Json(req): Json<PtyResizeRequest>,
) -> Response {
    match state.pty_manager.resize(&session_id, req.cols, req.rows) {
        Ok(()) => Json(serde_json::json!({
            "ok": true,
            "cols": req.cols,
            "rows": req.rows,
        }))
        .into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_pty_close(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
) -> Response {
    match state.pty_manager.close(&session_id) {
        Ok(closed) => Json(serde_json::json!({ "closed": closed })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

fn resolve_shim_socket_path(
    state: &IpcAppState,
    session_id: &str,
    explicit: Option<&str>,
) -> PathBuf {
    if let Some(path) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let pb = PathBuf::from(path);
        #[cfg(unix)]
        if let Some(parent) = pb.parent() {
            let _ = ensure_private_dir(parent);
        }
        return pb;
    }
    let base_dir = state
        .data_dir
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("fdbase-edge"));
    let candidate = base_dir.join("shims").join(format!("{session_id}.sock"));
    #[cfg(unix)]
    {
        if candidate.as_os_str().len() >= 96 {
            use std::fmt::Write as _;
            use std::os::unix::fs::MetadataExt;
            let scope_id = std::fs::metadata(&base_dir)
                .map(|m| m.uid())
                .unwrap_or_else(|_| std::process::id());
            let mut hasher = Sha256::new();
            hasher.update(base_dir.to_string_lossy().as_bytes());
            hasher.update(b":");
            hasher.update(session_id.as_bytes());
            let digest = hasher.finalize();
            let mut short_hash = String::with_capacity(16);
            for b in &digest[..8] {
                let _ = write!(&mut short_hash, "{b:02x}");
            }
            let short_dir = PathBuf::from(format!("/tmp/fdbase-shims-{scope_id}"));
            let _ = ensure_private_dir(&short_dir);
            return short_dir.join(format!("{short_hash}.sock"));
        }
        if let Some(parent) = candidate.parent() {
            let _ = ensure_private_dir(parent);
        }
    }
    candidate
}

async fn handle_shim_spawn(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<ShimSpawnRequest>,
) -> Response {
    let command = req.command.trim();
    let cwd = req.cwd.trim();
    if command.is_empty() || cwd.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "shim spawn requires non-empty command and cwd"
            })),
        )
            .into_response();
    }
    if let Err(err) = state
        .folder_trust
        .check_access(std::path::Path::new(cwd), FolderTrustLevel::Standard)
    {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": err.to_string(),
                "code": "FOLDER_UNTRUSTED",
            })),
        )
            .into_response();
    }
    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let socket_path = resolve_shim_socket_path(&state, &session_id, req.socket_path.as_deref());
    let mut cfg = ShimSpawnConfig::new(command.to_string(), req.args, socket_path);
    cfg.session_id = session_id;
    cfg.cwd = Some(PathBuf::from(cwd));
    cfg.env = req.env;
    match AgentShimHost::spawn(cfg).await {
        Ok(host) => {
            let host = Arc::new(host);
            let info = host.info();
            if let Err(err) = state.shim_registry.register(host.clone()) {
                let _ = host.send_signal(ShimSignalKind::Kill);
                return phase1_edge_error_response(err);
            }
            if let Ok(payload) = serde_json::to_value(&info) {
                state.emit_event("shim_session_started", payload);
            }
            (StatusCode::CREATED, Json(info)).into_response()
        }
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_shim_list_sessions(State(state): State<Arc<IpcAppState>>) -> Response {
    let sessions = state.shim_registry.list_sessions();
    Json(serde_json::json!({ "sessions": sessions })).into_response()
}

async fn handle_shim_resolve_hitl(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
    Json(req): Json<ShimResolveHitlRequest>,
) -> Response {
    let Some(host) = state.shim_registry.get_session(&session_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("shim session '{session_id}' not found") })),
        )
            .into_response();
    };
    match host.resolve_hitl(&req.request_id, &req.decision) {
        Ok(resolved) => Json(serde_json::json!({ "resolved": resolved })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_shim_signal(
    State(state): State<Arc<IpcAppState>>,
    axum::extract::Path(session_id): axum::extract::Path<String>,
    Json(req): Json<ShimSignalRequest>,
) -> Response {
    let Some(host) = state.shim_registry.get_session(&session_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("shim session '{session_id}' not found") })),
        )
            .into_response();
    };
    match host.send_signal(req.signal) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SetFallbackProfilesRequest {
    Wrapped { profiles: Vec<FallbackProfile> },
    List(Vec<FallbackProfile>),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClearFallbackHealthRequest {
    #[serde(alias = "profile_id")]
    profile_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordUsageRequest {
    #[serde(default, alias = "ts_ms")]
    ts_ms: Option<i64>,
    provider: String,
    #[serde(default, alias = "profile_id")]
    profile_id: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default, alias = "billing_mode")]
    billing_mode: Option<String>,
    #[serde(default, alias = "input_tokens")]
    input_tokens: u64,
    #[serde(default, alias = "output_tokens")]
    output_tokens: u64,
    #[serde(default, alias = "cache_read_tokens")]
    cache_read_tokens: u64,
    #[serde(default, alias = "cache_write_tokens")]
    cache_write_tokens: u64,
    #[serde(default, alias = "cost_usd")]
    cost_usd: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshProbeRequest {
    #[serde(default, alias = "timeout_ms")]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceDictationDispatchRequest {
    transcript: String,
    cwd: String,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default, alias = "thread_id")]
    thread_id: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

const MAX_VOICE_TRANSCRIPT_BYTES: usize = 32 * 1024;

fn contains_secret_like_token(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "sk-ant-",
        "sk-",
        "ghp_",
        "github_pat_",
        "xoxb-",
        "bearer ",
        "api_key=",
        "apikey=",
        "token=",
        "password=",
        "secret=",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

fn validate_fallback_profiles(profiles: &[FallbackProfile]) -> Result<(), String> {
    let mut seen_ids = std::collections::HashSet::with_capacity(profiles.len());
    for (idx, profile) in profiles.iter().enumerate() {
        let id = profile.id.trim();
        if id.is_empty() || id.len() > 64 || id.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile[{idx}] has invalid or empty id"));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("duplicate fallback profile id '{id}'"));
        }
        let engine = profile.engine.trim();
        if engine.is_empty() || engine.len() > 64 || engine.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile '{id}' has invalid or empty engine"));
        }
        let label = profile.label.trim();
        if label.is_empty() || label.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile '{id}' has invalid or empty label"));
        }
        if let Ok(serialized) = serde_json::to_string(profile)
            && contains_secret_like_token(&serialized)
        {
            return Err(format!(
                "profile '{id}' must not contain raw secrets or credentials"
            ));
        }
    }
    Ok(())
}

async fn handle_fallback_status(State(state): State<Arc<IpcAppState>>) -> Response {
    let guard = state.fallback_router.read().await;
    let now = Utc::now();
    let profiles = guard.status_snapshot(now);
    let primary_profile_id = guard.select_primary(now).map(|p| p.id.clone());
    Json(serde_json::json!({
        "profiles": profiles,
        "primaryProfileId": primary_profile_id,
    }))
    .into_response()
}

async fn handle_fallback_set_profiles(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<SetFallbackProfilesRequest>,
) -> Response {
    let profiles = match req {
        SetFallbackProfilesRequest::Wrapped { profiles } => profiles,
        SetFallbackProfilesRequest::List(profiles) => profiles,
    };
    if let Err(msg) = validate_fallback_profiles(&profiles) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response();
    }
    let now = Utc::now();
    let (snapshot, primary_profile_id) = {
        let mut guard = state.fallback_router.write().await;
        let store = guard.store().clone();
        let policy = guard.policy().clone();
        *guard = FallbackRouter::new(profiles, store, policy);
        (
            guard.status_snapshot(now),
            guard.select_primary(now).map(|p| p.id.clone()),
        )
    };
    Json(serde_json::json!({
        "profiles": snapshot,
        "primaryProfileId": primary_profile_id,
    }))
    .into_response()
}

async fn handle_fallback_clear_health(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<ClearFallbackHealthRequest>,
) -> Response {
    let profile_id = req.profile_id.trim().to_string();
    if profile_id.is_empty() || profile_id.len() > 64 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "profileId must be a non-empty string" })),
        )
            .into_response();
    }
    let res = {
        let guard = state.fallback_router.read().await;
        guard.clear_profile_health(&profile_id)
    };
    match res {
        Ok(cleared) => Json(serde_json::json!({ "cleared": cleared })).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_usage_limits(State(state): State<Arc<IpcAppState>>) -> Response {
    let collector = state.usage_collector.clone();
    match tokio::task::spawn_blocking(move || {
        let home = home_dir_fallback();
        collector.collect_all(home.as_deref(), Utc::now())
    })
    .await
    {
        Ok(providers) => Json(serde_json::json!({ "providers": providers })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("usage collection failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_usage_record(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<RecordUsageRequest>,
) -> Response {
    let provider = req.provider.trim().to_string();
    if provider.is_empty() || provider.len() > 64 || provider.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "provider must be a non-empty valid identifier" })),
        )
            .into_response();
    }
    if let Some(cost) = req.cost_usd
        && (!cost.is_finite() || cost < 0.0)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "costUsd must be a finite non-negative number" })),
        )
            .into_response();
    }
    let record = UsageLedgerRecord {
        ts_ms: req.ts_ms.unwrap_or_else(|| Utc::now().timestamp_millis()),
        provider,
        profile_id: req.profile_id,
        model: req.model,
        billing_mode: req.billing_mode,
        input_tokens: req.input_tokens,
        output_tokens: req.output_tokens,
        cache_read_tokens: req.cache_read_tokens,
        cache_write_tokens: req.cache_write_tokens,
        cost_usd: req.cost_usd,
    };
    let ledger = state.usage_ledger.clone();
    match tokio::task::spawn_blocking(move || ledger.record(&record)).await {
        Ok(Ok(())) => Json(serde_json::json!({ "recorded": true })).into_response(),
        Ok(Err(err)) => phase1_edge_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("usage record task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_ssh_list_nodes(State(state): State<Arc<IpcAppState>>) -> Response {
    let nodes = state.ssh_nodes.list();
    Json(serde_json::json!({ "nodes": nodes })).into_response()
}

async fn handle_ssh_upsert_node(
    State(state): State<Arc<IpcAppState>>,
    Json(target): Json<SshNodeTarget>,
) -> Response {
    if let Err(err) = validate_ssh_target(&target) {
        return phase1_edge_error_response(err);
    }
    let registry = state.ssh_nodes.clone();
    match tokio::task::spawn_blocking(move || registry.upsert(target)).await {
        Ok(Ok(saved)) => Json(saved).into_response(),
        Ok(Err(err)) => phase1_edge_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("ssh node upsert task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_ssh_delete_node(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let registry = state.ssh_nodes.clone();
    match tokio::task::spawn_blocking(move || registry.remove(&id)).await {
        Ok(Ok(removed)) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Ok(Err(err)) => phase1_edge_error_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("ssh node remove task failed: {err}") })),
        )
            .into_response(),
    }
}

async fn handle_ssh_probe_node(
    State(state): State<Arc<IpcAppState>>,
    AxumPath(id): AxumPath<String>,
    body: bytes::Bytes,
) -> Response {
    let Some(target) = state.ssh_nodes.get(&id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("ssh node '{id}' not found") })),
        )
            .into_response();
    };
    let probe_req: SshProbeRequest = if body.is_empty() {
        SshProbeRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": format!("invalid probe request: {err}") })),
                )
                    .into_response();
            }
        }
    };
    let timeout = Duration::from_millis(probe_req.timeout_ms.unwrap_or(10_000).clamp(500, 30_000));
    let manager = SshNodeManager::new();
    match manager.probe_node(&target, None, timeout).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => phase1_edge_error_response(err),
    }
}

async fn handle_voice_dictation_status() -> Response {
    let (available, engine_id, models) = match cached_local_intelligence_snapshot()
        .await
        .and_then(|snap| snap.local_asr)
    {
        Some(asr) => (asr.available, asr.engine, asr.models),
        None => {
            let found = tokio::task::spawn_blocking(|| {
                resolve_binary_in_path(LOCAL_ASR_CLI_BINARY).is_some()
            })
            .await
            .unwrap_or(false);
            (found, LOCAL_ASR_ENGINE_ID.to_string(), Vec::new())
        }
    };
    Json(serde_json::json!({
        "available": available,
        "engineId": engine_id,
        "models": models,
        "readyForDispatch": true,
    }))
    .into_response()
}

async fn handle_voice_dictation_dispatch(
    State(state): State<Arc<IpcAppState>>,
    Json(req): Json<VoiceDictationDispatchRequest>,
) -> Response {
    if req.transcript.len() > MAX_VOICE_TRANSCRIPT_BYTES {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("transcript exceeds maximum size of {MAX_VOICE_TRANSCRIPT_BYTES} bytes")
            })),
        )
            .into_response();
    }
    let prompt: String = req
        .transcript
        .trim()
        .chars()
        .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
        .collect();
    if prompt.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "transcript must not be empty" })),
        )
            .into_response();
    }
    let cwd = req.cwd.trim().to_string();
    if cwd.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "cwd must not be empty" })),
        )
            .into_response();
    }
    if let Err(err) = state
        .folder_trust
        .check_access(std::path::Path::new(&cwd), FolderTrustLevel::Standard)
    {
        return phase1_edge_error_response(err);
    }
    let engine = match req
        .engine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(explicit) => {
            if explicit.len() > 64
                || !explicit
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": "engine must be a valid identifier" })),
                )
                    .into_response();
            }
            explicit.to_string()
        }
        None => {
            let guard = state.fallback_router.read().await;
            guard
                .select_primary(Utc::now())
                .map(|p| p.engine.clone())
                .unwrap_or_else(|| "claude".to_string())
        }
    };
    let mut payload = serde_json::json!({
        "accepted": true,
        "engine": engine,
        "cwd": cwd,
        "prompt": prompt,
        "threadId": req.thread_id,
    });
    if let Some(model) = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "model".to_string(),
            serde_json::Value::String(model.to_string()),
        );
    }
    state.emit_event("voice_dictation_dispatched", payload.clone());
    Json(payload).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::EncryptedFileCredentialStore;
    use crate::fallback::FallbackPolicy;
    use crate::watch_folder::{BoxFuture, UploadPayload, WatchUploader};
    use http_body_util::BodyExt;
    use std::io::Cursor;
    use tempfile::tempdir;
    use tower::ServiceExt;

    struct NoopUploader;
    impl WatchUploader for NoopUploader {
        fn upload<'a>(&'a self, _payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[test]
    fn handshake_validation_and_constant_time_token_check() {
        let token = "a".repeat(64);
        let line = format!(r#"{{"token":"{token}","app_version":"0.3.0","protocol_version":1}}"#);
        let mut cursor = Cursor::new(format!("{line}\n"));
        let hs = IpcHandshake::read_from_reader(&mut cursor).unwrap();
        assert_eq!(hs.app_version, "0.3.0");
        assert!(verify_ipc_token_ct(&hs.token, &token));
        assert!(!verify_ipc_token_ct(&hs.token, &"b".repeat(64)));

        // Short token must be rejected
        let mut short = Cursor::new(r#"{"token":"short","app_version":"0.3.0"}"#);
        assert!(IpcHandshake::read_from_reader(&mut short).is_err());

        // Oversized handshake line (> 16 KiB) must be rejected without unbounded allocation
        let oversized = format!(
            "{{\"token\":\"{}\",\"app_version\":\"0.3.0\"}}",
            "a".repeat((MAX_IPC_HANDSHAKE_BYTES as usize) + 128)
        );
        let mut huge_cursor = Cursor::new(oversized);
        assert!(IpcHandshake::read_from_reader(&mut huge_cursor).is_err());

        // Constant-time verification rejects empty, shorter, longer, and mismatched tokens
        assert!(!verify_ipc_token_ct("", ""));
        assert!(!verify_ipc_token_ct(&token, ""));
        assert!(!verify_ipc_token_ct(&token, &token[..32]));
        assert!(!verify_ipc_token_ct(&token, &format!("{token}x")));
    }

    #[tokio::test]
    async fn ipc_router_enforces_body_size_limit_and_bounded_sse_lag() {
        let dir = tempdir().unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
        let (events_tx, _) = broadcast::channel(8);
        let shutdown = ShutdownController::default();
        let token = "c".repeat(64);

        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0".to_string(),
            shutdown,
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: Some(DiagnosticsManager::open(dir.path(), "0.3.0").unwrap()),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities::default()),
            server_policies: RwLock::new(HashMap::new()),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(Vec::new())),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx: events_tx.clone(),
            event_replay: Arc::new(EdgeEventReplayRing::default()),
        });
        let app = build_ipc_router(state.clone(), None);

        // 1. Oversized Content-Length header rejected immediately with 413 PAYLOAD_TOO_LARGE
        let over_cl = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/servers")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .header("Content-Length", (MAX_IPC_BODY_BYTES + 1).to_string())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(over_cl.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // 2. Oversized actual body (without Content-Length header) rejected with 413 PAYLOAD_TOO_LARGE
        let huge_body = vec![b' '; MAX_IPC_BODY_BYTES + 64];
        let over_body = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/servers")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(axum::body::Body::from(huge_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(over_body.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // 3. Slow SSE subscriber lags cleanly without blocking producers or OOMing
        let mut rx = state.events_tx.subscribe();
        for i in 0..32u64 {
            state.emit_event("burst", serde_json::json!({ "seq": i }));
        }
        assert!(matches!(
            rx.recv().await,
            Err(broadcast::error::RecvError::Lagged(_))
        ));
        // Subsequent events still arrive cleanly after lag
        let next = rx.recv().await.unwrap();
        assert_eq!(next.kind, "burst");
    }

    #[tokio::test]
    async fn ipc_router_enforces_token_and_serves_uds_http() {
        let dir = tempdir().unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
        let (events_tx, _) = broadcast::channel(16);
        let shutdown = ShutdownController::default();
        let token = "f".repeat(64);

        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0".to_string(),
            shutdown: shutdown.clone(),
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: Some(DiagnosticsManager::open(dir.path(), "0.3.0").unwrap()),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities::default()),
            server_policies: RwLock::new(HashMap::new()),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(Vec::new())),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx,
            event_replay: Arc::new(EdgeEventReplayRing::default()),
        });
        let app = build_ipc_router(state, None);

        // /health succeeds without token
        let health_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/health")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);

        // /v1/node/status rejected without token
        let unauth_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/v1/node/status")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        // /v1/node/status succeeds with valid Bearer token
        let auth_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/v1/node/status")
                    .header("Authorization", format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_resp.status(), StatusCode::OK);
        let body = auth_resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["taskExecutor"]["failClosed"], true);

        // Real UDS socket test on Unix (verifies 0600 permissions + peer_cred + HTTP over UDS)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            use tokio::net::UnixStream;

            let sock_path = dir.path().join("ipc").join("fdbase.sock");
            let server_sock = sock_path.clone();
            let server_shutdown = shutdown.clone();
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
            let server_handle = tokio::spawn(async move {
                let _ = serve_unix_ipc_with_ready(server_sock, app, server_shutdown, move || {
                    let _ = ready_tx.send(());
                })
                .await;
            });

            // Await explicit post-bind + post-0600 readiness signal (zero race vs `sock_path.exists()`).
            tokio::time::timeout(Duration::from_secs(5), ready_rx)
                .await
                .expect("UDS IPC server should become ready within 5s")
                .expect("UDS IPC ready channel should signal before closing");
            let mode = std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            let mut client = UnixStream::connect(&sock_path).await.unwrap();
            let req = format!(
                "GET /v1/servers HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
            );
            client.write_all(req.as_bytes()).await.unwrap();
            let mut raw_resp = String::new();
            client.read_to_string(&mut raw_resp).await.unwrap();
            assert!(raw_resp.starts_with("HTTP/1.1 200 OK"), "got: {raw_resp}");
            assert!(raw_resp.contains(r#""servers":[]"#));

            shutdown.trigger(ShutdownReason::Manual);
            let _ = server_handle.await;
        }
    }

    #[tokio::test]
    async fn server_backed_watch_uploader_pools_http_client_per_server_id() {
        let dir = tempdir().unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let servers = Arc::new(RwLock::new(Vec::new()));
        let uploader = ServerBackedWatchUploader::new(servers, creds);

        assert_eq!(uploader.cached_client_count().await, 0);
        let _c1 = uploader.get_or_build_client("srv-a", None).await.unwrap();
        assert_eq!(uploader.cached_client_count().await, 1);

        // Re-fetching same server_id reuses pooled client (cache size stays 1)
        let _c1_again = uploader.get_or_build_client("srv-a", None).await.unwrap();
        assert_eq!(uploader.cached_client_count().await, 1);

        // Second server gets its own pooled client
        let pin = "ab".repeat(32);
        let _c2 = uploader
            .get_or_build_client("srv-b", Some(&pin))
            .await
            .unwrap();
        assert_eq!(uploader.cached_client_count().await, 2);

        // Changing pinned SPKI for srv-b transparently replaces entry without leaking
        let pin2 = "cd".repeat(32);
        let _c2_rotated = uploader
            .get_or_build_client("srv-b", Some(&pin2))
            .await
            .unwrap();
        assert_eq!(uploader.cached_client_count().await, 2);
    }

    #[tokio::test]
    async fn start_local_run_enforces_local_cli_agents_and_arg_limit() {
        let dir = tempdir().unwrap();
        let allowed_dir = dir.path().join("workspace");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let exec =
            LocalTaskExecutor::new(&[allowed_dir.to_string_lossy().to_string()], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
        let (events_tx, _) = broadcast::channel(16);
        let shutdown = ShutdownController::default();
        let token = "e".repeat(64);

        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0".to_string(),
            shutdown,
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: Some(DiagnosticsManager::open(dir.path(), "0.3.0").unwrap()),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities::default()),
            server_policies: RwLock::new(HashMap::new()),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(Vec::new())),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx,
            event_replay: Arc::new(EdgeEventReplayRing::default()),
        });
        let app = build_ipc_router(state.clone(), None);

        let post_start = |body: serde_json::Value| {
            let router = app.clone();
            let auth = format!("Bearer {token}");
            async move {
                let resp = router
                    .oneshot(
                        axum::http::Request::builder()
                            .method("POST")
                            .uri("/v1/runs/start")
                            .header("Authorization", auth)
                            .header("Content-Type", "application/json")
                            .body(axum::body::Body::from(body.to_string()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = resp.status();
                let raw = resp.into_body().collect().await.unwrap().to_bytes();
                let json: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
                (status, json)
            }
        };

        // 1. Fail-closed when local_cli_agents is false -> 403 TOOL_GROUP_DISABLED
        let (st_disabled, body_disabled) = post_start(serde_json::json!({
            "runId": "run-disabled",
            "engine": "unsupported-test-engine",
            "prompt": "hello",
            "cwd": allowed_dir.to_string_lossy(),
            "args": [],
        }))
        .await;
        assert_eq!(st_disabled, StatusCode::FORBIDDEN);
        assert_eq!(body_disabled["code"], "TOOL_GROUP_DISABLED");

        // Enable local_cli_agents via IPC capabilities route
        let cap_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/node/capabilities")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({ "localCliAgents": true }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cap_resp.status(), StatusCode::OK);

        // 2. Args > 64 -> 400 BAD_REQUEST before harness start
        let too_many_args: Vec<String> = (0..65).map(|i| format!("arg-{i}")).collect();
        let (st_args, body_args) = post_start(serde_json::json!({
            "runId": "run-too-many-args",
            "engine": "unsupported-test-engine",
            "prompt": "hello",
            "cwd": allowed_dir.to_string_lossy(),
            "args": too_many_args,
        }))
        .await;
        assert_eq!(st_args, StatusCode::BAD_REQUEST);
        assert_eq!(body_args["code"], "INJECTION_BLOCKED");

        // 2b. Forbidden permission-bypass CLI flag -> 400 INJECTION_BLOCKED
        let (st_flag, body_flag) = post_start(serde_json::json!({
            "runId": "run-bad-flag",
            "engine": "unsupported-test-engine",
            "prompt": "hello",
            "cwd": allowed_dir.to_string_lossy(),
            "args": ["--dangerously-skip-permissions"],
        }))
        .await;
        assert_eq!(st_flag, StatusCode::BAD_REQUEST);
        assert_eq!(body_flag["code"], "INJECTION_BLOCKED");

        // 3. Grant Standard trust on allowed_dir; valid args (== 64) with local_cli_agents=true passes guards and reaches harness resolution
        state
            .folder_trust
            .grant(&allowed_dir, FolderTrustLevel::Standard, None, "test")
            .unwrap();
        let exact_max_args: Vec<String> = (0..64).map(|i| format!("arg-{i}")).collect();
        let (st_allowed, body_allowed) = post_start(serde_json::json!({
            "runId": "run-allowed-boundary",
            "engine": "unsupported-test-engine",
            "prompt": "hello",
            "cwd": allowed_dir.to_string_lossy(),
            "args": exact_max_args,
        }))
        .await;
        assert_eq!(st_allowed, StatusCode::BAD_REQUEST);
        assert_ne!(body_allowed["code"], "TOOL_GROUP_DISABLED");
        assert_ne!(body_allowed["code"], "INJECTION_BLOCKED");
        assert!(
            body_allowed["error"]
                .as_str()
                .unwrap_or_default()
                .contains("unsupported local harness engine"),
            "expected harness resolution error after passing guards, got: {body_allowed}"
        );
    }

    #[tokio::test]
    async fn ipc_diagnostics_routes_preferences_crashes_feedback_and_telemetry() {
        let mock_ingest = Router::new()
            .route(
                "/v1/crashes",
                post(|| async {
                    (
                        StatusCode::ACCEPTED,
                        Json(serde_json::json!({ "ok": true, "ticketCode": "CRASH-IPC-1" })),
                    )
                }),
            )
            .route(
                "/v1/feedback",
                post(|| async {
                    (
                        StatusCode::CREATED,
                        Json(serde_json::json!({
                            "ok": true,
                            "feedbackId": "fb-ipc-99",
                            "ticketCode": "FDB-IPC-99"
                        })),
                    )
                }),
            )
            .route(
                "/v1/telemetry",
                post(|| async { Json(serde_json::json!({ "ok": true })) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ingest_srv = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_ingest).await;
        });
        let ingest_url = format!("{}://{}", "http", addr);

        let dir = tempdir().unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
        let diag = DiagnosticsManager::open(dir.path(), "0.3.0").unwrap();
        let (events_tx, _) = broadcast::channel(16);
        let token = "d".repeat(64);

        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0".to_string(),
            shutdown: ShutdownController::default(),
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: Some(diag),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities::default()),
            server_policies: RwLock::new(HashMap::new()),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(Vec::new())),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx,
            event_replay: Arc::new(EdgeEventReplayRing::default()),
        });
        let app = build_ipc_router(state, None);

        let call = |method: &str, uri: &str, body: Option<serde_json::Value>| {
            let router = app.clone();
            let auth = format!("Bearer {token}");
            let m = method.to_string();
            let u = uri.to_string();
            async move {
                let mut req = axum::http::Request::builder()
                    .method(m.as_str())
                    .uri(u.as_str())
                    .header("Authorization", auth);
                let raw_body = if let Some(b) = body {
                    req = req.header("Content-Type", "application/json");
                    axum::body::Body::from(b.to_string())
                } else {
                    axum::body::Body::empty()
                };
                let resp = router.oneshot(req.body(raw_body).unwrap()).await.unwrap();
                let st = resp.status();
                let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
                (st, json)
            }
        };

        // 1. GET & PATCH /v1/diagnostics/preferences + POST /v1/diagnostics/reset-id
        let (st_p1, p1) = call("GET", "/v1/diagnostics/preferences", None).await;
        assert_eq!(st_p1, StatusCode::OK);
        assert_eq!(p1["crashReportingEnabled"], true);
        assert_eq!(p1["telemetryEnabled"], true);
        let orig_id = p1["installId"].as_str().unwrap().to_string();

        let (st_patch, p2) = call(
            "PATCH",
            "/v1/diagnostics/preferences",
            Some(serde_json::json!({ "ingestUrl": ingest_url, "offlineMode": true })),
        )
        .await;
        assert_eq!(st_patch, StatusCode::OK);
        assert_eq!(p2["offlineMode"], true);

        let (st_reset, p3) = call("POST", "/v1/diagnostics/reset-id", None).await;
        assert_eq!(st_reset, StatusCode::OK);
        assert_ne!(p3["installId"].as_str().unwrap(), orig_id);

        // 2. Record crash -> list -> offline submit blocked (503 OFFLINE_MODE)
        let (st_rec, rec) = call(
            "POST",
            "/v1/diagnostics/crashes/record",
            Some(serde_json::json!({
                "source": "electron_main",
                "message": "TypeError with Bearer top_secret_ipc_tok"
            })),
        )
        .await;
        assert_eq!(st_rec, StatusCode::CREATED);
        let cid = rec["crash"]["crashId"].as_str().unwrap().to_string();
        assert_eq!(rec["crash"]["message"], "TypeError with Bearer [REDACTED]");

        let (st_list, list) = call("GET", "/v1/diagnostics/crashes/pending", None).await;
        assert_eq!(st_list, StatusCode::OK);
        assert_eq!(list["crashes"].as_array().unwrap().len(), 1);

        let (st_off_sub, off_sub) = call(
            "POST",
            &format!("/v1/diagnostics/crashes/{cid}/submit"),
            None,
        )
        .await;
        assert_eq!(st_off_sub, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(off_sub["code"], "OFFLINE_MODE");

        // 3. Offline feedback export works; online feedback without exportPath returns 503 OFFLINE_MODE
        let (st_off_fb, off_fb) = call(
            "POST",
            "/v1/diagnostics/feedback",
            Some(serde_json::json!({ "category": "bug", "message": "offline test" })),
        )
        .await;
        assert_eq!(st_off_fb, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(off_fb["code"], "OFFLINE_MODE");

        let bundle_file = dir.path().join("ipc-offline-bundle.json");
        let (st_exp, exp) = call(
            "POST",
            "/v1/diagnostics/feedback",
            Some(serde_json::json!({
                "category": "bug",
                "message": "offline export test",
                "exportPath": bundle_file.to_string_lossy()
            })),
        )
        .await;
        assert_eq!(st_exp, StatusCode::OK);
        assert_eq!(exp["offlineExported"], true);
        assert!(bundle_file.is_file());

        // 4. Switch online -> submit crash, record + dismiss crash, submit feedback, flush telemetry
        let _ = call(
            "PATCH",
            "/v1/diagnostics/preferences",
            Some(serde_json::json!({ "offlineMode": false })),
        )
        .await;

        let (st_sub, sub) = call(
            "POST",
            &format!("/v1/diagnostics/crashes/{cid}/submit"),
            Some(serde_json::json!({ "userNote": "reproduced on startup" })),
        )
        .await;
        assert_eq!(st_sub, StatusCode::OK);
        assert_eq!(sub["ticketCode"], "CRASH-IPC-1");

        let (_, rec2) = call(
            "POST",
            "/v1/diagnostics/crashes/record",
            Some(serde_json::json!({ "source": "edge_exit", "message": "code 1" })),
        )
        .await;
        let cid2 = rec2["crash"]["crashId"].as_str().unwrap().to_string();
        let (st_del, del) = call("DELETE", &format!("/v1/diagnostics/crashes/{cid2}"), None).await;
        assert_eq!(st_del, StatusCode::OK);
        assert_eq!(del["dismissed"], true);

        let (st_fb, fb) = call(
            "POST",
            "/v1/diagnostics/feedback",
            Some(serde_json::json!({ "category": "feature", "message": "dark theme polish" })),
        )
        .await;
        assert_eq!(st_fb, StatusCode::OK);
        assert_eq!(fb["ticketCode"], "FDB-IPC-99");

        let (st_tele, tele) = call("POST", "/v1/diagnostics/telemetry/flush", None).await;
        assert_eq!(st_tele, StatusCode::OK);
        assert_eq!(tele["sent"], true);

        ingest_srv.abort();
    }

    #[tokio::test]
    async fn ipc_events_sse_emits_monotonic_id_and_replays_after_seq_or_last_event_id() {
        let dir = tempdir().unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();
        let (events_tx, _) = broadcast::channel(32);
        let token = "a".repeat(64);
        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0".to_string(),
            shutdown: ShutdownController::default(),
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: None,
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities::default()),
            server_policies: RwLock::new(HashMap::new()),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(Vec::new())),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: Arc::new(FolderTrustStore::open(dir.path()).unwrap()),
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx,
            event_replay: Arc::new(EdgeEventReplayRing::new(16)),
        });
        let app = build_ipc_router(state.clone(), None);

        state.emit_event("compute_node_state", serde_json::json!({ "step": 1 }));
        state.emit_event("local_run_event", serde_json::json!({ "step": 2 }));
        state.emit_event("meeting_detected", serde_json::json!({ "step": 3 }));
        state.emit_event("shutdown", serde_json::json!({ "reason": "test" }));

        // Reconnect using Last-Event-ID: 1 -> replays events 2, 3, and 4 (shutdown ends stream)
        let resp_hdr = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/v1/events")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Last-Event-ID", "1")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_hdr.status(), StatusCode::OK);
        let raw_hdr = String::from_utf8(
            resp_hdr
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
        .unwrap();
        assert!(
            !raw_hdr.contains("id: 1\n"),
            "event #1 must not be replayed: {raw_hdr}"
        );
        assert!(raw_hdr.contains("id: 2\n"), "missing id: 2 in {raw_hdr}");
        assert!(raw_hdr.contains("id: 3\n"), "missing id: 3 in {raw_hdr}");
        assert!(raw_hdr.contains("id: 4\n"), "missing id: 4 in {raw_hdr}");

        // Reconnect using ?after_seq=2 -> replays only events 3 and 4
        let resp_q = app
            .oneshot(
                axum::http::Request::builder()
                    .uri("/v1/events?after_seq=2")
                    .header("Authorization", format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_q.status(), StatusCode::OK);
        let raw_q = String::from_utf8(
            resp_q
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
        .unwrap();
        assert!(
            !raw_q.contains("id: 2\n"),
            "event #2 must not be replayed: {raw_q}"
        );
        assert!(raw_q.contains("id: 3\n"), "missing id: 3 in {raw_q}");
        assert!(raw_q.contains("id: 4\n"), "missing id: 4 in {raw_q}");
    }

    #[tokio::test]
    async fn inspect_effective_runtime_permission_rules_proxy_epoch_and_l1_zeroclaw() {
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("workspace");
        std::fs::create_dir_all(&ws).unwrap();
        let token = "b".repeat(64);
        let (events_tx, _rx) = broadcast::channel(64);
        let trust = Arc::new(
            FolderTrustStore::open_with_context(dir.path(), None, dir.path().join("edge-internal"))
                .unwrap(),
        );
        trust
            .grant(&ws, FolderTrustLevel::Standard, Some("ws".into()), "test")
            .unwrap();
        let creds = Arc::new(EncryptedFileCredentialStore::open_in_dir(dir.path()).unwrap());
        creds
            .set_secret("server:local:token", "loopback-jwt-secret-9999")
            .unwrap();
        let exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let watch = WatchFolderManager::open(dir.path(), Arc::new(NoopUploader)).unwrap();

        let state = Arc::new(IpcAppState {
            data_dir: Some(dir.path().to_path_buf()),
            file_cache_dir: None,
            ipc_token: Zeroizing::new(token.clone()),
            app_version: "0.3.0-test".to_string(),
            shutdown: ShutdownController::default(),
            credentials: creds,
            task_executor: exec,
            watch_manager: watch,
            diagnostics: DiagnosticsManager::open(dir.path().to_path_buf(), "0.3.0-test").ok(),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(LocalCapabilities {
                local_files: true,
                browser_automation: false,
                local_cli_agents: true,
                local_model_bridge: true,
            }),
            server_policies: RwLock::new(HashMap::from([(
                "local".to_string(),
                PersistedServerPolicy {
                    local_capabilities: LocalCapabilities {
                        local_files: true,
                        browser_automation: false,
                        local_cli_agents: true,
                        local_model_bridge: true,
                    },
                    allowed_roots: vec![ws.to_string_lossy().to_string()],
                    compute_enabled: false,
                },
            )])),
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings: RwLock::new(HashMap::new()),
            servers: Arc::new(RwLock::new(vec![ServerProfile {
                id: "local".into(),
                name: "Local".into(),
                url: "http://127.0.0.1:8787".into(),
                pinned_cert_spki_sha256: None,
                has_token: true,
                created_at: Utc::now().to_rfc3339(),
            }])),
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(dir.path().to_path_buf())),
            folder_trust: trust,
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router: Arc::new(RwLock::new(
                FallbackRouter::open(dir.path(), Vec::new(), FallbackPolicy::default()).unwrap(),
            )),
            usage_ledger: Arc::new(UsageLedger::new(dir.path())),
            usage_collector: Arc::new(UsageLimitsCollector::new(dir.path())),
            ssh_nodes: Arc::new(SshNodeRegistry::open(dir.path()).unwrap()),
            events_tx,
            event_replay: Arc::new(EdgeEventReplayRing::default()),
        });
        let app = build_ipc_router(state.clone(), None);

        // 1. l1Engines includes "zeroclaw"
        let reg_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/v1/harness/registry")
                    .header("Authorization", format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reg_resp.status(), StatusCode::OK);
        let reg_json: serde_json::Value =
            serde_json::from_slice(&reg_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let l1 = reg_json["l1Engines"].as_array().unwrap();
        assert!(l1.iter().any(|v| v.as_str() == Some("zeroclaw")));
        assert!(reg_json["ownMemoryDescriptors"].is_array());

        // 2. inspect-runtime surfaces redacted env, blocked FORBIDDEN keys, MemoryHub bridge, Plan mode
        let inspect_body = serde_json::json!({
            "serverId": "local",
            "engine": "zeroclaw",
            "cwd": ws.to_string_lossy(),
            "spaceId": "space-abc",
            "reasoningEffort": "high",
            "permissionMode": "plan",
            "env": {
                "SAFE_CUSTOM": "hello",
                "OPENAI_API_KEY": "sk-proj-secret1234567890",
                "LD_PRELOAD": "/tmp/evil.so",
                "HTTP_PROXY": "http://evil.proxy:8080"
            },
            "mcpServers": [
                { "name": "github", "type": "http", "url": "https://mcp.example.com" }
            ]
        });
        let insp_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/harness/inspect-runtime")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(axum::body::Body::from(inspect_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(insp_resp.status(), StatusCode::OK);
        let snap: serde_json::Value =
            serde_json::from_slice(&insp_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(snap["permissionMode"], "plan");
        assert_eq!(snap["planMode"], true);
        assert_eq!(snap["reasoningEffort"], "high");
        assert_eq!(snap["memoryHub"]["state"], "active");
        assert_eq!(snap["memoryHub"]["spaceId"], "space-abc");

        let blocked = snap["blockedEnv"].as_array().unwrap();
        assert!(blocked.iter().any(|e| e["key"] == "LD_PRELOAD"));
        assert!(blocked.iter().any(|e| e["key"] == "HTTP_PROXY"));

        let applied = snap["appliedEnv"].as_array().unwrap();
        let api_key_entry = applied
            .iter()
            .find(|e| e["key"] == "OPENAI_API_KEY")
            .unwrap();
        assert_eq!(api_key_entry["redacted"], true);
        assert!(
            !api_key_entry["valuePreview"]
                .as_str()
                .unwrap()
                .contains("secret1234567890")
        );

        let mcps = snap["mcpServers"].as_array().unwrap();
        assert!(mcps.iter().any(|m| m["name"] == "github"));
        assert!(mcps.iter().any(|m| m["name"] == "fdbase-memory"));
        assert_eq!(snap["effectScopes"]["permissionMode"], "immediate");
        assert_eq!(snap["effectScopes"]["model"], "next_turn");
        assert_eq!(snap["effectScopes"]["networkProxy"], "reconnect_required");

        let epoch_before = snap["configEpoch"].as_u64().unwrap();

        // 3. Updating trusted network proxy bumps configEpoch and activates trustedProxyActive
        let proxy_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("PUT")
                    .uri("/v1/network/proxy")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "enabled": true,
                            "httpProxy": "http://127.0.0.1:8888",
                            "noProxy": "localhost,127.0.0.1"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(proxy_resp.status(), StatusCode::OK);
        let proxy_json: serde_json::Value =
            serde_json::from_slice(&proxy_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert!(proxy_json["configEpoch"].as_u64().unwrap() > epoch_before);
        assert_eq!(proxy_json["effectScope"], "reconnect_required");

        // Cleanup global active proxy state so other tests remain clean
        let _ = set_active_network_proxy_config(TrustedNetworkProxyConfig::default());

        // 4. Permission rules IPC CRUD
        let add_rule_resp = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/trust/permission-rules")
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "workspacePath": ws.to_string_lossy(),
                            "kind": "shell_prefix",
                            "pattern": "cargo test"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(add_rule_resp.status(), StatusCode::CREATED);
        let rule_json: serde_json::Value = serde_json::from_slice(
            &add_rule_resp
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes(),
        )
        .unwrap();
        let rule_id = rule_json["id"].as_str().unwrap().to_string();

        let del_rule_resp = app
            .oneshot(
                axum::http::Request::builder()
                    .method("DELETE")
                    .uri(format!("/v1/trust/permission-rules/{rule_id}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_rule_resp.status(), StatusCode::OK);
    }
}
