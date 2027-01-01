//! Local LAN mDNS discovery (`_fdbase._tcp.local.`) plus read-only local CLI agent
//! and loopback LLM inference server probing (aligned with `desktop/src/local-discovery.ts`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::Utc;
use futures_util::future::join_all;
use mdns_sd::{ServiceDaemon, ServiceEvent};
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::sync::RwLock;

use crate::error::{EdgeError, EdgeResult};
use crate::task_executor::assert_loopback_url;
use crate::tls::ensure_ring_crypto_provider;

pub const MDNS_FDBASE_SERVICE_TYPE: &str = "_fdbase._tcp.local.";
pub const DEFAULT_CLI_PROBE_TIMEOUT_MS: u64 = 3_000;
pub const DEFAULT_LOCAL_MODEL_PROBE_TIMEOUT_MS: u64 = 1_500;
pub const DEFAULT_DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(60);
pub const LOGIN_SHELL_PATH_CACHE_TTL: Duration = Duration::from_secs(300);
pub const LOGIN_SHELL_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
pub const LOGIN_SHELL_PATH_START_SENTINEL: &str = "__FDBASE_PATH_START__";
pub const LOGIN_SHELL_PATH_END_SENTINEL: &str = "__FDBASE_PATH_END__";
pub const LOCAL_ASR_ENGINE_ID: &str = "ext-local-asr";
pub const DEFAULT_LOCAL_ASR_BASE_URL: &str = "http://127.0.0.1:18095";
pub const LOCAL_ASR_CLI_BINARY: &str = "local-asr";

const MAX_LOGIN_SHELL_OUTPUT_BYTES: usize = 64 * 1024;

type LoginShellPathCacheEntry = (Instant, Vec<PathBuf>);
type LoginShellPathCache = std::sync::RwLock<Option<LoginShellPathCacheEntry>>;

static LOOPBACK_HTTP_CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
static DISCOVERY_CACHE: OnceLock<RwLock<Option<(Instant, LocalIntelligenceDiscoveryResult)>>> =
    OnceLock::new();
static LOGIN_SHELL_PATH_CACHE: OnceLock<LoginShellPathCache> = OnceLock::new();

fn discovery_cache() -> &'static RwLock<Option<(Instant, LocalIntelligenceDiscoveryResult)>> {
    DISCOVERY_CACHE.get_or_init(|| RwLock::new(None))
}

fn login_shell_path_cache() -> &'static LoginShellPathCache {
    LOGIN_SHELL_PATH_CACHE.get_or_init(|| std::sync::RwLock::new(None))
}

/// Clears the 5-minute in-memory login shell `PATH` probe cache.
pub fn invalidate_login_shell_path_cache() {
    let mut guard = login_shell_path_cache()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = None;
}

/// Builds a lightweight loopback-only `reqwest::Client` without loading the OS TLS root store.
pub fn build_loopback_http_client(timeout: Duration) -> EdgeResult<reqwest::Client> {
    let provider = ensure_ring_crypto_provider();
    let tls_config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| EdgeError::Tls(format!("failed to build loopback rustls config: {e}")))?
        .with_root_certificates(RootCertStore::empty())
        .with_no_client_auth();
    reqwest::Client::builder()
        .tls_backend_preconfigured(tls_config)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .pool_max_idle_per_host(4)
        .user_agent(concat!("FDBase-Edge/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| EdgeError::Discovery(format!("failed to build loopback HTTP client: {e}")))
}

fn shared_loopback_http_client() -> Option<reqwest::Client> {
    LOOPBACK_HTTP_CLIENT
        .get_or_init(|| {
            build_loopback_http_client(Duration::from_millis(DEFAULT_LOCAL_MODEL_PROBE_TIMEOUT_MS))
                .ok()
        })
        .clone()
}

const SCRUBBED_PROBE_ENV_KEYS: &[&str] = &[
    "DATABASE_URL",
    "FDBASE_DATABASE_URL",
    "FDBASE_DATABASE_DIRECT_URL",
    "FDBASE_MASTER_KEY",
    "FDBASE_IPC_TOKEN",
    "FDBASE_EDGE_TOKEN",
    "FDBASE_NODE_TOKEN",
    "FDBASE_API_TOKEN",
    "FDBASE_TOKEN",
    "FDBASE_PAT",
    "FDBASE_SERVER_TOKEN",
    "FDBASE_REFRESH_TOKEN",
    "FDBASE_SESSION_TOKEN",
    "FDBASE_SECRET",
    "FDBASE_SECRET_KEY",
    "FDBASE_ENCRYPTION_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_OAUTH_TOKEN",
];

/// Returns true if `key` matches an FDBase credential or generic secret env pattern that
/// must never be inherited by or injected into spawned child processes.
/// Intentionally preserves non-secret FDBase config vars (e.g. `FDBASE_TRACE_ID`,
/// `FDBASE_SERVER_URL`) and third-party model API keys (`*_API_KEY`).
pub fn is_scrubbed_secret_env_key(key: &str) -> bool {
    let up = key.trim().to_ascii_uppercase();
    if SCRUBBED_PROBE_ENV_KEYS.contains(&up.as_str()) {
        return true;
    }
    if up.starts_with("FDBASE_")
        && (up.ends_with("_TOKEN")
            || up.ends_with("_SECRET")
            || up.ends_with("_KEY")
            || up.ends_with("_PASSWORD")
            || up.ends_with("_PAT"))
    {
        return true;
    }
    up.ends_with("_SECRET") || up.ends_with("_SECRET_KEY")
}

const MAX_CLI_PROBE_OUTPUT_BYTES: u64 = 64 * 1024;
const MAX_LOCAL_MODEL_PROBE_RESPONSE_BYTES: usize = 1024 * 1024;

/// Canonical deny-list of dangerous environment variable keys that must never be injected into
/// spawned local CLI harness child processes (covers dynamic linker hijacking, interpreter
/// startup hooks, shell/git command injection, TLS/proxy hijacking, and ADR-08 / DB secrets).
pub const FORBIDDEN_HARNESS_ENV_KEYS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FORCE_FLAT_NAMESPACE",
    "DYLD_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "ELECTRON_RUN_AS_NODE",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT",
    "BASH_ENV",
    "ZDOTDIR",
    "ENV",
    "IFS",
    "GIT_SSH_COMMAND",
    "GIT_EXEC_PATH",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_OAUTH_TOKEN",
    "DATABASE_URL",
    "FDBASE_DATABASE_URL",
    "FDBASE_DATABASE_DIRECT_URL",
    "FDBASE_MASTER_KEY",
    "FDBASE_IPC_TOKEN",
    "FDBASE_EDGE_TOKEN",
    "FDBASE_NODE_TOKEN",
    "FDBASE_API_TOKEN",
    "FDBASE_TOKEN",
    "FDBASE_PAT",
    "FDBASE_SERVER_TOKEN",
    "FDBASE_REFRESH_TOKEN",
    "FDBASE_SESSION_TOKEN",
    "FDBASE_SECRET",
    "FDBASE_SECRET_KEY",
    "FDBASE_ENCRYPTION_KEY",
];

/// Returns true if `key` is forbidden for caller-supplied harness environment overrides.
pub fn is_forbidden_env_key(key: &str) -> bool {
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'=')
    {
        return true;
    }
    let up = trimmed.to_ascii_uppercase();
    FORBIDDEN_HARNESS_ENV_KEYS.contains(&up.as_str())
        || is_scrubbed_secret_env_key(&up)
        || up.starts_with("BASH_FUNC_")
        || up.starts_with("LD_")
        || up.starts_with("DYLD_")
}

/// Safely overlays caller-provided `extra_env` onto a sanitized base environment, dropping any
/// forbidden keys, `extra_scrub` keys, or control-character/oversized values.
pub fn apply_sanitized_extra_env(
    base: &mut HashMap<String, String>,
    extra_env: &HashMap<String, String>,
    extra_scrub: &[&str],
) {
    let extra_upper: HashSet<String> = extra_scrub.iter().map(|k| k.to_ascii_uppercase()).collect();
    for (k, v) in extra_env {
        if is_forbidden_env_key(k) {
            continue;
        }
        let up = k.to_ascii_uppercase();
        if extra_upper.contains(&up) {
            continue;
        }
        if v.len() > 4096 || v.bytes().any(|b| b < 0x20 || b == 0x7f) {
            continue;
        }
        base.insert(k.clone(), v.clone());
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalCliAgentSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub binary: &'static str,
    pub protocol: &'static str,
    pub version_args: &'static [&'static str],
    pub auth_status_args: &'static [&'static str],
    pub auth_marker_rel_paths: &'static [&'static str],
    pub auth_env_presence_vars: &'static [&'static str],
    pub capabilities: &'static [&'static str],
    pub byok_only_compliance: bool,
}

pub const LOCAL_CLI_AGENT_SPECS: &[LocalCliAgentSpec] = &[
    LocalCliAgentSpec {
        id: "pi",
        display_name: "Pi Coding Agent",
        binary: "pi",
        protocol: "pi-rpc",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".pi/agent/auth.json", ".pi/settings.json"],
        auth_env_presence_vars: &[
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "DEEPSEEK_API_KEY",
            "OPENROUTER_API_KEY",
        ],
        capabilities: &["streaming", "steer", "fork", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "codex",
        display_name: "OpenAI Codex CLI",
        binary: "codex",
        protocol: "codex-app-server",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".codex/auth.json"],
        auth_env_presence_vars: &["OPENAI_API_KEY", "CODEX_API_KEY"],
        capabilities: &["streaming", "app_server", "mcp", "byos_local"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "claude",
        display_name: "Claude Code CLI",
        binary: "claude",
        protocol: "cli",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[],
        auth_env_presence_vars: &["ANTHROPIC_API_KEY"],
        capabilities: &["streaming", "mcp", "byok_api_key_only"],
        byok_only_compliance: true,
    },
    LocalCliAgentSpec {
        id: "opencode",
        display_name: "OpenCode",
        binary: "opencode",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[
            ".local/share/opencode/auth.json",
            ".config/opencode/opencode.json",
        ],
        auth_env_presence_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "dsh",
        display_name: "DeepSeek Harness",
        binary: "dsh",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".dsh/settings.json", ".config/dsh/settings.json"],
        auth_env_presence_vars: &["DEEPSEEK_API_KEY", "OPENAI_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "goose",
        display_name: "Goose",
        binary: "goose",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".config/goose/config.yaml", ".config/goose/profiles.yaml"],
        auth_env_presence_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "gemini",
        display_name: "Gemini CLI",
        binary: "gemini",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".gemini/settings.json"],
        auth_env_presence_vars: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "qwen",
        display_name: "Qwen Code",
        binary: "qwen",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".qwen/settings.json"],
        auth_env_presence_vars: &["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "agy",
        display_name: "Google Antigravity CLI",
        binary: "agy",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &["login", "--status"],
        auth_marker_rel_paths: &[".gemini/antigravity-cli"],
        auth_env_presence_vars: &["GEMINI_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byos_local"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "omp",
        display_name: "Oh My Pi",
        binary: "omp",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".omp/auth.json", ".omp/settings.json"],
        auth_env_presence_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "cline",
        display_name: "Cline CLI",
        binary: "cline",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".cline/config.json"],
        auth_env_presence_vars: &["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "codex-acp",
        display_name: "Codex ACP Bridge",
        binary: "codex-acp",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[".codex/auth.json"],
        auth_env_presence_vars: &["OPENAI_API_KEY", "CODEX_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byos_local"],
        byok_only_compliance: false,
    },
    LocalCliAgentSpec {
        id: "claude-agent-acp",
        display_name: "Claude Agent ACP",
        binary: "claude-agent-acp",
        protocol: "acp-stdio",
        version_args: &["--version"],
        auth_status_args: &[],
        auth_marker_rel_paths: &[],
        auth_env_presence_vars: &["ANTHROPIC_API_KEY"],
        capabilities: &["streaming", "acp", "mcp", "byok_api_key_only"],
        byok_only_compliance: true,
    },
];

