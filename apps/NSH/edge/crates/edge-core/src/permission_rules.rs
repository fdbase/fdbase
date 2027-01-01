//! Persistent workspace-scoped permission allowlist rules (`<data_dir>/permission-rules.json`).
//!
//! Supports Bash command-prefix granularity (e.g. `cargo test`, `git status`) and
//! MCP / built-in tool granularity (e.g. `mcp__github__list_issues`, `write_file`),
//! persisted atomically with strict `0600` file permissions.

use std::path::{Path, PathBuf};
use std::sync::RwLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credentials::{atomic_write_private_file, ensure_private_dir};
use crate::error::{EdgeError, EdgeResult};

/// Filename inside `<data_dir>` for persisted workspace permission rules.
pub const PERMISSION_RULES_FILENAME: &str = "permission-rules.json";
/// Hard cap on persisted permission rules to prevent unbounded growth.
pub const MAX_PERMISSION_RULES: usize = 512;

/// Orthogonal tool execution permission mode (independent of `plan_mode: bool`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    /// Prompt the user for every mutating / side-effecting tool call unless allowlisted.
    Ask,
    /// Guarded default: read-only tools execute immediately; mutating/shell tools require
    /// approval unless matched by a persisted workspace allowlist rule.
    #[default]
    Guarded,
    /// Automatically approve workspace-scoped mutating tools (still respects FolderTrust
    /// `ReadOnly` hard boundary and `plan_mode: true` read-only enforcement).
    Auto,
}

impl PermissionMode {
    /// Parses a permission mode string (`ask` | `guarded` | `auto`), defaulting to `Guarded`.
    pub fn parse_loose(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ask" => Some(Self::Ask),
            "guarded" | "default" => Some(Self::Guarded),
            "auto" | "allow" => Some(Self::Auto),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Guarded => "guarded",
            Self::Auto => "auto",
        }
    }
}

/// Matching granularity for a persisted workspace permission rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionRuleKind {
    /// Matches shell commands starting with `pattern` on a whitespace/token boundary
    /// (e.g. `cargo test` matches `cargo test --lib` but NOT `cargo testing`).
    BashPrefix,
    /// Matches an MCP tool name (exact match or `<server>__*` prefix wildcard).
    McpTool,
    /// Matches a built-in harness tool name (e.g. `write_file`, `apply_patch`).
    ToolName,
}

/// Single persisted workspace permission allowlist rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    pub id: String,
    pub workspace_root: String,
    pub kind: PermissionRuleKind,
    pub pattern: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Request payload for adding a new workspace permission rule.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddPermissionRuleRequest {
    pub workspace_root: String,
    pub kind: PermissionRuleKind,
    pub pattern: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedPermissionRulesFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    rules: Vec<PermissionRule>,
}

/// Thread-safe store for `<data_dir>/permission-rules.json` (`0600` atomic writes).
pub struct PermissionRulesStore {
    file_path: PathBuf,
    rules: RwLock<Vec<PermissionRule>>,
}

impl PermissionRulesStore {
    /// Opens or initializes `<data_dir>/permission-rules.json`.
    pub fn open(data_dir: &Path) -> EdgeResult<Self> {
        ensure_private_dir(data_dir)?;
        let file_path = data_dir.join(PERMISSION_RULES_FILENAME);
        let rules = if file_path.exists() {
            match std::fs::read(&file_path) {
                Ok(bytes) => serde_json::from_slice::<PersistedPermissionRulesFile>(&bytes)
                    .map(|f| f.rules)
                    .unwrap_or_default(),
                Err(_) => Vec::new(),
            }
        } else {
            Vec::new()
        };
        Ok(Self {
            file_path,
            rules: RwLock::new(rules),
        })
    }

    /// Returns the path of the underlying `permission-rules.json` file.
    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    /// Lists all rules, optionally filtered to those applicable to `workspace_root`.
    pub fn list(&self, workspace_root: Option<&Path>) -> Vec<PermissionRule> {
        let Ok(guard) = self.rules.read() else {
            return Vec::new();
        };
        let Some(ws) = workspace_root else {
            return guard.clone();
        };
        let norm_ws = normalize_workspace_key(ws);
        guard
            .iter()
            .filter(|r| workspace_matches(&r.workspace_root, &norm_ws))
            .cloned()
            .collect()
    }

