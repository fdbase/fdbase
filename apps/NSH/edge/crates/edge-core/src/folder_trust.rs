//! Persisted Folder Trust security boundary for local harnesses and PTY sessions (ADR-0001).
//!
//! Enforces canonicalized path checks, a hard-coded denylist covering OS roots and sensitive
//! credential directories, deepest-ancestor trust-level precedence, and `0600` atomic JSON
//! persistence under `<data_dir>/folder-trust.json`.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::discovery::{default_edge_data_dir, home_dir_fallback};
use crate::error::{EdgeError, EdgeResult};
use crate::harness::sandbox::{SENSITIVE_HOME_RELATIVE_PATHS, expand_path_variants};

/// Persisted filename inside the edge data directory.
pub const FOLDER_TRUST_FILENAME: &str = "folder-trust.json";
/// Persisted workspace-scoped tool/command allowlist filename (`ZC-12`).
pub const PERMISSION_RULES_FILENAME: &str = "permission-rules.json";

const FOLDER_TRUST_SCHEMA_VERSION: u32 = 1;
const PERMISSION_RULES_SCHEMA_VERSION: u32 = 1;
const MAX_PERMISSION_RULES: usize = 512;
const MAX_PERMISSION_PATTERN_LEN: usize = 256;

/// OS system roots where granting trust on the root itself OR any descendant is always denied.
const DENIED_SYSTEM_SUBTREE_ROOTS: &[&str] =
    &["/etc", "/private/etc", "/System", "/usr", "/bin", "/sbin"];

/// OS roots where granting trust on the root directory itself is denied (while specific
/// user-scoped subdirectories such as macOS `/private/var/folders/...` temp dirs remain usable).
const DENIED_EXACT_SYSTEM_ROOTS: &[&str] = &["/var", "/private/var"];

/// Ordered trust levels for local workspaces (`ReadOnly < Standard < FullAgent`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderTrustLevel {
    ReadOnly = 0,
    Standard = 1,
    FullAgent = 2,
}

impl fmt::Display for FolderTrustLevel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ReadOnly => f.write_str("read_only"),
            Self::Standard => f.write_str("standard"),
            Self::FullAgent => f.write_str("full_agent"),
        }
    }
}

/// Persisted trust grant bound to a canonicalized directory path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedFolderEntry {
    pub canonical_path: PathBuf,
    pub trust_level: FolderTrustLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub granted_at: String,
    pub granted_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedFolderTrust {
    version: u32,
    entries: Vec<TrustedFolderEntry>,
}

/// Scope kind for a persisted workspace-level tool/command allowlist rule (`ZC-12`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionRuleKind {
    /// Exact local tool name match (e.g. `file_edit`, `file_write`).
    Tool,
    /// Safe shell command token prefix match for `run_shell` (e.g. `cargo test`, `git status`).
    ShellPrefix,
    /// Exact MCP tool match (e.g. `mcp:github:list_issues` or server-qualified tool name).
    McpTool,
}

/// Persisted workspace-scoped permission allowlist entry (`<data_dir>/permission-rules.json`, `0600`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePermissionRule {
    pub id: String,
    pub workspace_path: PathBuf,
    pub kind: PermissionRuleKind,
    pub pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedPermissionRules {
    version: u32,
    rules: Vec<WorkspacePermissionRule>,
}

/// Thread-safe, atomically persisted store of trusted workspace directories and
/// workspace-scoped tool/command allowlist rules.
pub struct FolderTrustStore {
    file_path: PathBuf,
    permission_rules_path: PathBuf,
    home_dir: Option<PathBuf>,
    edge_data_dir: PathBuf,
    entries: RwLock<BTreeMap<PathBuf, TrustedFolderEntry>>,
    permission_rules: RwLock<Vec<WorkspacePermissionRule>>,
}

impl FolderTrustStore {
    /// Opens (or initializes) `<data_dir>/folder-trust.json` using the process home directory
    /// and default `fdbase-edge` data directory for denylist enforcement.
    pub fn open(data_dir: impl AsRef<Path>) -> EdgeResult<Self> {
        Self::open_with_context(data_dir, home_dir_fallback(), default_edge_data_dir())
    }

