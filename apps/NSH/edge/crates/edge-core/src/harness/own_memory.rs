//! ADR-0006 P1 Decision 4: Local harness own-memory isolation & MemoryHub MCP bridge.
//!
//! Enforces strict process-scoped isolation so local coding harnesses do not silently
//! read/write conflicting personal auto-memory stores when FDBase MemoryHub is active.
//! Never modifies user `$HOME` config files or user project repositories.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{EdgeError, EdgeResult};
use crate::harness::types::LocalHarnessMcpServerConfig;

/// Standard MCP server name for the FDBase MemoryHub bridge.
pub const MEMORY_HUB_MCP_SERVER_NAME: &str = "fdbase-memory";

/// Whether a local harness's built-in auto-memory can be switched off cleanly per session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnMemorySwitch {
    /// Can always be disabled per child process via env vars, CLI args, or session settings.
    Always,
    /// Can only be disabled inside an FDBase-managed sandbox directory (never user repos).
    InOwnFolder,
    /// Uses a shared global memory store that cannot be disabled per session without
    /// tampering with user `$HOME` files.
    Never,
}

/// Policy controlling how a local harness's own memory interacts with FDBase MemoryHub.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnMemoryMode {
    /// Default: FDBase MemoryHub is the single source of truth; disable harness own memory
    /// whenever supported without touching user `$HOME` or user repos.
    #[default]
    FdbaseManaged,
    /// Opt-in: let the harness use its own native memory without isolation overrides.
    HarnessOwn,
    /// Explicit dual-memory mode: no isolation overrides, accompanied by a conflict warning.
    BothWarned,
}

/// Capability descriptor for a harness's own-memory behavior.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnMemoryDescriptor {
    pub harness_id: String,
    pub switch: OwnMemorySwitch,
    pub shared_risk: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_note: Option<String>,
}

/// Process-scoped isolation plan computed for a single harness invocation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnMemoryIsolationPlan {
    #[serde(default)]
    pub env_overrides: Vec<(String, String)>,
    #[serde(default)]
    pub extra_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_settings_patch: Option<serde_json::Value>,
    #[serde(default)]
    pub managed_qwen_settings: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// Configuration for bridging FDBase MemoryHub into a local harness over MCP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryHubMcpBridgeConfig {
    pub endpoint_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_token: Option<String>,
    pub space_id: String,
}

/// Runtime state of the Space `MemoryHub` bridge for a local harness session (`ZC-11`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryHubBridgeState {
    /// Bridged to the active Space's `MemoryHub` endpoint.
    Active,
    /// Configured or requested, but degraded to `NoopMemoryProvider` (e.g. offline/unreachable/invalid URL).
    DegradedNoop,
    /// Explicitly disabled by caller configuration.
    Disabled,
    /// No Space or FDBase server context bound to this run.
    #[default]
    Unbound,
}

/// Shared-memory status metadata exposed in runtime snapshots and harness diagnostics (`ZC-11`/`ZC-32`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedMemoryBridgeStatus {
    pub state: MemoryHubBridgeState,
    pub bridged: bool,
    pub degraded_to_noop: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    pub own_memory_mode: OwnMemoryMode,
    pub shared_risk: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