pub fn get_cli_agent_spec(id: &str) -> Option<&'static LocalCliAgentSpec> {
    LOCAL_CLI_AGENT_SPECS.iter().find(|s| s.id == id)
}

#[derive(Debug, Clone, Copy)]
pub struct LocalModelServerSpec {
    pub engine: &'static str,
    pub display_name: &'static str,
    pub base_url: &'static str,
    pub probe_path: &'static str,
    pub protocol: &'static str,
}

pub const LOCAL_MODEL_SERVER_SPECS: &[LocalModelServerSpec] = &[
    LocalModelServerSpec {
        engine: "ollama",
        display_name: "Ollama",
        base_url: "http://127.0.0.1:11434",
        probe_path: "/api/tags",
        protocol: "ollama",
    },
    LocalModelServerSpec {
        engine: "lmstudio",
        display_name: "LM Studio",
        base_url: "http://127.0.0.1:1234",
        probe_path: "/v1/models",
        protocol: "openai",
    },
    LocalModelServerSpec {
        engine: "vllm",
        display_name: "vLLM",
        base_url: "http://127.0.0.1:8000",
        probe_path: "/v1/models",
        protocol: "openai",
    },
    LocalModelServerSpec {
        engine: "mlx",
        display_name: "MLX LM",
        base_url: "http://127.0.0.1:8080",
        probe_path: "/v1/models",
        protocol: "openai",
    },
    LocalModelServerSpec {
        engine: LOCAL_ASR_ENGINE_ID,
        display_name: "FDBase Local ASR (ext-local-asr)",
        base_url: DEFAULT_LOCAL_ASR_BASE_URL,
        probe_path: "/healthz",
        protocol: "local_asr",
    },
];

pub fn get_local_model_server_spec(engine: &str) -> Option<&'static LocalModelServerSpec> {
    LOCAL_MODEL_SERVER_SPECS.iter().find(|s| s.engine == engine)
}

/// Resolves the loopback base URL for an allowlisted local model/ASR server.
/// - For `ollama`, honors a loopback-validated `OLLAMA_HOST` override.
/// - For `ext-local-asr`, honors loopback-validated `FDBASE_LOCAL_ASR_URL` or `LOCAL_ASR_HOST`.
pub fn resolve_local_model_base_url(spec: &LocalModelServerSpec) -> String {
    let env_override = if spec.engine == "ollama" {
        std::env::var("OLLAMA_HOST").ok()
    } else if spec.engine == LOCAL_ASR_ENGINE_ID {
        std::env::var("FDBASE_LOCAL_ASR_URL")
            .ok()
            .or_else(|| std::env::var("LOCAL_ASR_HOST").ok())
    } else {
        None
    };
    if let Some(raw) = env_override {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            let candidate = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                trimmed.to_string()
            } else {
                format!("http://{trimmed}")
            };
            if assert_loopback_url(&candidate).is_ok() {
                return candidate;
            }
        }
    }
    spec.base_url.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredCliAgent {
    pub id: String,
    pub display_name: String,
    pub binary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub protocol: String,
    pub auth_ready: bool,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredLocalModelDetail {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredLocalModelServer {
    pub engine: String,
    pub base_url: String,
    pub probe_url: String,
    pub protocol: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    pub models: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_details: Option<Vec<DiscoveredLocalModelDetail>>,
}

/// Health & capability probe snapshot for a local zero-cost ASR runtime (`ext-local-asr`
/// loopback daemon and/or on-demand `local-asr` CLI binary).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredLocalAsr {
    pub engine: String,
    pub available: bool,
    pub http_online: bool,
    pub base_url: String,
    pub probe_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    pub cli_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalIntelligenceDiscoveryResult {
    pub discovered_at: String,
    pub installed_agents: Vec<DiscoveredCliAgent>,
    pub cli_agents: Vec<DiscoveredCliAgent>,
    pub local_models: Vec<DiscoveredLocalModelServer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_asr: Option<DiscoveredLocalAsr>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredMdnsService {
    pub fullname: String,
    pub hostname: String,
    pub port: u16,
    pub addresses: Vec<String>,
    pub url: String,
    pub properties: HashMap<String, String>,
}

/// Discovers FDBase servers advertising `_fdbase._tcp.local.` via mDNS-SD for `duration`.
pub async fn discover_lan_fdbase_services(
    duration: Duration,
) -> EdgeResult<Vec<DiscoveredMdnsService>> {
    let bounded = duration.clamp(Duration::from_millis(200), Duration::from_secs(10));
    tokio::task::spawn_blocking(move || discover_lan_fdbase_services_blocking(bounded))
        .await
        .map_err(|e| EdgeError::Discovery(format!("mDNS discovery task failed: {e}")))?
}

fn discover_lan_fdbase_services_blocking(
    duration: Duration,
) -> EdgeResult<Vec<DiscoveredMdnsService>> {
    let daemon = ServiceDaemon::new()
        .map_err(|e| EdgeError::Discovery(format!("mDNS daemon init failed: {e}")))?;
    let receiver = daemon
        .browse(MDNS_FDBASE_SERVICE_TYPE)
        .map_err(|e| EdgeError::Discovery(format!("mDNS browse failed: {e}")))?;

    let deadline = Instant::now() + duration;
    let mut found: HashMap<String, DiscoveredMdnsService> = HashMap::new();

    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(remaining.min(Duration::from_millis(200))) {
            Ok(ServiceEvent::ServiceResolved(info)) => {
                let fullname = info.get_fullname().to_string();
                let hostname = info.get_hostname().trim_end_matches('.').to_string();
                let port = info.get_port();
                let mut addresses: Vec<String> = info
                    .get_addresses()
                    .iter()
                    .map(ToString::to_string)
                    .collect();
                addresses.sort();
                let mut properties = HashMap::new();
                for prop in info.get_properties().iter() {
                    properties.insert(prop.key().to_string(), prop.val_str().to_string());
                }
                let scheme = properties
                    .get("scheme")
                    .or_else(|| properties.get("proto"))
                    .map(|s| s.as_str())
                    .filter(|s| *s == "https" || *s == "http")
                    .unwrap_or("http");
                let host_for_url = addresses
                    .iter()
                    .find(|a| !a.contains(':'))
                    .cloned()
                    .unwrap_or_else(|| hostname.clone());
                let url = format!("{scheme}://{host_for_url}:{port}");
                found.insert(
                    fullname.clone(),
                    DiscoveredMdnsService {
                        fullname,
                        hostname,
                        port,
                        addresses,
                        url,
                        properties,
                    },
                );
            }
            Ok(_) => {}
            Err(_) => {}
        }
    }

    let _ = daemon.stop_browse(MDNS_FDBASE_SERVICE_TYPE);
    let _ = daemon.shutdown();

    let mut list: Vec<DiscoveredMdnsService> = found.into_values().collect();
    list.sort_by(|a, b| a.fullname.cmp(&b.fullname));
    Ok(list)
}

/// Extracts the `PATH` value enclosed between [`LOGIN_SHELL_PATH_START_SENTINEL`] and
/// [`LOGIN_SHELL_PATH_END_SENTINEL`] from noisy login-shell stdout.
pub fn extract_sentinel_path(stdout: &str) -> Option<String> {
    let start_idx = stdout.find(LOGIN_SHELL_PATH_START_SENTINEL)?;
    let after_start = &stdout[start_idx + LOGIN_SHELL_PATH_START_SENTINEL.len()..];
    let end_idx = after_start.find(LOGIN_SHELL_PATH_END_SENTINEL)?;
    let extracted = &after_start[..end_idx];
    if extracted.trim().is_empty() {
        return None;
    }
    Some(extracted.to_string())
}

/// Splits a raw `PATH` string into deduplicated, non-empty directory entries preserving order.
pub fn parse_deduped_path_dirs(raw_path: &str) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut dirs = Vec::new();
    for dir in std::env::split_paths(raw_path) {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    }
    dirs
}

#[cfg(unix)]
fn validate_login_shell_candidate(raw: &str) -> Option<(PathBuf, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
        || !trimmed.starts_with('/')
    {
        return None;
    }
    let candidate = Path::new(trimmed);
    let file_name = candidate.file_name().and_then(|n| n.to_str())?;
    if !matches!(file_name, "zsh" | "bash" | "fish" | "sh") {
        return None;
    }
    let canonical = std::fs::canonicalize(candidate).ok()?;
    if !is_executable_file(&canonical) {
        return None;
    }
    Some((canonical, file_name == "fish"))
}

#[cfg(unix)]
fn resolve_allowlisted_login_shell() -> Option<(PathBuf, bool)> {
    if let Ok(shell_env) = std::env::var("SHELL")
        && let Some(valid) = validate_login_shell_candidate(&shell_env)
    {
        return Some(valid);
    }
    for fallback in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if let Some(valid) = validate_login_shell_candidate(fallback) {
            return Some(valid);
        }
    }
    None
}

#[cfg(unix)]
fn login_shell_probe_disabled() -> bool {
    std::env::var("FDBASE_DISABLE_LOGIN_SHELL_PROBE")
        .ok()
        .is_some_and(|v| {
            let trimmed = v.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        })
}

#[cfg(unix)]
fn probe_login_shell_path_with_shell(
    shell_path: &Path,
    is_fish: bool,
    extra_env: &HashMap<String, String>,
    timeout: Duration,
) -> Vec<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command as StdCommand, Stdio};

    let probe_dir = std::env::temp_dir().join(format!(
        "fdbase-path-probe-{}",
        uuid::Uuid::new_v4().simple()
    ));
    if std::fs::create_dir_all(&probe_dir).is_err() {
        return Vec::new();
    }
    let _ = std::fs::set_permissions(&probe_dir, std::fs::Permissions::from_mode(0o700));
    let out_file = probe_dir.join("path.out");

    let probe_cmd = if is_fish {
        format!(
            "printf '{LOGIN_SHELL_PATH_START_SENTINEL}%s{LOGIN_SHELL_PATH_END_SENTINEL}' (string join ':' $PATH) > $FDBASE_PATH_PROBE_OUT"
        )
    } else {
        format!(
            "printf '{LOGIN_SHELL_PATH_START_SENTINEL}%s{LOGIN_SHELL_PATH_END_SENTINEL}' \"$PATH\" > \"$FDBASE_PATH_PROBE_OUT\""
        )
    };

    let mut sanitized_env = build_sanitized_env_raw(&[]);
    for (k, v) in extra_env {
        sanitized_env.insert(k.clone(), v.clone());
    }
    sanitized_env.insert(
        "FDBASE_PATH_PROBE_OUT".to_string(),
        out_file.to_string_lossy().to_string(),
    );

    let mut cmd = StdCommand::new(shell_path);
    // Use interactive login shell (`-i -l -c`) writing `$PATH` to a private 0700 temp file
    // with null stdio so background jobs in `.zshrc` (e.g. `sleep 30 &`) never hold a pipe FD open.
    cmd.args(["-i", "-l", "-c", &probe_cmd])
        .env_clear()
        .envs(&sanitized_env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let Ok(mut child) = cmd.spawn() else {
        let _ = std::fs::remove_dir_all(&probe_dir);
        return Vec::new();
    };

    let deadline = Instant::now() + timeout;
    let mut exited = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }

    let raw_bytes = if exited {
        std::fs::read(&out_file).unwrap_or_default()
    } else {
        Vec::new()
    };
    let _ = std::fs::remove_dir_all(&probe_dir);

    if raw_bytes.is_empty() {
        return Vec::new();
    }
    let bounded = &raw_bytes[..raw_bytes.len().min(MAX_LOGIN_SHELL_OUTPUT_BYTES)];
    let out_str = String::from_utf8_lossy(bounded);
    extract_sentinel_path(&out_str)
        .map(|raw| parse_deduped_path_dirs(&raw))
        .unwrap_or_default()
}

