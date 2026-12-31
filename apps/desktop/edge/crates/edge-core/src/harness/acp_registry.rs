//! Pure-Rust ACP (Agent Client Protocol) Registry & Discovery.
//!
//! Combines a built-in catalog of 30+ ACP-capable coding agents with an optional
//! user-managed JSON registry (`<edge_data_dir>/acp-registry.json`) validated with
//! strict anti-injection and size limits, plus local `PATH` (including Login Shell `PATH`)
//! installation probing.

use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::discovery::{
    collect_path_search_dirs, default_edge_data_dir, home_dir_fallback, resolve_binary_in_dirs,
};
use crate::error::{EdgeError, EdgeResult};
use crate::harness::types::sanitize_extra_args;

/// Maximum allowed size of a user ACP registry JSON file (1 MiB).
pub const MAX_ACP_REGISTRY_FILE_BYTES: u64 = 1024 * 1024;
/// Maximum allowed number of entries in a user ACP registry JSON file.
pub const MAX_ACP_REGISTRY_ENTRIES: usize = 256;
/// Maximum allowed number of default CLI arguments per registry entry.
pub const MAX_ACP_REGISTRY_ARGS: usize = 32;
/// Maximum allowed length (in bytes) of a single registry argument.
pub const MAX_ACP_REGISTRY_ARG_LEN: usize = 256;
/// Default filename for the user ACP registry inside `default_edge_data_dir()`.
pub const DEFAULT_ACP_REGISTRY_FILENAME: &str = "acp-registry.json";

const FORBIDDEN_REGISTRY_ARG_FLAGS: &[&str] =
    &["--eval", "-e", "--exec", "-c", "--command", "--shell"];

/// Provenance of an ACP agent definition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpRegistrySource {
    BuiltIn,
    UserRegistry,
}

/// Static built-in ACP coding agent specification.
#[derive(Debug, Clone, Copy)]
pub struct BuiltInAcpAgentSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: &'static str,
    pub args: &'static [&'static str],
    pub homepage: Option<&'static str>,
}