/// Resolves the effective Space `MemoryHub` MCP bridge configuration and shared-memory status
/// for a local harness run, defaulting to bridging the active Space when enabled and gracefully
/// degrading to `NoopMemoryProvider` when offline, unbound, or misconfigured (`ZC-11`).
#[allow(clippy::too_many_arguments)]
pub fn resolve_default_memory_hub_bridge(
    harness_id: &str,
    mode: OwnMemoryMode,
    strict_project_setting_sources: bool,
    explicit_cfg: Option<&MemoryHubMcpBridgeConfig>,
    fallback_server_url: Option<&str>,
    fallback_bearer_token: Option<&str>,
    fallback_space_id: Option<&str>,
    bridge_enabled: Option<bool>,
    offline_mode: bool,
) -> (Option<MemoryHubMcpBridgeConfig>, SharedMemoryBridgeStatus) {
    let descriptor = describe_harness_own_memory(harness_id);
    let plan = plan_own_memory_isolation(harness_id, mode, strict_project_setting_sources);

    let mut status = SharedMemoryBridgeStatus {
        state: MemoryHubBridgeState::Unbound,
        bridged: false,
        degraded_to_noop: false,
        space_id: None,
        endpoint_url: None,
        own_memory_mode: mode,
        shared_risk: descriptor.shared_risk,
        risk_note: descriptor.risk_note,
        warning: plan.warning,
        fallback_reason: None,
    };

    if bridge_enabled == Some(false) {
        status.state = MemoryHubBridgeState::Disabled;
        status.fallback_reason = Some("memory_hub_bridge_disabled".to_string());
        return (None, status);
    }

    if offline_mode {
        status.state = MemoryHubBridgeState::DegradedNoop;
        status.degraded_to_noop = true;
        status.space_id = explicit_cfg
            .map(|c| c.space_id.clone())
            .or_else(|| fallback_space_id.map(ToString::to_string));
        status.fallback_reason = Some("offline_mode_noop_fallback".to_string());
        return (None, status);
    }

    if let Some(cfg) = explicit_cfg {
        let trimmed_url = cfg.endpoint_url.trim();
        let trimmed_space = cfg.space_id.trim();
        if trimmed_url.is_empty() || trimmed_space.is_empty() {
            status.state = MemoryHubBridgeState::DegradedNoop;
            status.degraded_to_noop = true;
            status.fallback_reason = Some("incomplete_memory_hub_config".to_string());
            return (None, status);
        }
        if !is_safe_memory_hub_endpoint(trimmed_url) {
            status.state = MemoryHubBridgeState::DegradedNoop;
            status.degraded_to_noop = true;
            status.space_id = Some(trimmed_space.to_string());
            status.fallback_reason = Some("insecure_or_invalid_memory_hub_url".to_string());
            return (None, status);
        }
        let token = cfg
            .bearer_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                fallback_bearer_token
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(ToString::to_string);
        let resolved = MemoryHubMcpBridgeConfig {
            endpoint_url: trimmed_url.to_string(),
            bearer_token: token,
            space_id: trimmed_space.to_string(),
        };
        status.state = MemoryHubBridgeState::Active;
        status.bridged = true;
        status.space_id = Some(resolved.space_id.clone());
        status.endpoint_url = Some(resolved.endpoint_url.clone());
        return (Some(resolved), status);
    }

    let clean_space = fallback_space_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let clean_server = fallback_server_url
        .map(str::trim)
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    match (clean_server, clean_space) {
        (Some(server_url), Some(space_id)) => {
            if !is_safe_memory_hub_endpoint(&server_url) {
                status.state = MemoryHubBridgeState::DegradedNoop;
                status.degraded_to_noop = true;
                status.space_id = Some(space_id);
                status.fallback_reason = Some("insecure_or_invalid_server_url".to_string());
                return (None, status);
            }
            let endpoint_url = format!("{server_url}/api/v1/mcp/memory");
            let token = fallback_bearer_token
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let resolved = MemoryHubMcpBridgeConfig {
                endpoint_url: endpoint_url.clone(),
                bearer_token: token,
                space_id: space_id.clone(),
            };
            status.state = MemoryHubBridgeState::Active;
            status.bridged = true;
            status.space_id = Some(space_id);
            status.endpoint_url = Some(endpoint_url);
            (Some(resolved), status)
        }
        (None, Some(space_id)) => {
            status.state = MemoryHubBridgeState::DegradedNoop;
            status.degraded_to_noop = true;
            status.space_id = Some(space_id);
            status.fallback_reason = Some("missing_server_url_noop_fallback".to_string());
            (None, status)
        }
        _ => (None, status),
    }
}

fn is_safe_memory_hub_endpoint(raw_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return false;
    };
    match parsed.scheme() {
        "https" => true,
        "http" => matches!(
            parsed.host_str().unwrap_or(""),
            "127.0.0.1" | "localhost" | "::1" | "[::1]"
        ),
        _ => false,
    }
}

fn normalize_harness_id(harness_id: &str) -> String {
    harness_id.trim().to_ascii_lowercase()
}

/// Describes the own-memory isolation capability and shared-memory risk of a harness.
pub fn describe_harness_own_memory(harness_id: &str) -> OwnMemoryDescriptor {
    let normalized = normalize_harness_id(harness_id);
    match normalized.as_str() {
        "claude" | "claude-code" | "claude-agent-acp" => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::Always,
            shared_risk: false,
            risk_note: None,
        },
        "copilot" | "github-copilot" => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::Always,
            shared_risk: false,
            risk_note: None,
        },
        "codebuddy" | "workbuddy" => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::Always,
            shared_risk: false,
            risk_note: None,
        },
        "qwen" | "qwen-code" => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::InOwnFolder,
            shared_risk: false,
            risk_note: None,
        },
        "gemini" | "gemini-cli" | "hermes" => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::Never,
            shared_risk: true,
            risk_note: Some(
                "Shared global memory file cannot be disabled per session without modifying user home config."
                    .to_string(),
            ),
        },
        _ => OwnMemoryDescriptor {
            harness_id: normalized,
            switch: OwnMemorySwitch::Always,
            shared_risk: false,
            risk_note: None,
        },
    }
}

