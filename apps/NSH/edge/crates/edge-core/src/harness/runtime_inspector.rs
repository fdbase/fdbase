//! Shared Effective Runtime Inspector & Launch Planner (ZC-32).
//!
//! Produces a deterministic, redacted [`EffectiveRuntimeSnapshot`] reusing the exact same
//! env sanitization, `OwnMemoryMode` isolation planner, MCP merge, binary resolution, and
//! internal `NetworkProxyConfig` rules used when actually launching a local harness run.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::discovery::{
    collect_path_search_dirs, home_dir_fallback, partition_sanitized_extra_env,
    resolve_binary_in_dirs,
};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::acp_registry::{
    BUILTIN_L1_HARNESS_CATALOG, BUILTIN_ZEROCLAW_HARNESS_ID, resolve_acp_engine,
};
use crate::harness::own_memory::{
    MemoryHubMcpBridgeConfig, OwnMemoryMode, merge_acp_mcp_servers, plan_own_memory_isolation,
};
use crate::harness::types::{LocalHarnessMcpServerConfig, LocalHarnessRunRequest};
use crate::network_proxy::{RedactedNetworkProxyConfig, active_network_proxy_config};
use crate::permission_rules::PermissionMode;

/// Single applied environment variable with sensitive values masked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedEnvEntry {
    pub key: String,
    pub value: String,
    pub redacted: bool,
    pub source: String,
}

/// Single caller-supplied environment variable rejected by the sanitizer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedEnvEntry {
    pub key: String,
    pub reason: String,
}

/// Summary of an MCP server effective for the planned run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveMcpServerSummary {
    pub name: String,
    pub transport: String,
    pub source: String,
}

/// Frozen snapshot of the effective runtime configuration for a harness run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveRuntimeSnapshot {
    pub engine: String,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_binary: Option<String>,
    pub working_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub plan_mode: bool,
    pub permission_mode: PermissionMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_trust_level: Option<FolderTrustLevel>,
    pub own_memory_mode: OwnMemoryMode,
    pub own_memory_effective: String,
    pub memory_hub_mcp_attached: bool,
    pub applied_env: Vec<RedactedEnvEntry>,
    pub blocked_env: Vec<BlockedEnvEntry>,
    pub mcp_servers: Vec<EffectiveMcpServerSummary>,
    pub network_proxy: RedactedNetworkProxyConfig,
    pub config_epoch: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// Input parameters for `harness.inspectEffectiveRuntime`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectEffectiveRuntimeRequest {
    pub engine: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub plan_mode: bool,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub mcp_servers: Vec<LocalHarnessMcpServerConfig>,
    #[serde(default)]
    pub own_memory_mode: OwnMemoryMode,
    #[serde(default)]
    pub strict_setting_sources: bool,
    #[serde(default)]
    pub memory_hub_mcp: Option<MemoryHubMcpBridgeConfig>,
}

/// Returns `true` if `key` looks like a secret/credential env var that must be redacted.
pub fn is_sensitive_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.contains("KEY")
        || upper.contains("TOKEN")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
        || upper.contains("PASSWD")
        || upper.contains("AUTH")
        || upper.contains("CREDENTIAL")
        || upper.contains("COOKIE")
        || upper.contains("PRIVATE")
}

/// Redacts a value if its key is sensitive, preserving a tiny non-secret prefix/length hint.
pub fn redact_env_value(key: &str, value: &str) -> (String, bool) {
    if is_sensitive_env_key(key) {
        ("***redacted***".to_string(), true)
    } else if value.len() > 256 {
        let mut preview: String = value.chars().take(240).collect();
        preview.push_str("...[truncated]");
        (preview, false)
    } else {
        (value.to_string(), false)
    }
}

/// Builds a frozen [`EffectiveRuntimeSnapshot`] directly from a [`LocalHarnessRunRequest`].
pub fn snapshot_from_run_request(
    req: &LocalHarnessRunRequest,
    folder_trust_level: Option<FolderTrustLevel>,
    config_epoch: u64,
) -> EffectiveRuntimeSnapshot {
    inspect_effective_runtime(
        &InspectEffectiveRuntimeRequest {
            engine: req.engine.clone(),
            cwd: Some(req.cwd.clone()),
            model: req.model.clone(),
            reasoning_effort: req.reasoning_effort.clone(),
            plan_mode: req.plan_mode,
            permission_mode: Some(req.permission_mode),
            env: req.env.clone(),
            mcp_servers: req.mcp_servers.clone(),
            own_memory_mode: req.own_memory_mode,
            strict_setting_sources: req.strict_setting_sources,
            memory_hub_mcp: req.memory_hub_mcp.clone(),
        },
        folder_trust_level,
        config_epoch,
    )
}