#[cfg(unix)]
fn probe_login_shell_path_uncached() -> Vec<PathBuf> {
    let Some((shell_path, is_fish)) = resolve_allowlisted_login_shell() else {
        return Vec::new();
    };
    probe_login_shell_path_with_shell(
        &shell_path,
        is_fish,
        &HashMap::new(),
        LOGIN_SHELL_PROBE_TIMEOUT,
    )
}

/// Reads User and Machine `Path` entries from the Windows Registry.
#[cfg(windows)]
fn probe_windows_registry_path() -> Vec<PathBuf> {
    use std::process::{Command as StdCommand, Stdio};

    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for key in [
        r"HKCU\Environment",
        r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
    ] {
        let Ok(output) = StdCommand::new("reg")
            .args(["query", key, "/v", "Path"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let trimmed = line.trim();
            if trimmed.to_ascii_lowercase().starts_with("path") {
                let mut parts = trimmed.splitn(3, char::is_whitespace);
                let _name = parts.next();
                let _ty = parts.next();
                if let Some(raw_val) = parts.next().map(str::trim) {
                    for dir in std::env::split_paths(raw_val) {
                        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
                            dirs.push(dir);
                        }
                    }
                }
            }
        }
    }
    dirs
}

/// Probes the user's allowlisted login shell for its `PATH` directories on Unix, cached for 5
/// minutes. On Windows, reads User/Machine `Path` from the Registry. Returns an empty vector
/// when `FDBASE_DISABLE_LOGIN_SHELL_PROBE=1`.
pub fn probe_login_shell_path() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        probe_windows_registry_path()
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        Vec::new()
    }
    #[cfg(unix)]
    {
        if login_shell_probe_disabled() {
            return Vec::new();
        }
        {
            let guard = login_shell_path_cache()
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((cached_at, ref dirs)) = *guard
                && cached_at.elapsed() < LOGIN_SHELL_PATH_CACHE_TTL
            {
                return dirs.clone();
            }
        }
        let probed = probe_login_shell_path_uncached();
        let mut guard = login_shell_path_cache()
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some((Instant::now(), probed.clone()));
        probed
    }
}

/// Parses a semver-like directory name (e.g. `v22.1.0`, `v9.11.2`, `20.14.0-rc.1`) into a
/// numeric `(major, minor, patch)` tuple for descending version comparison.
fn parse_semver_tuple(name: &str) -> Option<(u64, u64, u64)> {
    let stripped = name.trim().strip_prefix('v').unwrap_or(name.trim());
    let core = stripped.split(['-', '+']).next().unwrap_or(stripped);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

/// Discovers `~/.nvm/versions/node/*/bin` directories sorted by numeric semver descending
/// (so `v22.1.0` strictly precedes `v9.11.2`).
pub(crate) fn collect_nvm_node_bin_dirs(home_dir: &Path) -> Vec<PathBuf> {
    let node_versions_dir = home_dir.join(".nvm").join("versions").join("node");
    let Ok(entries) = std::fs::read_dir(&node_versions_dir) else {
        return Vec::new();
    };
    let mut versions: Vec<((u64, u64, u64), String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let bin_dir = entry.path().join("bin");
        if let Some(semver) = parse_semver_tuple(&name) {
            versions.push((semver, name, bin_dir));
        }
    }
    versions.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    versions.into_iter().map(|(_, _, p)| p).collect()
}

/// Collects expanded well-known developer tool directories (Homebrew, nvm, pnpm, volta, fnm,
/// mise, asdf, bun, cargo, local bin, go bin).
pub(crate) fn collect_well_known_dirs(home_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(unix)]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            out.push(PathBuf::from(extra));
        }
        if let Some(home) = home_dir {
            out.extend(collect_nvm_node_bin_dirs(home));
            for rel in [
                "Library/pnpm",
                ".local/share/pnpm",
                ".volta/bin",
                ".fnm/current/bin",
                ".local/share/mise/shims",
                ".asdf/shims",
                ".bun/bin",
                ".cargo/bin",
                ".local/bin",
                "go/bin",
            ] {
                out.push(home.join(rel));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(home) = home_dir {
            for rel in [
                r"AppData\Local\pnpm",
                r".volta\bin",
                r".bun\bin",
                r".cargo\bin",
                r"go\bin",
            ] {
                out.push(home.join(rel));
            }
        }
    }
    #[cfg(all(not(unix), not(windows)))]
    let _ = home_dir;
    out
}

/// Merges PATH directories in strict 5-level hydration order:
/// 1. `FDBASE_PATH_FIRST`
/// 2. Login shell / Registry PATH (strictly before process `/usr/bin`)
/// 3. Current process `PATH`
/// 4. Expanded well-known developer tool directories
pub(crate) fn merge_hydrated_path_dirs(
    path_first: Vec<PathBuf>,
    login_shell: Vec<PathBuf>,
    process_path: Vec<PathBuf>,
    well_known: Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs.push(p);
        }
    };

    for p in path_first {
        push_unique(p);
    }
    for p in login_shell {
        push_unique(p);
    }
    for p in process_path {
        push_unique(p);
    }
    for p in well_known {
        push_unique(p);
    }
    dirs
}

pub(crate) fn collect_path_search_dirs(home_dir: Option<&Path>) -> Vec<PathBuf> {
    let path_first = std::env::var_os("FDBASE_PATH_FIRST")
        .map(|v| std::env::split_paths(&v).collect::<Vec<_>>())
        .unwrap_or_default();
    let login_shell = probe_login_shell_path();
    let process_path = std::env::var_os("PATH")
        .map(|v| std::env::split_paths(&v).collect::<Vec<_>>())
        .unwrap_or_default();
    let well_known = collect_well_known_dirs(home_dir);
    merge_hydrated_path_dirs(path_first, login_shell, process_path, well_known)
}