/// Computes the child-process isolation overrides for a harness run.
pub fn plan_own_memory_isolation(
    harness_id: &str,
    mode: OwnMemoryMode,
    strict_project_setting_sources: bool,
) -> OwnMemoryIsolationPlan {
    match mode {
        OwnMemoryMode::HarnessOwn => OwnMemoryIsolationPlan::default(),
        OwnMemoryMode::BothWarned => OwnMemoryIsolationPlan {
            warning: Some(
                "Both harness own memory and FDBase MemoryHub are enabled; expect duplicate or desynced memories and forget penetration across stores."
                    .to_string(),
            ),
            ..OwnMemoryIsolationPlan::default()
        },
        OwnMemoryMode::FdbaseManaged => {
            let normalized = normalize_harness_id(harness_id);
            match normalized.as_str() {
                "claude" | "claude-code" | "claude-agent-acp" => {
                    let mut patch = serde_json::Map::new();
                    patch.insert(
                        "autoMemoryEnabled".to_string(),
                        serde_json::Value::Bool(false),
                    );
                    patch.insert(
                        "autoDreamEnabled".to_string(),
                        serde_json::Value::Bool(false),
                    );
                    if strict_project_setting_sources {
                        patch.insert(
                            "settingSources".to_string(),
                            serde_json::json!(["project"]),
                        );
                    }
                    OwnMemoryIsolationPlan {
                        env_overrides: vec![(
                            "CLAUDE_CODE_DISABLE_AUTO_MEMORY".to_string(),
                            "1".to_string(),
                        )],
                        claude_settings_patch: Some(serde_json::Value::Object(patch)),
                        ..OwnMemoryIsolationPlan::default()
                    }
                }
                "copilot" | "github-copilot" => OwnMemoryIsolationPlan {
                    extra_args: vec!["--excluded-tools=store_memory,vote_memory".to_string()],
                    ..OwnMemoryIsolationPlan::default()
                },
                "codebuddy" | "workbuddy" => OwnMemoryIsolationPlan {
                    env_overrides: vec![(
                        "CODEBUDDY_DISABLE_AUTO_MEMORY".to_string(),
                        "1".to_string(),
                    )],
                    ..OwnMemoryIsolationPlan::default()
                },
                "qwen" | "qwen-code" => OwnMemoryIsolationPlan {
                    managed_qwen_settings: true,
                    ..OwnMemoryIsolationPlan::default()
                },
                "gemini" | "gemini-cli" | "hermes" => OwnMemoryIsolationPlan {
                    warning: Some(format!(
                        "Harness '{}' has Shared own-memory that cannot be disabled per session; user global memory files will not be modified.",
                        normalized
                    )),
                    ..OwnMemoryIsolationPlan::default()
                },
                _ => OwnMemoryIsolationPlan::default(),
            }
        }
    }
}

