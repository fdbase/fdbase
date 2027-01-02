//! Embedded multi-threaded Tokio runtime and in-process `LiveEdgeContext` singleton.
//!
//! Embeds `edge_core::ipc::IpcAppState`, `edge_audio::AudioEngine`, `LocalServerSupervisor`,
//! `WorkspaceCapabilityPool`, and `OidcLoopbackManager` directly inside the NSH process with
//! ZERO UDS/Named Pipe/HTTP-socket hops.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Method, Request};
use http_body_util::BodyExt;
use rand::RngCore;
use serde::Deserialize;
use tokio::runtime::Runtime;
use tokio::sync::{Mutex, RwLock, broadcast};
use tower::ServiceExt;
use zeroize::Zeroizing;

use edge_audio::AudioEngine;
use edge_audio::meeting_detector::MeetingPresenceTracker;
use edge_core::agent_shim::ShimRegistry;
use edge_core::compute_node::LocalCapabilities;
use edge_core::credentials::{CredentialStore, HybridCredentialStore, ensure_private_dir};
use edge_core::diagnostics::DiagnosticsManager;
use edge_core::discovery::default_edge_data_dir;
use edge_core::error::{EdgeError, EdgeResult};
use edge_core::fallback::{FallbackPolicy, FallbackRouter};
use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};
use edge_core::harness::zeroclaw_local::LocalMemoryDriverKind;
use edge_core::ipc::{
    EdgeEvent, EdgeEventReplayRing, IpcAppState, PersistedServerPolicy, ServerBackedWatchUploader,
    build_ipc_router, load_persisted_bindings, load_persisted_server_policies,
    load_persisted_servers, resume_persisted_compute_nodes,
};
use edge_core::lifecycle::{ShutdownController, ShutdownReason};
use edge_core::pty::PtyManager;
use edge_core::quick_ask::QuickAskManager;
use edge_core::ssh_node::SshNodeRegistry;
use edge_core::task_executor::{LocalTaskExecutor, normalize_and_validate_allowed_root};
use edge_core::tls::ensure_ring_crypto_provider;
use edge_core::usage_limits::{UsageLedger, UsageLimitsCollector};
use edge_core::watch_folder::WatchFolderManager;

use crate::app_state::AppStateStore;
use crate::audio::ActiveCaptureMeta;
use crate::local_server::LocalServerSupervisor;
use crate::oidc::OidcLoopbackManager;
use crate::speech::SpeechSupervisor;
use crate::ssh_tunnel::SshTunnelSupervisor;
use crate::updater::DesktopUpdaterManager;
use crate::workspace_cap::WorkspaceCapabilityPool;

const EPHEMERAL_LOCAL_TOKEN_KEY: &str = "server:local:token";

/// Default desktop capabilities enabled for local loopback usage (while preserving
/// `edge-core`'s non-loopback `http://` `INSECURE_ORIGIN` guardrail for remote servers).
pub fn default_local_desktop_capabilities() -> LocalCapabilities {
    LocalCapabilities {
        local_files: true,
        browser_automation: false,
        local_cli_agents: true,
        local_model_bridge: true,
    }
}

/// Collects and validates every writable (`Standard` / `FullAgent`) trusted workspace directory
/// path from [`FolderTrustStore`] so [`LocalTaskExecutor`] and per-server policies never expose
/// `ReadOnly` directories as writable `allowed_roots`.
pub fn collect_trusted_allowed_roots(folder_trust: &FolderTrustStore) -> Vec<String> {
    folder_trust
        .list()
        .into_iter()
        .filter(|entry| entry.trust_level >= FolderTrustLevel::Standard)
        .filter_map(|entry| {
            let raw = entry.canonical_path.to_string_lossy().to_string();
            normalize_and_validate_allowed_root(&raw)
                .ok()
                .map(|p| p.to_string_lossy().to_string())
        })
        .collect()
}

/// Parses `codesign -dvv <exe>` exit status and stderr output to determine whether a macOS
/// binary is unsigned or ad-hoc signed (`codesign --sign -`).
///
/// Ad-hoc / unsigned macOS builds have a CDHash-bound Keychain ACL that changes on every rebuild,
/// causing macOS Login Keychain to prompt for the user's password on every launch. Returning
/// `true` switches those builds to the AES-256-GCM `0600` encrypted file vault automatically,
/// while Developer ID / Apple Development signed builds (`Authority=...`) continue using the OS
/// Keychain.
pub fn parse_codesign_is_adhoc_or_unsigned(success: bool, stderr: &str) -> bool {
    if !success {
        return true;
    }
    let mut has_authority = false;
    for raw_line in stderr.lines() {
        let line = raw_line.trim();
        if line == "Signature=adhoc"
            || line.starts_with("Signature=adhoc")
            || (line.starts_with("CodeDirectory ") && line.contains("(adhoc)"))
        {
            return true;
        }
        if let Some(authority) = line.strip_prefix("Authority=")
            && !authority.trim().is_empty()
        {
            has_authority = true;
        }
    }
    !has_authority
}

