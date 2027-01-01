//! Local CLI Harness subsystem with 4 protocol adapters (`pi_rpc`, `codex_app_server`,
//! `claude_byok`, `acp_stdio`), `agent-shim` default execution wiring, project-level settings
//! bridging, cross-session messaging isolation, `process-wrap` tree supervision, `allowed_roots`
//! sandbox, `DeltaCoalescer` (300ms / 8 KiB), 32 MiB `TransientRunSpool`, and `SyncReplayer`.

pub use acp_stdio::registry as acp_registry;
pub mod acp_stdio;
pub mod claude_byok;
pub mod codex_app_server;
pub mod own_memory;
pub mod pi_rpc;
pub mod project_settings;
pub mod provider_import;
pub mod sandbox;
pub mod session_messaging;
pub mod spool;
pub mod sync_replayer;
pub mod types;
pub mod zeroclaw_local;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::agent_shim::{
    AgentShimClient, AgentShimHost, DEFAULT_EXIT_GRACE, ShimPidStore, ShimServerFrame,
    ShimSpawnConfig, current_boot_id, global_shim_registry, prewarm_cli_binary,
    sanitize_proxy_env_hashmap,
};
use crate::credentials::ensure_private_dir;
use crate::discovery::{home_dir_fallback, resolve_binary_in_path};
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};
use crate::harness::acp_registry::{BUILTIN_ACP_AGENT_CATALOG, resolve_acp_engine};
use crate::harness::acp_stdio::{AcpStdioAdapter, get_acp_engine_spec};
use crate::harness::claude_byok::ClaudeByokAdapter;
use crate::harness::codex_app_server::CodexAppServerAdapter;
use crate::harness::pi_rpc::PiRpcAdapter;
use crate::harness::project_settings::{PreparedProjectSettings, prepare_project_settings};
use crate::harness::session_messaging::{IsolatedSessionSettings, apply_session_isolation};
use crate::harness::types::{
    AdapterStartContext, EffectiveExecutionPolicy, LocalHarnessEvent, LocalHarnessProtocol,
    LocalHarnessRunRequest, LocalHarnessSession, resolve_sandboxed_cwd,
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

const PREWARM_START_TIMEOUT: Duration = Duration::from_secs(3);

static PREWARMED_BINARIES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
static ORPHAN_REAPED: OnceLock<()> = OnceLock::new();

/// Prepared isolated runtime bundle wired into every external CLI harness launch.
#[derive(Debug, Clone)]
pub struct PreparedExternalCliRuntime {
    pub session_dir: PathBuf,
    pub pid_dir: PathBuf,
    pub socket_path: PathBuf,
    pub spool_path: PathBuf,
    pub isolation: Option<IsolatedSessionSettings>,
    pub project_settings: PreparedProjectSettings,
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

fn default_shim_base_dir(home_dir: Option<&Path>) -> PathBuf {
    if let Some(home) = home_dir {
        let candidate = home.join(".fdbase").join("shim");
        if candidate.as_os_str().len() < 70 {
            return candidate;
        }
    }
    std::env::temp_dir().join(format!("fdbase-shim-{}", std::process::id()))
}

fn sanitize_run_id(run_id: &str) -> String {
    let clean: String = run_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();
    if clean.is_empty() {
        "run".to_string()
    } else {
        clean
    }
}

fn collect_system_proxy_env(env: &mut HashMap<String, String>) {
    const PROXY_KEYS: &[&str] = &[
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ];
    for key in PROXY_KEYS {
        if !env.contains_key(*key)
            && let Ok(val) = std::env::var(key)
            && !val.trim().is_empty()
        {
            env.insert((*key).to_string(), val);
        }
    }
    sanitize_proxy_env_hashmap(env);
}

/// Prepares the isolated session directory, proxy environment, project-level settings bridge,
/// and cross-session messaging isolation for an external CLI harness launch.
///
/// Guarantees ZERO mutations to host `~/.claude`, `~/.qwen`, or `~/.codex` global files.
pub fn prepare_external_cli_runtime(
    request: &mut LocalHarnessRunRequest,
    env: &mut HashMap<String, String>,
    resolved_cwd: &Path,
    home_dir: Option<&Path>,
    shim_base_override: Option<&Path>,
) -> EdgeResult<PreparedExternalCliRuntime> {
    let base_dir = shim_base_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| default_shim_base_dir(home_dir));
    ensure_private_dir(&base_dir)?;

    let pid_dir = base_dir.join(".pids");
    ensure_private_dir(&pid_dir)?;

    // Reap stale `.pids/boot_id` records once per process startup.
    let active_ids: HashSet<String> = global_shim_registry()
        .list_sessions()
        .into_iter()
        .map(|s| s.session_id)
        .collect();
    if ORPHAN_REAPED.set(()).is_ok() {
        let _ = ShimPidStore::new(&pid_dir).reap_stale_orphans(&current_boot_id(), &active_ids);
    }

    let safe_id = sanitize_run_id(&request.run_id);
    let session_dir = base_dir.join(format!("s-{safe_id}"));
    ensure_private_dir(&session_dir)?;

    collect_system_proxy_env(env);

    // Cross-session messaging isolation (Claude `crossSessionInbound: "refuse"` + deny `ListAgents`
    // preserving `SendMessage`; Qwen fail-closed; zero host global mutation).
    let isolation = apply_session_isolation(&request.engine, &session_dir, None)?;
    if let Some(ref iso) = isolation {
        for (k, v) in &iso.env_overrides {
            env.insert(k.clone(), v.clone());
        }
        let has_settings_flag = request
            .args
            .iter()
            .any(|a| a == "--settings" || a.starts_with("--settings="));
        if !has_settings_flag && !iso.cli_args.is_empty() {
            request.args.extend(iso.cli_args.clone());
        }
    }

    // Project-level settings bridge (`.mcp.json` project-dir wrapper with env off CLI,
    // Claude `hooks` `CLAUDE_PROJECT_DIR` rewrite, Codex native trust mirror).
    let claude_target = isolation.as_ref().and_then(|iso| {
        if iso.engine == session_messaging::SessionMessagingEngine::Claude {
            Some(iso.settings_path.as_path())
        } else {
            None
        }
    });
    let project_settings = prepare_project_settings(
        &request.engine,
        resolved_cwd,
        resolved_cwd,
        &session_dir,
        home_dir,
        claude_target,
    )?;

    if let Some(ref mcp) = project_settings.mcp_bridge {
        let mcp_path_str = mcp.mcp_config_path.to_string_lossy().into_owned();
        env.insert(
            "FDBASE_PROJECT_MCP_CONFIG".to_string(),
            mcp_path_str.clone(),
        );
        let is_claude = matches!(
            request.engine.trim().to_ascii_lowercase().as_str(),
            "claude" | "claude-code"
        );
        let has_mcp_flag = request
            .args
            .iter()
            .any(|a| a == "--mcp-config" || a.starts_with("--mcp-config="));
        if is_claude && !has_mcp_flag {
            request.args.push("--mcp-config".to_string());
            request.args.push(mcp_path_str);
        }
    }
    if let Some(ref codex_cfg) = project_settings.isolated_codex_config {
        env.insert(
            "FDBASE_CODEX_ISOLATED_CONFIG".to_string(),
            codex_cfg.to_string_lossy().into_owned(),
        );
    }

    let socket_path = session_dir.join("shim.sock");
    let spool_path = session_dir.join("shim.jsonl");
    env.insert("FDBASE_AGENT_SHIM_ENABLED".to_string(), "1".to_string());
    env.insert(
        "FDBASE_AGENT_SHIM_SOCKET".to_string(),
        socket_path.to_string_lossy().into_owned(),
    );

    Ok(PreparedExternalCliRuntime {
        session_dir,
        pid_dir,
        socket_path,
        spool_path,
        isolation,
        project_settings,
    })
}

async fn prewarm_binary_once(binary_path: &Path, env: &HashMap<String, String>) {
    let cache = PREWARMED_BINARIES.get_or_init(|| Mutex::new(HashSet::new()));
    let should_prewarm = cache
        .lock()
        .map(|mut set| set.insert(binary_path.to_path_buf()))
        .unwrap_or(false);
    if !should_prewarm {
        return;
    }
    let env_tree: BTreeMap<String, String> =
        env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let _ = prewarm_cli_binary(binary_path, &env_tree, PREWARM_START_TIMEOUT).await;
}

/// Spawns an external CLI process directly inside `AgentShimHost` (with `--version` pre-warm,
/// `.pids/boot_id` orphan tracking, `0600` spool, and `10s` stdin-close graceful stop) and
/// registers it in [`global_shim_registry`] so IPC restarts can losslessly reconnect.
pub async fn start_shimmed_cli_session(
    session_id: impl Into<String>,
    binary_path: &Path,
    args: Vec<String>,
    cwd: &Path,
    mut env: HashMap<String, String>,
    shim_base_dir: &Path,
) -> EdgeResult<Arc<AgentShimHost>> {
    let session_id = session_id.into();
    ensure_private_dir(shim_base_dir)?;
    let pid_dir = shim_base_dir.join(".pids");
    ensure_private_dir(&pid_dir)?;
    let safe_id = sanitize_run_id(&session_id);
    let session_dir = shim_base_dir.join(format!("s-{safe_id}"));
    ensure_private_dir(&session_dir)?;

    collect_system_proxy_env(&mut env);
    prewarm_binary_once(binary_path, &env).await;

    let mut cfg = ShimSpawnConfig::new(
        binary_path.to_string_lossy().into_owned(),
        args,
        session_dir.join("shim.sock"),
    );
    cfg.session_id = session_id;
    cfg.cwd = Some(cwd.to_path_buf());
    cfg.env = env.into_iter().collect();
    cfg.spool_path = Some(session_dir.join("shim.jsonl"));
    cfg.pid_dir = Some(pid_dir);

    let host = Arc::new(AgentShimHost::spawn(cfg).await?);
    global_shim_registry().register(Arc::clone(&host))?;
    Ok(host)
}

/// Reconnects to an existing shimmed external CLI session from `since_seq`, returning the
/// initial `Attached` frame (including any preserved pending HITL cards), all replayed lines,
/// and the live `AgentShimClient` handle.
pub async fn reconnect_shimmed_session(
    socket_path: &Path,
    since_seq: u64,
) -> EdgeResult<(ShimServerFrame, Vec<ShimServerFrame>, AgentShimClient)> {
    let mut client = AgentShimClient::connect(socket_path).await?;
    client.attach(since_seq).await?;

    let attached = client.next_frame().await?.ok_or_else(|| {
        EdgeError::Ipc("agent-shim closed connection before Attached frame".to_string())
    })?;
    let mut replayed = Vec::new();
    while let Some(frame) = client.next_frame().await? {
        if matches!(frame, ShimServerFrame::ReplayEnd { .. }) {
            break;
        }
        replayed.push(frame);
    }
    Ok((attached, replayed, client))
}

/// Starts a sandboxed local harness session routed to the appropriate protocol adapter.
///
/// For external CLI protocols, automatically wires `--version` pre-warm, `.pids/boot_id` orphan
/// reaping, proxy sanitization (loopback `no_proxy` + SOCKS stripping), project-level settings
/// bridging, cross-session messaging isolation, and `10s` graceful CLI exit grace.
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

    let required_trust = if options.policy.is_plan_only() {
        FolderTrustLevel::ReadOnly
    } else {
        FolderTrustLevel::Standard
    };
    if let Some(ref trust_store) = options.trust_store {
        trust_store.check_access(&resolved_cwd, required_trust)?;
    }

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

    let home_dir = home_dir_fallback();
    let mut env = request.env.clone();

    if protocol != LocalHarnessProtocol::ZeroClawBuiltin {
        let _runtime = prepare_external_cli_runtime(
            &mut request,
            &mut env,
            &resolved_cwd,
            home_dir.as_deref(),
            None,
        )?;
        prewarm_binary_once(&binary_path, &env).await;
    }
    let ctx = AdapterStartContext {
        env,
        request,
        resolved_cwd,
        allowed_roots: allowed_roots.to_vec(),
        binary_path,
        home_dir,
        kill_grace: DEFAULT_EXIT_GRACE,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_shim::PendingHitlCard;
    use sha2::{Digest, Sha256};
    use std::fs;
    use tempfile::tempdir;

    fn sha256_file(path: &Path) -> String {
        let bytes = fs::read(path).unwrap();
        hex::encode(Sha256::digest(&bytes))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shimmed_external_cli_survives_reconnect_zero_line_loss_and_preserves_pending_hitl() {
        let dir = tempdir().unwrap();
        let shim_base = dir.path().join("shim");
        let work_dir = dir.path().join("work");
        fs::create_dir_all(&work_dir).unwrap();

        let sid = format!("c8-reconn-{}", uuid::Uuid::new_v4().simple());
        let host = start_shimmed_cli_session(
            sid.clone(),
            Path::new("/bin/sh"),
            vec![
                "-c".to_string(),
                "echo alpha; echo beta; read line; echo gamma:$line".to_string(),
            ],
            &work_dir,
            HashMap::new(),
            &shim_base,
        )
        .await
        .unwrap();

        // Client 1 reads line 1 & 2, ACKs seq 1, registers pending HITL card, then disconnects.
        {
            let mut c1 = AgentShimClient::connect(host.socket_path()).await.unwrap();
            c1.attach(0).await.unwrap();
            let mut got = 0usize;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while got < 2 {
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if let Some(ShimServerFrame::Line { .. }) =
                    tokio::time::timeout(rem, c1.next_frame())
                        .await
                        .unwrap()
                        .unwrap()
                {
                    got += 1;
                }
            }
            c1.send_ack(1).await.unwrap();
            host.register_hitl(PendingHitlCard {
                request_id: "perm-c8-1".to_string(),
                tool_name: "Bash".to_string(),
                title: "Approve deploy".to_string(),
                description: "Run deploy script".to_string(),
                risk_level: "high".to_string(),
                created_at_ms: 1_700_000_000_000,
                payload: serde_json::json!({"cmd": "deploy"}),
            })
            .unwrap();
        }

        // Reconnect from seq=1: must replay seq=2 with zero loss and keep HITL card pending.
        let (attached, replayed, mut c2) = reconnect_shimmed_session(host.socket_path(), 1)
            .await
            .unwrap();
        match attached {
            ShimServerFrame::Attached { pending_hitl, .. } => {
                assert_eq!(pending_hitl.len(), 1);
                assert_eq!(pending_hitl[0].request_id, "perm-c8-1");
            }
            other => panic!("expected Attached frame, got {other:?}"),
        }
        assert_eq!(replayed.len(), 1);
        assert!(matches!(
            &replayed[0],
            ShimServerFrame::Line { seq: 2, line, .. } if line == "beta"
        ));

        // Unblock and gracefully stop via stdin EOF.
        c2.send_stdin("ok\n").await.unwrap();
        let clean = host
            .graceful_stop(Duration::from_secs(5), Duration::from_millis(200))
            .await
            .unwrap();
        assert!(clean);
        let _ = global_shim_registry().remove_session(&sid);
    }

    #[test]
    fn prepare_external_cli_runtime_wires_proxy_settings_and_isolation_zero_host_mutation() {
        let dir = tempdir().unwrap();
        let fake_home = dir.path().join("home");
        let project_dir = dir.path().join("project");
        let shim_base = dir.path().join("shim");
        fs::create_dir_all(fake_home.join(".claude")).unwrap();
        fs::create_dir_all(fake_home.join(".qwen")).unwrap();
        fs::create_dir_all(project_dir.join(".claude")).unwrap();

        let host_claude = fake_home.join(".claude/settings.json");
        let host_qwen = fake_home.join(".qwen/settings.json");
        fs::write(&host_claude, br#"{"host":"claude"}"#).unwrap();
        fs::write(&host_qwen, br#"{"host":"qwen"}"#).unwrap();
        let claude_hash = sha256_file(&host_claude);
        let qwen_hash = sha256_file(&host_qwen);

        fs::write(
            project_dir.join(".mcp.json"),
            br#"{"mcpServers":{"s1":{"command":"node","args":["s.js"],"env":{"TOKEN":"abc"}}}}"#,
        )
        .unwrap();
        fs::write(
            project_dir.join(".claude/settings.local.json"),
            br#"{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}"#,
        )
        .unwrap();

        let mut req = LocalHarnessRunRequest {
            run_id: "run-c8-test".to_string(),
            server_id: None,
            conversation_id: None,
            lease_epoch: None,
            external_message_id: None,
            engine: "claude".to_string(),
            prompt: "hello".to_string(),
            cwd: project_dir.to_string_lossy().into_owned(),
            model: None,
            external_session_id: None,
            args: Vec::new(),
            env: HashMap::new(),
            mcp_servers: Vec::new(),
            billing_mode: None,
            allow_personal_cli_opt_in: false,
            timeout_ms: None,
            own_memory_mode: crate::harness::own_memory::OwnMemoryMode::default(),
            strict_setting_sources: false,
            memory_hub_mcp: None,
        };
        let mut env = HashMap::new();
        env.insert(
            "HTTPS_PROXY".to_string(),
            format!("{}://127.0.0.1:8080", "http"),
        );
        env.insert(
            "ALL_PROXY".to_string(),
            format!("{}://127.0.0.1:1080", "socks5"),
        );

        let prepared = prepare_external_cli_runtime(
            &mut req,
            &mut env,
            &project_dir,
            Some(&fake_home),
            Some(&shim_base),
        )
        .unwrap();

        assert!(prepared.project_settings.mcp_bridge.is_some());
        assert!(prepared.project_settings.claude_hooks_synced);
        assert!(prepared.isolation.is_some());
        assert_eq!(
            env.get("FDBASE_AGENT_SHIM_ENABLED").map(String::as_str),
            Some("1")
        );
        assert!(!env.contains_key("ALL_PROXY"));
        assert!(env.get("no_proxy").unwrap().contains("127.0.0.1"));

        // Host global `~/.claude` and `~/.qwen` must remain 100% untouched.
        assert_eq!(sha256_file(&host_claude), claude_hash);
        assert_eq!(sha256_file(&host_qwen), qwen_hash);
    }
}