/// Writes `.qwen/settings.json` inside an FDBase-managed sandbox directory to disable
/// Qwen's auto-loaded context memory files. Refuses symlinks, `$HOME`, and git repos
/// so user home configs and user project repositories are never touched.
pub fn apply_managed_qwen_settings(managed_workdir: &Path) -> EdgeResult<PathBuf> {
    let meta = std::fs::symlink_metadata(managed_workdir).map_err(|err| EdgeError::Harness {
        code: "INVALID_CWD",
        message: format!(
            "managed Qwen workdir '{}' is not accessible: {err}",
            managed_workdir.display()
        ),
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(EdgeError::Harness {
            code: "INVALID_CWD",
            message: format!(
                "managed Qwen workdir '{}' must be a real directory",
                managed_workdir.display()
            ),
        });
    }

    let canonical = std::fs::canonicalize(managed_workdir).map_err(|err| EdgeError::Harness {
        code: "INVALID_CWD",
        message: format!(
            "failed to canonicalize managed Qwen workdir '{}': {err}",
            managed_workdir.display()
        ),
    })?;

    if let Some(home_os) = std::env::var_os("HOME")
        && let Ok(home_canonical) = std::fs::canonicalize(PathBuf::from(home_os))
        && canonical == home_canonical
    {
        return Err(EdgeError::Harness {
            code: "INVALID_REQUEST",
            message: "refusing to write .qwen/settings.json directly inside user HOME".to_string(),
        });
    }

    if canonical.join(".git").exists() {
        return Err(EdgeError::Harness {
            code: "INVALID_REQUEST",
            message: "refusing to write .qwen/settings.json inside a user git repository"
                .to_string(),
        });
    }

    let qwen_dir = canonical.join(".qwen");
    if let Ok(qmeta) = std::fs::symlink_metadata(&qwen_dir) {
        if qmeta.file_type().is_symlink() || !qmeta.is_dir() {
            return Err(EdgeError::Harness {
                code: "INVALID_REQUEST",
                message: format!(
                    "refusing to write through non-directory or symlink '{}'",
                    qwen_dir.display()
                ),
            });
        }
    } else {
        std::fs::create_dir_all(&qwen_dir).map_err(|err| EdgeError::Harness {
            code: "IO_ERROR",
            message: format!("failed to create '{}': {err}", qwen_dir.display()),
        })?;
    }

    let settings_path = qwen_dir.join("settings.json");
    let mut root_obj = if let Ok(smeta) = std::fs::symlink_metadata(&settings_path) {
        if smeta.file_type().is_symlink() || !smeta.is_file() {
            return Err(EdgeError::Harness {
                code: "INVALID_REQUEST",
                message: format!(
                    "refusing to overwrite symlink or non-file '{}'",
                    settings_path.display()
                ),
            });
        }
        let raw = std::fs::read_to_string(&settings_path).map_err(|err| EdgeError::Harness {
            code: "IO_ERROR",
            message: format!("failed to read '{}': {err}", settings_path.display()),
        })?;
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).map_err(|err| EdgeError::Harness {
                code: "INVALID_REQUEST",
                message: format!(
                    "existing '{}' is not valid JSON: {err}",
                    settings_path.display()
                ),
            })?;
        parsed
            .as_object()
            .cloned()
            .ok_or_else(|| EdgeError::Harness {
                code: "INVALID_REQUEST",
                message: format!(
                    "existing '{}' must be a JSON object",
                    settings_path.display()
                ),
            })?
    } else {
        serde_json::Map::new()
    };

    let mut context_obj = root_obj
        .get("context")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    context_obj.insert("fileName".to_string(), serde_json::json!([]));
    root_obj.insert(
        "context".to_string(),
        serde_json::Value::Object(context_obj),
    );

    let serialized =
        serde_json::to_string_pretty(&serde_json::Value::Object(root_obj)).map_err(|err| {
            EdgeError::Harness {
                code: "INTERNAL_ERROR",
                message: format!("failed to serialize managed Qwen settings: {err}"),
            }
        })?;
    std::fs::write(&settings_path, format!("{serialized}\n")).map_err(|err| {
        EdgeError::Harness {
            code: "IO_ERROR",
            message: format!("failed to write '{}': {err}", settings_path.display()),
        }
    })?;
    Ok(settings_path)
}

/// Builds the standard `"fdbase-memory"` MCP server descriptor for MemoryHub.
pub fn build_memory_hub_mcp_server(cfg: &MemoryHubMcpBridgeConfig) -> LocalHarnessMcpServerConfig {
    let mut headers = HashMap::new();
    headers.insert("X-FDBase-Space-Id".to_string(), cfg.space_id.clone());
    if let Some(ref token) = cfg.bearer_token {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            headers.insert("Authorization".to_string(), format!("Bearer {trimmed}"));
        }
    }
    LocalHarnessMcpServerConfig {
        name: MEMORY_HUB_MCP_SERVER_NAME.to_string(),
        server_type: Some("http".to_string()),
        command: None,
        args: Vec::new(),
        env: HashMap::new(),
        url: Some(cfg.endpoint_url.clone()),
        headers,
    }
}