/// Inspects the running executable's macOS code signature (cached process-wide).
/// Returns `true` for unsigned, ad-hoc signed, or unverifiable macOS binaries, and `false` for
/// binaries signed with a real certificate authority (`Developer ID` / `Apple Development` / Apple).
#[cfg(target_os = "macos")]
pub fn is_adhoc_or_unsigned_macos_binary() -> bool {
    static CACHED: OnceLock<bool> = OnceLock::new();
    *CACHED.get_or_init(|| {
        let Ok(exe) = std::env::current_exe() else {
            return true;
        };
        let output = std::process::Command::new("/usr/bin/codesign")
            .arg("-dvv")
            .arg(&exe)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .output();
        match output {
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                parse_codesign_is_adhoc_or_unsigned(out.status.success(), &stderr)
            }
            Err(_) => true,
        }
    })
}

/// Non-macOS targets do not suffer from macOS ad-hoc CDHash Keychain ACL prompts.
#[cfg(not(target_os = "macos"))]
pub fn is_adhoc_or_unsigned_macos_binary() -> bool {
    false
}

/// Resolves whether the persistent credential backend should prefer the AES-256-GCM `0600`
/// encrypted file vault over the OS keyring.
///
/// Precedence:
/// 1. Explicit `opt_file_keystore` or `FDBASE_FILE_KEYSTORE=1` always enables the file vault.
/// 2. `FDBASE_FORCE_OS_KEYRING=1` disables macOS ad-hoc auto-detection (useful for testing).
/// 3. Ad-hoc or unsigned macOS binaries automatically use the encrypted file vault.
pub fn resolve_use_file_keystore(
    opt_file_keystore: bool,
    env_file_keystore: bool,
    env_force_os_keyring: bool,
    is_adhoc_macos: bool,
) -> bool {
    opt_file_keystore || env_file_keystore || (!env_force_os_keyring && is_adhoc_macos)
}

/// Decorator around a persistent [`CredentialStore`] that keeps the ephemeral loopback
/// `"local"` session JWT (`server:local:token`) strictly in-memory.
///
/// `fdbase local` mints a fresh loopback session JWT on every boot via
/// `/api/v1/local/bootstrap-session`, so persisting it to OS Keychain or disk is unnecessary and
/// would otherwise trigger spurious OS Keychain writes/reads on every app launch.
pub struct EphemeralLocalCredentialStore {
    inner: Arc<dyn CredentialStore>,
    local_token: std::sync::Mutex<Option<Zeroizing<String>>>,
}

impl EphemeralLocalCredentialStore {
    pub fn new(inner: Arc<dyn CredentialStore>) -> Self {
        Self {
            inner,
            local_token: std::sync::Mutex::new(None),
        }
    }

    fn is_ephemeral_key(key: &str) -> bool {
        key.trim() == EPHEMERAL_LOCAL_TOKEN_KEY
    }
}

impl CredentialStore for EphemeralLocalCredentialStore {
    fn backend_name(&self) -> &'static str {
        self.inner.backend_name()
    }

    fn set_secret(&self, key: &str, secret: &str) -> EdgeResult<()> {
        if Self::is_ephemeral_key(key) {
            let mut guard = self.local_token.lock().map_err(|_| {
                EdgeError::Credentials("ephemeral local token mutex poisoned".to_string())
            })?;
            *guard = Some(Zeroizing::new(secret.to_string()));
            return Ok(());
        }
        self.inner.set_secret(key, secret)
    }

    fn get_secret(&self, key: &str) -> EdgeResult<Option<Zeroizing<String>>> {
        if Self::is_ephemeral_key(key) {
            let guard = self.local_token.lock().map_err(|_| {
                EdgeError::Credentials("ephemeral local token mutex poisoned".to_string())
            })?;
            return Ok(guard.clone());
        }
        self.inner.get_secret(key)
    }

    fn delete_secret(&self, key: &str) -> EdgeResult<bool> {
        if Self::is_ephemeral_key(key) {
            let mut guard = self.local_token.lock().map_err(|_| {
                EdgeError::Credentials("ephemeral local token mutex poisoned".to_string())
            })?;
            return Ok(guard.take().is_some());
        }
        self.inner.delete_secret(key)
    }
}

/// Options passed to `Edge.init(...)` to configure directories and credential backend.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitEdgeOptions {
    pub data_dir: Option<String>,
    pub file_cache_dir: Option<String>,
    pub resources_dir: Option<String>,
    pub app_version: Option<String>,
    #[serde(default)]
    pub file_keystore: bool,
}

/// Live in-process runtime holding all FDBase edge, audio, PG17, OIDC, and cap-std subsystems.
pub struct LiveEdgeContext {
    pub state: Arc<IpcAppState>,
    pub audio: Arc<AudioEngine>,
    pub audio_capture_meta: Mutex<Option<ActiveCaptureMeta>>,
    pub speech: Arc<SpeechSupervisor>,
    pub ssh_tunnel: Arc<SshTunnelSupervisor>,
    pub local_server: Arc<LocalServerSupervisor>,
    pub updater: Arc<DesktopUpdaterManager>,
    pub workspace_caps: Arc<WorkspaceCapabilityPool>,
    pub oidc: Arc<OidcLoopbackManager>,
    pub app_state: Arc<AppStateStore>,
    pub memory_driver: RwLock<LocalMemoryDriverKind>,
    internal_token: Zeroizing<String>,
}