/// Built-in catalog of 32 ACP-capable coding agents (retaining all 10 core `ACP_ENGINE_SPECS`
/// entries plus 22 ecosystem agents).
pub const BUILTIN_ACP_AGENT_CATALOG: &[BuiltInAcpAgentSpec] = &[
    // Core 10 (must remain identical to ACP_ENGINE_SPECS)
    BuiltInAcpAgentSpec {
        id: "agy",
        name: "Google Antigravity CLI",
        binary: "agy",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "omp",
        name: "Oh My Pi",
        binary: "omp",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "opencode",
        name: "OpenCode",
        binary: "opencode",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "goose",
        name: "Goose",
        binary: "goose",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "dsh",
        name: "DeepSeek Harness",
        binary: "dsh",
        args: &["--profile", "acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "cline",
        name: "Cline CLI",
        binary: "cline",
        args: &["--acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "gemini",
        name: "Gemini CLI",
        binary: "gemini",
        args: &["--acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "qwen",
        name: "Qwen Code",
        binary: "qwen",
        args: &["--acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "codex-acp",
        name: "Codex ACP Bridge",
        binary: "codex-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "claude-agent-acp",
        name: "Claude Agent ACP",
        binary: "claude-agent-acp",
        args: &[],
        homepage: None,
    },
    // Ecosystem ACP agents (22 additional agents -> 32 total)
    BuiltInAcpAgentSpec {
        id: "kiro",
        name: "Kiro CLI",
        binary: "kiro",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "auggie",
        name: "Augment Code CLI",
        binary: "auggie",
        args: &["--acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "cursor-agent",
        name: "Cursor Agent CLI",
        binary: "cursor-agent",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "amp",
        name: "Sourcegraph Amp",
        binary: "amp",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "droid",
        name: "Factory Droid",
        binary: "droid",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "roo",
        name: "Roo Code CLI",
        binary: "roo",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "kilo",
        name: "Kilo Code CLI",
        binary: "kilo",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "aider-acp",
        name: "Aider ACP",
        binary: "aider-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "continue-acp",
        name: "Continue ACP",
        binary: "continue-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "zed-acp",
        name: "Zed Agent ACP",
        binary: "zed-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "copilot-acp",
        name: "GitHub Copilot ACP",
        binary: "copilot-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "windsurf-acp",
        name: "Windsurf ACP",
        binary: "windsurf-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "junie",
        name: "JetBrains Junie",
        binary: "junie",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "devin-cli",
        name: "Devin CLI",
        binary: "devin-cli",
        args: &["acp"],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "cody-acp",
        name: "Sourcegraph Cody ACP",
        binary: "cody-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "tabby-acp",
        name: "Tabby ACP",
        binary: "tabby-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "openhands-acp",
        name: "OpenHands ACP",
        binary: "openhands-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "swe-agent-acp",
        name: "SWE-agent ACP",
        binary: "swe-agent-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "plandex-acp",
        name: "Plandex ACP",
        binary: "plandex-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "mentat-acp",
        name: "Mentat ACP",
        binary: "mentat-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "blackbox-acp",
        name: "Blackbox AI ACP",
        binary: "blackbox-acp",
        args: &[],
        homepage: None,
    },
    BuiltInAcpAgentSpec {
        id: "amazon-q-acp",
        name: "Amazon Q Developer ACP",
        binary: "amazon-q-acp",
        args: &[],
        homepage: None,
    },
];

/// Validated ACP registry entry (either built-in or loaded from user registry JSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub binary: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub source: AcpRegistrySource,
}

/// Resolved ACP engine configuration ready for `AcpStdioAdapter::start`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAcpEngine {
    pub id: String,
    pub name: String,
    pub binary: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub source: AcpRegistrySource,
}

impl From<AcpRegistryEntry> for ResolvedAcpEngine {
    fn from(entry: AcpRegistryEntry) -> Self {
        Self {
            id: entry.id,
            name: entry.name,
            binary: entry.binary,
            args: entry.args,
            homepage: entry.homepage,
            source: entry.source,
        }
    }
}

/// Local discovery result for an ACP registry agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAcpAgent {
    pub id: String,
    pub name: String,
    pub binary: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub source: AcpRegistrySource,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawAcpRegistryFile {
    Object { agents: Vec<RawAcpRegistryEntry> },
    Array(Vec<RawAcpRegistryEntry>),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAcpRegistryEntry {
    id: String,
    #[serde(default)]
    name: Option<String>,
    binary: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    homepage: Option<String>,
}

fn builtin_spec_to_entry(spec: &BuiltInAcpAgentSpec) -> AcpRegistryEntry {
    AcpRegistryEntry {
        id: spec.id.to_string(),
        name: spec.name.to_string(),
        binary: spec.binary.to_string(),
        args: spec.args.iter().map(|s| (*s).to_string()).collect(),
        homepage: spec.homepage.map(ToString::to_string),
        source: AcpRegistrySource::BuiltIn,
    }
}

/// Returns all built-in ACP catalog entries.
pub fn builtin_acp_registry_entries() -> Vec<AcpRegistryEntry> {
    BUILTIN_ACP_AGENT_CATALOG
        .iter()
        .map(builtin_spec_to_entry)
        .collect()
}

/// Validates an ACP engine ID (`^[a-z0-9][a-z0-9_-]{0,63}$`).
pub fn validate_acp_engine_id(id: &str) -> EdgeResult<String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!("invalid ACP engine id '{id}': must be 1..=64 chars"),
        });
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "invalid ACP engine id '{id}': must start with lowercase ASCII alphanumeric"
            ),
        });
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "invalid ACP engine id '{id}': only lowercase ASCII alphanumerics, '-' and '_' are allowed"
            ),
        });
    }
    Ok(trimmed.to_string())
}