/// Computes the effective runtime snapshot using the exact same planners as run startup.
pub fn inspect_effective_runtime(
    req: &InspectEffectiveRuntimeRequest,
    folder_trust_level: Option<FolderTrustLevel>,
    config_epoch: u64,
) -> EffectiveRuntimeSnapshot {
    let engine_id = req.engine.trim().to_ascii_lowercase();
    let home = home_dir_fallback();
    let search_dirs = collect_path_search_dirs(home.as_deref());

    let (protocol, resolved_binary) = resolve_engine_protocol_and_binary(&engine_id, &search_dirs);

    // Extra engine-specific stripped OAuth/token env vars.
    let extra_strip: &[&str] = match engine_id.as_str() {
        "zeroclaw" | "claude" => &[
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_SESSION_TOKEN",
            "ANTHROPIC_AUTH_TOKEN",
        ],
        _ => &[],
    };

    let (applied_map, blocked_pairs) = partition_sanitized_extra_env(&req.env, extra_strip);

    let isolation =
        plan_own_memory_isolation(&engine_id, req.own_memory_mode, req.strict_setting_sources);

    let mut applied_by_key: BTreeMap<String, RedactedEnvEntry> = BTreeMap::new();
    for (k, v) in applied_map {
        let (preview, redacted) = redact_env_value(&k, &v);
        applied_by_key.insert(
            k.clone(),
            RedactedEnvEntry {
                key: k,
                value: preview,
                redacted,
                source: "request".to_string(),
            },
        );
    }
    for (k, v) in &isolation.env_overrides {
        let (preview, redacted) = redact_env_value(k, v);
        applied_by_key.insert(
            k.to_string(),
            RedactedEnvEntry {
                key: k.to_string(),
                value: preview,
                redacted,
                source: "own_memory_isolation".to_string(),
            },
        );
    }

    let proxy = active_network_proxy_config();
    if proxy.is_active() {
        let mut proxy_env = HashMap::new();
        proxy.inject_into_child_env(&mut proxy_env);
        for (k, v) in proxy_env {
            // Only record uppercase canonical keys once in the snapshot.
            if k.chars().all(|c| !c.is_ascii_lowercase()) {
                let redacted_val = if k.contains("PROXY") && k != "NO_PROXY" {
                    proxy
                        .redacted()
                        .http_proxy
                        .filter(|_| k == "HTTP_PROXY")
                        .or_else(|| proxy.redacted().https_proxy.filter(|_| k == "HTTPS_PROXY"))
                        .or_else(|| proxy.redacted().all_proxy.filter(|_| k == "ALL_PROXY"))
                        .unwrap_or(v)
                } else {
                    v
                };
                applied_by_key.insert(
                    k.clone(),
                    RedactedEnvEntry {
                        key: k,
                        value: redacted_val,
                        redacted: false,
                        source: "internal_network_proxy".to_string(),
                    },
                );
            }
        }
    }

    let blocked_env: Vec<BlockedEnvEntry> = blocked_pairs
        .into_iter()
        .map(|(key, reason)| BlockedEnvEntry { key, reason })
        .collect();

    let merged_mcp = merge_acp_mcp_servers(&req.mcp_servers, req.memory_hub_mcp.as_ref());
    let mcp_servers: Vec<EffectiveMcpServerSummary> = merged_mcp
        .iter()
        .map(|s| {
            let transport = if s.url.is_some() { "http" } else { "stdio" };
            let source = if s.name == "fdbase-memory-hub" {
                "memory_hub_bridge"
            } else {
                "request"
            };
            EffectiveMcpServerSummary {
                name: s.name.clone(),
                transport: transport.to_string(),
                source: source.to_string(),
            }
        })
        .collect();

    let mut warnings = Vec::new();
    if let Some(w) = isolation.warning {
        warnings.push(w);
    }
    if req.plan_mode {
        warnings.push(
            "plan_mode is active: mutating and shell tools are restricted to read-only inspection"
                .to_string(),
        );
    }
    if folder_trust_level == Some(FolderTrustLevel::ReadOnly) {
        warnings.push(
            "workspace folder_trust is read_only: file mutations and shell execution are blocked"
                .to_string(),
        );
    }

    let working_dir = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            std::fs::canonicalize(Path::new(s))
                .unwrap_or_else(|_| PathBuf::from(s))
                .to_string_lossy()
                .to_string()
        })
        .unwrap_or_default();

    EffectiveRuntimeSnapshot {
        engine: engine_id,
        protocol,
        resolved_binary,
        working_dir,
        model: req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        reasoning_effort: req
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        plan_mode: req.plan_mode,
        permission_mode: req.permission_mode.unwrap_or_default(),
        folder_trust_level,
        own_memory_mode: req.own_memory_mode,
        own_memory_effective: format!("{:?}", req.own_memory_mode),
        memory_hub_mcp_attached: req.memory_hub_mcp.is_some(),
        applied_env: applied_by_key.into_values().collect(),
        blocked_env,
        mcp_servers,
        network_proxy: proxy.redacted(),
        config_epoch,
        warnings,
    }
}

fn resolve_engine_protocol_and_binary(
    engine_id: &str,
    search_dirs: &[PathBuf],
) -> (String, Option<String>) {
    if engine_id == BUILTIN_ZEROCLAW_HARNESS_ID {
        return ("zeroclaw-builtin".to_string(), None);
    }
    if let Some(spec) = BUILTIN_L1_HARNESS_CATALOG
        .iter()
        .find(|s| s.id == engine_id)
    {
        let bin = resolve_binary_in_dirs(spec.binary, search_dirs)
            .map(|p| p.to_string_lossy().to_string());
        return ("native-l1".to_string(), bin);
    }
    if let Some(resolved) = resolve_acp_engine(engine_id) {
        let bin = resolve_binary_in_dirs(&resolved.binary, search_dirs)
            .map(|p| p.to_string_lossy().to_string());
        return ("acp".to_string(), bin);
    }
    ("unknown".to_string(), None)
}