pub(crate) fn resolve_binary_in_dirs(binary_name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if binary_name.is_empty()
        || binary_name.contains('/')
        || binary_name.contains('\\')
        || binary_name.contains("..")
        || binary_name.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }

    #[cfg(windows)]
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".EXE;.CMD;.BAT".to_string())
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    #[cfg(not(windows))]
    let exts = vec![String::new()];

    for dir in dirs {
        for ext in &exts {
            let candidate = dir.join(format!("{binary_name}{ext}"));
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolves an allowlisted binary name directly on `PATH` using filesystem checks only
/// (zero shell execution, rejects separators and traversal).
pub fn resolve_binary_in_path(binary_name: &str) -> Option<PathBuf> {
    let home = home_dir_fallback();
    let dirs = collect_path_search_dirs(home.as_deref());
    resolve_binary_in_dirs(binary_name, &dirs)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// Pure-std home directory resolution (zero `dirs`/`option-ext` MPL-2.0 dependency).
pub fn home_dir_fallback() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Pure-std platform config directory for FDBase Edge (zero `dirs`/`option-ext` MPL-2.0).
pub fn default_edge_data_dir() -> PathBuf {
    if let Some(explicit) = std::env::var_os("FDBASE_EDGE_DIR") {
        let p = PathBuf::from(explicit);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = home_dir_fallback() {
        return home
            .join("Library")
            .join("Application Support")
            .join("fdbase-edge");
    }
    #[cfg(target_os = "windows")]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return PathBuf::from(appdata).join("fdbase-edge");
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("fdbase-edge");
    }
    if let Some(home) = home_dir_fallback() {
        return home.join(".config").join("fdbase-edge");
    }
    PathBuf::from(".fdbase-edge")
}

/// Returns a raw sanitized copy of the current process environment without triggering PATH
/// hydration (used internally by the login-shell probe itself to avoid recursion).
fn build_sanitized_env_raw(extra_scrub: &[&str]) -> HashMap<String, String> {
    let extra_upper: HashSet<String> = extra_scrub.iter().map(|k| k.to_ascii_uppercase()).collect();
    std::env::vars()
        .filter(|(k, _)| {
            let up = k.to_ascii_uppercase();
            !is_scrubbed_secret_env_key(&up) && !extra_upper.contains(&up)
        })
        .collect()
}

/// Returns a sanitized copy of the current process environment with sensitive keys scrubbed
/// and `PATH` hydrated via the 5-level discovery order (written back for child processes).
pub fn build_sanitized_env(extra_scrub: &[&str]) -> HashMap<String, String> {
    let mut env = build_sanitized_env_raw(extra_scrub);
    let home = home_dir_fallback();
    let dirs = collect_path_search_dirs(home.as_deref());
    if !dirs.is_empty()
        && let Ok(joined) = std::env::join_paths(&dirs)
    {
        env.insert("PATH".to_string(), joined.to_string_lossy().to_string());
    }
    env
}

/// Clears the 60s in-memory discovery cache so the next call probes fresh host state.
pub async fn invalidate_discovery_cache() {
    *discovery_cache().write().await = None;
}

/// Returns the cached local intelligence discovery snapshot if warm, without triggering probes.
pub async fn cached_local_intelligence_snapshot() -> Option<LocalIntelligenceDiscoveryResult> {
    let guard = discovery_cache().read().await;
    guard
        .as_ref()
        .filter(|(cached_at, _)| cached_at.elapsed() < DEFAULT_DISCOVERY_CACHE_TTL)
        .map(|(_, result)| result.clone())
}

/// Probes all allowlisted local CLI agents on `PATH` and loopback local LLM servers.
/// Uses a 60s in-memory TTL cache; call `discover_local_intelligence_with_options(true)` to bypass.
pub async fn discover_local_intelligence() -> LocalIntelligenceDiscoveryResult {
    discover_local_intelligence_with_options(false).await
}

/// Probes all allowlisted local CLI agents and loopback LLM servers concurrently via `join_all`,
/// backed by a 60s in-memory TTL cache (bypassable via `force_refresh = true`).
pub async fn discover_local_intelligence_with_options(
    force_refresh: bool,
) -> LocalIntelligenceDiscoveryResult {
    if !force_refresh {
        let guard = discovery_cache().read().await;
        if let Some((cached_at, ref cached_result)) = *guard
            && cached_at.elapsed() < DEFAULT_DISCOVERY_CACHE_TTL
        {
            return cached_result.clone();
        }
    }

    let home = home_dir_fallback();
    let search_dirs = collect_path_search_dirs(home.as_deref());
    let sanitized_env = build_sanitized_env(&[]);
    let loopback_client = shared_loopback_http_client();

    let cli_futs = LOCAL_CLI_AGENT_SPECS
        .iter()
        .map(|spec| probe_single_cli_agent(spec, &search_dirs, &sanitized_env, home.as_deref()));

    let model_futs = LOCAL_MODEL_SERVER_SPECS.iter().map(|spec| {
        let client = loopback_client.clone();
        async move {
            match client {
                Some(ref c) => probe_local_model_server(spec, c).await,
                None => {
                    let base_url = resolve_local_model_base_url(spec);
                    let probe_url = format!("{base_url}{}", spec.probe_path);
                    DiscoveredLocalModelServer {
                        engine: spec.engine.to_string(),
                        base_url,
                        probe_url,
                        protocol: spec.protocol.to_string(),
                        status: "unreachable".to_string(),
                        latency_ms: None,
                        models: Vec::new(),
                        model_details: None,
                    }
                }
            }
        }
    });

    let asr_cli_fut = probe_local_asr_cli(&search_dirs, &sanitized_env);

    let (cli_agents, local_models, (cli_available, cli_path, cli_version)) =
        tokio::join!(join_all(cli_futs), join_all(model_futs), asr_cli_fut);
    let installed_agents = cli_agents.iter().filter(|a| a.available).cloned().collect();

    let local_asr = local_models
        .iter()
        .find(|m| m.engine == LOCAL_ASR_ENGINE_ID)
        .map(|srv| {
            let http_online = srv.status == "online";
            let mut capabilities = Vec::new();
            if http_online || cli_available {
                capabilities.push("local_asr.transcribe".to_string());
                capabilities.push("asr.transcribe".to_string());
                capabilities.push("asr.reprocess".to_string());
            }
            DiscoveredLocalAsr {
                engine: LOCAL_ASR_ENGINE_ID.to_string(),
                available: http_online || cli_available,
                http_online,
                base_url: srv.base_url.clone(),
                probe_url: srv.probe_url.clone(),
                latency_ms: srv.latency_ms,
                cli_available,
                cli_path,
                cli_version,
                models: srv.models.clone(),
                capabilities,
            }
        });

    let result = LocalIntelligenceDiscoveryResult {
        discovered_at: Utc::now().to_rfc3339(),
        installed_agents,
        cli_agents,
        local_models,
        local_asr,
    };

    *discovery_cache().write().await = Some((Instant::now(), result.clone()));
    result
}

async fn resolve_binary_in_dirs_async(binary_name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if binary_name.is_empty()
        || binary_name.contains('/')
        || binary_name.contains('\\')
        || binary_name.contains("..")
        || binary_name.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }

    #[cfg(windows)]
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".EXE;.CMD;.BAT".to_string())
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    #[cfg(not(windows))]
    let exts = vec![String::new()];

    for dir in dirs {
        for ext in &exts {
            let candidate = dir.join(format!("{binary_name}{ext}"));
            if is_executable_file_async(&candidate).await {
                return Some(candidate);
            }
        }
    }
    None
}

async fn is_executable_file_async(path: &Path) -> bool {
    let Ok(meta) = tokio::fs::metadata(path).await else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

async fn probe_single_cli_agent(
    spec: &LocalCliAgentSpec,
    search_dirs: &[PathBuf],
    sanitized_env: &HashMap<String, String>,
    home_dir: Option<&Path>,
) -> DiscoveredCliAgent {
    let Some(resolved) = resolve_binary_in_dirs_async(spec.binary, search_dirs).await else {
        return DiscoveredCliAgent {
            id: spec.id.to_string(),
            display_name: spec.display_name.to_string(),
            binary: spec.binary.to_string(),
            resolved_path: None,
            available: false,
            version: None,
            protocol: spec.protocol.to_string(),
            auth_ready: false,
            capabilities: spec.capabilities.iter().map(|s| (*s).to_string()).collect(),
        };
    };

    let version = probe_cli_version(&resolved, spec.version_args, sanitized_env).await;
    let auth_ready =
        detect_auth_ready(spec, &resolved, version.is_some(), sanitized_env, home_dir).await;

    DiscoveredCliAgent {
        id: spec.id.to_string(),
        display_name: spec.display_name.to_string(),
        binary: spec.binary.to_string(),
        resolved_path: Some(resolved.to_string_lossy().to_string()),
        available: true,
        version,
        protocol: spec.protocol.to_string(),
        auth_ready,
        capabilities: spec.capabilities.iter().map(|s| (*s).to_string()).collect(),
    }
}

async fn probe_cli_version(
    binary: &Path,
    args: &[&str],
    env: &HashMap<String, String>,
) -> Option<String> {
    use tokio::io::AsyncReadExt;

    let mut cmd = Command::new(binary);
    cmd.args(args)
        .env_clear()
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let res = tokio::time::timeout(
        Duration::from_millis(DEFAULT_CLI_PROBE_TIMEOUT_MS),
        async move {
            let read_bounded = |stream: Option<tokio::process::ChildStdout>| async move {
                let mut buf = Vec::new();
                if let Some(s) = stream {
                    let _ = s
                        .take(MAX_CLI_PROBE_OUTPUT_BYTES)
                        .read_to_end(&mut buf)
                        .await;
                }
                buf
            };
            let read_err_bounded = |stream: Option<tokio::process::ChildStderr>| async move {
                let mut buf = Vec::new();
                if let Some(s) = stream {
                    let _ = s
                        .take(MAX_CLI_PROBE_OUTPUT_BYTES)
                        .read_to_end(&mut buf)
                        .await;
                }
                buf
            };
            let (out_bytes, err_bytes, _) =
                tokio::join!(read_bounded(stdout), read_err_bounded(stderr), child.wait());
            (out_bytes, err_bytes)
        },
    )
    .await
    .ok()?;

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&res.0),
        String::from_utf8_lossy(&res.1)
    );
    combined
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(64).collect())
}

async fn detect_auth_ready(
    spec: &LocalCliAgentSpec,
    binary: &Path,
    version_ok: bool,
    env: &HashMap<String, String>,
    home_dir: Option<&Path>,
) -> bool {
    if spec
        .auth_env_presence_vars
        .iter()
        .any(|k| env.get(*k).is_some_and(|v| !v.trim().is_empty()))
    {
        return true;
    }
    if spec.byok_only_compliance {
        return false;
    }
    if !spec.auth_status_args.is_empty() && version_ok {
        let mut cmd = Command::new(binary);
        cmd.args(spec.auth_status_args)
            .env_clear()
            .envs(env)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        if let Ok(Ok(status)) = tokio::time::timeout(
            Duration::from_millis(DEFAULT_CLI_PROBE_TIMEOUT_MS),
            cmd.status(),
        )
        .await
        {
            return status.success();
        }
        return false;
    }
    if let Some(home) = home_dir {
        for rel in spec.auth_marker_rel_paths {
            if let Ok(meta) = tokio::fs::metadata(home.join(rel)).await
                && (meta.is_dir() || (meta.is_file() && meta.len() > 0))
            {
                return true;
            }
        }
    }
    false
}

