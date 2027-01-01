//! Local CLI Harness subsystem with 4 protocol adapters (`pi_rpc`, `codex_app_server`,
//! `claude_byok`, `acp_stdio`), `process-wrap` tree supervision, `allowed_roots` sandbox,
//! `DeltaCoalescer` (300ms / 8 KiB), 32 MiB `TransientRunSpool`, and `SyncReplayer`.

pub use acp_stdio::registry as acp_registry;
pub mod acp_stdio;
pub mod claude_byok;
pub mod codex_app_server;
pub mod own_memory;
pub mod pi_rpc;
pub mod sandbox;
pub mod spool;
pub mod sync_replayer;
pub mod types;
pub mod zeroclaw_local;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;

use crate::discovery::{home_dir_fallback, resolve_binary_in_path};
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustStore;
use crate::harness::acp_registry::{BUILTIN_ACP_AGENT_CATALOG, resolve_acp_engine};
use crate::harness::acp_stdio::{AcpStdioAdapter, get_acp_engine_spec};
use crate::harness::claude_byok::ClaudeByokAdapter;
use crate::harness::codex_app_server::CodexAppServerAdapter;
use crate::harness::pi_rpc::PiRpcAdapter;
use crate::harness::types::{
    AdapterStartContext, DEFAULT_KILL_GRACE_MS, EffectiveExecutionPolicy, LocalHarnessEvent,
    LocalHarnessProtocol, LocalHarnessRunRequest, LocalHarnessSession, resolve_sandboxed_cwd,
};
use crate::harness::zeroclaw_local::{ZeroClawLocalAdapter, ZeroClawStartOptions};
use crate::tls::{build_trusted_proxy_env, get_active_network_proxy_config};

/// Runtime options injected by the IPC control plane when starting a local harness session
/// (`ZC-11`/`ZC-12`/`ZC-23`/`ZC-28`).
#[derive(Clone, Default)]
pub struct HarnessStartOptions {
    pub trust_store: Option<Arc<FolderTrustStore>>,
    pub policy: EffectiveExecutionPolicy,
    pub reasoning_effort: Option<String>,
    pub trusted_proxy_env: HashMap<String, String>,
    pub data_dir: Option<PathBuf>,
    pub offline_mode: bool,
}

/// Resolves the canonical protocol and binary name for any supported local harness engine ID.
pub fn resolve_engine_protocol_and_binary(
    engine: &str,
) -> EdgeResult<(LocalHarnessProtocol, &'static str)> {
    match engine {
        "zeroclaw" => Ok((LocalHarnessProtocol::ZeroClawBuiltin, "zeroclaw")),
        "pi" => Ok((LocalHarnessProtocol::PiRpc, "pi")),
        "codex" => Ok((LocalHarnessProtocol::CodexAppServer, "codex")),
        "claude" => Ok((LocalHarnessProtocol::ClaudeByok, "claude")),
        other => {
            if let Some(spec) = get_acp_engine_spec(other) {
                Ok((LocalHarnessProtocol::AcpStdio, spec.binary))
            } else if let Some(spec) = BUILTIN_ACP_AGENT_CATALOG.iter().find(|s| s.id == other) {
                Ok((LocalHarnessProtocol::AcpStdio, spec.binary))
            } else {
                Err(EdgeError::Harness {
                    code: "UNSUPPORTED_ENGINE",
                    message: format!("unsupported local harness engine '{other}'"),
                })
            }
        }
    }
}

/// Resolves the canonical protocol and owned binary name for any supported local harness engine ID,
/// checking both the built-in ACP registry catalog and user-configured custom ACP agents.
pub fn resolve_engine_protocol_and_binary_owned(
    engine: &str,
) -> EdgeResult<(LocalHarnessProtocol, String)> {
    match engine {
        "zeroclaw" => Ok((
            LocalHarnessProtocol::ZeroClawBuiltin,
            "zeroclaw".to_string(),
        )),
        "pi" => Ok((LocalHarnessProtocol::PiRpc, "pi".to_string())),
        "codex" => Ok((LocalHarnessProtocol::CodexAppServer, "codex".to_string())),
        "claude" => Ok((LocalHarnessProtocol::ClaudeByok, "claude".to_string())),
        other => {
            if let Some(resolved) = resolve_acp_engine(other) {
                Ok((LocalHarnessProtocol::AcpStdio, resolved.binary))
            } else if let Some(spec) = get_acp_engine_spec(other) {
                Ok((LocalHarnessProtocol::AcpStdio, spec.binary.to_string()))
            } else {
                Err(EdgeError::Harness {
                    code: "UNSUPPORTED_ENGINE",
                    message: format!("unsupported local harness engine '{other}'"),
                })
            }
        }
    }
}