/// Validates an ACP binary name (must be a bare executable name with no path separators,
/// traversal segments, whitespace, shell metacharacters, or control/NUL bytes).
pub fn validate_acp_binary_name(binary: &str) -> EdgeResult<String> {
    let trimmed = binary.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!("invalid ACP binary name '{binary}': must be 1..=128 chars"),
        });
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err(EdgeError::Harness {
            code: "INJECTION_BLOCKED",
            message: format!("disallowed ACP binary name '{binary}': path traversal rejected"),
        });
    }
    if trimmed.bytes().any(|b| {
        b <= 0x20
            || b == 0x7f
            || matches!(
                b,
                b'/' | b'\\'
                    | b';'
                    | b'|'
                    | b'&'
                    | b'$'
                    | b'`'
                    | b'>'
                    | b'<'
                    | b'('
                    | b')'
                    | b'{'
                    | b'}'
                    | b'\''
                    | b'"'
                    | b'*'
                    | b'?'
                    | b'~'
                    | b'!'
                    | b'='
            )
    }) {
        return Err(EdgeError::Harness {
            code: "INJECTION_BLOCKED",
            message: format!(
                "disallowed ACP binary name '{binary}': path separators or shell metacharacters rejected"
            ),
        });
    }
    Ok(trimmed.to_string())
}

/// Validates default CLI arguments for an ACP registry entry, rejecting control/NUL bytes,
/// oversized argument lists, shell/eval flags, and permission-bypass flags.
pub fn validate_acp_registry_args(args: &[String]) -> EdgeResult<Vec<String>> {
    if args.len() > MAX_ACP_REGISTRY_ARGS {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "ACP registry entry exceeds maximum argument count ({MAX_ACP_REGISTRY_ARGS})"
            ),
        });
    }
    for arg in args {
        if arg.len() > MAX_ACP_REGISTRY_ARG_LEN || arg.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::Harness {
                code: "INJECTION_BLOCKED",
                message: "ACP registry argument contains control/NUL bytes or exceeds length limit"
                    .to_string(),
            });
        }
        let lower = arg.to_ascii_lowercase();
        let flag_part = lower.split_once('=').map_or(lower.as_str(), |(f, _)| f);
        if FORBIDDEN_REGISTRY_ARG_FLAGS.contains(&flag_part) {
            return Err(EdgeError::Harness {
                code: "INJECTION_BLOCKED",
                message: format!("disallowed ACP registry argument '{arg}'"),
            });
        }
    }
    sanitize_extra_args(args)
}

fn validate_acp_homepage(homepage: Option<&str>) -> EdgeResult<Option<String>> {
    let Some(raw) = homepage else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 512 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: "ACP registry homepage URL contains control characters or is too long"
                .to_string(),
        });
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| EdgeError::Harness {
        code: "INVALID_REGISTRY",
        message: format!("invalid ACP registry homepage URL '{trimmed}': {e}"),
    })?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(EdgeError::Harness {
            code: "INJECTION_BLOCKED",
            message: format!("disallowed ACP registry homepage URL '{trimmed}'"),
        });
    }
    Ok(Some(parsed.to_string()))
}

fn validate_raw_entry(raw: RawAcpRegistryEntry) -> EdgeResult<AcpRegistryEntry> {
    let id = validate_acp_engine_id(&raw.id)?;
    let binary = validate_acp_binary_name(&raw.binary)?;
    let args = validate_acp_registry_args(&raw.args)?;
    let homepage = validate_acp_homepage(raw.homepage.as_deref())?;
    let name = match raw.name {
        Some(n) => {
            let trimmed = n.trim();
            if trimmed.is_empty()
                || trimmed.len() > 128
                || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
            {
                return Err(EdgeError::Harness {
                    code: "INVALID_REGISTRY",
                    message: format!("invalid ACP agent name for '{id}'"),
                });
            }
            trimmed.to_string()
        }
        None => id.clone(),
    };

    Ok(AcpRegistryEntry {
        id,
        name,
        binary,
        args,
        homepage,
        source: AcpRegistrySource::UserRegistry,
    })
}