async fn probe_local_model_server(
    spec: &LocalModelServerSpec,
    client: &reqwest::Client,
) -> DiscoveredLocalModelServer {
    let base_url = resolve_local_model_base_url(spec);
    let probe_url = format!("{base_url}{}", spec.probe_path);
    if assert_loopback_url(&probe_url).is_err() {
        return DiscoveredLocalModelServer {
            engine: spec.engine.to_string(),
            base_url,
            probe_url,
            protocol: spec.protocol.to_string(),
            status: "unreachable".to_string(),
            latency_ms: None,
            models: Vec::new(),
            model_details: None,
        };
    }

    let started = Instant::now();
    let (probe_url, resp) = match client.get(&probe_url).send().await {
        Ok(r) if r.status().is_success() => (probe_url, r),
        _ if spec.protocol == "local_asr" => {
            let fallback_path = if spec.probe_path == "/healthz" {
                "/health"
            } else {
                "/healthz"
            };
            let fallback_url = format!("{base_url}{fallback_path}");
            match client.get(&fallback_url).send().await {
                Ok(r) if r.status().is_success() => (fallback_url, r),
                _ => {
                    return DiscoveredLocalModelServer {
                        engine: spec.engine.to_string(),
                        base_url,
                        probe_url,
                        protocol: spec.protocol.to_string(),
                        status: "unreachable".to_string(),
                        latency_ms: None,
                        models: Vec::new(),
                        model_details: None,
                    };
                }
            }
        }
        _ => {
            return DiscoveredLocalModelServer {
                engine: spec.engine.to_string(),
                base_url,
                probe_url,
                protocol: spec.protocol.to_string(),
                status: "unreachable".to_string(),
                latency_ms: None,
                models: Vec::new(),
                model_details: None,
            };
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    let Ok(raw_body) =
        crate::compute_node::read_reqwest_body_bounded(resp, MAX_LOCAL_MODEL_PROBE_RESPONSE_BYTES)
            .await
    else {
        return DiscoveredLocalModelServer {
            engine: spec.engine.to_string(),
            base_url,
            probe_url,
            protocol: spec.protocol.to_string(),
            status: "unreachable".to_string(),
            latency_ms: None,
            models: Vec::new(),
            model_details: None,
        };
    };
    let Ok(payload) = serde_json::from_slice::<serde_json::Value>(&raw_body) else {
        return DiscoveredLocalModelServer {
            engine: spec.engine.to_string(),
            base_url,
            probe_url,
            protocol: spec.protocol.to_string(),
            status: "unreachable".to_string(),
            latency_ms: None,
            models: Vec::new(),
            model_details: None,
        };
    };

    if spec.protocol == "ollama" {
        if let Some(details) = parse_ollama_tags_details(&payload) {
            let models = details.iter().map(|d| d.name.clone()).collect();
            return DiscoveredLocalModelServer {
                engine: spec.engine.to_string(),
                base_url,
                probe_url,
                protocol: spec.protocol.to_string(),
                status: "online".to_string(),
                latency_ms: Some(latency_ms),
                models,
                model_details: Some(details),
            };
        }
    } else if spec.protocol == "local_asr" {
        if let Some(models) = parse_local_asr_health(&payload) {
            return DiscoveredLocalModelServer {
                engine: spec.engine.to_string(),
                base_url,
                probe_url,
                protocol: spec.protocol.to_string(),
                status: "online".to_string(),
                latency_ms: Some(latency_ms),
                models,
                model_details: None,
            };
        }
    } else if let Some(models) = parse_openai_models_list(&payload) {
        return DiscoveredLocalModelServer {
            engine: spec.engine.to_string(),
            base_url,
            probe_url,
            protocol: spec.protocol.to_string(),
            status: "online".to_string(),
            latency_ms: Some(latency_ms),
            models,
            model_details: None,
        };
    }

    DiscoveredLocalModelServer {
        engine: spec.engine.to_string(),
        base_url,
        probe_url,
        protocol: spec.protocol.to_string(),
        status: "unreachable".to_string(),
        latency_ms: None,
        models: Vec::new(),
        model_details: None,
    }
}

pub fn parse_ollama_tags_details(
    payload: &serde_json::Value,
) -> Option<Vec<DiscoveredLocalModelDetail>> {
    let arr = payload.get("models")?.as_array()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let name = item
            .get("name")
            .or_else(|| item.get("model"))
            .and_then(|v| v.as_str())?
            .trim()
            .to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        let sub = item.get("details");
        out.push(DiscoveredLocalModelDetail {
            name,
            size_bytes: item.get("size").and_then(|v| v.as_u64()),
            parameter_size: sub
                .and_then(|d| d.get("parameter_size"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            quantization: sub
                .and_then(|d| d.get("quantization_level"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            family: sub
                .and_then(|d| d.get("family"))
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            modified_at: item
                .get("modified_at")
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
        });
    }
    Some(out)
}

pub fn parse_openai_models_list(payload: &serde_json::Value) -> Option<Vec<String>> {
    let arr = payload
        .get("data")
        .or_else(|| payload.get("models"))?
        .as_array()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let name = if let Some(s) = item.as_str() {
            s.trim().to_string()
        } else {
            item.get("id")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string()
        };
        if !name.is_empty() && seen.insert(name.clone()) {
            out.push(name);
        }
    }
    Some(out)
}

async fn probe_local_asr_cli(
    search_dirs: &[PathBuf],
    sanitized_env: &HashMap<String, String>,
) -> (bool, Option<String>, Option<String>) {
    let Some(resolved) = resolve_binary_in_dirs_async(LOCAL_ASR_CLI_BINARY, search_dirs).await
    else {
        return (false, None, None);
    };
    let version = probe_cli_version(&resolved, &["--version"], sanitized_env).await;
    (true, Some(resolved.to_string_lossy().to_string()), version)
}

/// Parses loopback `ext-local-asr` `/healthz`, `/health`, or `/v1/models` JSON responses.
/// Returns `Some(models)` when the endpoint reports healthy status (`healthy: true`, `ok: true`,
/// `status: "ok"|"healthy"|"ready"|"online"`, or `state: "ready"|"ok"|"healthy"|"online"`).
pub fn parse_local_asr_health(payload: &serde_json::Value) -> Option<Vec<String>> {
    let obj = payload.as_object()?;
    if let Some(ok_val) = obj.get("ok").filter(|v| !v.is_null())
        && ok_val.as_bool() != Some(true)
    {
        return None;
    }
    if let Some(healthy_val) = obj.get("healthy").filter(|v| !v.is_null())
        && healthy_val.as_bool() != Some(true)
    {
        return None;
    }
    if let Some(status_val) = obj.get("status").filter(|v| !v.is_null()) {
        let status = status_val.as_str()?;
        let low = status.trim().to_ascii_lowercase();
        if !matches!(low.as_str(), "ok" | "healthy" | "ready" | "online") {
            return None;
        }
    }
    if let Some(state_val) = obj.get("state").filter(|v| !v.is_null()) {
        let state = state_val.as_str()?;
        let low = state.trim().to_ascii_lowercase();
        if !matches!(low.as_str(), "ready" | "ok" | "healthy" | "online") {
            return None;
        }
    }
    if let Some(models) = parse_openai_models_list(payload)
        && !models.is_empty()
    {
        return Some(models);
    }
    if let Some(single) = obj
        .get("model")
        .or_else(|| obj.get("default_model"))
        .or_else(|| obj.get("asr_model"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(vec![single.to_string()]);
    }
    // Healthy minimal `/healthz` or `/health` payload
    // (e.g. `{"healthy":true,"state":"ready","plugin_slug":"ext-local-asr"}` or `{"status":"ok"}`)
    if obj.contains_key("healthy")
        || obj.contains_key("state")
        || obj.contains_key("status")
        || obj.contains_key("ok")
        || obj.contains_key("engine")
        || obj.contains_key("plugin_slug")
    {
        return Some(vec!["local-asr".to_string()]);
    }
    None
}

/// Directly probes a loopback `ext-local-asr` HTTP endpoint for health and advertised ASR models.
/// Tries `/healthz` first (aligned with `ext-local-asr` manifest) and falls back to `/health`.
/// Strictly enforces loopback-only SSRF validation before making any network request.
pub async fn probe_local_asr_endpoint(base_url: &str) -> EdgeResult<DiscoveredLocalModelServer> {
    let clean_base = base_url.trim().trim_end_matches('/');
    let probe_url = format!("{clean_base}/healthz");
    assert_loopback_url(&probe_url)?;
    let client = shared_loopback_http_client()
        .ok_or_else(|| EdgeError::Discovery("loopback HTTP client unavailable".to_string()))?;
    let started = Instant::now();
    let (effective_probe_url, resp) = match client.get(&probe_url).send().await {
        Ok(r) if r.status().is_success() => (probe_url.clone(), r),
        _ => {
            let fallback_url = format!("{clean_base}/health");
            match client.get(&fallback_url).send().await {
                Ok(r) if r.status().is_success() => (fallback_url, r),
                _ => {
                    return Ok(DiscoveredLocalModelServer {
                        engine: LOCAL_ASR_ENGINE_ID.to_string(),
                        base_url: clean_base.to_string(),
                        probe_url,
                        protocol: "local_asr".to_string(),
                        status: "unreachable".to_string(),
                        latency_ms: None,
                        models: Vec::new(),
                        model_details: None,
                    });
                }
            }
        }
    };
    let probe_url = effective_probe_url;
    let latency_ms = started.elapsed().as_millis() as u64;
    let Ok(raw_body) =
        crate::compute_node::read_reqwest_body_bounded(resp, MAX_LOCAL_MODEL_PROBE_RESPONSE_BYTES)
            .await
    else {
        return Ok(DiscoveredLocalModelServer {
            engine: LOCAL_ASR_ENGINE_ID.to_string(),
            base_url: clean_base.to_string(),
            probe_url,
            protocol: "local_asr".to_string(),
            status: "unreachable".to_string(),
            latency_ms: None,
            models: Vec::new(),
            model_details: None,
        });
    };
    let models = serde_json::from_slice::<serde_json::Value>(&raw_body)
        .ok()
        .and_then(|v| parse_local_asr_health(&v));
    match models {
        Some(models) => Ok(DiscoveredLocalModelServer {
            engine: LOCAL_ASR_ENGINE_ID.to_string(),
            base_url: clean_base.to_string(),
            probe_url,
            protocol: "local_asr".to_string(),
            status: "online".to_string(),
            latency_ms: Some(latency_ms),
            models,
            model_details: None,
        }),
        None => Ok(DiscoveredLocalModelServer {
            engine: LOCAL_ASR_ENGINE_ID.to_string(),
            base_url: clean_base.to_string(),
            probe_url,
            protocol: "local_asr".to_string(),
            status: "unreachable".to_string(),
            latency_ms: None,
            models: Vec::new(),
            model_details: None,
        }),
    }
}

/// Health status of a local CLI/ACP harness agent (`ZC-23`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliHealthStatus {
    Ready,
    Outdated,
    AuthMissing,
    NotInstalled,
}

/// Auth provenance classification distinguishing BYOK API keys from OAuth/session auth (`ZC-23`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliAuthKind {
    Builtin,
    ByokApiKey,
    OauthOrSession,
    NotConfigured,
}

/// Static version floor and remediation command metadata for known local CLI agents (`ZC-23`).
#[derive(Debug, Clone, Copy)]
pub struct CliAgentRemediationMeta {
    pub min_supported_version: Option<&'static str>,
    pub install_cmd: &'static str,
    pub upgrade_cmd: &'static str,
    pub byok_env_hint: Option<&'static str>,
}

/// Structured diagnostic snapshot for a local CLI / ACP harness agent (`ZC-23`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAgentDiagnostic {
    pub id: String,
    pub display_name: String,
    pub binary: String,
    pub protocol: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parsed_semver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_supported_version: Option<String>,
    pub is_outdated: bool,
    pub health_status: CliHealthStatus,
    pub auth_ready: bool,
    pub auth_kind: CliAuthKind,
    pub byok_only_compliance: bool,
    pub oauth_detected_but_blocked: bool,
    pub diagnostic_summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation_command: Option<String>,
    pub install_cmd: String,
    pub upgrade_cmd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byok_env_hint: Option<String>,
}

/// Extracts the first `(major, minor, patch)` semantic version tuple from noisy CLI `--version`
/// strings (e.g. `"claude 1.0.24 (Claude Code)"`, `"v2.1.0-beta.3"`, `"codex-cli 0.44"`).
pub fn parse_loose_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            // Skip version-like tokens embedded inside alphanumeric words unless preceded by 'v'/'V'
            let valid_prefix = start == 0
                || matches!(
                    bytes[start - 1],
                    b' ' | b'\t' | b'/' | b'-' | b'_' | b'(' | b'[' | b':'
                )
                || (matches!(bytes[start - 1], b'v' | b'V')
                    && (start == 1 || !bytes[start - 2].is_ascii_alphanumeric()));
            if valid_prefix {
                let mut cur = start;
                let mut nums: Vec<u64> = Vec::with_capacity(3);
                while cur < bytes.len() && nums.len() < 3 {
                    let num_start = cur;
                    while cur < bytes.len() && bytes[cur].is_ascii_digit() {
                        cur += 1;
                    }
                    if cur == num_start {
                        break;
                    }
                    if let Ok(val) = raw[num_start..cur].parse::<u64>() {
                        nums.push(val);
                    } else {
                        break;
                    }
                    if cur < bytes.len() && bytes[cur] == b'.' {
                        cur += 1;
                    } else {
                        break;
                    }
                }
                if nums.len() >= 2 {
                    let major = nums[0];
                    let minor = nums[1];
                    let patch = nums.get(2).copied().unwrap_or(0);
                    return Some((major, minor, patch));
                }
            }
        }
        i += 1;
    }
    None
}

/// Returns minimum supported version floor and copyable install/upgrade/BYOK commands for an agent.
pub fn cli_agent_remediation_meta(id: &str) -> CliAgentRemediationMeta {
    match id {
        "claude" => CliAgentRemediationMeta {
            min_supported_version: Some("1.0.20"),
            install_cmd: "npm install -g @anthropic-ai/claude-code",
            upgrade_cmd: "npm update -g @anthropic-ai/claude-code",
            byok_env_hint: Some("export ANTHROPIC_API_KEY=\"sk-ant-...\""),
        },
        "claude-agent-acp" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "npm install -g @zed-industries/claude-code-acp",
            upgrade_cmd: "npm update -g @zed-industries/claude-code-acp",
            byok_env_hint: Some("export ANTHROPIC_API_KEY=\"sk-ant-...\""),
        },
        "codex" => CliAgentRemediationMeta {
            min_supported_version: Some("0.40.0"),
            install_cmd: "npm install -g @openai/codex",
            upgrade_cmd: "npm update -g @openai/codex",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\" # or run `codex login`"),
        },
        "codex-acp" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "npm install -g @zed-industries/codex-acp",
            upgrade_cmd: "npm update -g @zed-industries/codex-acp",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\""),
        },
        "pi" => CliAgentRemediationMeta {
            min_supported_version: Some("0.5.0"),
            install_cmd: "npm install -g @mariozechner/pi-coding-agent",
            upgrade_cmd: "npm update -g @mariozechner/pi-coding-agent",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\" # or ANTHROPIC_API_KEY"),
        },
        "opencode" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "brew install sst/tap/opencode",
            upgrade_cmd: "brew upgrade sst/tap/opencode",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\""),
        },
        "gemini" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "npm install -g @google/gemini-cli",
            upgrade_cmd: "npm update -g @google/gemini-cli",
            byok_env_hint: Some("export GEMINI_API_KEY=\"AIza...\""),
        },
        "qwen" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "npm install -g @qwen-code/qwen-code",
            upgrade_cmd: "npm update -g @qwen-code/qwen-code",
            byok_env_hint: Some("export DASHSCOPE_API_KEY=\"sk-...\""),
        },
        "goose" => CliAgentRemediationMeta {
            min_supported_version: Some("1.0.0"),
            install_cmd: "brew install block-goose-cli",
            upgrade_cmd: "brew upgrade block-goose-cli",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\""),
        },
        "cline" => CliAgentRemediationMeta {
            min_supported_version: Some("0.1.0"),
            install_cmd: "npm install -g cline",
            upgrade_cmd: "npm update -g cline",
            byok_env_hint: Some("export OPENAI_API_KEY=\"sk-...\""),
        },
        _ => CliAgentRemediationMeta {
            min_supported_version: None,
            install_cmd: "Check agent documentation for installation",
            upgrade_cmd: "Upgrade via your package manager",
            byok_env_hint: None,
        },
    }
}