/// Merges `patch` into an existing inline JSON `--settings` CLI argument without clobbering
/// unrelated keys, or appends `--settings <patch>` if none is present.
pub fn merge_claude_settings_arg(
    args: &mut Vec<String>,
    patch: &serde_json::Value,
) -> EdgeResult<()> {
    let Some(patch_obj) = patch.as_object() else {
        return Err(EdgeError::Harness {
            code: "INVALID_REQUEST",
            message: "claude settings patch must be a JSON object".to_string(),
        });
    };

    for idx in 0..args.len() {
        if args[idx] == "--settings"
            && let Some(val_str) = args.get(idx + 1)
            && val_str.trim_start().starts_with('{')
        {
            let mut merged = serde_json::from_str::<serde_json::Value>(val_str)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .ok_or_else(|| EdgeError::Harness {
                    code: "INVALID_REQUEST",
                    message: "existing --settings argument is not a valid JSON object".to_string(),
                })?;
            for (k, v) in patch_obj {
                merged.insert(k.clone(), v.clone());
            }
            let encoded =
                serde_json::to_string(&serde_json::Value::Object(merged)).map_err(|err| {
                    EdgeError::Harness {
                        code: "INTERNAL_ERROR",
                        message: format!("failed to serialize merged --settings JSON: {err}"),
                    }
                })?;
            args[idx + 1] = encoded;
            return Ok(());
        } else if let Some(val_str) = args[idx].strip_prefix("--settings=")
            && val_str.trim_start().starts_with('{')
        {
            let mut merged = serde_json::from_str::<serde_json::Value>(val_str)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .ok_or_else(|| EdgeError::Harness {
                    code: "INVALID_REQUEST",
                    message: "existing --settings= argument is not a valid JSON object".to_string(),
                })?;
            for (k, v) in patch_obj {
                merged.insert(k.clone(), v.clone());
            }
            let encoded =
                serde_json::to_string(&serde_json::Value::Object(merged)).map_err(|err| {
                    EdgeError::Harness {
                        code: "INTERNAL_ERROR",
                        message: format!("failed to serialize merged --settings JSON: {err}"),
                    }
                })?;
            args[idx] = format!("--settings={encoded}");
            return Ok(());
        }
    }

    let encoded = serde_json::to_string(patch).map_err(|err| EdgeError::Harness {
        code: "INTERNAL_ERROR",
        message: format!("failed to serialize --settings patch JSON: {err}"),
    })?;
    args.push("--settings".to_string());
    args.push(encoded);
    Ok(())
}

fn claude_mcp_server_entry(server: &LocalHarnessMcpServerConfig) -> serde_json::Value {
    let is_remote = matches!(server.server_type.as_deref(), Some("http" | "sse"))
        || (server.command.is_none() && server.url.is_some());
    if is_remote {
        let mut obj = serde_json::Map::new();
        obj.insert(
            "type".to_string(),
            serde_json::Value::String(
                server
                    .server_type
                    .clone()
                    .unwrap_or_else(|| "http".to_string()),
            ),
        );
        if let Some(ref url) = server.url {
            obj.insert("url".to_string(), serde_json::Value::String(url.clone()));
        }
        if !server.headers.is_empty() {
            let headers: serde_json::Map<String, serde_json::Value> = server
                .headers
                .iter()
                .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                .collect();
            obj.insert("headers".to_string(), serde_json::Value::Object(headers));
        }
        serde_json::Value::Object(obj)
    } else {
        let mut obj = serde_json::Map::new();
        if let Some(ref cmd) = server.command {
            obj.insert(
                "command".to_string(),
                serde_json::Value::String(cmd.clone()),
            );
        }
        if !server.args.is_empty() {
            obj.insert("args".to_string(), serde_json::json!(server.args));
        }
        if !server.env.is_empty() {
            let env_map: serde_json::Map<String, serde_json::Value> = server
                .env
                .iter()
                .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                .collect();
            obj.insert("env".to_string(), serde_json::Value::Object(env_map));
        }
        serde_json::Value::Object(obj)
    }
}