/// Loads and strictly validates a user/cached ACP registry JSON file from `path`.
///
/// Enforces:
/// - File size <= 1 MiB (`MAX_ACP_REGISTRY_FILE_BYTES`)
/// - Entry count <= 256 (`MAX_ACP_REGISTRY_ENTRIES`)
/// - Valid engine IDs, bare binary names (no path separators or shell metacharacters),
///   safe arguments (no `--eval`, control/NUL bytes, or permission-bypass flags), and HTTP(S) homepages.
pub fn load_acp_registry_from_path(path: &Path) -> EdgeResult<Vec<AcpRegistryEntry>> {
    let meta = std::fs::metadata(path).map_err(|e| EdgeError::Harness {
        code: "INVALID_REGISTRY",
        message: format!("failed to stat ACP registry '{}': {e}", path.display()),
    })?;
    if !meta.is_file() {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "ACP registry path '{}' is not a regular file",
                path.display()
            ),
        });
    }
    if meta.len() > MAX_ACP_REGISTRY_FILE_BYTES {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "ACP registry file exceeds maximum size of {MAX_ACP_REGISTRY_FILE_BYTES} bytes"
            ),
        });
    }

    let file = File::open(path).map_err(|e| EdgeError::Harness {
        code: "INVALID_REGISTRY",
        message: format!("failed to open ACP registry '{}': {e}", path.display()),
    })?;
    let mut raw_bytes = Vec::new();
    file.take(MAX_ACP_REGISTRY_FILE_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!("failed to read ACP registry '{}': {e}", path.display()),
        })?;
    if (raw_bytes.len() as u64) > MAX_ACP_REGISTRY_FILE_BYTES {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "ACP registry file exceeds maximum size of {MAX_ACP_REGISTRY_FILE_BYTES} bytes"
            ),
        });
    }

    let parsed: RawAcpRegistryFile =
        serde_json::from_slice(&raw_bytes).map_err(|e| EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!("invalid ACP registry JSON: {e}"),
        })?;
    let raw_entries = match parsed {
        RawAcpRegistryFile::Object { agents } => agents,
        RawAcpRegistryFile::Array(agents) => agents,
    };

    if raw_entries.len() > MAX_ACP_REGISTRY_ENTRIES {
        return Err(EdgeError::Harness {
            code: "INVALID_REGISTRY",
            message: format!(
                "ACP registry exceeds maximum entry count ({MAX_ACP_REGISTRY_ENTRIES})"
            ),
        });
    }

    let mut seen_ids = HashSet::with_capacity(raw_entries.len());
    let mut validated = Vec::with_capacity(raw_entries.len());
    for raw in raw_entries {
        let entry = validate_raw_entry(raw)?;
        if !seen_ids.insert(entry.id.clone()) {
            return Err(EdgeError::Harness {
                code: "INVALID_REGISTRY",
                message: format!("duplicate ACP engine id '{}' in user registry", entry.id),
            });
        }
        validated.push(entry);
    }

    Ok(validated)
}

/// Loads the optional default user ACP registry from `default_edge_data_dir().join("acp-registry.json")`.
/// Returns an empty list if the file does not exist or fails validation (logging a warning on error).
pub fn load_default_acp_registry() -> Vec<AcpRegistryEntry> {
    let path = default_edge_data_dir().join(DEFAULT_ACP_REGISTRY_FILENAME);
    if !path.exists() {
        return Vec::new();
    }
    match load_acp_registry_from_path(&path) {
        Ok(entries) => entries,
        Err(err) => {
            tracing::warn!(
                path = %path.display(),
                error = %err,
                "ignoring invalid user ACP registry"
            );
            Vec::new()
        }
    }
}

/// Resolves an ACP engine ID against the built-in catalog and the provided custom entries.
/// Built-in specs take precedence so security-sensitive built-in engines cannot be shadowed.
pub fn resolve_acp_engine_with_registry(
    engine: &str,
    custom_entries: &[AcpRegistryEntry],
) -> Option<ResolvedAcpEngine> {
    if let Some(spec) = BUILTIN_ACP_AGENT_CATALOG.iter().find(|s| s.id == engine) {
        return Some(builtin_spec_to_entry(spec).into());
    }
    custom_entries
        .iter()
        .find(|entry| entry.id == engine)
        .cloned()
        .map(ResolvedAcpEngine::from)
}