    /// Opens the default `<default_edge_data_dir()>/folder-trust.json` store.
    pub fn open_default() -> EdgeResult<Self> {
        let data_dir = default_edge_data_dir();
        Self::open_with_context(&data_dir, home_dir_fallback(), data_dir.clone())
    }

    /// Opens a store with explicit `home_dir` and `edge_data_dir` anchors (useful for deterministic
    /// testing without mutating process environment variables).
    pub fn open_with_context(
        data_dir: impl AsRef<Path>,
        home_dir: Option<PathBuf>,
        edge_data_dir: PathBuf,
    ) -> EdgeResult<Self> {
        let dir = data_dir.as_ref();
        ensure_private_dir(dir)?;
        let file_path = dir.join(FOLDER_TRUST_FILENAME);
        let permission_rules_path = dir.join(PERMISSION_RULES_FILENAME);
        let store = Self {
            file_path,
            permission_rules_path,
            home_dir,
            edge_data_dir,
            entries: RwLock::new(BTreeMap::new()),
            permission_rules: RwLock::new(Vec::new()),
        };
        store.reload_from_disk()?;
        store.reload_permission_rules_from_disk()?;
        Ok(store)
    }

    /// Returns the backing JSON file path (`<data_dir>/folder-trust.json`).
    pub fn store_path(&self) -> &Path {
        &self.file_path
    }

    /// Returns the backing JSON file path (`<data_dir>/permission-rules.json`).
    pub fn permission_rules_path(&self) -> &Path {
        &self.permission_rules_path
    }

    /// Grants (or updates) trust for `path` after canonicalization and denylist validation.
    pub fn grant(
        &self,
        path: impl AsRef<Path>,
        level: FolderTrustLevel,
        label: Option<String>,
        granted_by: impl Into<String>,
    ) -> EdgeResult<TrustedFolderEntry> {
        let canonical = canonicalize_existing_dir(path.as_ref())?;
        self.assert_grant_allowed(&canonical)?;

        let clean_label = label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let granter = granted_by.into();
        let granter = if granter.trim().is_empty() {
            "user".to_string()
        } else {
            granter.trim().to_string()
        };

        let entry = TrustedFolderEntry {
            canonical_path: canonical.clone(),
            trust_level: level,
            label: clean_label,
            granted_at: Utc::now().to_rfc3339(),
            granted_by: granter,
        };

        let mut guard = self.write_lock()?;
        let previous = guard.insert(canonical.clone(), entry.clone());
        if let Err(err) = self.persist_locked(&guard) {
            match previous {
                Some(old) => {
                    guard.insert(canonical, old);
                }
                None => {
                    guard.remove(&canonical);
                }
            }
            return Err(err);
        }
        Ok(entry)
    }

    /// Revokes trust for `path`. Returns `Ok(true)` if an entry was removed, `Ok(false)` otherwise.
    pub fn revoke(&self, path: impl AsRef<Path>) -> EdgeResult<bool> {
        let raw = path.as_ref();
        let key = std::fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());