/// Merges `server` into an existing inline JSON `--mcp-config` CLI argument without clobbering
/// other configured MCP servers, or appends `--mcp-config {"mcpServers":{...}}`.
pub fn merge_claude_mcp_config_arg(
    args: &mut Vec<String>,
    server: &LocalHarnessMcpServerConfig,
) -> EdgeResult<()> {
    let entry = claude_mcp_server_entry(server);

    for idx in 0..args.len() {
        if args[idx] == "--mcp-config"
            && let Some(val_str) = args.get(idx + 1)
            && val_str.trim_start().starts_with('{')
        {
            let mut root = serde_json::from_str::<serde_json::Value>(val_str)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .ok_or_else(|| EdgeError::Harness {
                    code: "INVALID_REQUEST",
                    message: "existing --mcp-config argument is not a valid JSON object"
                        .to_string(),
                })?;
            let mut servers = root
                .get("mcpServers")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            servers.insert(server.name.clone(), entry);
            root.insert("mcpServers".to_string(), serde_json::Value::Object(servers));
            let encoded =
                serde_json::to_string(&serde_json::Value::Object(root)).map_err(|err| {
                    EdgeError::Harness {
                        code: "INTERNAL_ERROR",
                        message: format!("failed to serialize merged --mcp-config JSON: {err}"),
                    }
                })?;
            args[idx + 1] = encoded;
            return Ok(());
        } else if let Some(val_str) = args[idx].strip_prefix("--mcp-config=")
            && val_str.trim_start().starts_with('{')
        {
            let mut root = serde_json::from_str::<serde_json::Value>(val_str)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .ok_or_else(|| EdgeError::Harness {
                    code: "INVALID_REQUEST",
                    message: "existing --mcp-config= argument is not a valid JSON object"
                        .to_string(),
                })?;
            let mut servers = root
                .get("mcpServers")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            servers.insert(server.name.clone(), entry);
            root.insert("mcpServers".to_string(), serde_json::Value::Object(servers));
            let encoded =
                serde_json::to_string(&serde_json::Value::Object(root)).map_err(|err| {
                    EdgeError::Harness {
                        code: "INTERNAL_ERROR",
                        message: format!("failed to serialize merged --mcp-config JSON: {err}"),
                    }
                })?;
            args[idx] = format!("--mcp-config={encoded}");
            return Ok(());
        }
    }

    let mut servers = serde_json::Map::new();
    servers.insert(server.name.clone(), entry);
    let wrapper = serde_json::json!({ "mcpServers": servers });
    let encoded = serde_json::to_string(&wrapper).map_err(|err| EdgeError::Harness {
        code: "INTERNAL_ERROR",
        message: format!("failed to serialize --mcp-config JSON: {err}"),
    })?;
    args.push("--mcp-config".to_string());
    args.push(encoded);
    Ok(())
}