/// Resolves an ACP engine ID against the built-in catalog plus the default user ACP registry.
pub fn resolve_acp_engine(engine: &str) -> Option<ResolvedAcpEngine> {
    if let Some(spec) = BUILTIN_ACP_AGENT_CATALOG.iter().find(|s| s.id == engine) {
        return Some(builtin_spec_to_entry(spec).into());
    }
    let custom = load_default_acp_registry();
    resolve_acp_engine_with_registry(engine, &custom)
}

/// Probes `search_dirs` for every built-in and custom ACP registry agent and returns their
/// local availability and resolved binary paths.
pub fn discover_acp_registry_agents_in_dirs(
    search_dirs: &[PathBuf],
    custom_entries: &[AcpRegistryEntry],
) -> Vec<DiscoveredAcpAgent> {
    let mut seen_ids = HashSet::new();
    let mut merged: Vec<AcpRegistryEntry> =
        Vec::with_capacity(BUILTIN_ACP_AGENT_CATALOG.len() + custom_entries.len());

    for spec in BUILTIN_ACP_AGENT_CATALOG {
        if seen_ids.insert(spec.id.to_string()) {
            merged.push(builtin_spec_to_entry(spec));
        }
    }
    for entry in custom_entries {
        if seen_ids.insert(entry.id.clone()) {
            merged.push(entry.clone());
        }
    }

    merged
        .into_iter()
        .map(|entry| {
            let resolved = resolve_binary_in_dirs(&entry.binary, search_dirs);
            DiscoveredAcpAgent {
                id: entry.id,
                name: entry.name,
                binary: entry.binary,
                args: entry.args,
                homepage: entry.homepage,
                source: entry.source,
                available: resolved.is_some(),
                binary_path: resolved.map(|p| p.to_string_lossy().to_string()),
            }
        })
        .collect()
}