        let mut guard = self.write_lock()?;
        let removed = guard.remove(&key);
        let Some(old_entry) = removed else {
            return Ok(false);
        };
        if let Err(err) = self.persist_locked(&guard) {
            guard.insert(old_entry.canonical_path.clone(), old_entry);
            return Err(err);
        }
        Ok(true)
    }

    /// Lists all currently trusted folders sorted deterministically by canonical path.
    pub fn list(&self) -> Vec<TrustedFolderEntry> {
        match self.entries.read() {
            Ok(guard) => guard.values().cloned().collect(),
            Err(poisoned) => poisoned.into_inner().values().cloned().collect(),
        }
    }

    /// Verifies that `target_path` resolves (after `std::fs::canonicalize`) inside a trusted
    /// directory whose deepest (most specific) grant satisfies `entry.trust_level >= required_level`.
    pub fn check_access(
        &self,
        target_path: impl AsRef<Path>,
        required_level: FolderTrustLevel,
    ) -> EdgeResult<TrustedFolderEntry> {
        let target = target_path.as_ref();
        let canonical = std::fs::canonicalize(target).map_err(|e| EdgeError::Harness {
            code: "FOLDER_UNTRUSTED",
            message: format!(
                "failed to canonicalize target path {}: {e}",
                target.display()
            ),
        })?;

        if let Some(reason) = self.sensitive_subtree_reason(&canonical) {
            return Err(EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                message: format!(
                    "access denied for sensitive path {}: {reason}",
                    canonical.display()
                ),
            });
        }

        let guard = self.read_lock()?;
        for ancestor in canonical.ancestors() {
            if let Some(entry) = guard.get(ancestor) {
                if entry.trust_level >= required_level {
                    return Ok(entry.clone());
                }
                return Err(EdgeError::Harness {
                    code: "FOLDER_UNTRUSTED",
                    message: format!(
                        "folder {} is trusted as {}, which is below required level {}",
                        entry.canonical_path.display(),
                        entry.trust_level,
                        required_level
                    ),
                });
            }
        }

        Err(EdgeError::Harness {
            code: "FOLDER_UNTRUSTED",
            message: format!(
                "path {} is not within any trusted folder",
                canonical.display()
            ),
        })
    }

    /// Lists persisted workspace-level tool/command allowlist rules, optionally filtered to
    /// rules matching `workspace_path` or any of its ancestors.
    pub fn list_permission_rules(
        &self,
        workspace_path: Option<&Path>,
    ) -> Vec<WorkspacePermissionRule> {
        let canonical_filter =
            workspace_path.map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
        let rules = match self.permission_rules.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        match canonical_filter {
            Some(target) => rules
                .into_iter()
                .filter(|r| target == r.workspace_path || target.starts_with(&r.workspace_path))
                .collect(),
            None => rules,
        }
    }

    /// Persists a workspace-level tool or safe shell command prefix allowlist rule (`0600`).
    pub fn add_permission_rule(
        &self,
        workspace_path: impl AsRef<Path>,
        kind: PermissionRuleKind,
        pattern: &str,
        note: Option<String>,
    ) -> EdgeResult<WorkspacePermissionRule> {
        let canonical = canonicalize_existing_dir(workspace_path.as_ref())?;
        self.assert_grant_allowed(&canonical)?;
        let clean_pattern = normalize_permission_rule_pattern(kind, pattern)?;
        let clean_note = note
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(256).collect());

        let mut guard = self.permission_rules_write_lock()?;
        if let Some(existing) = guard
            .iter()
            .find(|r| r.workspace_path == canonical && r.kind == kind && r.pattern == clean_pattern)
        {
            return Ok(existing.clone());
        }
        if guard.len() >= MAX_PERMISSION_RULES {
            return Err(EdgeError::Harness {
                code: "PERMISSION_RULE_LIMIT",
                message: format!(
                    "workspace permission rule limit exceeded ({MAX_PERMISSION_RULES})"
                ),
            });
        }

        let rule = WorkspacePermissionRule {
            id: format!("rule-{}", Uuid::new_v4().simple()),
            workspace_path: canonical,
            kind,
            pattern: clean_pattern,
            note: clean_note,
            created_at: Utc::now().to_rfc3339(),
        };
        guard.push(rule.clone());
        if let Err(err) = self.persist_permission_rules_locked(&guard) {
            guard.pop();
            return Err(err);
        }
        Ok(rule)
    }

    /// Removes a persisted workspace permission rule by ID.
    pub fn remove_permission_rule(&self, rule_id: &str) -> EdgeResult<bool> {
        let clean_id = rule_id.trim();
        if clean_id.is_empty() {
            return Ok(false);
        }
        let mut guard = self.permission_rules_write_lock()?;
        let Some(pos) = guard.iter().position(|r| r.id == clean_id) else {
            return Ok(false);
        };
        let removed = guard.remove(pos);
        if let Err(err) = self.persist_permission_rules_locked(&guard) {
            guard.insert(pos, removed);
            return Err(err);
        }
        Ok(true)
    }

    /// Evaluates whether a tool invocation (`tool_name` + `input`) inside `workspace_path`
    /// is covered by a persisted workspace allowlist rule.
    pub fn matches_permission_rule(
        &self,
        workspace_path: &Path,
        tool_name: &str,
        input: &serde_json::Value,
    ) -> bool {
        let canonical =
            std::fs::canonicalize(workspace_path).unwrap_or_else(|_| workspace_path.to_path_buf());
        let rules = match self.permission_rules.read() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let shell_cmd = if tool_name == "run_shell" {
            input
                .get("command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        rules.iter().any(|rule| {
            if !(canonical == rule.workspace_path || canonical.starts_with(&rule.workspace_path)) {
                return false;
            }
            match rule.kind {
                PermissionRuleKind::Tool => rule.pattern == tool_name,
                PermissionRuleKind::McpTool => rule.pattern == tool_name,
                PermissionRuleKind::ShellPrefix => {
                    shell_cmd.is_some_and(|cmd| shell_command_matches_prefix(cmd, &rule.pattern))
                }
            }
        })
    }

    fn reload_permission_rules_from_disk(&self) -> EdgeResult<()> {
        if !self.permission_rules_path.exists() {
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.permission_rules_path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        let persisted: PersistedPermissionRules = serde_json::from_str(&raw)?;
        let mut guard = self.permission_rules_write_lock()?;
        guard.clear();
        for mut rule in persisted.rules {
            if let Ok(canon) = std::fs::canonicalize(&rule.workspace_path) {
                rule.workspace_path = canon;
            }
            if self.assert_grant_allowed(&rule.workspace_path).is_ok()
                && normalize_permission_rule_pattern(rule.kind, &rule.pattern).is_ok()
            {
                guard.push(rule);
            }
        }
        Ok(())
    }

    fn persist_permission_rules_locked(&self, rules: &[WorkspacePermissionRule]) -> EdgeResult<()> {
        let payload = PersistedPermissionRules {
            version: PERMISSION_RULES_SCHEMA_VERSION,
            rules: rules.to_vec(),
        };
        let json = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.permission_rules_path, &json)
    }

    fn permission_rules_write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, Vec<WorkspacePermissionRule>>> {
        self.permission_rules
            .write()
            .map_err(|_| EdgeError::Harness {
                code: "FOLDER_TRUST_LOCK_POISONED",
                message: "permission rules store lock poisoned".to_string(),
            })
    }

    fn reload_from_disk(&self) -> EdgeResult<()> {
        if !self.file_path.exists() {
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.file_path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        let persisted: PersistedFolderTrust = serde_json::from_str(&raw)?;
        let mut guard = self.write_lock()?;
        guard.clear();
        for mut entry in persisted.entries {
            // Re-canonicalize existing paths when present and drop any denylisted entry
            // as defense-in-depth against externally tampered files.
            if let Ok(canon) = std::fs::canonicalize(&entry.canonical_path) {
                entry.canonical_path = canon;
            }
            if self.assert_grant_allowed(&entry.canonical_path).is_ok() {
                guard.insert(entry.canonical_path.clone(), entry);
            }
        }
        Ok(())
    }

    fn persist_locked(&self, map: &BTreeMap<PathBuf, TrustedFolderEntry>) -> EdgeResult<()> {
        let payload = PersistedFolderTrust {
            version: FOLDER_TRUST_SCHEMA_VERSION,
            entries: map.values().cloned().collect(),
        };
        let json = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.file_path, &json)
    }

    fn read_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockReadGuard<'_, BTreeMap<PathBuf, TrustedFolderEntry>>> {
        self.entries.read().map_err(|_| EdgeError::Harness {
            code: "FOLDER_TRUST_LOCK_POISONED",
            message: "folder trust store lock poisoned".to_string(),
        })
    }

    fn write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, BTreeMap<PathBuf, TrustedFolderEntry>>> {
        self.entries.write().map_err(|_| EdgeError::Harness {
            code: "FOLDER_TRUST_LOCK_POISONED",
            message: "folder trust store lock poisoned".to_string(),
        })
    }

    fn assert_grant_allowed(&self, canonical: &Path) -> EdgeResult<()> {
        if canonical.parent().is_none() {
            return Err(EdgeError::Harness {
                code: "FOLDER_TRUST_DENIED",
                message: format!(
                    "refusing to grant folder trust on filesystem root {}",
                    canonical.display()
                ),
            });
        }

        if let Some(ref home) = self.home_dir {
            for variant in expand_path_variants(home) {
                if canonical == variant {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on home directory root {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        for root in DENIED_SYSTEM_SUBTREE_ROOTS {
            for variant in expand_path_variants(Path::new(root)) {
                if canonical == variant || canonical.starts_with(&variant) {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on OS system path {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        for exact_root in DENIED_EXACT_SYSTEM_ROOTS {
            for variant in expand_path_variants(Path::new(exact_root)) {
                if canonical == variant {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on OS system root {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        if let Some(reason) = self.sensitive_subtree_reason(canonical) {
            return Err(EdgeError::Harness {
                code: "FOLDER_TRUST_DENIED",
                message: format!(
                    "refusing to grant folder trust on sensitive path {}: {reason}",
                    canonical.display()
                ),
            });
        }

        Ok(())
    }

    fn sensitive_subtree_reason(&self, canonical: &Path) -> Option<String> {
        if let Some(ref home) = self.home_dir {
            for rel in SENSITIVE_HOME_RELATIVE_PATHS {
                for variant in expand_path_variants(&home.join(rel)) {
                    if canonical == variant || canonical.starts_with(&variant) {
                        return Some(format!("matches denied credential path ~/{rel}"));
                    }
                }
            }
        }

        for variant in expand_path_variants(&self.edge_data_dir) {
            if canonical == variant || canonical.starts_with(&variant) {
                return Some("matches fdbase-edge data directory".to_string());
            }
        }

        None
    }
}

fn normalize_permission_rule_pattern(kind: PermissionRuleKind, raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_PERMISSION_PATTERN_LEN
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(EdgeError::Harness {
            code: "INVALID_PERMISSION_RULE",
            message: "permission rule pattern must be a non-empty printable string (<= 256 bytes)"
                .to_string(),
        });
    }
    match kind {
        PermissionRuleKind::Tool | PermissionRuleKind::McpTool => {
            if trimmed == "*" || trimmed.contains(char::is_whitespace) {
                return Err(EdgeError::Harness {
                    code: "INVALID_PERMISSION_RULE",
                    message: format!("disallowed tool permission pattern '{trimmed}'"),
                });
            }
            Ok(trimmed.to_string())
        }
        PermissionRuleKind::ShellPrefix => {
            if contains_shell_metacharacters(trimmed) {
                return Err(EdgeError::Harness {
                    code: "INVALID_PERMISSION_RULE",
                    message: "shell prefix allowlist pattern must not contain shell operators"
                        .to_string(),
                });
            }
            let normalized: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
            let lower = normalized.to_ascii_lowercase();
            let first_token = lower.split_whitespace().next().unwrap_or("");
            if normalized.is_empty()
                || normalized == "*"
                || matches!(
                    first_token,
                    "rm" | "sudo"
                        | "su"
                        | "sh"
                        | "bash"
                        | "zsh"
                        | "chmod"
                        | "chown"
                        | "dd"
                        | "mkfs"
                )
            {
                return Err(EdgeError::Harness {
                    code: "INVALID_PERMISSION_RULE",
                    message: format!(
                        "refusing overly broad or destructive shell prefix allowlist '{normalized}'"
                    ),
                });
            }
            Ok(normalized)
        }
    }
}

fn contains_shell_metacharacters(cmd: &str) -> bool {
    cmd.contains(';')
        || cmd.contains('&')
        || cmd.contains('|')
        || cmd.contains('`')
        || cmd.contains("$(")
        || cmd.contains("${")
        || cmd.contains('(')
        || cmd.contains(')')
        || cmd.contains('\n')
        || cmd.contains('\r')
        || cmd.contains('>')
        || cmd.contains('<')
}

/// Safely matches a shell command against an allowlisted command prefix, rejecting shell
/// chaining/redirection metacharacters so `cargo test && rm -rf /` can never ride an allowlist.
pub fn shell_command_matches_prefix(command: &str, prefix: &str) -> bool {
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() || contains_shell_metacharacters(trimmed_cmd) {
        return false;
    }
    let cmd_tokens: Vec<&str> = trimmed_cmd.split_whitespace().collect();
    let prefix_tokens: Vec<&str> = prefix.split_whitespace().collect();
    if prefix_tokens.is_empty() || cmd_tokens.len() < prefix_tokens.len() {
        return false;
    }
    cmd_tokens[..prefix_tokens.len()] == prefix_tokens[..]
}

/// Extracts a safe 1-or-2 token shell prefix suitable for workspace allowlisting from a command.
pub fn extract_safe_shell_prefix(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() || contains_shell_metacharacters(trimmed) {
        return None;
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let first = *tokens.first()?;
    let candidate = if tokens.len() >= 2 && !tokens[1].starts_with('-') {
        format!("{first} {}", tokens[1])
    } else {
        first.to_string()
    };
    normalize_permission_rule_pattern(PermissionRuleKind::ShellPrefix, &candidate).ok()
}

fn canonicalize_existing_dir(path: &Path) -> EdgeResult<PathBuf> {
    let canonical = std::fs::canonicalize(path).map_err(|e| EdgeError::Harness {
        code: "INVALID_TRUST_PATH",
        message: format!("failed to canonicalize {}: {e}", path.display()),
    })?;
    if !canonical.is_dir() {
        return Err(EdgeError::Harness {
            code: "INVALID_TRUST_PATH",
            message: format!("trust target is not a directory: {}", canonical.display()),
        });
    }
    Ok(canonical)
}

fn ensure_private_dir(dir: &Path) -> EdgeResult<()> {
    let existed = dir.exists();
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    if !existed {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = existed;
    Ok(())
}

fn atomic_write_private_file(target: &Path, bytes: &[u8]) -> EdgeResult<()> {
    let parent = target.parent().ok_or_else(|| EdgeError::Harness {
        code: "INVALID_TRUST_PATH",
        message: format!("trust store path has no parent: {}", target.display()),
    })?;
    ensure_private_dir(parent)?;

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(FOLDER_TRUST_FILENAME);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", Uuid::new_v4().simple()));

    let write_result = (|| -> EdgeResult<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        file.write_all(bytes)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        std::fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn trust_levels_are_strictly_ordered_and_snake_case_serialized() {
        assert!(FolderTrustLevel::ReadOnly < FolderTrustLevel::Standard);
        assert!(FolderTrustLevel::Standard < FolderTrustLevel::FullAgent);
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::ReadOnly).unwrap(),
            "\"read_only\""
        );
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::Standard).unwrap(),
            "\"standard\""
        );
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::FullAgent).unwrap(),
            "\"full_agent\""
        );
    }

    #[test]
    fn rejects_filesystem_root_home_root_system_roots_and_sensitive_dirs() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let fake_edge_dir = fake_home.path().join("custom-fdbase-edge");
        std::fs::create_dir_all(&fake_edge_dir).unwrap();

        let ssh_dir = fake_home.path().join(".ssh");
        let aws_dir = fake_home.path().join(".aws");
        let gnupg_dir = fake_home.path().join(".gnupg");
        let gh_dir = fake_home.path().join(".config/gh");
        let kube_dir = fake_home.path().join(".kube");
        let docker_dir = fake_home.path().join(".docker");
        let keychains_dir = fake_home.path().join("Library/Keychains");
        for dir in [
            &ssh_dir,
            &aws_dir,
            &gnupg_dir,
            &gh_dir,
            &kube_dir,
            &docker_dir,
            &keychains_dir,
        ] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            fake_edge_dir.clone(),
        )
        .unwrap();

        for denied in [
            PathBuf::from("/"),
            fake_home.path().to_path_buf(),
            PathBuf::from("/etc"),
            PathBuf::from("/usr"),
            PathBuf::from("/bin"),
            PathBuf::from("/var"),
            ssh_dir,
            aws_dir,
            gnupg_dir,
            gh_dir,
            kube_dir,
            docker_dir,
            keychains_dir,
            fake_edge_dir,
        ] {
            if denied.exists() {
                let err = store
                    .grant(&denied, FolderTrustLevel::Standard, None, "test")
                    .unwrap_err();
                assert!(
                    matches!(
                        err,
                        EdgeError::Harness {
                            code: "FOLDER_TRUST_DENIED",
                            ..
                        }
                    ),
                    "expected FOLDER_TRUST_DENIED for {}, got {err:?}",
                    denied.display()
                );
            }
        }
    }

    #[test]
    fn canonicalizes_paths_and_rejects_symlink_escape() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let trusted_root = fake_home.path().join("workspace");
        let outside_dir = fake_home.path().join("outside-secret");
        std::fs::create_dir_all(trusted_root.join("nested")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("secret.txt");
        std::fs::write(&outside_file, "top-secret").unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        // Grant using a non-canonical path containing `..`
        let dotdot_path = trusted_root.join("nested").join("..");
        let entry = store
            .grant(
                &dotdot_path,
                FolderTrustLevel::Standard,
                Some("Workspace".to_string()),
                "tester",
            )
            .unwrap();
        let expected_canon = std::fs::canonicalize(&trusted_root).unwrap();
        assert_eq!(entry.canonical_path, expected_canon);

        // Legitimate nested path succeeds
        let checked = store
            .check_access(trusted_root.join("nested"), FolderTrustLevel::Standard)
            .unwrap();
        assert_eq!(checked.canonical_path, expected_canon);

        // Traversal via `..` outside trusted root is rejected
        let escaped = trusted_root.join("..").join("outside-secret");
        assert!(
            store
                .check_access(&escaped, FolderTrustLevel::ReadOnly)
                .is_err()
        );

        // Symlink inside trusted root pointing outside is rejected after canonicalization
        #[cfg(unix)]
        {
            let escape_link = trusted_root.join("escape-link");
            std::os::unix::fs::symlink(&outside_dir, &escape_link).unwrap();
            let err = store
                .check_access(escape_link.join("secret.txt"), FolderTrustLevel::ReadOnly)
                .unwrap_err();
            assert!(matches!(
                err,
                EdgeError::Harness {
                    code: "FOLDER_UNTRUSTED",
                    ..
                }
            ));
        }
    }

    #[test]
    fn enforces_deepest_ancestor_precedence_and_trust_level_hierarchy() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let repo = fake_home.path().join("repo");
        let restricted_sub = repo.join("infra");
        let deep_full = restricted_sub.join("sandbox");
        std::fs::create_dir_all(&deep_full).unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        store
            .grant(&repo, FolderTrustLevel::FullAgent, None, "user")
            .unwrap();
        store
            .grant(&restricted_sub, FolderTrustLevel::ReadOnly, None, "user")
            .unwrap();
        store
            .grant(&deep_full, FolderTrustLevel::Standard, None, "user")
            .unwrap();

        // `repo` itself allows FullAgent
        assert_eq!(
            store
                .check_access(&repo, FolderTrustLevel::FullAgent)
                .unwrap()
                .trust_level,
            FolderTrustLevel::FullAgent
        );

        // `repo/infra` is overridden by deepest ancestor `ReadOnly`, so Standard must fail
        assert!(
            store
                .check_access(&restricted_sub, FolderTrustLevel::ReadOnly)
                .is_ok()
        );
        let err = store
            .check_access(&restricted_sub, FolderTrustLevel::Standard)
            .unwrap_err();
        assert!(matches!(
            err,
            EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                ..
            }
        ));

        // `repo/infra/sandbox` is overridden back up to Standard (allows ReadOnly & Standard, denies FullAgent)
        assert!(
            store
                .check_access(&deep_full, FolderTrustLevel::Standard)
                .is_ok()
        );
        assert!(
            store
                .check_access(&deep_full, FolderTrustLevel::FullAgent)
                .is_err()
        );
    }

    #[test]
    fn persists_atomically_with_0600_mode_and_reloads_and_revokes() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let project = fake_home.path().join("proj-a");
        std::fs::create_dir_all(&project).unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        let granted = store
            .grant(
                &project,
                FolderTrustLevel::Standard,
                Some("Project A".to_string()),
                "alice",
            )
            .unwrap();
        assert_eq!(store.list().len(), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.store_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "folder-trust.json must have 0600 permissions");
        }

        // Reload fresh instance from disk
        let reloaded = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();
        let entries = reloaded.list();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].canonical_path, granted.canonical_path);
        assert_eq!(entries[0].trust_level, FolderTrustLevel::Standard);
        assert_eq!(entries[0].label.as_deref(), Some("Project A"));
        assert_eq!(entries[0].granted_by, "alice");

        // Revoke removes entry and persists
        assert!(reloaded.revoke(&project).unwrap());
        assert!(!reloaded.revoke(&project).unwrap());
        assert!(reloaded.list().is_empty());

        let reloaded_after = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();
        assert!(reloaded_after.list().is_empty());
    }

    #[test]
    fn workspace_permission_rules_persist_0600_match_safely_and_block_shell_chaining() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let project = fake_home.path().join("proj-rules");
        let sub = project.join("crates/app");
        std::fs::create_dir_all(&sub).unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        let rule_tool = store
            .add_permission_rule(
                &project,
                PermissionRuleKind::Tool,
                "file_edit",
                Some("trusted edit".into()),
            )
            .unwrap();
        let rule_shell = store
            .add_permission_rule(
                &project,
                PermissionRuleKind::ShellPrefix,
                "cargo test",
                None,
            )
            .unwrap();

        // Reject destructive or wildcard shell prefixes and chaining operators
        assert!(
            store
                .add_permission_rule(&project, PermissionRuleKind::ShellPrefix, "rm -rf", None)
                .is_err()
        );
        assert!(
            store
                .add_permission_rule(&project, PermissionRuleKind::ShellPrefix, "*", None)
                .is_err()
        );
        assert!(
            store
                .add_permission_rule(
                    &project,
                    PermissionRuleKind::ShellPrefix,
                    "cargo test && echo hi",
                    None
                )
                .is_err()
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.permission_rules_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "permission-rules.json must be 0600");
        }

        // Matches inside workspace and nested subdirectories
        assert!(store.matches_permission_rule(&sub, "file_edit", &serde_json::json!({})));
        assert!(!store.matches_permission_rule(&sub, "file_write", &serde_json::json!({})));
        assert!(store.matches_permission_rule(
            &sub,
            "run_shell",
            &serde_json::json!({ "command": "cargo test --lib" })
        ));
        // Chained shell command MUST NOT match the prefix rule!
        assert!(!store.matches_permission_rule(
            &sub,
            "run_shell",
            &serde_json::json!({ "command": "cargo test && rm -rf /tmp/x" })
        ));
        assert_eq!(
            extract_safe_shell_prefix("cargo test --workspace").as_deref(),
            Some("cargo test")
        );
        assert!(extract_safe_shell_prefix("rm -rf /tmp").is_none());

        // Reload fresh store from disk and verify persistence + removal
        let reloaded = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();
        assert_eq!(reloaded.list_permission_rules(Some(&sub)).len(), 2);
        assert!(reloaded.remove_permission_rule(&rule_tool.id).unwrap());
        assert!(reloaded.remove_permission_rule(&rule_shell.id).unwrap());
        assert!(reloaded.list_permission_rules(None).is_empty());
    }
}