/// Appends the `"fdbase-memory"` MCP server to an ACP server list unless already present.
pub fn merge_acp_mcp_servers(
    existing: &[LocalHarnessMcpServerConfig],
    memory_hub: Option<&MemoryHubMcpBridgeConfig>,
) -> Vec<LocalHarnessMcpServerConfig> {
    let mut merged = existing.to_vec();
    if let Some(cfg) = memory_hub {
        let already_present = merged
            .iter()
            .any(|srv| srv.name.trim() == MEMORY_HUB_MCP_SERVER_NAME);
        if !already_present {
            merged.push(build_memory_hub_mcp_server(cfg));
        }
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_bridge_config(with_token: bool) -> MemoryHubMcpBridgeConfig {
        MemoryHubMcpBridgeConfig {
            endpoint_url: format!("{}://{}", "https", "memory.fdbase.local/mcp"),
            bearer_token: if with_token {
                Some("tok-secret-123".to_string())
            } else {
                None
            },
            space_id: "space-alpha".to_string(),
        }
    }

    #[test]
    fn describe_covers_all_harness_families() {
        for id in ["claude", "claude-code", "claude-agent-acp"] {
            let d = describe_harness_own_memory(id);
            assert_eq!(d.switch, OwnMemorySwitch::Always);
            assert!(!d.shared_risk);
            assert!(d.risk_note.is_none());
        }
        for id in ["copilot", "github-copilot", "codebuddy", "workbuddy"] {
            let d = describe_harness_own_memory(id);
            assert_eq!(d.switch, OwnMemorySwitch::Always);
            assert!(!d.shared_risk);
        }
        for id in ["qwen", "qwen-code"] {
            let d = describe_harness_own_memory(id);
            assert_eq!(d.switch, OwnMemorySwitch::InOwnFolder);
            assert!(!d.shared_risk);
        }
        for id in ["gemini", "gemini-cli", "hermes"] {
            let d = describe_harness_own_memory(id);
            assert_eq!(d.switch, OwnMemorySwitch::Never);
            assert!(d.shared_risk);
            assert!(d.risk_note.is_some());
        }
        let other = describe_harness_own_memory("opencode");
        assert_eq!(other.switch, OwnMemorySwitch::Always);
        assert!(!other.shared_risk);
    }

    #[test]
    fn plan_fdbase_managed_generates_expected_overrides_per_harness() {
        let claude = plan_own_memory_isolation("claude", OwnMemoryMode::FdbaseManaged, false);
        assert_eq!(
            claude.env_overrides,
            vec![(
                "CLAUDE_CODE_DISABLE_AUTO_MEMORY".to_string(),
                "1".to_string()
            )]
        );
        assert_eq!(
            claude.claude_settings_patch,
            Some(serde_json::json!({
                "autoMemoryEnabled": false,
                "autoDreamEnabled": false
            }))
        );
        assert!(claude.warning.is_none());

        let claude_strict =
            plan_own_memory_isolation("claude-code", OwnMemoryMode::FdbaseManaged, true);
        assert_eq!(
            claude_strict.claude_settings_patch,
            Some(serde_json::json!({
                "autoMemoryEnabled": false,
                "autoDreamEnabled": false,
                "settingSources": ["project"]
            }))
        );

        let copilot = plan_own_memory_isolation("copilot", OwnMemoryMode::FdbaseManaged, false);
        assert_eq!(
            copilot.extra_args,
            vec!["--excluded-tools=store_memory,vote_memory".to_string()]
        );
        assert!(copilot.env_overrides.is_empty());

        let codebuddy = plan_own_memory_isolation("codebuddy", OwnMemoryMode::FdbaseManaged, false);
        assert_eq!(
            codebuddy.env_overrides,
            vec![("CODEBUDDY_DISABLE_AUTO_MEMORY".to_string(), "1".to_string())]
        );

        let workbuddy = plan_own_memory_isolation("workbuddy", OwnMemoryMode::FdbaseManaged, false);
        assert_eq!(
            workbuddy.env_overrides,
            vec![("CODEBUDDY_DISABLE_AUTO_MEMORY".to_string(), "1".to_string())]
        );

        let qwen = plan_own_memory_isolation("qwen", OwnMemoryMode::FdbaseManaged, false);
        assert!(qwen.managed_qwen_settings);
        assert!(qwen.env_overrides.is_empty());

        let gemini = plan_own_memory_isolation("gemini-cli", OwnMemoryMode::FdbaseManaged, false);
        assert!(gemini.env_overrides.is_empty());
        assert!(gemini.extra_args.is_empty());
        assert!(
            gemini
                .warning
                .as_deref()
                .is_some_and(|w| w.contains("Shared"))
        );

        let hermes = plan_own_memory_isolation("hermes", OwnMemoryMode::FdbaseManaged, false);
        assert!(
            hermes
                .warning
                .as_deref()
                .is_some_and(|w| w.contains("Shared"))
        );
    }

    #[test]
    fn plan_harness_own_and_both_warned_modes() {
        let own = plan_own_memory_isolation("claude", OwnMemoryMode::HarnessOwn, true);
        assert_eq!(own, OwnMemoryIsolationPlan::default());

        let both = plan_own_memory_isolation("claude", OwnMemoryMode::BothWarned, true);
        assert!(both.env_overrides.is_empty());
        assert!(both.extra_args.is_empty());
        assert!(both.claude_settings_patch.is_none());
        assert!(!both.managed_qwen_settings);
        assert!(
            both.warning
                .as_deref()
                .is_some_and(|w| w.contains("forget penetration"))
        );
    }

    #[test]
    fn apply_managed_qwen_settings_writes_in_tempdir_and_rejects_git_repo() {
        let Ok(dir) = tempdir() else {
            panic!("failed to create tempdir");
        };
        let Ok(path) = apply_managed_qwen_settings(dir.path()) else {
            panic!("apply_managed_qwen_settings should succeed in managed tempdir");
        };
        assert!(path.ends_with(Path::new(".qwen").join("settings.json")));
        let Ok(raw) = std::fs::read_to_string(&path) else {
            panic!("settings.json should be readable");
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            panic!("settings.json should be valid JSON");
        };
        assert_eq!(val["context"]["fileName"], serde_json::json!([]));

        // Preserves existing unrelated keys when re-applied.
        let seeded = serde_json::json!({
            "theme": "dark",
            "context": { "fileName": ["QWEN.md"], "maxDepth": 2 }
        });
        assert!(std::fs::write(&path, seeded.to_string()).is_ok());
        assert!(apply_managed_qwen_settings(dir.path()).is_ok());
        let Ok(updated_raw) = std::fs::read_to_string(&path) else {
            panic!("updated settings.json should be readable");
        };
        let Ok(updated) = serde_json::from_str::<serde_json::Value>(&updated_raw) else {
            panic!("updated settings.json should be valid JSON");
        };
        assert_eq!(updated["theme"], "dark");
        assert_eq!(updated["context"]["maxDepth"], 2);
        assert_eq!(updated["context"]["fileName"], serde_json::json!([]));

        // Refuses to write inside a user git repository.
        let Ok(git_dir) = tempdir() else {
            panic!("failed to create git tempdir");
        };
        assert!(std::fs::create_dir(git_dir.path().join(".git")).is_ok());
        assert!(apply_managed_qwen_settings(git_dir.path()).is_err());
    }

    #[test]
    fn build_memory_hub_mcp_server_and_merge_helpers_preserve_existing_config() {
        let cfg = sample_bridge_config(true);
        let srv = build_memory_hub_mcp_server(&cfg);
        assert_eq!(srv.name, MEMORY_HUB_MCP_SERVER_NAME);
        assert_eq!(srv.server_type.as_deref(), Some("http"));
        assert_eq!(srv.url.as_deref(), Some(cfg.endpoint_url.as_str()));
        assert_eq!(
            srv.headers.get("X-FDBase-Space-Id").map(String::as_str),
            Some("space-alpha")
        );
        assert_eq!(
            srv.headers.get("Authorization").map(String::as_str),
            Some("Bearer tok-secret-123")
        );

        let no_tok = build_memory_hub_mcp_server(&sample_bridge_config(false));
        assert!(!no_tok.headers.contains_key("Authorization"));

        // Merge --settings without clobbering existing keys
        let mut args = vec![
            "--settings".to_string(),
            r#"{"model":"sonnet","verbose":true}"#.to_string(),
        ];
        let patch = serde_json::json!({
            "autoMemoryEnabled": false,
            "autoDreamEnabled": false
        });
        assert!(merge_claude_settings_arg(&mut args, &patch).is_ok());
        assert_eq!(args.len(), 2);
        let Ok(merged_settings) = serde_json::from_str::<serde_json::Value>(&args[1]) else {
            panic!("merged settings should parse");
        };
        assert_eq!(merged_settings["model"], "sonnet");
        assert_eq!(merged_settings["verbose"], true);
        assert_eq!(merged_settings["autoMemoryEnabled"], false);
        assert_eq!(merged_settings["autoDreamEnabled"], false);

        // Merge --mcp-config without clobbering existing servers
        let mut mcp_args = vec![
            "--mcp-config".to_string(),
            r#"{"mcpServers":{"other":{"command":"echo"}}}"#.to_string(),
        ];
        assert!(merge_claude_mcp_config_arg(&mut mcp_args, &srv).is_ok());
        assert_eq!(mcp_args.len(), 2);
        let Ok(merged_mcp) = serde_json::from_str::<serde_json::Value>(&mcp_args[1]) else {
            panic!("merged mcp config should parse");
        };
        assert_eq!(merged_mcp["mcpServers"]["other"]["command"], "echo");
        assert_eq!(
            merged_mcp["mcpServers"][MEMORY_HUB_MCP_SERVER_NAME]["url"],
            cfg.endpoint_url
        );

        // ACP merge appends once and deduplicates by name
        let existing = vec![LocalHarnessMcpServerConfig {
            name: "docs".to_string(),
            server_type: Some("http".to_string()),
            command: None,
            args: Vec::new(),
            env: HashMap::new(),
            url: Some(format!("{}://{}", "http", "127.0.0.1:8787/mcp")),
            headers: HashMap::new(),
        }];
        let merged_acp = merge_acp_mcp_servers(&existing, Some(&cfg));
        assert_eq!(merged_acp.len(), 2);
        assert_eq!(merged_acp[1].name, MEMORY_HUB_MCP_SERVER_NAME);

        let deduped = merge_acp_mcp_servers(&merged_acp, Some(&cfg));
        assert_eq!(deduped.len(), 2);
    }

    #[test]
    fn default_memory_hub_bridge_activates_or_degrades_to_noop_on_offline() {
        let (cfg, status) = resolve_default_memory_hub_bridge(
            "claude",
            OwnMemoryMode::FdbaseManaged,
            false,
            None,
            Some("http://127.0.0.1:8787"),
            Some("tok-123"),
            Some("space-1"),
            None,
            false,
        );
        let cfg = cfg.expect("memory hub should auto-bridge");
        assert_eq!(cfg.space_id, "space-1");
        assert_eq!(cfg.endpoint_url, "http://127.0.0.1:8787/api/v1/mcp/memory");
        assert_eq!(status.state, MemoryHubBridgeState::Active);
        assert!(status.bridged);
        assert!(!status.degraded_to_noop);

        // Offline mode gracefully degrades to Noop with explicit status flags
        let (off_cfg, off_status) = resolve_default_memory_hub_bridge(
            "gemini",
            OwnMemoryMode::FdbaseManaged,
            false,
            None,
            Some("http://127.0.0.1:8787"),
            Some("tok-123"),
            Some("space-1"),
            None,
            true,
        );
        assert!(off_cfg.is_none());
        assert_eq!(off_status.state, MemoryHubBridgeState::DegradedNoop);
        assert!(off_status.degraded_to_noop);
        assert!(off_status.shared_risk);
    }
}