    /// Validates, deduplicates, and atomically persists (`0600`) a new workspace permission rule.
    pub fn add(&self, req: AddPermissionRuleRequest) -> EdgeResult<PermissionRule> {
        let ws = normalize_workspace_str(&req.workspace_root)?;
        let pattern = validate_rule_pattern(req.kind, &req.pattern)?;
        let note = req
            .note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(256).collect::<String>());

        let mut guard = self
            .rules
            .write()
            .map_err(|_| EdgeError::Ipc("permission rules write lock poisoned".to_string()))?;

        if let Some(existing) = guard
            .iter()
            .find(|r| r.workspace_root == ws && r.kind == req.kind && r.pattern == pattern)
        {
            return Ok(existing.clone());
        }

        if guard.len() >= MAX_PERMISSION_RULES {
            return Err(EdgeError::Harness {
                code: "PERMISSION_RULES_LIMIT",
                message: format!(
                    "maximum workspace permission rules ({MAX_PERMISSION_RULES}) reached"
                ),
            });
        }

        let rule = PermissionRule {
            id: format!("perm-{}", Uuid::new_v4().simple()),
            workspace_root: ws,
            kind: req.kind,
            pattern,
            created_at: Utc::now().to_rfc3339(),
            note,
        };
        guard.push(rule.clone());
        self.persist_locked(&guard)?;
        Ok(rule)
    }

    /// Revokes a persisted permission rule by its `id` and atomically rewrites `0600` storage.
    pub fn revoke(&self, id: &str) -> EdgeResult<bool> {
        let clean = id.trim();
        if clean.is_empty() {
            return Ok(false);
        }
        let mut guard = self
            .rules
            .write()
            .map_err(|_| EdgeError::Ipc("permission rules write lock poisoned".to_string()))?;
        let before = guard.len();
        guard.retain(|r| r.id != clean);
        let removed = guard.len() < before;
        if removed {
            self.persist_locked(&guard)?;
        }
        Ok(removed)
    }

    /// Returns `true` if a persisted workspace rule allows the given shell command.
    ///
    /// Rejects shell chaining metacharacters (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, newlines)
    /// so a narrow prefix rule like `cargo test` can NEVER be bypassed via `cargo test && rm -rf /`.
    pub fn allows_bash_command(&self, workspace_root: &Path, command: &str) -> bool {
        let trimmed = command.trim();
        if trimmed.is_empty() || contains_shell_chaining(trimmed) {
            return false;
        }
        let norm_ws = normalize_workspace_key(workspace_root);
        let Ok(guard) = self.rules.read() else {
            return false;
        };
        guard.iter().any(|rule| {
            rule.kind == PermissionRuleKind::BashPrefix
                && workspace_matches(&rule.workspace_root, &norm_ws)
                && bash_prefix_matches(&rule.pattern, trimmed)
        })
    }

    /// Returns `true` if a persisted workspace rule allows the given built-in or MCP tool name.
    pub fn allows_tool(&self, workspace_root: &Path, tool_name: &str) -> bool {
        let clean_tool = tool_name.trim();
        if clean_tool.is_empty() {
            return false;
        }
        let norm_ws = normalize_workspace_key(workspace_root);
        let Ok(guard) = self.rules.read() else {
            return false;
        };
        guard.iter().any(|rule| {
            if !workspace_matches(&rule.workspace_root, &norm_ws) {
                return false;
            }
            match rule.kind {
                PermissionRuleKind::ToolName => rule.pattern == clean_tool,
                PermissionRuleKind::McpTool => mcp_tool_matches(&rule.pattern, clean_tool),
                PermissionRuleKind::BashPrefix => false,
            }
        })
    }

    fn persist_locked(&self, rules: &[PermissionRule]) -> EdgeResult<()> {
        let payload = PersistedPermissionRulesFile {
            version: 1,
            rules: rules.to_vec(),
        };
        let bytes = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.file_path, &bytes)
    }
}