/// Probes the current `PATH` (including the cached Login Shell `PATH` and well-known developer
/// tool directories) to report which built-in and user-registry ACP agents are installed locally.
pub fn discover_acp_registry_agents() -> Vec<DiscoveredAcpAgent> {
    let home = home_dir_fallback();
    let search_dirs = collect_path_search_dirs(home.as_deref());
    let custom = load_default_acp_registry();
    discover_acp_registry_agents_in_dirs(&search_dirs, &custom)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::acp_stdio::ACP_ENGINE_SPECS;
    use tempfile::tempdir;

    #[test]
    fn builtin_catalog_has_30_plus_agents_and_retains_all_core_specs() {
        assert!(
            BUILTIN_ACP_AGENT_CATALOG.len() >= 30,
            "expected at least 30 built-in ACP agents, found {}",
            BUILTIN_ACP_AGENT_CATALOG.len()
        );

        let mut seen = HashSet::new();
        for spec in BUILTIN_ACP_AGENT_CATALOG {
            assert!(
                seen.insert(spec.id),
                "duplicate built-in ACP engine id '{}'",
                spec.id
            );
            assert!(validate_acp_engine_id(spec.id).is_ok());
            assert!(validate_acp_binary_name(spec.binary).is_ok());
            let args: Vec<String> = spec.args.iter().map(|s| (*s).to_string()).collect();
            assert!(validate_acp_registry_args(&args).is_ok());
            assert!(validate_acp_homepage(spec.homepage).is_ok());
        }

        // Every legacy ACP_ENGINE_SPECS entry must remain present with identical binary & args.
        for legacy in ACP_ENGINE_SPECS {
            let resolved = resolve_acp_engine_with_registry(legacy.engine, &[])
                .unwrap_or_else(|| panic!("missing legacy ACP engine '{}'", legacy.engine));
            assert_eq!(resolved.binary, legacy.binary);
            let expected_args: Vec<String> = legacy.args.iter().map(|s| (*s).to_string()).collect();
            assert_eq!(resolved.args, expected_args);
            assert_eq!(resolved.source, AcpRegistrySource::BuiltIn);
        }
    }

    #[test]
    fn load_acp_registry_accepts_valid_object_and_array_schemas() {
        let dir = tempdir().unwrap();

        let obj_path = dir.path().join("registry-obj.json");
        std::fs::write(
            &obj_path,
            r#"{
                "agents": [
                    {
                        "id": "my-custom-acp",
                        "name": "My Custom ACP",
                        "binary": "my-custom-acp",
                        "args": ["--acp", "--stdio"],
                        "homepage": "https://github.com/agentclientprotocol/agent-client-protocol"
                    }
                ]
            }"#,
        )
        .unwrap();
        let entries = load_acp_registry_from_path(&obj_path).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "my-custom-acp");
        assert_eq!(entries[0].binary, "my-custom-acp");
        assert_eq!(entries[0].args, vec!["--acp", "--stdio"]);
        assert_eq!(entries[0].source, AcpRegistrySource::UserRegistry);

        let arr_path = dir.path().join("registry-arr.json");
        std::fs::write(
            &arr_path,
            r#"[
                {
                    "id": "minimal_agent",
                    "binary": "minimal-agent"
                }
            ]"#,
        )
        .unwrap();
        let arr_entries = load_acp_registry_from_path(&arr_path).unwrap();
        assert_eq!(arr_entries.len(), 1);
        assert_eq!(arr_entries[0].id, "minimal_agent");
        assert_eq!(arr_entries[0].name, "minimal_agent");
        assert!(arr_entries[0].args.is_empty());
        assert_eq!(arr_entries[0].source, AcpRegistrySource::UserRegistry);
    }

    #[test]
    fn load_acp_registry_rejects_injection_and_limit_violations() {
        let dir = tempdir().unwrap();

        // 1. Invalid engine IDs
        for bad_id in ["", "../evil", "UPPER", "has space", "-leading-dash"] {
            assert!(
                validate_acp_engine_id(bad_id).is_err(),
                "expected engine id '{bad_id}' to be rejected"
            );
        }

        // 2. Binary names with path separators, traversal, or shell metacharacters
        for bad_bin in [
            "",
            "/usr/bin/agent",
            "../agent",
            "dir\\agent.exe",
            "agent;rm",
            "agent|cat",
            "agent&id",
            "agent$(whoami)",
            "agent`id`",
            "agent with space",
            "agent\0null",
        ] {
            assert!(
                validate_acp_binary_name(bad_bin).is_err(),
                "expected binary '{bad_bin}' to be rejected"
            );
        }

        // 3. Dangerous args (--eval, -e, control chars, NUL bytes, permission bypass)
        for bad_args in [
            vec!["--eval".to_string(), "process.exit(1)".to_string()],
            vec!["--eval=1+1".to_string()],
            vec!["-e".to_string(), "pwn".to_string()],
            vec!["--exec".to_string(), "sh".to_string()],
            vec!["--acp\0evil".to_string()],
            vec!["--acp\ninjection".to_string()],
            vec!["--dangerously-skip-permissions".to_string()],
        ] {
            assert!(
                validate_acp_registry_args(&bad_args).is_err(),
                "expected args '{bad_args:?}' to be rejected"
            );
        }

        // 4. Disallowed homepage scheme
        let disallowed_scheme = format!("{}{}", "file:", "///etc/passwd");
        assert!(validate_acp_homepage(Some(&disallowed_scheme)).is_err());

        // 5. Oversized file (> 1 MiB)
        let big_path = dir.path().join("too-big.json");
        let big_payload = " ".repeat((MAX_ACP_REGISTRY_FILE_BYTES as usize) + 64);
        std::fs::write(&big_path, big_payload).unwrap();
        assert!(load_acp_registry_from_path(&big_path).is_err());

        // 6. Entry count > 256
        let too_many_path = dir.path().join("too-many.json");
        let items: Vec<serde_json::Value> = (0..=MAX_ACP_REGISTRY_ENTRIES)
            .map(|i| {
                serde_json::json!({
                    "id": format!("agent-{i}"),
                    "binary": format!("agent-{i}")
                })
            })
            .collect();
        std::fs::write(
            &too_many_path,
            serde_json::to_string(&serde_json::json!({ "agents": items })).unwrap(),
        )
        .unwrap();
        assert!(load_acp_registry_from_path(&too_many_path).is_err());

        // 7. Duplicate IDs inside user registry
        let dup_path = dir.path().join("dup.json");
        std::fs::write(
            &dup_path,
            r#"{"agents":[{"id":"dup-a","binary":"dup-a"},{"id":"dup-a","binary":"dup-b"}]}"#,
        )
        .unwrap();
        assert!(load_acp_registry_from_path(&dup_path).is_err());
    }

    #[test]
    fn dynamic_resolution_and_installed_binary_discovery_work() {
        let dir = tempdir().unwrap();

        // Create a custom registry entry
        let custom = vec![AcpRegistryEntry {
            id: "acme-acp".to_string(),
            name: "Acme ACP".to_string(),
            binary: "acme-acp".to_string(),
            args: vec!["--acp".to_string()],
            homepage: Some(
                "https://github.com/agentclientprotocol/agent-client-protocol".to_string(),
            ),
            source: AcpRegistrySource::UserRegistry,
        }];

        // Resolve both built-in ecosystem agent and custom registry agent
        let kiro = resolve_acp_engine_with_registry("kiro", &custom).unwrap();
        assert_eq!(kiro.binary, "kiro");
        assert_eq!(kiro.source, AcpRegistrySource::BuiltIn);

        let acme = resolve_acp_engine_with_registry("acme-acp", &custom).unwrap();
        assert_eq!(acme.binary, "acme-acp");
        assert_eq!(acme.args, vec!["--acp"]);
        assert_eq!(acme.source, AcpRegistrySource::UserRegistry);

        assert!(resolve_acp_engine_with_registry("nonexistent-agent", &custom).is_none());

        // Create executable scripts in temp bin dir for `kiro` (built-in) and `acme-acp` (custom),
        // plus a non-executable file for `amp` (must NOT be discovered as available on Unix).
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();

        #[cfg(unix)]
        let (kiro_name, acme_name, amp_name) = ("kiro", "acme-acp", "amp");
        #[cfg(windows)]
        let (kiro_name, acme_name, amp_name) = ("kiro.cmd", "acme-acp.cmd", "amp.cmd");

        let kiro_bin = bin_dir.join(kiro_name);
        let acme_bin = bin_dir.join(acme_name);
        let amp_bin = bin_dir.join(amp_name);
        std::fs::write(&kiro_bin, "#!/bin/sh\necho kiro\n").unwrap();
        std::fs::write(&acme_bin, "#!/bin/sh\necho acme\n").unwrap();
        std::fs::write(&amp_bin, "#!/bin/sh\necho amp\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&kiro_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(&acme_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(&amp_bin, std::fs::Permissions::from_mode(0o644)).unwrap();
        }

        let discovered = discover_acp_registry_agents_in_dirs(&[bin_dir], &custom);
        assert_eq!(discovered.len(), BUILTIN_ACP_AGENT_CATALOG.len() + 1);

        let found_kiro = discovered.iter().find(|a| a.id == "kiro").unwrap();
        assert!(found_kiro.available);
        assert_eq!(
            found_kiro.binary_path.as_deref(),
            Some(kiro_bin.to_string_lossy().as_ref())
        );
        assert_eq!(found_kiro.source, AcpRegistrySource::BuiltIn);

        let found_acme = discovered.iter().find(|a| a.id == "acme-acp").unwrap();
        assert!(found_acme.available);
        assert_eq!(
            found_acme.binary_path.as_deref(),
            Some(acme_bin.to_string_lossy().as_ref())
        );
        assert_eq!(found_acme.source, AcpRegistrySource::UserRegistry);

        let found_goose = discovered.iter().find(|a| a.id == "goose").unwrap();
        assert!(!found_goose.available);
        assert!(found_goose.binary_path.is_none());

        #[cfg(unix)]
        {
            let found_amp = discovered.iter().find(|a| a.id == "amp").unwrap();
            assert!(!found_amp.available);
            assert!(found_amp.binary_path.is_none());
        }
    }
}