/// Evaluates SemVer floor compliance, Claude BYOK vs OAuth distinction, and copyable remediation
/// commands for a single [`DiscoveredCliAgent`] (never executes install/upgrade commands).
pub fn diagnose_cli_agent(
    agent: &DiscoveredCliAgent,
    env: &HashMap<String, String>,
    home_dir: Option<&Path>,
) -> CliAgentDiagnostic {
    let meta = cli_agent_remediation_meta(&agent.id);
    let spec = get_cli_agent_spec(&agent.id);
    let byok_only = spec.is_some_and(|s| s.byok_only_compliance);

    let parsed_tuple = agent.version.as_deref().and_then(parse_loose_semver);
    let parsed_semver = parsed_tuple.map(|(maj, min, pat)| format!("{maj}.{min}.{pat}"));
    let min_tuple = meta.min_supported_version.and_then(parse_loose_semver);
    let is_outdated = match (parsed_tuple, min_tuple) {
        (Some(cur), Some(floor)) => cur < floor,
        _ => false,
    };

    let has_byok_env = spec.is_some_and(|s| {
        s.auth_env_presence_vars
            .iter()
            .any(|k| env.get(*k).is_some_and(|v| !v.trim().is_empty()))
    });
    let oauth_detected_but_blocked = byok_only
        && !has_byok_env
        && (std::env::var("CLAUDE_CODE_OAUTH_TOKEN")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
            || std::env::var("ANTHROPIC_OAUTH_TOKEN")
                .ok()
                .is_some_and(|v| !v.trim().is_empty())
            || home_dir.is_some_and(|h| h.join(".claude").exists()));

    let auth_kind = if has_byok_env {
        CliAuthKind::ByokApiKey
    } else if agent.auth_ready {
        CliAuthKind::OauthOrSession
    } else {
        CliAuthKind::NotConfigured
    };

    let (health_status, diagnostic_summary, remediation_command) = if !agent.available {
        (
            CliHealthStatus::NotInstalled,
            format!(
                "{} ('{}') is not installed on PATH.",
                agent.display_name, agent.binary
            ),
            Some(meta.install_cmd.to_string()),
        )
    } else if is_outdated {
        let cur_s = parsed_semver.as_deref().unwrap_or("unknown");
        let min_s = meta.min_supported_version.unwrap_or("latest");
        (
            CliHealthStatus::Outdated,
            format!(
                "{} {cur_s} is below minimum supported version {min_s}.",
                agent.display_name
            ),
            Some(meta.upgrade_cmd.to_string()),
        )
    } else if !agent.auth_ready {
        let summary = if byok_only && oauth_detected_but_blocked {
            format!(
                "{} requires BYOK ANTHROPIC_API_KEY (OAuth session tokens are intentionally stripped by ADR-08 compliance).",
                agent.display_name
            )
        } else if byok_only {
            format!(
                "{} requires ANTHROPIC_API_KEY (BYOK-only compliance; OAuth login is not reused).",
                agent.display_name
            )
        } else {
            format!(
                "{} is installed but credentials are not configured.",
                agent.display_name
            )
        };
        (
            CliHealthStatus::AuthMissing,
            summary,
            meta.byok_env_hint.map(ToString::to_string),
        )
    } else {
        let ver_note = parsed_semver
            .as_deref()
            .map(|v| format!("v{v}"))
            .unwrap_or_else(|| "detected".to_string());
        let auth_note = match auth_kind {
            CliAuthKind::ByokApiKey => "BYOK API key",
            CliAuthKind::OauthOrSession => "local CLI session",
            CliAuthKind::Builtin => "built-in",
            CliAuthKind::NotConfigured => "unconfigured",
        };
        (
            CliHealthStatus::Ready,
            format!("{} ({ver_note}) ready via {auth_note}.", agent.display_name),
            None,
        )
    };

    CliAgentDiagnostic {
        id: agent.id.clone(),
        display_name: agent.display_name.clone(),
        binary: agent.binary.clone(),
        protocol: agent.protocol.clone(),
        available: agent.available,
        resolved_path: agent.resolved_path.clone(),
        version: agent.version.clone(),
        parsed_semver,
        min_supported_version: meta.min_supported_version.map(ToString::to_string),
        is_outdated,
        health_status,
        auth_ready: agent.auth_ready,
        auth_kind,
        byok_only_compliance: byok_only,
        oauth_detected_but_blocked,
        diagnostic_summary,
        remediation_command,
        install_cmd: meta.install_cmd.to_string(),
        upgrade_cmd: meta.upgrade_cmd.to_string(),
        byok_env_hint: meta.byok_env_hint.map(ToString::to_string),
    }
}

/// Runs discovery (honoring cache unless `force_refresh == true`) and returns structured
/// SemVer/auth/remediation diagnostics with built-in `zeroclaw` always pinned first (`ZC-23`).
pub async fn discover_cli_diagnostics(force_refresh: bool) -> Vec<CliAgentDiagnostic> {
    if force_refresh {
        invalidate_discovery_cache().await;
    }
    let snapshot = discover_local_intelligence_with_options(force_refresh).await;
    let env = build_sanitized_env(&[]);
    let home = home_dir_fallback();

    let mut out = Vec::with_capacity(1 + snapshot.cli_agents.len());
    out.push(CliAgentDiagnostic {
        id: "zeroclaw".to_string(),
        display_name: "ZeroClaw (Built-in)".to_string(),
        binary: "zeroclaw".to_string(),
        protocol: "zeroclaw-builtin".to_string(),
        available: true,
        resolved_path: None,
        version: Some(env!("CARGO_PKG_VERSION").to_string()),
        parsed_semver: parse_loose_semver(env!("CARGO_PKG_VERSION"))
            .map(|(a, b, c)| format!("{a}.{b}.{c}")),
        min_supported_version: None,
        is_outdated: false,
        health_status: CliHealthStatus::Ready,
        auth_ready: true,
        auth_kind: CliAuthKind::Builtin,
        byok_only_compliance: false,
        oauth_detected_but_blocked: false,
        diagnostic_summary: "Built-in pure-Rust ZeroClaw engine (zero external binary required)."
            .to_string(),
        remediation_command: None,
        install_cmd: String::new(),
        upgrade_cmd: String::new(),
        byok_env_hint: None,
    });
    for agent in &snapshot.cli_agents {
        out.push(diagnose_cli_agent(agent, &env, home.as_deref()));
    }
    out
}

/// Conflict classification for Dry-Run local provider/env import (`ZC-28`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportConflictStatus {
    New,
    Conflict,
}

/// Recommended or selected merge strategy for a Dry-Run import candidate (`ZC-28`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportMergeAction {
    Create,
    Skip,
    Merge,
    Overwrite,
}

/// Request payload for local Dry-Run provider/env import conflict probing (`ZC-28`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportDryRunRequest {
    #[serde(default, alias = "existing_names")]
    pub existing_names: Vec<String>,
    #[serde(default, alias = "existing_base_urls")]
    pub existing_base_urls: Vec<String>,
    #[serde(default, alias = "force_refresh")]
    pub force_refresh: bool,
}

/// Redacted local Ollama / LM Studio / environment variable import candidate (`ZC-28`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportCandidate {
    pub id: String,
    pub source_kind: String,
    pub provider_name: String,
    pub provider_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_var_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_preview: Option<String>,
    #[serde(default)]
    pub detected_models: Vec<String>,
    pub conflict_status: ImportConflictStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_reason: Option<String>,
    pub recommended_action: ImportMergeAction,
    pub allowed_actions: Vec<ImportMergeAction>,
}

/// Dry-Run conflict preview result for local Ollama / LM Studio / env var discovery (`ZC-28`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportDryRunResult {
    pub probed_at: String,
    pub candidates: Vec<LocalImportCandidate>,
    pub new_count: usize,
    pub conflict_count: usize,
    pub default_conflict_action: ImportMergeAction,
}

/// Produces a strictly redacted preview of an API key or secret (never returns full plaintext).
pub fn redact_secret_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    let len = chars.len();
    if len == 0 {
        return "[empty]".to_string();
    }
    if len <= 8 {
        return format!("*** ({len} chars)");
    }
    let prefix: String = chars.iter().take(3).collect();
    let suffix: String = chars[len - 4..].iter().collect();
    format!("{prefix}...{suffix} ({len} chars)")
}

struct KnownEnvProviderTemplate {
    id: &'static str,
    env_key: &'static str,
    base_url_env: Option<&'static str>,
    default_base_url: &'static str,
    provider_name: &'static str,
    provider_kind: &'static str,
}

const KNOWN_IMPORT_ENV_PROVIDERS: &[KnownEnvProviderTemplate] = &[
    KnownEnvProviderTemplate {
        id: "env:openai",
        env_key: "OPENAI_API_KEY",
        base_url_env: Some("OPENAI_BASE_URL"),
        default_base_url: "https://api.openai.com/v1",
        provider_name: "OpenAI (Env)",
        provider_kind: "openai_compatible",
    },
    KnownEnvProviderTemplate {
        id: "env:anthropic",
        env_key: "ANTHROPIC_API_KEY",
        base_url_env: Some("ANTHROPIC_BASE_URL"),
        default_base_url: "https://api.anthropic.com",
        provider_name: "Anthropic (Env)",
        provider_kind: "anthropic",
    },
    KnownEnvProviderTemplate {
        id: "env:deepseek",
        env_key: "DEEPSEEK_API_KEY",
        base_url_env: Some("DEEPSEEK_BASE_URL"),
        default_base_url: "https://api.deepseek.com/v1",
        provider_name: "DeepSeek (Env)",
        provider_kind: "openai_compatible",
    },
    KnownEnvProviderTemplate {
        id: "env:openrouter",
        env_key: "OPENROUTER_API_KEY",
        base_url_env: None,
        default_base_url: "https://openrouter.ai/api/v1",
        provider_name: "OpenRouter (Env)",
        provider_kind: "openai_compatible",
    },
    KnownEnvProviderTemplate {
        id: "env:gemini",
        env_key: "GEMINI_API_KEY",
        base_url_env: None,
        default_base_url: "https://generativelanguage.googleapis.com",
        provider_name: "Google Gemini (Env)",
        provider_kind: "gemini",
    },
    KnownEnvProviderTemplate {
        id: "env:dashscope",
        env_key: "DASHSCOPE_API_KEY",
        base_url_env: None,
        default_base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        provider_name: "DashScope / Qwen (Env)",
        provider_kind: "openai_compatible",
    },
];