impl LiveEdgeContext {
    /// Initializes every in-process subsystem and starts background audio/watch/compute tasks.
    pub async fn start(opts: InitEdgeOptions) -> Result<Arc<Self>, String> {
        ensure_ring_crypto_provider();

        let data_dir = opts
            .data_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(default_edge_data_dir);
        let edge_dir = data_dir.join("edge");
        ensure_private_dir(&data_dir).map_err(|e| format!("create data_dir failed: {e}"))?;
        ensure_private_dir(&edge_dir).map_err(|e| format!("create edge_dir failed: {e}"))?;

        let file_cache_dir = opts
            .file_cache_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("file-cache"));
        let resources_dir = opts
            .resources_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let app_version = opts
            .app_version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(env!("CARGO_PKG_VERSION"))
            .to_string();

        // Use the AES-256-GCM 0600 encrypted file vault when explicitly requested, in headless
        // tests, or automatically for ad-hoc / unsigned macOS builds (avoiding per-rebuild macOS
        // Login Keychain password prompts). Developer ID / Apple Development signed builds use OS
        // Keychain automatically; FDBASE_FORCE_OS_KEYRING=1 overrides ad-hoc detection for tests.
        let env_file_keystore = std::env::var("FDBASE_FILE_KEYSTORE").as_deref() == Ok("1");
        let env_force_os_keyring = std::env::var("FDBASE_FORCE_OS_KEYRING").as_deref() == Ok("1");
        let is_adhoc_macos = if opts.file_keystore || env_file_keystore || env_force_os_keyring {
            false
        } else {
            tokio::task::spawn_blocking(is_adhoc_or_unsigned_macos_binary)
                .await
                .unwrap_or(true)
        };
        let use_file_keystore = resolve_use_file_keystore(
            opts.file_keystore,
            env_file_keystore,
            env_force_os_keyring,
            is_adhoc_macos,
        );
        let persistent_credentials: Arc<dyn CredentialStore> = Arc::new(
            HybridCredentialStore::open(&edge_dir, use_file_keystore)
                .map_err(|e| format!("open credential store failed: {e}"))?,
        );
        tracing::info!(
            backend = persistent_credentials.backend_name(),
            file_keystore = use_file_keystore,
            adhoc_macos = is_adhoc_macos,
            "initialized FDBase native credential store"
        );
        let credentials: Arc<dyn CredentialStore> =
            Arc::new(EphemeralLocalCredentialStore::new(persistent_credentials));

        let servers_vec = load_persisted_servers(&edge_dir);
        let servers = Arc::new(RwLock::new(servers_vec));
        let node_bindings = RwLock::new(load_persisted_bindings(&edge_dir));

        let folder_trust = Arc::new(
            FolderTrustStore::open(&edge_dir)
                .map_err(|e| format!("open folder trust failed: {e}"))?,
        );
        let initial_allowed_roots = {
            let trust_ref = folder_trust.clone();
            tokio::task::spawn_blocking(move || collect_trusted_allowed_roots(&trust_ref))
                .await
                .unwrap_or_default()
        };

        let mut persisted_policies = load_persisted_server_policies(&edge_dir);
        let local_default_caps = default_local_desktop_capabilities();
        let local_policy = persisted_policies
            .entry("local".to_string())
            .or_insert_with(|| PersistedServerPolicy {
                local_capabilities: local_default_caps,
                allowed_roots: initial_allowed_roots.clone(),
                compute_enabled: false,
            });
        if local_policy.local_capabilities == LocalCapabilities::default() {
            local_policy.local_capabilities = local_default_caps;
        }
        local_policy.allowed_roots = initial_allowed_roots.clone();
        for (sid, pol) in persisted_policies.iter_mut() {
            if sid != "local" && pol.allowed_roots.is_empty() && !initial_allowed_roots.is_empty() {
                pol.allowed_roots = initial_allowed_roots.clone();
            }
        }
        let server_policies = RwLock::new(persisted_policies);

        let uploader = Arc::new(ServerBackedWatchUploader::new(
            servers.clone(),
            credentials.clone(),
        ));
        let watch_manager = WatchFolderManager::open(&edge_dir, uploader)
            .map_err(|e| format!("open watch manager failed: {e}"))?;
        let task_executor = LocalTaskExecutor::new(&initial_allowed_roots, 4, None)
            .map_err(|e| format!("init task executor failed: {e}"))?;
        let diagnostics = DiagnosticsManager::open(&edge_dir, &app_version)
            .map_err(|e| format!("open diagnostics failed: {e}"))?;
        let fallback_router = Arc::new(RwLock::new(
            FallbackRouter::open(&edge_dir, Vec::new(), FallbackPolicy::default())
                .map_err(|e| format!("open fallback router failed: {e}"))?,
        ));
        let ssh_nodes = Arc::new(
            SshNodeRegistry::open(&edge_dir).map_err(|e| format!("open ssh nodes failed: {e}"))?,
        );