fn normalize_workspace_str(raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(EdgeError::Harness {
            code: "INVALID_INPUT",
            message: "workspace_root must be a non-empty valid path".to_string(),
        });
    }
    let path = Path::new(trimmed);
    Ok(normalize_workspace_key(path))
}

fn normalize_workspace_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    resolved
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_string()
}

fn workspace_matches(rule_ws: &str, target_ws: &str) -> bool {
    let r = rule_ws.trim_end_matches(['/', '\\']);
    let t = target_ws.trim_end_matches(['/', '\\']);
    if r == t {
        return true;
    }
    t.strip_prefix(r)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

fn validate_rule_pattern(kind: PermissionRuleKind, raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(EdgeError::Harness {
            code: "INVALID_INPUT",
            message: "permission rule pattern must be 1..=256 printable chars".to_string(),
        });
    }
    if kind == PermissionRuleKind::BashPrefix
        && (trimmed == "*" || contains_shell_chaining(trimmed))
    {
        return Err(EdgeError::Harness {
            code: "INVALID_INPUT",
            message:
                "bash_prefix pattern cannot be wildcard '*' or contain shell chaining operators"
                    .to_string(),
        });
    }
    Ok(trimmed.to_string())
}

fn contains_shell_chaining(cmd: &str) -> bool {
    cmd.contains('\n')
        || cmd.contains('\r')
        || cmd.contains(';')
        || cmd.contains("&&")
        || cmd.contains("||")
        || cmd.contains('|')
        || cmd.contains('`')
        || cmd.contains("$(")
}

fn bash_prefix_matches(prefix: &str, command: &str) -> bool {
    if command == prefix {
        return true;
    }
    command
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with(char::is_whitespace))
}

fn mcp_tool_matches(pattern: &str, tool_name: &str) -> bool {
    if pattern == tool_name {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return !prefix.is_empty() && tool_name.starts_with(prefix);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn permission_rules_persist_0600_and_enforce_bash_prefix_and_mcp_boundaries() {
        let dir = tempdir().unwrap();
        let ws = tempdir().unwrap();
        let store = PermissionRulesStore::open(dir.path()).unwrap();

        let bash_rule = store
            .add(AddPermissionRuleRequest {
                workspace_root: ws.path().to_string_lossy().to_string(),
                kind: PermissionRuleKind::BashPrefix,
                pattern: "cargo test".to_string(),
                note: Some("allow unit tests".to_string()),
            })
            .unwrap();
        let mcp_rule = store
            .add(AddPermissionRuleRequest {
                workspace_root: ws.path().to_string_lossy().to_string(),
                kind: PermissionRuleKind::McpTool,
                pattern: "mcp__github__*".to_string(),
                note: None,
            })
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.file_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Exact & token-boundary match works.
        assert!(store.allows_bash_command(ws.path(), "cargo test"));
        assert!(store.allows_bash_command(ws.path(), "cargo test --lib"));
        // Prefix boundary & shell-chaining bypasses MUST be rejected.
        assert!(!store.allows_bash_command(ws.path(), "cargo testing"));
        assert!(!store.allows_bash_command(ws.path(), "cargo test && rm -rf /"));
        assert!(!store.allows_bash_command(ws.path(), "cargo test; whoami"));
        assert!(!store.allows_bash_command(ws.path(), "cargo test | sh"));

        // MCP wildcard granularity works.
        assert!(store.allows_tool(ws.path(), "mcp__github__list_issues"));
        assert!(!store.allows_tool(ws.path(), "mcp__slack__post_message"));

        // Reload from disk verifies persistence.
        let reloaded = PermissionRulesStore::open(dir.path()).unwrap();
        assert_eq!(reloaded.list(Some(ws.path())).len(), 2);
        assert!(reloaded.revoke(&bash_rule.id).unwrap());
        assert!(!reloaded.allows_bash_command(ws.path(), "cargo test"));
        assert!(reloaded.allows_tool(ws.path(), "mcp__github__list_issues"));
        assert!(reloaded.revoke(&mcp_rule.id).unwrap());
        assert!(reloaded.list(Some(ws.path())).is_empty());
    }
}