fn normalize_url_key(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// Deterministic pure Dry-Run conflict probe over discovered local model servers and env vars.
pub fn probe_local_import_candidates_with_env(
    local_models: &[DiscoveredLocalModelServer],
    env: &HashMap<String, String>,
    req: &LocalImportDryRunRequest,
) -> LocalImportDryRunResult {
    let existing_names: HashSet<String> = req
        .existing_names
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let existing_urls: HashSet<String> = req
        .existing_base_urls
        .iter()
        .map(|s| normalize_url_key(s))
        .filter(|s| !s.is_empty())
        .collect();

    let mut candidates = Vec::new();

    for srv in local_models {
        if srv.status != "online" || srv.protocol == "local_asr" {
            continue;
        }
        let display = get_local_model_server_spec(&srv.engine)
            .map(|s| s.display_name)
            .unwrap_or(srv.engine.as_str());
        let name_conflict = existing_names.contains(&display.to_ascii_lowercase())
            || existing_names.contains(&srv.engine.to_ascii_lowercase());
        let url_conflict = existing_urls.contains(&normalize_url_key(&srv.base_url));
        let (conflict_status, conflict_reason, recommended_action, allowed_actions) =
            if name_conflict || url_conflict {
                (
                    ImportConflictStatus::Conflict,
                    Some(if url_conflict {
                        format!("existing provider already uses base URL {}", srv.base_url)
                    } else {
                        format!("existing provider already named '{display}'")
                    }),
                    ImportMergeAction::Skip,
                    vec![
                        ImportMergeAction::Skip,
                        ImportMergeAction::Merge,
                        ImportMergeAction::Overwrite,
                    ],
                )
            } else {
                (
                    ImportConflictStatus::New,
                    None,
                    ImportMergeAction::Create,
                    vec![ImportMergeAction::Create, ImportMergeAction::Skip],
                )
            };
        candidates.push(LocalImportCandidate {
            id: format!("local:{}", srv.engine),
            source_kind: "local_server".to_string(),
            provider_name: display.to_string(),
            provider_kind: if srv.protocol == "ollama" {
                "ollama".to_string()
            } else {
                "openai_compatible".to_string()
            },
            base_url: Some(srv.base_url.clone()),
            env_var_name: None,
            secret_preview: None,
            detected_models: srv.models.clone(),
            conflict_status,
            conflict_reason,
            recommended_action,
            allowed_actions,
        });
    }

    for tpl in KNOWN_IMPORT_ENV_PROVIDERS {
        let Some(raw_secret) = env
            .get(tpl.env_key)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let base_url = tpl
            .base_url_env
            .and_then(|k| env.get(k))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| tpl.default_base_url.to_string());
        let name_conflict = existing_names.contains(&tpl.provider_name.to_ascii_lowercase());
        let url_conflict = existing_urls.contains(&normalize_url_key(&base_url));
        let (conflict_status, conflict_reason, recommended_action, allowed_actions) =
            if name_conflict || url_conflict {
                (
                    ImportConflictStatus::Conflict,
                    Some(if url_conflict {
                        format!("existing provider already configured for {base_url}")
                    } else {
                        format!("existing provider already named '{}'", tpl.provider_name)
                    }),
                    ImportMergeAction::Skip,
                    vec![
                        ImportMergeAction::Skip,
                        ImportMergeAction::Merge,
                        ImportMergeAction::Overwrite,
                    ],
                )
            } else {
                (
                    ImportConflictStatus::New,
                    None,
                    ImportMergeAction::Create,
                    vec![ImportMergeAction::Create, ImportMergeAction::Skip],
                )
            };
        candidates.push(LocalImportCandidate {
            id: tpl.id.to_string(),
            source_kind: "env_var".to_string(),
            provider_name: tpl.provider_name.to_string(),
            provider_kind: tpl.provider_kind.to_string(),
            base_url: Some(base_url),
            env_var_name: Some(tpl.env_key.to_string()),
            secret_preview: Some(redact_secret_preview(raw_secret)),
            detected_models: Vec::new(),
            conflict_status,
            conflict_reason,
            recommended_action,
            allowed_actions,
        });
    }

    let conflict_count = candidates
        .iter()
        .filter(|c| c.conflict_status == ImportConflictStatus::Conflict)
        .count();
    let new_count = candidates.len().saturating_sub(conflict_count);

    LocalImportDryRunResult {
        probed_at: Utc::now().to_rfc3339(),
        candidates,
        new_count,
        conflict_count,
        default_conflict_action: ImportMergeAction::Skip,
    }
}