        let (events_tx, _) = broadcast::channel::<EdgeEvent>(256);
        let event_replay = Arc::new(EdgeEventReplayRing::default());
        let shutdown = ShutdownController::default();

        // Ephemeral in-memory token used exclusively for zero-socket `Router::oneshot` calls.
        let mut raw_tok = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw_tok);
        let internal_token = Zeroizing::new(hex::encode(raw_tok));

        let recordings_dir = edge_dir.join("recordings");
        let audio = AudioEngine::new_with_options(recordings_dir, None, Some(std::process::id()))
            .map_err(|e| format!("init audio engine failed: {e}"))?;

        // Bridge edge-audio broadcast streams into the unified EdgeEvent bus.
        {
            let mut level_rx = audio.subscribe_levels();
            let mut seg_rx = audio.subscribe_segments();
            let mut state_rx = audio.subscribe_recording_state();
            let ev_tx = events_tx.clone();
            let replay = event_replay.clone();
            let tok = shutdown.token();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = tok.cancelled() => break,
                        item = level_rx.recv() => {
                            if let Ok(frame) = item
                                && let Ok(val) = serde_json::to_value(&frame)
                            {
                                replay.emit(&ev_tx, "audio_level", val);
                            }
                        }
                        seg = seg_rx.recv() => {
                            if let Ok(chunk) = seg
                                && let Ok(val) = serde_json::to_value(&chunk)
                            {
                                replay.emit(&ev_tx, "audio_segment_ready", val);
                            }
                        }
                        st = state_rx.recv() => {
                            if let Ok(ev) = st {
                                let recording = ev.active;
                                if let Ok(val) = serde_json::to_value(&ev) {
                                    replay.emit(&ev_tx, "audio_recording_state", val);
                                }
                                replay.emit(
                                    &ev_tx,
                                    "audio.status",
                                    serde_json::json!({
                                        "recording": recording,
                                        "durationSec": 0,
                                        "tccPermissionSuspected": ev.tcc_permission_suspected,
                                        "error": ev.error,
                                    }),
                                );
                            }
                        }
                    }
                }
            });
        }

        // Non-intrusive Tencent Meeting session detector (notification prompt ONLY; ZERO auto-record).
        {
            let audio_ref = audio.clone();
            let ev_tx = events_tx.clone();
            let replay = event_replay.clone();
            let tok = shutdown.token();
            tokio::spawn(async move {
                let mut tracker = MeetingPresenceTracker::default();
                let mut ticker = tokio::time::interval(Duration::from_secs(5));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = tok.cancelled() => break,
                        _ = ticker.tick() => {
                            if audio_ref.status().await.active {
                                continue;
                            }
                            let a = audio_ref.clone();
                            let Ok(Ok(sessions)) = tokio::task::spawn_blocking(move || {
                                a.detect_meeting_sessions()
                            }).await else {
                                continue;
                            };
                            for sess in tracker.observe(&sessions, Instant::now()) {
                                if let Ok(val) = serde_json::to_value(&sess) {
                                    replay.emit(&ev_tx, "meeting_detected", val);
                                }
                            }
                        }
                    }
                }
            });
        }

        let speech = Arc::new(SpeechSupervisor::new(
            resources_dir.clone(),
            events_tx.clone(),
            event_replay.clone(),
        ));
        let local_server = Arc::new(LocalServerSupervisor::new(
            data_dir.join("local-data"),
            resources_dir,
            events_tx.clone(),
            event_replay.clone(),
        ));
        let updater = Arc::new(DesktopUpdaterManager::new(
            app_version.clone(),
            data_dir.clone(),
            file_cache_dir.clone(),
            events_tx.clone(),
            event_replay.clone(),
        ));

        let state = Arc::new(IpcAppState {
            data_dir: Some(edge_dir.clone()),
            file_cache_dir: Some(file_cache_dir),
            ipc_token: internal_token.clone(),
            app_version,
            shutdown,
            credentials,
            task_executor,
            watch_manager: watch_manager.clone(),
            diagnostics: Some(diagnostics),
            compute_node: RwLock::new(None),
            compute_node_cancel: Mutex::new(None),
            local_capabilities: RwLock::new(local_default_caps),
            server_policies,
            server_compute_nodes: RwLock::new(HashMap::new()),
            node_bindings,
            servers,
            active_runs: Mutex::new(HashMap::new()),
            quick_ask: QuickAskManager::new(Some(edge_dir.clone())),
            folder_trust,
            pty_manager: Arc::new(PtyManager::new()),
            shim_registry: Arc::new(ShimRegistry::new()),
            fallback_router,
            usage_ledger: Arc::new(UsageLedger::new(&edge_dir)),
            usage_collector: Arc::new(UsageLimitsCollector::new(&edge_dir)),
            ssh_nodes,
            events_tx,
            event_replay,
        });

        watch_manager.start_all_enabled().await;
        resume_persisted_compute_nodes(&state).await;

        let app_state = Arc::new(AppStateStore::open(&data_dir));
        let ssh_tunnel = Arc::new(SshTunnelSupervisor::new(&data_dir));

        Ok(Arc::new(Self {
            state,
            audio,
            audio_capture_meta: Mutex::new(None),
            speech,
            ssh_tunnel,
            local_server,
            updater,
            workspace_caps: Arc::new(WorkspaceCapabilityPool::new()),
            oidc: Arc::new(OidcLoopbackManager::new()),
            app_state,
            memory_driver: RwLock::new(LocalMemoryDriverKind::Pg17Builtin),
            internal_token,
        }))
    }

    /// Re-synchronizes [`LocalTaskExecutor`]'s `allowed_roots` and persisted per-server policy
    /// `allowed_roots` from [`FolderTrustStore`] so granted/revoked trusted folders immediately
    /// govern Git Worktree and local harness operations.
    pub async fn sync_allowed_roots_from_trust(&self) -> Result<Vec<String>, (String, String)> {
        self.workspace_caps
            .sync_with_trust_store(&self.state.folder_trust);
        let trust = self.state.folder_trust.clone();
        let roots = tokio::task::spawn_blocking(move || collect_trusted_allowed_roots(&trust))
            .await
            .map_err(|e| ("INTERNAL_ERROR".to_string(), e.to_string()))?;
        let updated = self
            .state
            .task_executor
            .set_allowed_roots(&roots)
            .await
            .map_err(|e| ("TRUST_SYNC_FAILED".to_string(), e.to_string()))?;
        let policies_snap = {
            let mut policies = self.state.server_policies.write().await;
            let local_entry =
                policies
                    .entry("local".to_string())
                    .or_insert_with(|| PersistedServerPolicy {
                        local_capabilities: default_local_desktop_capabilities(),
                        allowed_roots: updated.clone(),
                        compute_enabled: false,
                    });
            local_entry.allowed_roots = updated.clone();
            for (sid, pol) in policies.iter_mut() {
                if sid != "local" {
                    pol.allowed_roots = updated.clone();
                }
            }
            policies.clone()
        };
        self.state
            .persist_server_policies_async(policies_snap)
            .await;
        Ok(updated)
    }

    /// Test/parity helper that invokes an `edge-core` Axum IPC route directly via
    /// `tower::ServiceExt::oneshot` (lazily constructing the router so production startup pays
    /// zero Axum `Router` overhead; production `fdbase-nshm` calls `edge_core::services::*` directly).
    pub async fn dispatch_in_memory(
        &self,
        method: Method,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, (String, String)> {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(
                "authorization",
                format!("Bearer {}", self.internal_token.as_str()),
            )
            .header("accept", "application/json");
        let req_body = if let Some(val) = body {
            builder = builder.header("content-type", "application/json");
            let bytes = serde_json::to_vec(&val)
                .map_err(|e| ("INVALID_INPUT".to_string(), e.to_string()))?;
            Body::from(bytes)
        } else {
            Body::empty()
        };
        let req = builder
            .body(req_body)
            .map_err(|e| ("INTERNAL_ERROR".to_string(), e.to_string()))?;
        let resp = build_ipc_router(self.state.clone(), None)
            .oneshot(req)
            .await
            .map_err(|e| ("INTERNAL_ERROR".to_string(), e.to_string()))?;
        let status = resp.status();
        let bytes = resp
            .into_body()
            .collect()
            .await
            .map_err(|e| ("INTERNAL_ERROR".to_string(), e.to_string()))?
            .to_bytes();
        let parsed: serde_json::Value = if bytes.is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| serde_json::json!({ "raw": String::from_utf8_lossy(&bytes) }))
        };
        if status.is_success() {
            Ok(parsed)
        } else {
            let code = parsed
                .get("code")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("HTTP_{}", status.as_u16()));
            let msg = parsed
                .get("error")
                .or_else(|| parsed.get("message"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("edge operation failed ({})", status.as_u16()));
            Err((code, msg))
        }
    }

    /// Runs bounded parallel graceful shutdown across all native subsystems.
    pub async fn shutdown(&self) {
        self.state.shutdown.trigger(ShutdownReason::IpcRequest);
        self.workspace_caps.close_all();
        self.oidc.cancel_all().await;

        let state = self.state.clone();
        let audio = self.audio.clone();
        let local_server = self.local_server.clone();

        if let Some(cancel) = state.compute_node_cancel.lock().await.take() {
            cancel.cancel();
        }
        let node_cancels: Vec<_> = state
            .server_compute_nodes
            .write()
            .await
            .drain()
            .map(|(_, active)| active.cancel)
            .collect();
        for cancel in node_cancels {
            cancel.cancel();
        }
        let runs: Vec<_> = state
            .active_runs
            .lock()
            .await
            .drain()
            .map(|(_, s)| s)
            .collect();
        let cancel_runs = futures_util::future::join_all(
            runs.into_iter()
                .map(|sess| async move { sess.cancel("nsh shutdown").await }),
        );
        let stop_audio = async {
            if audio.status().await.active {
                let _ = audio.stop_capture_for_shutdown().await;
            }
        };
        let speech = self.speech.clone();
        let ssh_tunnel = self.ssh_tunnel.clone();
        let stop_speech = async move {
            speech.shutdown().await;
            ssh_tunnel.shutdown().await;
        };
        let stop_watch = state.watch_manager.stop_all();
        let stop_local = local_server.stop();
        let pty_mgr = state.pty_manager.clone();
        let stop_ptys = tokio::task::spawn_blocking(move || {
            for sess in pty_mgr.list_sessions() {
                let _ = pty_mgr.close(&sess.session_id);
            }
        });

        let (_, _, _, _, _, _) = tokio::join!(
            cancel_runs,
            stop_audio,
            stop_speech,
            stop_watch,
            stop_local,
            stop_ptys
        );
    }
}