/// Starts a sandboxed local harness session routed to the appropriate protocol adapter.
pub async fn start_harness_session(
    request: LocalHarnessRunRequest,
    allowed_roots: &[PathBuf],
    event_tx: mpsc::Sender<LocalHarnessEvent>,
) -> EdgeResult<LocalHarnessSession> {
    start_harness_session_with_options(
        request,
        allowed_roots,
        event_tx,
        HarnessStartOptions::default(),
    )
    .await
}

/// Starts a sandboxed local harness session with injected [`HarnessStartOptions`]
/// (`FolderTrustStore`, [`EffectiveExecutionPolicy`], `reasoning_effort`, trusted proxy env,
/// and data directory).
pub async fn start_harness_session_with_options(
    mut request: LocalHarnessRunRequest,
    allowed_roots: &[PathBuf],
    event_tx: mpsc::Sender<LocalHarnessEvent>,
    options: HarnessStartOptions,
) -> EdgeResult<LocalHarnessSession> {
    let (protocol, binary_name) = resolve_engine_protocol_and_binary_owned(&request.engine)?;
    let raw_cwd = request.cwd.clone();
    let roots_owned = allowed_roots.to_vec();
    let (resolved_cwd, binary_path) = tokio::task::spawn_blocking(move || -> EdgeResult<_> {
        let cwd = resolve_sandboxed_cwd(&raw_cwd, &roots_owned)?;
        if protocol == LocalHarnessProtocol::ZeroClawBuiltin {
            return Ok((cwd, PathBuf::new()));
        }
        let bin = resolve_binary_in_path(&binary_name).ok_or_else(|| EdgeError::Harness {
            code: "BINARY_NOT_FOUND",
            message: format!("allowlisted binary '{binary_name}' is not installed on PATH"),
        })?;
        Ok((cwd, bin))
    })
    .await
    .map_err(|e| EdgeError::Harness {
        code: "SPAWN_ERROR",
        message: format!("harness preflight task failed: {e}"),
    })??;

    // Propagate non-secret execution metadata into request env for adapters that inspect it.
    request.env.insert(
        "FDBASE_PERMISSION_MODE".to_string(),
        options.policy.effective_mode().as_str().to_string(),
    );
    if options.policy.is_plan_only() {
        request
            .env
            .insert("FDBASE_PLAN_MODE".to_string(), "1".to_string());
    }
    if let Some(ref effort) = options.reasoning_effort {
        request
            .env
            .insert("FDBASE_REASONING_EFFORT".to_string(), effort.clone());
    }

    let trusted_proxy_env = if options.trusted_proxy_env.is_empty() {
        build_trusted_proxy_env(&get_active_network_proxy_config())
    } else {
        options.trusted_proxy_env.clone()
    };

    let ctx = AdapterStartContext {
        env: request.env.clone(),
        request,
        resolved_cwd,
        allowed_roots: allowed_roots.to_vec(),
        binary_path,
        home_dir: home_dir_fallback(),
        kill_grace: Duration::from_millis(DEFAULT_KILL_GRACE_MS),
        event_tx,
    };

    match protocol {
        LocalHarnessProtocol::ZeroClawBuiltin => {
            let bg_shell_dir = options.data_dir.as_ref().map(|d| d.join("bg-shells"));
            let zc_opts = ZeroClawStartOptions {
                trust_store: options.trust_store,
                policy: options.policy,
                reasoning_effort: options.reasoning_effort,
                trusted_proxy_env,
                bg_shell_dir,
                offline_mode: options.offline_mode,
            };
            ZeroClawLocalAdapter::start_with_options(ctx, zc_opts).await
        }
        LocalHarnessProtocol::PiRpc => PiRpcAdapter::start(ctx).await,
        LocalHarnessProtocol::CodexAppServer => CodexAppServerAdapter::start(ctx).await,
        LocalHarnessProtocol::ClaudeByok => ClaudeByokAdapter::start(ctx).await,
        LocalHarnessProtocol::AcpStdio => AcpStdioAdapter::start(ctx).await,
    }
}