/// Probes local loopback Ollama/LM Studio servers and redacted environment variables for
/// Dry-Run conflict detection without ever persisting or exposing full secrets (`ZC-28`).
pub async fn probe_local_import_candidates(
    req: &LocalImportDryRunRequest,
) -> LocalImportDryRunResult {
    let intel = discover_local_intelligence_with_options(req.force_refresh).await;
    let env = build_sanitized_env(&[]);
    probe_local_import_candidates_with_env(&intel.local_models, &env, req)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ollama_and_openai_model_lists() {
        let ollama = serde_json::json!({
            "models": [
                {
                    "name": "qwen2.5-coder:7b",
                    "size": 4500000000_u64,
                    "details": { "parameter_size": "7B", "quantization_level": "Q4_K_M", "family": "qwen2" }
                }
            ]
        });
        let details = parse_ollama_tags_details(&ollama).unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].name, "qwen2.5-coder:7b");
        assert_eq!(details[0].parameter_size.as_deref(), Some("7B"));

        let openai = serde_json::json!({
            "data": [{ "id": "mlx-community/Llama-3.3-70B" }, { "id": "mlx-community/Llama-3.3-70B" }]
        });
        let models = parse_openai_models_list(&openai).unwrap();
        assert_eq!(models, vec!["mlx-community/Llama-3.3-70B"]);
    }

    #[tokio::test]
    async fn discover_local_intelligence_runs_concurrently_and_uses_ttl_cache() {
        invalidate_discovery_cache().await;

        let t_cold = Instant::now();
        let cold = discover_local_intelligence_with_options(true).await;
        let cold_elapsed = t_cold.elapsed();
        assert_eq!(cold.cli_agents.len(), LOCAL_CLI_AGENT_SPECS.len());
        assert_eq!(cold.local_models.len(), LOCAL_MODEL_SERVER_SPECS.len());
        // Deterministic spec ordering preserved across concurrent join_all
        for (got, spec) in cold.cli_agents.iter().zip(LOCAL_CLI_AGENT_SPECS.iter()) {
            assert_eq!(got.id, spec.id);
        }
        for (got, spec) in cold
            .local_models
            .iter()
            .zip(LOCAL_MODEL_SERVER_SPECS.iter())
        {
            assert_eq!(got.engine, spec.engine);
        }
        // Even cold concurrent discovery should complete well below the old serial worst-case (33s)
        assert!(
            cold_elapsed < Duration::from_secs(5),
            "concurrent cold discovery took too long: {cold_elapsed:?}"
        );

        // Warm cached lookup must return in sub-10ms with identical cached snapshot
        let t_warm = Instant::now();
        let warm = discover_local_intelligence().await;
        let warm_elapsed = t_warm.elapsed();
        assert_eq!(warm.discovered_at, cold.discovered_at);
        assert!(
            warm_elapsed < Duration::from_millis(50),
            "cached discovery should be instant, took {warm_elapsed:?}"
        );

        // Lightweight loopback client builds rapidly without loading OS root CAs
        let t_client = Instant::now();
        let _client = build_loopback_http_client(Duration::from_millis(500)).unwrap();
        assert!(t_client.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn forbidden_env_keys_scrub_fdbase_and_linker_secrets() {
        for forbidden in [
            "FDBASE_IPC_TOKEN",
            "FDBASE_NODE_TOKEN",
            "FDBASE_API_TOKEN",
            "FDBASE_PAT",
            "FDBASE_MASTER_KEY",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ] {
            assert!(
                is_forbidden_env_key(forbidden),
                "expected {forbidden} to be forbidden"
            );
        }
        let mut base = HashMap::new();
        let mut extra = HashMap::new();
        extra.insert("FDBASE_IPC_TOKEN".to_string(), "secret".to_string());
        extra.insert("FDBASE_NODE_TOKEN".to_string(), "secret".to_string());
        extra.insert("SAFE_VAR".to_string(), "ok".to_string());
        apply_sanitized_extra_env(&mut base, &extra, &[]);
        assert!(!base.contains_key("FDBASE_IPC_TOKEN"));
        assert!(!base.contains_key("FDBASE_NODE_TOKEN"));
        assert_eq!(base.get("SAFE_VAR").map(String::as_str), Some("ok"));
    }

    #[tokio::test]
    async fn local_asr_health_probe_discovers_loopback_service_and_blocks_ssrf() {
        use axum::{Json, Router, routing::get};
        use tokio::net::TcpListener;

        // 0. Default spec aligns with ext-local-asr manifest (127.0.0.1:18095 + /healthz)
        assert_eq!(DEFAULT_LOCAL_ASR_BASE_URL, "http://127.0.0.1:18095");
        let spec = get_local_model_server_spec(LOCAL_ASR_ENGINE_ID).unwrap();
        assert_eq!(spec.base_url, "http://127.0.0.1:18095");
        assert_eq!(spec.probe_path, "/healthz");

        // 1. Non-loopback URL is strictly blocked by SSRF guard
        assert!(
            probe_local_asr_endpoint("http://169.254.169.254:18095")
                .await
                .is_err()
        );

        // 2. Unhealthy response JSON parses as None; native ext-local-asr & extended payloads parse cleanly
        assert!(
            parse_local_asr_health(&serde_json::json!({"status": "error", "ok": false})).is_none()
        );
        assert!(
            parse_local_asr_health(&serde_json::json!({
                "healthy": false,
                "state": "ready",
                "plugin_slug": "ext-local-asr"
            }))
            .is_none()
        );
        assert!(
            parse_local_asr_health(&serde_json::json!({
                "healthy": true,
                "state": "degraded",
                "plugin_slug": "ext-local-asr"
            }))
            .is_none()
        );
        assert_eq!(
            parse_local_asr_health(&serde_json::json!({
                "healthy": true,
                "state": "ready",
                "plugin_slug": "ext-local-asr"
            })),
            Some(vec!["local-asr".to_string()])
        );
        assert_eq!(
            parse_local_asr_health(&serde_json::json!({
                "status": "ok",
                "models": ["qwen3-asr-1.7b-8bit"]
            })),
            Some(vec!["qwen3-asr-1.7b-8bit".to_string()])
        );

        // 3. Live loopback mock ext-local-asr server serving native `/healthz` JSON succeeds
        let healthz_app = Router::new().route(
            "/healthz",
            get(|| async {
                Json(serde_json::json!({
                    "healthy": true,
                    "state": "ready",
                    "plugin_slug": "ext-local-asr"
                }))
            }),
        );
        let listener_hz = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_hz = listener_hz.local_addr().unwrap();
        let handle_hz = tokio::spawn(async move {
            let _ = axum::serve(listener_hz, healthz_app).await;
        });

        let probed_hz = probe_local_asr_endpoint(&format!("http://{addr_hz}"))
            .await
            .unwrap();
        assert_eq!(probed_hz.engine, LOCAL_ASR_ENGINE_ID);
        assert_eq!(probed_hz.status, "online");
        assert!(probed_hz.probe_url.ends_with("/healthz"));
        assert_eq!(probed_hz.models, vec!["local-asr"]);
        assert!(probed_hz.latency_ms.is_some());
        handle_hz.abort();

        // 4. Live loopback mock server serving `/health` fallback with explicit models succeeds
        let app = Router::new().route(
            "/health",
            get(|| async {
                Json(serde_json::json!({
                    "ok": true,
                    "status": "ok",
                    "engine": "ext-local-asr",
                    "models": ["qwen3-asr-1.7b-8bit", "senko-campp-192d"]
                }))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let probed = probe_local_asr_endpoint(&format!("http://{addr}"))
            .await
            .unwrap();
        assert_eq!(probed.engine, LOCAL_ASR_ENGINE_ID);
        assert_eq!(probed.status, "online");
        assert!(probed.probe_url.ends_with("/health"));
        assert_eq!(
            probed.models,
            vec!["qwen3-asr-1.7b-8bit", "senko-campp-192d"]
        );
        assert!(probed.latency_ms.is_some());

        handle.abort();
    }

    #[test]
    fn extract_sentinel_path_handles_noisy_output_missing_sentinels_and_empty_path() {
        let noisy = format!(
            "Welcome to zsh!\nLast login: Mon Dec 30\n{LOGIN_SHELL_PATH_START_SENTINEL}/opt/homebrew/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin{LOGIN_SHELL_PATH_END_SENTINEL}\nbye!\n"
        );
        let extracted = extract_sentinel_path(&noisy).unwrap();
        assert_eq!(
            extracted,
            "/opt/homebrew/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin"
        );

        let deduped = parse_deduped_path_dirs(&extracted);
        assert_eq!(
            deduped,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
                PathBuf::from("/usr/bin"),
            ]
        );

        // Missing start or end sentinel -> None
        assert!(extract_sentinel_path("plain motd output without markers").is_none());
        assert!(
            extract_sentinel_path(&format!("{LOGIN_SHELL_PATH_START_SENTINEL}/usr/bin")).is_none()
        );
        assert!(
            extract_sentinel_path(&format!("/usr/bin{LOGIN_SHELL_PATH_END_SENTINEL}")).is_none()
        );

        // Empty or whitespace-only PATH between sentinels -> None
        assert!(
            extract_sentinel_path(&format!(
                "{LOGIN_SHELL_PATH_START_SENTINEL}{LOGIN_SHELL_PATH_END_SENTINEL}"
            ))
            .is_none()
        );
        assert!(
            extract_sentinel_path(&format!(
                "{LOGIN_SHELL_PATH_START_SENTINEL}   \n\t {LOGIN_SHELL_PATH_END_SENTINEL}"
            ))
            .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_allowlist_cache_invalidation_and_well_known_dirs_work() {
        // Reject relative, non-allowlisted, or control-char shell paths
        assert!(validate_login_shell_candidate("zsh").is_none());
        assert!(validate_login_shell_candidate("/bin/tcsh").is_none());
        assert!(validate_login_shell_candidate("/usr/bin/python3").is_none());
        assert!(validate_login_shell_candidate("/bin/sh\nwhoami").is_none());
        assert!(validate_login_shell_candidate("/nonexistent/path/zsh").is_none());
        assert!(validate_login_shell_candidate("/bin/sh").is_some());

        // Cache invalidation & warm hit
        invalidate_login_shell_path_cache();
        let first = probe_login_shell_path();
        let second = probe_login_shell_path();
        assert_eq!(first, second);
        invalidate_login_shell_path_cache();

        // Well-known developer tool paths are merged and deduplicated
        let fake_home = Path::new("/tmp/fdbase-test-home");
        let dirs = collect_path_search_dirs(Some(fake_home));
        for expected in [
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            fake_home.join(".volta/bin"),
            fake_home.join(".fnm/current/bin"),
            fake_home.join(".local/share/mise/shims"),
            fake_home.join(".asdf/shims"),
            fake_home.join(".bun/bin"),
            fake_home.join(".cargo/bin"),
            fake_home.join(".local/bin"),
        ] {
            assert!(
                dirs.contains(&expected),
                "expected collect_path_search_dirs to contain {}",
                expected.display()
            );
        }
        let unique_count: HashSet<&PathBuf> = dirs.iter().collect();
        assert_eq!(unique_count.len(), dirs.len());
    }

    #[test]
    fn login_shell_path_strictly_precedes_usr_bin() {
        let dirs = merge_hydrated_path_dirs(
            vec![PathBuf::from("/fdbase/override/bin")],
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/Users/dev/.nvm/versions/node/v22.1.0/bin"),
            ],
            vec![PathBuf::from("/usr/bin"), PathBuf::from("/bin")],
            vec![PathBuf::from("/usr/local/bin")],
        );
        let idx_override = dirs
            .iter()
            .position(|p| p == Path::new("/fdbase/override/bin"))
            .unwrap();
        let idx_brew = dirs
            .iter()
            .position(|p| p == Path::new("/opt/homebrew/bin"))
            .unwrap();
        let idx_nvm = dirs
            .iter()
            .position(|p| p == Path::new("/Users/dev/.nvm/versions/node/v22.1.0/bin"))
            .unwrap();
        let idx_usr_bin = dirs
            .iter()
            .position(|p| p == Path::new("/usr/bin"))
            .unwrap();
        assert!(idx_override < idx_brew);
        assert!(idx_brew < idx_usr_bin);
        assert!(idx_nvm < idx_usr_bin);
    }

    #[test]
    fn nvm_versions_sorted_by_numeric_semver_descending() {
        let tmp = tempfile::tempdir().unwrap();
        let node_root = tmp.path().join(".nvm").join("versions").join("node");
        for ver in ["v9.11.2", "v22.1.0", "v18.20.4", "v22.10.0", "v10.0.0"] {
            std::fs::create_dir_all(node_root.join(ver).join("bin")).unwrap();
        }
        let nvm_dirs = collect_nvm_node_bin_dirs(tmp.path());
        let names: Vec<String> = nvm_dirs
            .iter()
            .filter_map(|p| p.parent()?.file_name()?.to_str().map(ToString::to_string))
            .collect();
        assert_eq!(
            names,
            vec!["v22.10.0", "v22.1.0", "v18.20.4", "v10.0.0", "v9.11.2"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn zshrc_background_sleep_completes_under_200ms_without_hanging() {
        let Some((shell_path, is_fish)) = validate_login_shell_candidate("/bin/zsh") else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let zshrc = tmp.path().join(".zshrc");
        std::fs::write(
            &zshrc,
            "sleep 30 &\nexport PATH=\"/tmp/fdbase-custom-zsh-bin:$PATH\"\n",
        )
        .unwrap();
        let mut extra = HashMap::new();
        extra.insert(
            "ZDOTDIR".to_string(),
            tmp.path().to_string_lossy().to_string(),
        );

        let started = Instant::now();
        let dirs = probe_login_shell_path_with_shell(
            &shell_path,
            is_fish,
            &extra,
            LOGIN_SHELL_PROBE_TIMEOUT,
        );
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(200),
            "login shell probe with background sleep took {elapsed:?} (>= 200ms)"
        );
        assert!(
            dirs.contains(&PathBuf::from("/tmp/fdbase-custom-zsh-bin")),
            "expected custom zsh PATH entry in {dirs:?}"
        );
    }

    #[test]
    fn semver_parsing_cli_diagnostics_and_dry_run_import_probe_work() {
        // 1. Loose SemVer parsing
        assert_eq!(
            parse_loose_semver("claude 1.0.24 (Claude Code)"),
            Some((1, 0, 24))
        );
        assert_eq!(parse_loose_semver("v2.1.0-beta.1"), Some((2, 1, 0)));
        assert_eq!(parse_loose_semver("codex-cli 0.44"), Some((0, 44, 0)));
        assert_eq!(parse_loose_semver("no-version-here"), None);

        // 2. Outdated CLI diagnostic
        let outdated_codex = DiscoveredCliAgent {
            id: "codex".into(),
            display_name: "OpenAI Codex CLI".into(),
            binary: "codex".into(),
            resolved_path: Some("/usr/local/bin/codex".into()),
            available: true,
            version: Some("codex 0.10.0".into()),
            protocol: "codex-app-server".into(),
            auth_ready: true,
            capabilities: vec![],
        };
        let diag_outdated = diagnose_cli_agent(&outdated_codex, &HashMap::new(), None);
        assert_eq!(diag_outdated.health_status, CliHealthStatus::Outdated);
        assert!(diag_outdated.is_outdated);
        assert!(
            diag_outdated
                .remediation_command
                .as_deref()
                .is_some_and(|c| c.contains("npm update"))
        );

        // 3. Claude BYOK-only vs OAuth distinction
        let claude_missing = DiscoveredCliAgent {
            id: "claude".into(),
            display_name: "Claude Code CLI".into(),
            binary: "claude".into(),
            resolved_path: Some("/usr/local/bin/claude".into()),
            available: true,
            version: Some("1.0.30 (Claude Code)".into()),
            protocol: "cli".into(),
            auth_ready: false,
            capabilities: vec![],
        };
        let diag_claude = diagnose_cli_agent(&claude_missing, &HashMap::new(), None);
        assert_eq!(diag_claude.health_status, CliHealthStatus::AuthMissing);
        assert!(diag_claude.byok_only_compliance);
        assert!(diag_claude.diagnostic_summary.contains("ANTHROPIC_API_KEY"));
        assert!(
            diag_claude
                .remediation_command
                .as_deref()
                .is_some_and(|c| c.contains("ANTHROPIC_API_KEY"))
        );

        // 4. Dry-Run local import conflict probe with strictly redacted secret preview
        let fake_models = vec![DiscoveredLocalModelServer {
            engine: "ollama".into(),
            base_url: "http://127.0.0.1:11434".into(),
            probe_url: "http://127.0.0.1:11434/api/tags".into(),
            protocol: "ollama".into(),
            status: "online".into(),
            latency_ms: Some(4),
            models: vec!["qwen2.5-coder:7b".into()],
            model_details: None,
        }];
        let mut fake_env = HashMap::new();
        let secret_val = format!("{}-{}", "sk", "testsecret1234567890abcd");
        fake_env.insert("OPENAI_API_KEY".into(), secret_val.clone());

        let probe = probe_local_import_candidates_with_env(
            &fake_models,
            &fake_env,
            &LocalImportDryRunRequest {
                existing_names: vec!["Ollama".into()],
                existing_base_urls: vec![],
                force_refresh: false,
            },
        );
        assert_eq!(probe.candidates.len(), 2);
        assert_eq!(probe.conflict_count, 1);
        assert_eq!(probe.new_count, 1);
        assert_eq!(probe.default_conflict_action, ImportMergeAction::Skip);

        let ollama_cand = probe
            .candidates
            .iter()
            .find(|c| c.id == "local:ollama")
            .unwrap();
        assert_eq!(ollama_cand.conflict_status, ImportConflictStatus::Conflict);
        assert_eq!(ollama_cand.recommended_action, ImportMergeAction::Skip);

        let openai_cand = probe
            .candidates
            .iter()
            .find(|c| c.id == "env:openai")
            .unwrap();
        assert_eq!(openai_cand.conflict_status, ImportConflictStatus::New);
        let preview = openai_cand.secret_preview.as_deref().unwrap();
        assert!(
            !preview.contains(&secret_val),
            "full secret must never leak"
        );
        assert!(preview.contains("abcd"));
    }
}