/// Process-wide owner of the dedicated Tokio runtime and active [`LiveEdgeContext`].
pub struct NshEdgeRuntime {
    tokio_rt: Runtime,
    context: RwLock<Option<Arc<LiveEdgeContext>>>,
    init_lock: Mutex<()>,
}

static GLOBAL_RUNTIME: OnceLock<Result<NshEdgeRuntime, String>> = OnceLock::new();

impl NshEdgeRuntime {
    pub fn global() -> Result<&'static Self, String> {
        let res = GLOBAL_RUNTIME.get_or_init(|| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .thread_name("fdbase-edge")
                .enable_all()
                .build()
                .map_err(|e| format!("failed to create Tokio runtime: {e}"))?;
            Ok(Self {
                tokio_rt: rt,
                context: RwLock::new(None),
                init_lock: Mutex::new(()),
            })
        });
        match res {
            Ok(rt) => Ok(rt),
            Err(e) => Err(e.clone()),
        }
    }

    pub fn handle(&self) -> tokio::runtime::Handle {
        self.tokio_rt.handle().clone()
    }

    /// Runs an async future on the dedicated multi-thread Tokio runtime without blocking
    /// NSH's JS/UI engine thread.
    pub async fn run<F, T>(&self, fut: F) -> Result<T, String>
    where
        F: std::future::Future<Output = T> + Send + 'static,
        T: Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.tokio_rt.spawn(async move {
            let _ = tx.send(fut.await);
        });
        rx.await
            .map_err(|_| "edge background task dropped before replying".to_string())
    }

    /// Initializes (or returns existing) `LiveEdgeContext`.
    pub async fn init_context(
        &self,
        opts: InitEdgeOptions,
    ) -> Result<Arc<LiveEdgeContext>, String> {
        let _guard = self.init_lock.lock().await;
        if let Some(existing) = self.context.read().await.clone() {
            return Ok(existing);
        }
        let ctx = LiveEdgeContext::start(opts).await?;
        *self.context.write().await = Some(ctx.clone());
        Ok(ctx)
    }

    /// Ensures the context is initialized (lazily using captured NSH app dirs if needed).
    pub async fn ensure_context(
        &self,
        default_data_dir: Option<PathBuf>,
        default_cache_dir: Option<PathBuf>,
    ) -> Result<Arc<LiveEdgeContext>, String> {
        if let Some(existing) = self.context.read().await.clone() {
            return Ok(existing);
        }
        let opts = InitEdgeOptions {
            data_dir: default_data_dir.map(|p| p.to_string_lossy().to_string()),
            file_cache_dir: default_cache_dir.map(|p| p.to_string_lossy().to_string()),
            resources_dir: None,
            app_version: None,
            file_keystore: false,
        };
        self.init_context(opts).await
    }

    /// Returns the already-initialized context synchronously if available.
    pub fn try_context_sync(&self) -> Option<Arc<LiveEdgeContext>> {
        self.context.try_read().ok().and_then(|g| g.clone())
    }

    /// Shuts down and clears the active context cleanly.
    pub async fn shutdown_context(&self) {
        let _guard = self.init_lock.lock().await;
        let existing = self.context.write().await.take();
        if let Some(ctx) = existing {
            ctx.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    use edge_core::credentials::get_secret_async;
    use edge_core::desktop_ops::lookup_server_bearer_async;

    /// Mock persistent credential store that fails loudly if `"server:local:token"` ever reaches
    /// it, proving ephemeral loopback tokens never touch OS Keychain or disk.
    struct StrictPersistentMockStore {
        secrets: std::sync::Mutex<HashMap<String, Zeroizing<String>>>,
        calls: AtomicUsize,
    }

    impl StrictPersistentMockStore {
        fn new() -> Self {
            Self {
                secrets: std::sync::Mutex::new(HashMap::new()),
                calls: AtomicUsize::new(0),
            }
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl CredentialStore for StrictPersistentMockStore {
        fn backend_name(&self) -> &'static str {
            "mock-os-keyring"
        }

        fn set_secret(&self, key: &str, secret: &str) -> EdgeResult<()> {
            assert_ne!(
                key.trim(),
                EPHEMERAL_LOCAL_TOKEN_KEY,
                "ephemeral local token must never hit persistent store"
            );
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.secrets
                .lock()
                .expect("lock")
                .insert(key.to_string(), Zeroizing::new(secret.to_string()));
            Ok(())
        }

        fn get_secret(&self, key: &str) -> EdgeResult<Option<Zeroizing<String>>> {
            assert_ne!(
                key.trim(),
                EPHEMERAL_LOCAL_TOKEN_KEY,
                "ephemeral local token must never query persistent store"
            );
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.secrets.lock().expect("lock").get(key).cloned())
        }

        fn delete_secret(&self, key: &str) -> EdgeResult<bool> {
            assert_ne!(
                key.trim(),
                EPHEMERAL_LOCAL_TOKEN_KEY,
                "ephemeral local token must never delete from persistent store"
            );
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.secrets.lock().expect("lock").remove(key).is_some())
        }
    }

    #[test]
    fn parse_codesign_detects_adhoc_unsigned_and_signed_authorities() {
        let adhoc_stderr = "\
Executable=/Applications/FDBase.app/Contents/MacOS/FDBase
Identifier=com.fdbase.desktop
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=77995 flags=0x2(adhoc) hashes=2431+3 location=embedded
Signature=adhoc
TeamIdentifier=not set
";
        assert!(parse_codesign_is_adhoc_or_unsigned(true, adhoc_stderr));

        let unsigned_stderr = "/tmp/fdbase: code object is not signed at all\n";
        assert!(parse_codesign_is_adhoc_or_unsigned(false, unsigned_stderr));

        let developer_id_stderr = "\
Executable=/Applications/FDBase.app/Contents/MacOS/FDBase
Identifier=com.fdbase.desktop
CodeDirectory v=20500 size=77995 flags=0x10000(runtime) hashes=2431+3 location=embedded
Signature size=9051
Authority=Developer ID Application: FDBase Inc. (ABCD1234EF)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
TeamIdentifier=ABCD1234EF
";
        assert!(!parse_codesign_is_adhoc_or_unsigned(
            true,
            developer_id_stderr
        ));

        let apple_dev_stderr = "\
Executable=/Applications/FDBase.app/Contents/MacOS/FDBase
Identifier=com.fdbase.desktop
CodeDirectory v=20400 size=77995 flags=0x0(none) hashes=2431+3 location=embedded
Authority=Apple Development: dev@fdbase.test (ABCD1234EF)
Authority=Apple Worldwide Developer Relations Certification Authority
Authority=Apple Root CA
TeamIdentifier=ABCD1234EF
";
        assert!(!parse_codesign_is_adhoc_or_unsigned(true, apple_dev_stderr));

        // Missing or empty Authority= conservatively falls back to encrypted file vault.
        assert!(parse_codesign_is_adhoc_or_unsigned(true, ""));
        assert!(parse_codesign_is_adhoc_or_unsigned(
            true,
            "Executable=/tmp/foo\nAuthority=   \n"
        ));
    }

    #[test]
    fn resolve_use_file_keystore_respects_overrides_and_adhoc_fallback() {
        assert!(resolve_use_file_keystore(true, false, true, false));
        assert!(resolve_use_file_keystore(false, true, true, false));
        assert!(resolve_use_file_keystore(false, false, false, true));
        assert!(!resolve_use_file_keystore(false, false, true, true));
        assert!(!resolve_use_file_keystore(false, false, false, false));
    }

    #[test]
    fn ephemeral_local_store_roundtrips_in_memory_without_touching_persistent_backend() {
        let inner = Arc::new(StrictPersistentMockStore::new());
        let store = EphemeralLocalCredentialStore::new(inner.clone());

        assert_eq!(store.backend_name(), "mock-os-keyring");
        assert!(
            store
                .get_secret("server:local:token")
                .expect("get empty")
                .is_none()
        );
        store
            .set_secret("server:local:token", "jwt_loopback_boot_1")
            .expect("set local");
        assert_eq!(
            store
                .get_secret("server:local:token")
                .expect("get local")
                .expect("some")
                .as_str(),
            "jwt_loopback_boot_1"
        );
        // Overwrite with refreshed loopback token.
        store
            .set_secret("server:local:token", "jwt_loopback_boot_2")
            .expect("overwrite local");
        assert_eq!(
            store
                .get_secret("server:local:token")
                .expect("get updated")
                .expect("some")
                .as_str(),
            "jwt_loopback_boot_2"
        );
        assert!(store.delete_secret("server:local:token").expect("del"));
        assert!(
            !store
                .delete_secret("server:local:token")
                .expect("del again")
        );
        assert!(
            store
                .get_secret("server:local:token")
                .expect("get after del")
                .is_none()
        );
        assert_eq!(
            inner.call_count(),
            0,
            "persistent store must receive zero calls for server:local:token"
        );

        // Remote server tokens still delegate normally to the persistent backend.
        store
            .set_secret("server:remote-1:token", "pat_remote_secret")
            .expect("set remote");
        assert_eq!(
            store
                .get_secret("server:remote-1:token")
                .expect("get remote")
                .expect("some")
                .as_str(),
            "pat_remote_secret"
        );
        assert!(
            store
                .delete_secret("server:remote-1:token")
                .expect("del remote")
        );
        assert_eq!(inner.call_count(), 3);
    }

    #[tokio::test]
    async fn local_server_profile_token_stays_in_memory_without_persisting_vault_files() {
        let dir = tempdir().expect("tempdir");
        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start context");

        let added = ctx
            .dispatch_in_memory(
                Method::POST,
                "/v1/servers",
                Some(serde_json::json!({
                    "id": "local",
                    "name": "我的本机",
                    "url": "http://127.0.0.1:43123",
                    "apiToken": "jwt_ephemeral_local_123"
                })),
            )
            .await
            .expect("add local server");
        assert_eq!(added["id"], "local");
        assert_eq!(added["hasToken"], true);

        let listed = ctx
            .dispatch_in_memory(Method::GET, "/v1/servers", None)
            .await
            .expect("list servers");
        let servers = listed["servers"].as_array().expect("servers array");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["id"], "local");
        assert_eq!(servers[0]["hasToken"], true);

        // Vault and watch-uploader bearer lookups both see the live in-memory token.
        let vault_tok = get_secret_async(&ctx.state.credentials, "server:local:token")
            .await
            .expect("vault get")
            .expect("present");
        assert_eq!(vault_tok.as_str(), "jwt_ephemeral_local_123");
        assert_eq!(
            lookup_server_bearer_async(&ctx.state.credentials, "local")
                .await
                .as_deref(),
            Some("jwt_ephemeral_local_123")
        );

        // Neither encrypted vault file nor key file should be materialized for ephemeral local boot.
        let edge_dir = dir.path().join("edge");
        assert!(
            !edge_dir.join("credentials.enc.json").exists(),
            "credentials.enc.json must not be written for ephemeral server:local:token"
        );
        assert!(
            !edge_dir.join("credentials.key").exists(),
            "credentials.key must not be written for ephemeral server:local:token"
        );

        ctx.shutdown().await;
    }

    #[tokio::test]
    async fn startup_loads_trusted_folders_into_allowed_roots_and_resyncs_on_grant_revoke() {
        let dir = tempdir().expect("tempdir");
        let ws1 = tempdir().expect("ws1");
        let ws2 = tempdir().expect("ws2");
        let edge_dir = dir.path().join("edge");
        ensure_private_dir(&edge_dir).expect("edge dir");

        // Pre-seed FolderTrustStore before LiveEdgeContext starts.
        let pre_trust = FolderTrustStore::open(&edge_dir).expect("pre trust");
        let e1 = pre_trust
            .grant(
                ws1.path(),
                edge_core::folder_trust::FolderTrustLevel::Standard,
                None,
                "test",
            )
            .expect("pre grant");
        drop(pre_trust);

        let ctx = LiveEdgeContext::start(InitEdgeOptions {
            data_dir: Some(dir.path().to_string_lossy().to_string()),
            file_cache_dir: None,
            resources_dir: None,
            app_version: Some("1.0.0".to_string()),
            file_keystore: true,
        })
        .await
        .expect("start context");

        // Startup must populate LocalTaskExecutor allowed_roots AND desktop LocalCapabilities.
        let initial_roots = ctx.state.task_executor.get_allowed_roots().await;
        assert!(
            initial_roots.contains(&e1.canonical_path),
            "expected startup allowed_roots {:?} to contain {:?}",
            initial_roots,
            e1.canonical_path
        );
        let caps = *ctx.state.local_capabilities.read().await;
        assert!(caps.local_cli_agents);
        assert!(caps.local_model_bridge);
        assert!(caps.local_files);

        // Granting a second folder + resync adds it immediately.
        let e2 = ctx
            .state
            .folder_trust
            .grant(
                ws2.path(),
                edge_core::folder_trust::FolderTrustLevel::Standard,
                None,
                "test",
            )
            .expect("grant ws2");
        ctx.sync_allowed_roots_from_trust()
            .await
            .expect("sync after grant");
        let after_grant = ctx.state.task_executor.get_allowed_roots().await;
        assert!(after_grant.contains(&e1.canonical_path));
        assert!(after_grant.contains(&e2.canonical_path));

        // Revoking the first folder + resync removes it immediately.
        assert!(
            ctx.state
                .folder_trust
                .revoke(ws1.path())
                .expect("revoke ws1")
        );
        ctx.sync_allowed_roots_from_trust()
            .await
            .expect("sync after revoke");
        let after_revoke = ctx.state.task_executor.get_allowed_roots().await;
        assert!(!after_revoke.contains(&e1.canonical_path));
        assert!(after_revoke.contains(&e2.canonical_path));

        ctx.shutdown().await;
    }
}
