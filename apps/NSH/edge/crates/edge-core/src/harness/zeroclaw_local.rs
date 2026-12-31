//! Built-in zero-external-binary local Coding Agent harness (`zeroclaw`).
//!
//! Wires `fdbase-agent-zeroclaw::FdbZeroClawEngine` inside `edge-core` with:
//! - `LocalWorkspaceSandbox`: `cap-std::fs::Dir` capability-hardened workspace boundary
//!   enforcing `allowed_roots`, optional `FolderTrustStore`, path-traversal / symlink-escape
//!   prevention, and `.env`/`.ssh`/secret-path denylist.
//! - Sandboxed local Coding Agent toolset (`file_read`, `file_search`, `grep_files`,
//!   `file_edit`, `file_write`, `run_shell`) with unified diff synthesis (`DiffPatch`) and
//!   `process-wrap` + OS-native confinement (`SandboxConfig`).
//! - Pure-Rust `rustls/ring` LLM provider bridge (`EdgeLlmConfig` / `EdgeHttpModelProvider`)
//!   implementing `fdbase_agent_zeroclaw::AgentModelProvider` (zero `aws-lc-rs`, zero `rusqlite`).
//! - `LocalHitlApprovalHandler` & `LocalHarnessEventSink` normalizing all ZeroClaw events
//!   into `LocalHarnessEvent` and gating write/shell tools via `RunRaceStateMachine`.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cap_std::ambient_authority;
use cap_std::fs::Dir;
use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentBoxFuture, AgentError, AgentEvent, AgentEventSink,
    AgentFinishReason, AgentMessage, AgentModelProvider, AgentResult, AgentRole, AgentRunConfig,
    AgentToolCall, AgentToolRegistry, AgentToolResult, AgentToolRiskLevel, AgentToolSpec,
    AgentTurnOutcome, AgentUsage, ApprovalDecision, ApprovalRequest, FdbZeroClawEngine,
    ModelStreamChunk, ModelTurnRequest, ModelTurnResponse, NoopMemoryProvider,
};
use futures_util::StreamExt;
use regex::RegexBuilder;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use crate::discovery::{apply_sanitized_extra_env, build_sanitized_env};
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};
use crate::harness::sandbox::SandboxConfig;
use crate::harness::types::{
    AdapterStartContext, LocalHarnessEvent, LocalHarnessEventPayload, LocalHarnessProtocol,
    LocalHarnessSession, LocalHarnessUsage, MAX_DIFF_PATCH_BYTES, ManagedProcess,
    PermissionDecision, PermissionOption, RunRaceStateMachine, append_bounded_text,
    infer_language_from_path, resolve_sandboxed_cwd, synthesize_unified_diff,
};
use crate::task_executor::{assert_not_sensitive_path, is_sensitive_path_segment};
use crate::tls::build_http_client;

/// Default maximum bytes returned by `file_read` (256 KiB).
pub const DEFAULT_LOCAL_READ_BYTES: usize = 256 * 1024;
/// Hard ceiling for `file_read` (1 MiB).
pub const MAX_LOCAL_READ_BYTES: usize = 1024 * 1024;
/// Hard ceiling for `file_write` / `file_edit` payloads (2 MiB).
pub const MAX_LOCAL_WRITE_BYTES: usize = 2 * 1024 * 1024;
/// Maximum number of matches returned by `file_search` or `grep_files`.
pub const MAX_SEARCH_RESULTS: usize = 200;
/// Maximum number of files visited during `file_search` or `grep_files`.
pub const MAX_SEARCH_FILES_SCANNED: usize = 5_000;
/// Maximum single-file bytes scanned by `grep_files` (512 KiB).
pub const MAX_GREP_FILE_BYTES: usize = 512 * 1024;
/// Maximum accumulated stdout or stderr bytes captured by `run_shell` (64 KiB each).
pub const MAX_SHELL_OUTPUT_BYTES: usize = 64 * 1024;
/// Default timeout for `run_shell` (30 seconds).
pub const DEFAULT_SHELL_TIMEOUT_MS: u64 = 30_000;
/// Hard maximum timeout for `run_shell` (5 minutes).
pub const MAX_SHELL_TIMEOUT_MS: u64 = 300_000;
/// Default HTTP request timeout for LLM calls (120 seconds).
pub const DEFAULT_LLM_TIMEOUT_SECS: u64 = 120;
/// Maximum HTTP error body bytes included in diagnostics.
const MAX_HTTP_ERROR_BODY_BYTES: usize = 4096;

/// Directories always skipped by `file_search` and `grep_files`.
const SKIP_SEARCH_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    ".next",
    "dist",
    "build",
    ".venv",
    "__pycache__",
];

/// OAuth token env vars always stripped from local tool / LLM env maps (ADR-08 compliance).
const STRIPPED_OAUTH_ENV_VARS: &[&str] = &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"];

/// System prompt used for built-in local Coding Agent sessions.
const LOCAL_ZEROCLAW_SYSTEM_PROMPT: &str = "You are ZeroClaw, FDBase's built-in pure-Rust local coding agent. \
Operate strictly inside the sandboxed workspace using the provided tools (`file_read`, `file_search`, \
`grep_files`, `file_edit`, `file_write`, `run_shell`). Prefer reading and searching before editing.";

/// Unified diff artifact emitted by mutating local file tools.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiffPatch {
    pub path: String,
    pub diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

/// Result produced by executing a local Coding Agent tool.
#[derive(Debug, Clone)]
pub struct LocalToolExecution {
    pub output: serde_json::Value,
    pub is_error: bool,
    pub diff_patch: Option<LocalDiffPatch>,
}

/// Capability-hardened local workspace sandbox backed by `cap_std::fs::Dir`,
/// `allowed_roots`, optional `FolderTrustStore`, and `.env`/`.ssh` secret-path denylist.
pub struct LocalWorkspaceSandbox {
    cwd: PathBuf,
    allowed_roots: Vec<PathBuf>,
    dir: Dir,
    trust_store: Option<Arc<FolderTrustStore>>,
    home_dir: Option<PathBuf>,
    env: HashMap<String, String>,
    kill_grace: Duration,
}

impl LocalWorkspaceSandbox {
    /// Opens a capability-hardened sandbox rooted at `cwd` after validating it against
    /// `allowed_roots` (and optional `trust_store`).
    pub fn open(
        raw_cwd: &str,
        allowed_roots: &[PathBuf],
        trust_store: Option<Arc<FolderTrustStore>>,
        home_dir: Option<PathBuf>,
        extra_env: &HashMap<String, String>,
        kill_grace: Duration,
    ) -> EdgeResult<Self> {
        let cwd = resolve_sandboxed_cwd(raw_cwd, allowed_roots)?;
        if let Some(ref store) = trust_store {
            store.check_access(&cwd, FolderTrustLevel::ReadOnly)?;
        }
        let dir =
            Dir::open_ambient_dir(&cwd, ambient_authority()).map_err(|e| EdgeError::Sandbox {
                code: "SANDBOX_OPEN_FAILED",
                message: format!("failed to open cap-std workspace handle: {e}"),
            })?;
        let mut env = build_sanitized_env(STRIPPED_OAUTH_ENV_VARS);
        apply_sanitized_extra_env(&mut env, extra_env, STRIPPED_OAUTH_ENV_VARS);

        Ok(Self {
            cwd,
            allowed_roots: allowed_roots.to_vec(),
            dir,
            trust_store,
            home_dir,
            env,
            kill_grace,
        })
    }

    /// Returns the canonical workspace working directory.
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// Checks `FolderTrustStore` (if configured) for the required trust level.
    fn require_trust(&self, level: FolderTrustLevel) -> EdgeResult<()> {
        if let Some(ref store) = self.trust_store {
            store.check_access(&self.cwd, level)?;
        }
        Ok(())
    }

    /// Validates a user/model-supplied path into a clean workspace-relative `PathBuf`,
    /// blocking `..` traversal, out-of-root absolute paths, control chars, and `.env`/`.ssh` secrets.
    pub fn validate_rel_path(&self, raw: &str, allow_empty: bool) -> EdgeResult<PathBuf> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            if allow_empty {
                return Ok(PathBuf::new());
            }
            return Err(EdgeError::Sandbox {
                code: "INVALID_PATH",
                message: "path must not be empty".to_string(),
            });
        }
        if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::Sandbox {
                code: "INVALID_PATH",
                message: "path contains disallowed control or NUL characters".to_string(),
            });
        }

        let input_path = Path::new(trimmed);
        let candidate_rel: PathBuf = if input_path.is_absolute() {
            if let Ok(stripped) = input_path.strip_prefix(&self.cwd) {
                stripped.to_path_buf()
            } else {
                return Err(EdgeError::Sandbox {
                    code: "PATH_TRAVERSAL",
                    message: format!(
                        "absolute path '{trimmed}' is outside sandboxed workspace '{}'",
                        self.cwd.display()
                    ),
                });
            }
        } else {
            input_path.to_path_buf()
        };

        let mut clean = PathBuf::new();
        for comp in candidate_rel.components() {
            match comp {
                Component::Normal(seg) => {
                    let s = seg.to_string_lossy();
                    if is_sensitive_path_segment(&s) {
                        return Err(EdgeError::Sandbox {
                            code: "SENSITIVE_PATH",
                            message: format!(
                                "access to sensitive path segment '{s}' is strictly forbidden"
                            ),
                        });
                    }
                    clean.push(seg);
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(EdgeError::Sandbox {
                        code: "PATH_TRAVERSAL",
                        message: format!("path traversal is strictly forbidden: '{trimmed}'"),
                    });
                }
            }
        }

        if !clean.as_os_str().is_empty() {
            assert_not_sensitive_path(&clean)?;
        } else if !allow_empty {
            return Err(EdgeError::Sandbox {
                code: "INVALID_PATH",
                message: "relative path resolved to empty".to_string(),
            });
        }
        Ok(clean)
    }

    /// Rejects symlinks whose target escapes the workspace or points to a sensitive segment
    /// (in addition to `cap-std`'s kernel-level directory-handle confinement).
    fn check_symlink_safety(&self, rel: &Path) -> EdgeResult<()> {
        let mut prefix = PathBuf::new();
        for comp in rel.components() {
            if let Component::Normal(seg) = comp {
                prefix.push(seg);
                if let Ok(meta) = self.dir.symlink_metadata(&prefix)
                    && meta.file_type().is_symlink()
                {
                    let target =
                        self.dir
                            .read_link_contents(&prefix)
                            .map_err(|e| EdgeError::Sandbox {
                                code: "SYMLINK_ESCAPE",
                                message: format!(
                                    "blocked symlink '{}' inside workspace: {e}",
                                    prefix.display()
                                ),
                            })?;
                    if target.is_absolute()
                        || target
                            .components()
                            .any(|c| matches!(c, Component::ParentDir))
                    {
                        return Err(EdgeError::Sandbox {
                            code: "SYMLINK_ESCAPE",
                            message: format!(
                                "symlink '{}' points outside sandboxed workspace",
                                prefix.display()
                            ),
                        });
                    }
                    assert_not_sensitive_path(&target)?;
                }
            }
        }
        Ok(())
    }

    /// `file_read`: Read-only bounded file read confined by `cap-std::fs::Dir`.
    pub fn file_read(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_read requires string 'path'".to_string(),
                })?;
        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let max_bytes = input
            .get("max_bytes")
            .or_else(|| input.get("maxBytes"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_LOCAL_READ_BYTES))
            .unwrap_or(DEFAULT_LOCAL_READ_BYTES);
        let start_line = input
            .get("start_line")
            .or_else(|| input.get("startLine"))
            .and_then(|v| v.as_u64())
            .map(|n| n.max(1) as usize);
        let end_line = input
            .get("end_line")
            .or_else(|| input.get("endLine"))
            .and_then(|v| v.as_u64())
            .map(|n| n.max(1) as usize);

        let mut file = self.dir.open(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_READ_FAILED",
            message: format!("failed to open '{}': {e}", rel.display()),
        })?;
        let meta = file.metadata().map_err(|e| EdgeError::Sandbox {
            code: "FILE_READ_FAILED",
            message: format!("failed to stat '{}': {e}", rel.display()),
        })?;
        if !meta.is_file() {
            return Err(EdgeError::Sandbox {
                code: "NOT_A_FILE",
                message: format!("'{}' is not a regular file", rel.display()),
            });
        }

        let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
        let mut limited = (&mut file).take((max_bytes as u64).saturating_add(1));
        limited
            .read_to_end(&mut buf)
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_READ_FAILED",
                message: format!("failed to read '{}': {e}", rel.display()),
            })?;
        let mut truncated = buf.len() > max_bytes;
        if truncated {
            buf.truncate(max_bytes);
        }
        if buf.contains(&0) {
            return Err(EdgeError::Sandbox {
                code: "BINARY_FILE",
                message: format!("'{}' appears to be a binary file", rel.display()),
            });
        }
        let full_text = String::from_utf8_lossy(&buf).into_owned();
        let content = if start_line.is_some() || end_line.is_some() {
            let s = start_line.unwrap_or(1);
            let lines: Vec<&str> = full_text.lines().collect();
            let e = end_line.unwrap_or(lines.len()).min(lines.len());
            if s > e || s == 0 {
                String::new()
            } else {
                let mut sliced = lines[s - 1..e].join("\n");
                if sliced.len() > max_bytes {
                    truncated = true;
                    sliced =
                        crate::compute_node::truncate_utf8_bytes(&sliced, max_bytes).to_string();
                }
                sliced
            }
        } else {
            full_text
        };

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel.to_string_lossy(),
                "sizeBytes": meta.len(),
                "truncated": truncated,
                "content": content,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    /// `file_search`: Bounded workspace file discovery confined by `cap-std::fs::Dir`,
    /// skipping `.git`/`target`/`node_modules`, symlinks, and sensitive paths.
    pub fn file_search(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let raw_subdir = input
            .get("path")
            .or_else(|| input.get("dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let base_rel = self.validate_rel_path(raw_subdir, true)?;
        if !base_rel.as_os_str().is_empty() {
            self.check_symlink_safety(&base_rel)?;
        }
        let pattern = input
            .get("pattern")
            .or_else(|| input.get("query"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let max_results = input
            .get("max_results")
            .or_else(|| input.get("maxResults"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_SEARCH_RESULTS))
            .unwrap_or(MAX_SEARCH_RESULTS);

        let matcher = if pattern.is_empty() {
            None
        } else {
            Some(build_glob_or_substring_regex(pattern)?)
        };

        let start_dir = if base_rel.as_os_str().is_empty() {
            self.dir.try_clone().map_err(|e| EdgeError::Sandbox {
                code: "SEARCH_FAILED",
                message: format!("failed cloning workspace handle: {e}"),
            })?
        } else {
            self.dir
                .open_dir(&base_rel)
                .map_err(|e| EdgeError::Sandbox {
                    code: "SEARCH_FAILED",
                    message: format!("failed opening directory '{}': {e}", base_rel.display()),
                })?
        };

        let mut matches = Vec::new();
        let mut scanned = 0usize;
        let mut truncated = false;
        walk_cap_dir(
            &start_dir,
            &base_rel,
            &mut scanned,
            &mut |rel_path, _dir, _entry_name| {
                let rel_str = rel_path.to_string_lossy().replace('\\', "/");
                let matched = match &matcher {
                    Some(re) => re.is_match(&rel_str),
                    None => true,
                };
                if matched {
                    if matches.len() >= max_results {
                        truncated = true;
                        return false;
                    }
                    matches.push(rel_str);
                }
                true
            },
        );
        if scanned >= MAX_SEARCH_FILES_SCANNED {
            truncated = true;
        }
        matches.sort();

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "matches": matches,
                "count": matches.len(),
                "scannedFiles": scanned,
                "truncated": truncated,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    /// `grep_files`: Bounded workspace content search confined by `cap-std::fs::Dir`,
    /// skipping `.git`/`target`/`node_modules`, symlinks, binary files, and sensitive paths.
    pub fn grep_files(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::ReadOnly)?;
        let pattern = input
            .get("pattern")
            .or_else(|| input.get("query"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "grep_files requires non-empty string 'pattern'".to_string(),
            })?;
        let raw_subdir = input
            .get("path")
            .or_else(|| input.get("dir"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let base_rel = self.validate_rel_path(raw_subdir, true)?;
        if !base_rel.as_os_str().is_empty() {
            self.check_symlink_safety(&base_rel)?;
        }
        let case_insensitive = input
            .get("case_insensitive")
            .or_else(|| input.get("caseInsensitive"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let literal = input
            .get("literal")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let max_results = input
            .get("max_results")
            .or_else(|| input.get("maxResults"))
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_SEARCH_RESULTS))
            .unwrap_or(MAX_SEARCH_RESULTS);

        let expr = if literal {
            regex::escape(pattern)
        } else {
            pattern.to_string()
        };
        let re = RegexBuilder::new(&expr)
            .case_insensitive(case_insensitive)
            .size_limit(1 << 20)
            .build()
            .map_err(|e| EdgeError::Sandbox {
                code: "INVALID_REGEX",
                message: format!("invalid grep pattern: {e}"),
            })?;

        let start_dir = if base_rel.as_os_str().is_empty() {
            self.dir.try_clone().map_err(|e| EdgeError::Sandbox {
                code: "SEARCH_FAILED",
                message: format!("failed cloning workspace handle: {e}"),
            })?
        } else {
            self.dir
                .open_dir(&base_rel)
                .map_err(|e| EdgeError::Sandbox {
                    code: "SEARCH_FAILED",
                    message: format!("failed opening directory '{}': {e}", base_rel.display()),
                })?
        };

        let mut hits: Vec<serde_json::Value> = Vec::new();
        let mut scanned = 0usize;
        let mut truncated = false;
        let mut read_buf = Vec::new();

        walk_cap_dir(
            &start_dir,
            &base_rel,
            &mut scanned,
            &mut |rel_path, parent_dir, entry_name| {
                if hits.len() >= max_results {
                    truncated = true;
                    return false;
                }
                let Ok(mut file) = parent_dir.open(entry_name) else {
                    return true;
                };
                read_buf.clear();
                let mut limited = (&mut file).take(MAX_GREP_FILE_BYTES as u64);
                if limited.read_to_end(&mut read_buf).is_err() || read_buf.contains(&0) {
                    return true;
                }
                let Ok(text) = std::str::from_utf8(&read_buf) else {
                    return true;
                };
                let rel_str = rel_path.to_string_lossy().replace('\\', "/");
                for (idx, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        if hits.len() >= max_results {
                            truncated = true;
                            return false;
                        }
                        let preview = crate::compute_node::truncate_utf8_bytes(line, 400);
                        hits.push(serde_json::json!({
                            "path": rel_str,
                            "line": idx + 1,
                            "text": preview,
                        }));
                    }
                }
                true
            },
        );
        if scanned >= MAX_SEARCH_FILES_SCANNED {
            truncated = true;
        }

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "matches": hits,
                "count": hits.len(),
                "scannedFiles": scanned,
                "truncated": truncated,
            }),
            is_error: false,
            diff_patch: None,
        })
    }

    /// `file_edit`: Replaces `old_string` with `new_string` inside a `cap-std`-confined file
    /// and synthesizes a bounded unified diff (`DiffPatch`).
    pub fn file_edit(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::Standard)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_edit requires string 'path'".to_string(),
                })?;
        let old_string = input
            .get("old_string")
            .or_else(|| input.get("oldString"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit requires string 'old_string'".to_string(),
            })?;
        let new_string = input
            .get("new_string")
            .or_else(|| input.get("newString"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit requires string 'new_string'".to_string(),
            })?;
        if old_string.is_empty() {
            return Err(EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_edit 'old_string' must not be empty".to_string(),
            });
        }
        let replace_all = input
            .get("replace_all")
            .or_else(|| input.get("replaceAll"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let mut file = self.dir.open(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_EDIT_FAILED",
            message: format!("failed to open '{}': {e}", rel.display()),
        })?;
        let mut raw_bytes = Vec::new();
        (&mut file)
            .take((MAX_LOCAL_WRITE_BYTES as u64).saturating_add(1))
            .read_to_end(&mut raw_bytes)
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_EDIT_FAILED",
                message: format!("failed to read '{}': {e}", rel.display()),
            })?;
        if raw_bytes.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!(
                    "file '{}' exceeds {MAX_LOCAL_WRITE_BYTES} byte edit ceiling",
                    rel.display()
                ),
            });
        }
        let old_text = String::from_utf8(raw_bytes).map_err(|_| EdgeError::Sandbox {
            code: "BINARY_FILE",
            message: format!("'{}' is not valid UTF-8 text", rel.display()),
        })?;
        drop(file);

        let occurrences = old_text.matches(old_string).count();
        if occurrences == 0 {
            return Err(EdgeError::Sandbox {
                code: "EDIT_MISMATCH",
                message: format!("'old_string' was not found in '{}'", rel.display()),
            });
        }
        if occurrences > 1 && !replace_all {
            return Err(EdgeError::Sandbox {
                code: "EDIT_AMBIGUOUS",
                message: format!(
                    "'old_string' matched {occurrences} times in '{}'; provide more context or set replace_all=true",
                    rel.display()
                ),
            });
        }

        let new_text = if replace_all {
            old_text.replace(old_string, new_string)
        } else {
            old_text.replacen(old_string, new_string, 1)
        };
        if new_text.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!("edited content exceeds {MAX_LOCAL_WRITE_BYTES} byte ceiling"),
            });
        }

        let mut out_file = self.dir.create(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_WRITE_FAILED",
            message: format!("failed to write '{}': {e}", rel.display()),
        })?;
        out_file
            .write_all(new_text.as_bytes())
            .and_then(|()| out_file.sync_all())
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_WRITE_FAILED",
                message: format!("failed syncing '{}': {e}", rel.display()),
            })?;

        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let diff = synthesize_unified_diff(&rel_str, &old_text, &new_text, MAX_DIFF_PATCH_BYTES);
        let language = infer_language_from_path(&rel_str);

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel_str,
                "replacements": if replace_all { occurrences } else { 1 },
                "bytesWritten": new_text.len(),
                "diff": diff,
            }),
            is_error: false,
            diff_patch: Some(LocalDiffPatch {
                path: rel_str,
                diff,
                language,
            }),
        })
    }

    /// `file_write`: Creates or overwrites a UTF-8 file inside `cap-std::fs::Dir`
    /// and synthesizes a bounded unified diff (`DiffPatch`).
    pub fn file_write(&self, input: &serde_json::Value) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::Standard)?;
        let raw_path =
            input
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EdgeError::Sandbox {
                    code: "INVALID_ARGS",
                    message: "file_write requires string 'path'".to_string(),
                })?;
        let content = input
            .get("content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "file_write requires string 'content'".to_string(),
            })?;
        if content.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(EdgeError::Sandbox {
                code: "PAYLOAD_TOO_LARGE",
                message: format!("file_write content exceeds {MAX_LOCAL_WRITE_BYTES} byte ceiling"),
            });
        }

        let rel = self.validate_rel_path(raw_path, false)?;
        self.check_symlink_safety(&rel)?;

        let old_text = match self.dir.open(&rel) {
            Ok(mut existing) => {
                let mut buf = Vec::new();
                let _ = (&mut existing)
                    .take(MAX_LOCAL_WRITE_BYTES as u64)
                    .read_to_end(&mut buf);
                String::from_utf8(buf).unwrap_or_default()
            }
            Err(_) => String::new(),
        };

        if let Some(parent) = rel.parent()
            && !parent.as_os_str().is_empty()
        {
            self.dir
                .create_dir_all(parent)
                .map_err(|e| EdgeError::Sandbox {
                    code: "FILE_WRITE_FAILED",
                    message: format!("failed creating parent dirs for '{}': {e}", rel.display()),
                })?;
        }

        let mut out_file = self.dir.create(&rel).map_err(|e| EdgeError::Sandbox {
            code: "FILE_WRITE_FAILED",
            message: format!("failed creating '{}': {e}", rel.display()),
        })?;
        out_file
            .write_all(content.as_bytes())
            .and_then(|()| out_file.sync_all())
            .map_err(|e| EdgeError::Sandbox {
                code: "FILE_WRITE_FAILED",
                message: format!("failed syncing '{}': {e}", rel.display()),
            })?;

        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let diff = synthesize_unified_diff(&rel_str, &old_text, content, MAX_DIFF_PATCH_BYTES);
        let language = infer_language_from_path(&rel_str);

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "path": rel_str,
                "bytesWritten": content.len(),
                "diff": diff,
            }),
            is_error: false,
            diff_patch: Some(LocalDiffPatch {
                path: rel_str,
                diff,
                language,
            }),
        })
    }

    /// `run_shell`: Executes a shell command confined to `cwd` + `SandboxConfig`
    /// with `process-wrap` process tree supervision, cancellation, timeout, and output truncation.
    pub async fn run_shell(
        &self,
        input: &serde_json::Value,
        cancel_token: CancellationToken,
    ) -> EdgeResult<LocalToolExecution> {
        self.require_trust(FolderTrustLevel::Standard)?;
        let command = input
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "run_shell requires non-empty string 'command'".to_string(),
            })?;
        if command.bytes().any(|b| b == 0) {
            return Err(EdgeError::Sandbox {
                code: "INVALID_ARGS",
                message: "run_shell command must not contain NUL bytes".to_string(),
            });
        }

        let timeout_ms = input
            .get("timeout_ms")
            .or_else(|| input.get("timeoutMs"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_SHELL_TIMEOUT_MS)
            .clamp(500, MAX_SHELL_TIMEOUT_MS);

        #[cfg(unix)]
        let (shell_bin, shell_args) = (
            PathBuf::from("/bin/sh"),
            vec!["-c".to_string(), command.to_string()],
        );
        #[cfg(windows)]
        let (shell_bin, shell_args) = (
            PathBuf::from("cmd.exe"),
            vec!["/C".to_string(), command.to_string()],
        );

        let sandbox =
            SandboxConfig::new(self.allowed_roots.clone(), &self.cwd, self.home_dir.clone());
        let spawned = ManagedProcess::spawn_async_sandboxed(
            &shell_bin,
            &shell_args,
            &self.cwd,
            &self.env,
            &sandbox,
        )
        .await?;

        drop(spawned.stdin);
        let mut stdout = spawned.stdout;
        let mut stderr = spawned.stderr;

        let stdout_task = tokio::spawn(async move {
            let mut out = String::new();
            let mut truncated = false;
            let mut chunk = [0u8; 4096];
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let before = out.len();
                        let lossy = String::from_utf8_lossy(&chunk[..n]);
                        append_bounded_text(&mut out, &lossy, MAX_SHELL_OUTPUT_BYTES);
                        if out.len() == MAX_SHELL_OUTPUT_BYTES
                            && before + lossy.len() > MAX_SHELL_OUTPUT_BYTES
                        {
                            truncated = true;
                        }
                    }
                }
            }
            (out, truncated)
        });

        let stderr_task = tokio::spawn(async move {
            let mut out = String::new();
            let mut truncated = false;
            let mut chunk = [0u8; 4096];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let before = out.len();
                        let lossy = String::from_utf8_lossy(&chunk[..n]);
                        append_bounded_text(&mut out, &lossy, MAX_SHELL_OUTPUT_BYTES);
                        if out.len() == MAX_SHELL_OUTPUT_BYTES
                            && before + lossy.len() > MAX_SHELL_OUTPUT_BYTES
                        {
                            truncated = true;
                        }
                    }
                }
            }
            (out, truncated)
        });

        let proc_handle = spawned.process;
        let mut timed_out = false;
        let mut cancelled = false;

        let exit_res = tokio::select! {
            res = proc_handle.wait() => res,
            _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                timed_out = true;
                proc_handle.kill_tree(self.kill_grace).await;
                proc_handle.wait().await
            }
            _ = cancel_token.cancelled() => {
                cancelled = true;
                proc_handle.kill_tree(self.kill_grace).await;
                proc_handle.wait().await
            }
        };

        let (stdout_text, stdout_trunc) = stdout_task.await.unwrap_or_default();
        let (stderr_text, stderr_trunc) = stderr_task.await.unwrap_or_default();
        let exit_code = exit_res.ok().and_then(|s| s.code());
        let is_error = timed_out || cancelled || exit_code != Some(0);

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "exitCode": exit_code,
                "stdout": stdout_text,
                "stderr": stderr_text,
                "truncated": stdout_trunc || stderr_trunc,
                "timedOut": timed_out,
                "cancelled": cancelled,
            }),
            is_error,
            diff_patch: None,
        })
    }

    /// Dispatches a local Coding Agent tool call by name.
    pub async fn execute_tool(
        &self,
        tool_name: &str,
        input: &serde_json::Value,
        cancel_token: CancellationToken,
    ) -> EdgeResult<LocalToolExecution> {
        match tool_name {
            "file_read" => self.file_read(input),
            "file_search" => self.file_search(input),
            "grep_files" => self.grep_files(input),
            "file_edit" => self.file_edit(input),
            "file_write" => self.file_write(input),
            "run_shell" => self.run_shell(input, cancel_token).await,
            other => Err(EdgeError::Harness {
                code: "UNKNOWN_TOOL",
                message: format!("unknown local zeroclaw tool '{other}'"),
            }),
        }
    }
}

/// Slot 2 (`AgentToolRegistry`) adapter exposing the sandboxed local Coding Agent tools
/// to `fdbase-agent-zeroclaw::FdbZeroClawEngine`.
pub struct LocalWorkspaceToolRegistry {
    sandbox: Arc<LocalWorkspaceSandbox>,
    specs: Vec<AgentToolSpec>,
}

impl LocalWorkspaceToolRegistry {
    pub fn new(sandbox: Arc<LocalWorkspaceSandbox>) -> Self {
        Self {
            sandbox,
            specs: local_coding_tool_specs(),
        }
    }
}

impl AgentToolRegistry for LocalWorkspaceToolRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        self.specs.clone()
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let sandbox = Arc::clone(&self.sandbox);
        Box::pin(async move {
            match sandbox
                .execute_tool(&call.name, &call.arguments, cancel)
                .await
            {
                Ok(exec) => {
                    let metadata = exec.diff_patch.map(|patch| {
                        serde_json::json!({
                            "diffPatch": patch,
                        })
                    });
                    Ok(AgentToolResult {
                        call_id: call.id,
                        tool_name: call.name,
                        output: exec.output.to_string(),
                        success: !exec.is_error,
                        metadata,
                    })
                }
                Err(err) => Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output: serde_json::json!({ "error": err.to_string() }).to_string(),
                    success: false,
                    metadata: None,
                }),
            }
        })
    }
}

/// Declarative `AgentToolSpec` catalog for the sandboxed local Coding Agent toolset.
pub fn local_coding_tool_specs() -> Vec<AgentToolSpec> {
    vec![
        AgentToolSpec {
            name: "file_read".to_string(),
            description: "Read a UTF-8 text file inside the sandboxed workspace (bounded bytes)."
                .to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "start_line": { "type": "integer", "description": "Optional 1-indexed start line" },
                    "end_line": { "type": "integer", "description": "Optional 1-indexed inclusive end line" },
                    "max_bytes": { "type": "integer", "description": "Optional max byte cap" }
                },
                "required": ["path"]
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "file_search".to_string(),
            description: "List or glob-search files inside the sandboxed workspace (skips .git, target, node_modules).".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Optional glob or substring filter" },
                    "path": { "type": "string", "description": "Optional workspace-relative subdirectory" },
                    "max_results": { "type": "integer", "description": "Optional max results (<= 200)" }
                }
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "grep_files".to_string(),
            description: "Search file contents inside the sandboxed workspace using regex or literal text.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Regex or literal search pattern" },
                    "path": { "type": "string", "description": "Optional workspace-relative subdirectory" },
                    "literal": { "type": "boolean", "description": "Treat pattern as literal string" },
                    "case_insensitive": { "type": "boolean", "description": "Case-insensitive matching" },
                    "max_results": { "type": "integer", "description": "Optional max matches (<= 200)" }
                },
                "required": ["pattern"]
            }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.read".to_string()],
        },
        AgentToolSpec {
            name: "file_edit".to_string(),
            description: "Replace an exact snippet in an existing workspace file and emit a unified diff.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "old_string": { "type": "string", "description": "Exact existing text to replace" },
                    "new_string": { "type": "string", "description": "Replacement text" },
                    "replace_all": { "type": "boolean", "description": "Replace all occurrences" }
                },
                "required": ["path", "old_string", "new_string"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.write".to_string()],
        },
        AgentToolSpec {
            name: "file_write".to_string(),
            description: "Create or overwrite a UTF-8 file inside the sandboxed workspace and emit a unified diff.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative file path" },
                    "content": { "type": "string", "description": "Full UTF-8 file content" }
                },
                "required": ["path", "content"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.fs".to_string()),
            required_capabilities: vec!["fs.write".to_string()],
        },
        AgentToolSpec {
            name: "run_shell".to_string(),
            description: "Run a shell command inside the sandboxed workspace cwd with OS confinement and process tree supervision.".to_string(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to execute" },
                    "timeout_ms": { "type": "integer", "description": "Optional timeout in milliseconds" }
                },
                "required": ["command"]
            }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some("local.shell".to_string()),
            required_capabilities: vec!["shell.exec".to_string()],
        },
    ]
}

fn walk_cap_dir<F>(dir: &Dir, prefix: &Path, scanned: &mut usize, on_file: &mut F) -> bool
where
    F: FnMut(&Path, &Dir, &str) -> bool,
{
    let Ok(entries) = dir.entries() else {
        return true;
    };
    for item in entries {
        if *scanned >= MAX_SEARCH_FILES_SCANNED {
            return false;
        }
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if is_sensitive_path_segment(&name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let rel = if prefix.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            prefix.join(&name)
        };
        if assert_not_sensitive_path(&rel).is_err() {
            continue;
        }
        if ft.is_dir() {
            if SKIP_SEARCH_DIRS.iter().any(|d| *d == name) {
                continue;
            }
            if let Ok(sub) = dir.open_dir(&name)
                && !walk_cap_dir(&sub, &rel, scanned, on_file)
            {
                return false;
            }
        } else if ft.is_file() {
            *scanned += 1;
            if !on_file(&rel, dir, &name) {
                return false;
            }
        }
    }
    true
}

fn build_glob_or_substring_regex(pattern: &str) -> EdgeResult<regex::Regex> {
    let has_glob = pattern.contains('*') || pattern.contains('?');
    let expr = if has_glob {
        let mut out = String::from("(?i)");
        let chars: Vec<char> = pattern.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '*' {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    out.push_str(".*");
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        out.push_str("(?:/)?");
                        i += 1;
                    }
                } else {
                    out.push_str("[^/]*");
                    i += 1;
                }
            } else if chars[i] == '?' {
                out.push_str("[^/]");
                i += 1;
            } else {
                out.push_str(&regex::escape(&chars[i].to_string()));
                i += 1;
            }
        }
        out
    } else {
        format!("(?i){}", regex::escape(pattern))
    };

    RegexBuilder::new(&expr)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| EdgeError::Sandbox {
            code: "INVALID_PATTERN",
            message: format!("invalid file_search pattern: {e}"),
        })
}

/// Pure-Rust LLM protocol spoken by `EdgeHttpModelProvider`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeLlmBackend {
    OpenAiCompatible,
    Anthropic,
}

/// Resolved LLM provider configuration for local ZeroClaw runs (BYOK or FDBase server-proxy).
#[derive(Debug, Clone)]
pub struct EdgeLlmConfig {
    pub backend: EdgeLlmBackend,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub billing_mode: &'static str,
    pub pinned_spki_sha256: Option<String>,
}

/// Validates that an LLM base URL uses `https://` or loopback `http://`.
pub fn validate_llm_base_url(raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).map_err(|e| EdgeError::Harness {
        code: "INVALID_LLM_URL",
        message: format!("invalid LLM base URL '{trimmed}': {e}"),
    })?;
    match parsed.scheme() {
        "https" => Ok(trimmed.to_string()),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
            if !is_loopback {
                return Err(EdgeError::Harness {
                    code: "INSECURE_ORIGIN",
                    message: format!(
                        "refusing non-loopback plaintext HTTP LLM endpoint '{trimmed}'"
                    ),
                });
            }
            Ok(trimmed.to_string())
        }
        other => Err(EdgeError::Harness {
            code: "INVALID_LLM_URL",
            message: format!("unsupported LLM URL scheme '{other}'"),
        }),
    }
}

impl EdgeLlmConfig {
    /// Resolves LLM provider configuration from request model + sanitized environment map.
    pub fn resolve(
        requested_model: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> EdgeResult<Self> {
        let mut env = build_sanitized_env(STRIPPED_OAUTH_ENV_VARS);
        apply_sanitized_extra_env(&mut env, extra_env, STRIPPED_OAUTH_ENV_VARS);

        let get_nonempty = |k: &str| -> Option<String> {
            env.get(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let pinned_spki_sha256 = get_nonempty("FDBASE_TLS_PIN_SHA256");

        // 1. Explicit FDBase server-proxy / custom OpenAI-compatible gateway
        if let Some(raw_url) =
            get_nonempty("FDBASE_LLM_BASE_URL").or_else(|| get_nonempty("FDBASE_GATEWAY_URL"))
        {
            let base_url = validate_llm_base_url(&raw_url)?;
            let api_key = get_nonempty("FDBASE_LLM_API_KEY")
                .or_else(|| get_nonempty("FDBASE_TOKEN"))
                .or_else(|| get_nonempty("OPENAI_API_KEY"));
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| get_nonempty("FDBASE_LLM_MODEL"))
                .unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key,
                model,
                billing_mode: "server_proxy",
                pinned_spki_sha256,
            });
        }

        // 2. OpenAI-compatible BYOK
        if let Some(api_key) = get_nonempty("OPENAI_API_KEY") {
            let base_url = match get_nonempty("OPENAI_BASE_URL") {
                Some(u) => validate_llm_base_url(&u)?,
                None => "https://api.openai.com/v1".to_string(),
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key: Some(api_key),
                model,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 3. Anthropic BYOK (strictly API key only, OAuth tokens stripped above)
        if let Some(api_key) = get_nonempty("ANTHROPIC_API_KEY") {
            let base_url = match get_nonempty("ANTHROPIC_BASE_URL") {
                Some(u) => validate_llm_base_url(&u)?,
                None => "https://api.anthropic.com".to_string(),
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "claude-sonnet-4-20250514".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::Anthropic,
                base_url,
                api_key: Some(api_key),
                model,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 4. OpenRouter / DeepSeek BYOK
        if let Some(api_key) = get_nonempty("OPENROUTER_API_KEY") {
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "anthropic/claude-sonnet-4".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url: "https://openrouter.ai/api/v1".to_string(),
                api_key: Some(api_key),
                model,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }
        if let Some(api_key) = get_nonempty("DEEPSEEK_API_KEY") {
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "deepseek-chat".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url: "https://api.deepseek.com/v1".to_string(),
                api_key: Some(api_key),
                model,
                billing_mode: "byok_api",
                pinned_spki_sha256,
            });
        }

        // 5. Explicit loopback local LLM endpoint (Ollama / LM Studio / MLX)
        if let Some(raw_local) =
            get_nonempty("LOCAL_LLM_BASE_URL").or_else(|| get_nonempty("OLLAMA_HOST"))
        {
            let with_scheme =
                if raw_local.starts_with("http://") || raw_local.starts_with("https://") {
                    raw_local
                } else {
                    format!("http://{raw_local}")
                };
            let base = validate_llm_base_url(&with_scheme)?;
            let base_url = if base.ends_with("/v1") {
                base
            } else {
                format!("{base}/v1")
            };
            let model = requested_model
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| "qwen2.5-coder:latest".to_string());
            return Ok(Self {
                backend: EdgeLlmBackend::OpenAiCompatible,
                base_url,
                api_key: None,
                model,
                billing_mode: "byos_local",
                pinned_spki_sha256,
            });
        }

        Err(EdgeError::Harness {
            code: "LLM_PROVIDER_UNCONFIGURED",
            message: "zeroclaw local harness requires FDBASE_LLM_BASE_URL, OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, or LOCAL_LLM_BASE_URL".to_string(),
        })
    }
}

/// Slot 1 (`AgentModelProvider`) bridge using `edge-core`'s pure-Rust `rustls/ring`
/// HTTP client (`tls::build_http_client`), zero `aws-lc-rs`, zero `rusqlite`.
pub struct EdgeHttpModelProvider {
    config: EdgeLlmConfig,
    http: reqwest::Client,
}

impl EdgeHttpModelProvider {
    pub fn new(config: EdgeLlmConfig) -> EdgeResult<Self> {
        let http = build_http_client(
            config.pinned_spki_sha256.as_deref(),
            Duration::from_secs(DEFAULT_LLM_TIMEOUT_SECS),
            true,
        )?;
        Ok(Self { config, http })
    }

    pub fn config(&self) -> &EdgeLlmConfig {
        &self.config
    }

    async fn stream_openai(
        &self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentResult<ModelTurnResponse> {
        let started = Instant::now();
        let url = if self.config.base_url.ends_with("/chat/completions") {
            self.config.base_url.clone()
        } else {
            format!("{}/chat/completions", self.config.base_url)
        };

        let wire_messages: Vec<serde_json::Value> = request
            .messages
            .iter()
            .map(agent_message_to_openai_json)
            .collect();
        let wire_tools: Vec<serde_json::Value> = request
            .tools
            .iter()
            .map(agent_tool_spec_to_openai_json)
            .collect();

        let mut payload = serde_json::json!({
            "model": self.config.model,
            "messages": wire_messages,
            "stream": true,
            "stream_options": { "include_usage": true },
        });
        if !wire_tools.is_empty() {
            payload["tools"] = serde_json::Value::Array(wire_tools);
        }
        if let Some(temp) = request.temperature {
            payload["temperature"] = serde_json::json!(temp);
        }
        if let Some(max_tokens) = request.max_tokens {
            payload["max_tokens"] = serde_json::json!(max_tokens);
        }

        let mut req = self
            .http
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);
        if let Some(ref key) = self.config.api_key {
            req = req.header(AUTHORIZATION, format!("Bearer {key}"));
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            res = req.send() => res.map_err(|e| AgentError::Model(format!("LLM HTTP request failed: {e}")))?,
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let trimmed =
                crate::compute_node::truncate_utf8_bytes(&body, MAX_HTTP_ERROR_BODY_BYTES);
            return Err(AgentError::Model(format!(
                "LLM endpoint returned HTTP {status}: {trimmed}"
            )));
        }

        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if content_type.contains("application/json") {
            let val: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| AgentError::Model(format!("failed parsing JSON response: {e}")))?;
            let mut out = parse_openai_json_response(&val, &chunk_tx, &self.config.model).await;
            out.usage.latency_ms = started.elapsed().as_millis() as u64;
            return Ok(out);
        }

        let mut turn = ModelTurnResponse {
            usage: AgentUsage {
                model: self.config.model.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut thinking_acc = String::new();
        let mut pending_calls: HashMap<usize, (String, String, String)> = HashMap::new();
        let mut sse_buf = String::new();
        let mut stream = resp.bytes_stream();

        while let Some(item) = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            next = stream.next() => next,
        } {
            let bytes =
                item.map_err(|e| AgentError::Model(format!("LLM stream read failed: {e}")))?;
            sse_buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = sse_buf.find('\n') {
                let line = sse_buf[..nl].trim_end_matches('\r').to_string();
                sse_buf.drain(..=nl);
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() || data == "[DONE]" {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<serde_json::Value>(data) else {
                    continue;
                };
                apply_openai_sse_chunk(
                    &val,
                    &mut turn,
                    &mut thinking_acc,
                    &mut pending_calls,
                    &chunk_tx,
                )
                .await;
            }
        }

        if !thinking_acc.is_empty() {
            turn.thinking = Some(thinking_acc);
        }
        finalize_pending_openai_tool_calls(&mut turn, pending_calls);
        turn.usage.latency_ms = started.elapsed().as_millis() as u64;
        if turn.finish_reason.is_empty() {
            turn.finish_reason = "stop".to_string();
        }
        Ok(turn)
    }

    async fn stream_anthropic(
        &self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentResult<ModelTurnResponse> {
        let started = Instant::now();
        let url = if self.config.base_url.ends_with("/v1/messages") {
            self.config.base_url.clone()
        } else {
            format!("{}/v1/messages", self.config.base_url)
        };

        let mut system_parts = Vec::new();
        let mut anth_messages = Vec::new();
        for msg in &request.messages {
            if msg.role == AgentRole::System {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.clone());
                }
            } else {
                anth_messages.push(agent_message_to_anthropic_json(msg));
            }
        }

        let mut payload = serde_json::json!({
            "model": self.config.model,
            "max_tokens": request.max_tokens.unwrap_or(4096),
            "messages": anth_messages,
            "stream": true,
        });
        if !system_parts.is_empty() {
            payload["system"] = serde_json::Value::String(system_parts.join("\n\n"));
        }
        if !request.tools.is_empty() {
            let anth_tools: Vec<serde_json::Value> = request
                .tools
                .iter()
                .map(|t| {
                    serde_json::json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters,
                    })
                })
                .collect();
            payload["tools"] = serde_json::Value::Array(anth_tools);
        }

        let mut req = self
            .http
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .header("anthropic-version", "2023-06-01")
            .json(&payload);
        if let Some(ref key) = self.config.api_key {
            req = req.header("x-api-key", key);
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            res = req.send() => res.map_err(|e| AgentError::Model(format!("Anthropic HTTP request failed: {e}")))?,
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let trimmed =
                crate::compute_node::truncate_utf8_bytes(&body, MAX_HTTP_ERROR_BODY_BYTES);
            return Err(AgentError::Model(format!(
                "Anthropic endpoint returned HTTP {status}: {trimmed}"
            )));
        }

        let mut turn = ModelTurnResponse {
            usage: AgentUsage {
                model: self.config.model.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut thinking_acc = String::new();
        let mut active_tool: Option<(String, String, String)> = None;
        let mut sse_buf = String::new();
        let mut stream = resp.bytes_stream();

        while let Some(item) = tokio::select! {
            _ = cancel.cancelled() => return Err(AgentError::Cancelled),
            next = stream.next() => next,
        } {
            let bytes =
                item.map_err(|e| AgentError::Model(format!("Anthropic stream read failed: {e}")))?;
            sse_buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = sse_buf.find('\n') {
                let line = sse_buf[..nl].trim_end_matches('\r').to_string();
                sse_buf.drain(..=nl);
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<serde_json::Value>(data) else {
                    continue;
                };
                let ev_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match ev_type {
                    "message_start" => {
                        if let Some(in_tok) = val
                            .pointer("/message/usage/input_tokens")
                            .and_then(|v| v.as_u64())
                        {
                            turn.usage.prompt_tokens = in_tok;
                        }
                    }
                    "content_block_start" => {
                        if let Some(cb) = val.get("content_block")
                            && cb.get("type").and_then(|v| v.as_str()) == Some("tool_use")
                        {
                            let id = cb
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let name = cb
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            active_tool = Some((id, name, String::new()));
                        }
                    }
                    "content_block_delta" => {
                        if let Some(delta) = val.get("delta") {
                            match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                                "text_delta" => {
                                    if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                        turn.text.push_str(t);
                                        let _ = chunk_tx
                                            .send(ModelStreamChunk::TextDelta(t.to_string()))
                                            .await;
                                    }
                                }
                                "thinking_delta" => {
                                    if let Some(t) = delta.get("thinking").and_then(|v| v.as_str())
                                    {
                                        thinking_acc.push_str(t);
                                        let _ = chunk_tx
                                            .send(ModelStreamChunk::ThinkingDelta(t.to_string()))
                                            .await;
                                    }
                                }
                                "input_json_delta" => {
                                    if let Some(partial) =
                                        delta.get("partial_json").and_then(|v| v.as_str())
                                        && let Some((_, _, ref mut json_buf)) = active_tool
                                    {
                                        json_buf.push_str(partial);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "content_block_stop" => {
                        if let Some((id, name, raw_args)) = active_tool.take() {
                            let arguments = serde_json::from_str(&raw_args)
                                .unwrap_or_else(|_| serde_json::json!({}));
                            turn.tool_calls.push(AgentToolCall {
                                id: if id.is_empty() {
                                    format!("tc-{}", Uuid::new_v4().simple())
                                } else {
                                    id
                                },
                                name,
                                arguments,
                            });
                        }
                    }
                    "message_delta" => {
                        if let Some(reason) =
                            val.pointer("/delta/stop_reason").and_then(|v| v.as_str())
                        {
                            turn.finish_reason = reason.to_string();
                        }
                        if let Some(out_tok) =
                            val.pointer("/usage/output_tokens").and_then(|v| v.as_u64())
                        {
                            turn.usage.completion_tokens = out_tok;
                        }
                    }
                    _ => {}
                }
            }
        }

        if !thinking_acc.is_empty() {
            turn.thinking = Some(thinking_acc);
        }
        turn.usage.total_tokens = turn
            .usage
            .prompt_tokens
            .saturating_add(turn.usage.completion_tokens);
        turn.usage.latency_ms = started.elapsed().as_millis() as u64;
        if turn.finish_reason.is_empty() {
            turn.finish_reason = "end_turn".to_string();
        }
        Ok(turn)
    }
}

impl AgentModelProvider for EdgeHttpModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        Box::pin(async move {
            match self.config.backend {
                EdgeLlmBackend::OpenAiCompatible => {
                    self.stream_openai(request, chunk_tx, cancel).await
                }
                EdgeLlmBackend::Anthropic => self.stream_anthropic(request, chunk_tx, cancel).await,
            }
        })
    }
}

fn agent_tool_spec_to_openai_json(spec: &AgentToolSpec) -> serde_json::Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": spec.name,
            "description": spec.description,
            "parameters": spec.parameters,
        }
    })
}

fn agent_message_to_openai_json(msg: &AgentMessage) -> serde_json::Value {
    match msg.role {
        AgentRole::System => serde_json::json!({
            "role": "system",
            "content": msg.content,
        }),
        AgentRole::User => serde_json::json!({
            "role": "user",
            "content": msg.content,
        }),
        AgentRole::Assistant => {
            if msg.tool_calls.is_empty() {
                serde_json::json!({
                    "role": "assistant",
                    "content": msg.content,
                })
            } else {
                let calls: Vec<serde_json::Value> = msg
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        serde_json::json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.arguments.to_string(),
                            }
                        })
                    })
                    .collect();
                serde_json::json!({
                    "role": "assistant",
                    "content": msg.content,
                    "tool_calls": calls,
                })
            }
        }
        AgentRole::Tool => serde_json::json!({
            "role": "tool",
            "tool_call_id": msg.tool_call_id.as_deref().unwrap_or(""),
            "content": msg.content,
        }),
    }
}

fn agent_message_to_anthropic_json(msg: &AgentMessage) -> serde_json::Value {
    match msg.role {
        AgentRole::Assistant if !msg.tool_calls.is_empty() => {
            let mut blocks = Vec::new();
            if !msg.content.is_empty() {
                blocks.push(serde_json::json!({ "type": "text", "text": msg.content }));
            }
            for tc in &msg.tool_calls {
                blocks.push(serde_json::json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            serde_json::json!({ "role": "assistant", "content": blocks })
        }
        AgentRole::Tool => serde_json::json!({
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": msg.tool_call_id.as_deref().unwrap_or(""),
                "content": msg.content,
            }]
        }),
        AgentRole::Assistant => serde_json::json!({ "role": "assistant", "content": msg.content }),
        AgentRole::User | AgentRole::System => {
            serde_json::json!({ "role": "user", "content": msg.content })
        }
    }
}

async fn parse_openai_json_response(
    val: &serde_json::Value,
    chunk_tx: &mpsc::Sender<ModelStreamChunk>,
    model: &str,
) -> ModelTurnResponse {
    let mut turn = ModelTurnResponse {
        usage: AgentUsage {
            model: model.to_string(),
            ..Default::default()
        },
        ..Default::default()
    };
    if let Some(choice) = val.pointer("/choices/0") {
        if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
            turn.finish_reason = reason.to_string();
        }
        if let Some(msg) = choice.get("message") {
            if let Some(reasoning) = msg
                .get("reasoning_content")
                .or_else(|| msg.get("reasoning"))
                .and_then(|v| v.as_str())
                && !reasoning.is_empty()
            {
                turn.thinking = Some(reasoning.to_string());
                let _ = chunk_tx
                    .send(ModelStreamChunk::ThinkingDelta(reasoning.to_string()))
                    .await;
            }
            if let Some(content) = msg.get("content").and_then(|v| v.as_str())
                && !content.is_empty()
            {
                turn.text.push_str(content);
                let _ = chunk_tx
                    .send(ModelStreamChunk::TextDelta(content.to_string()))
                    .await;
            }
            if let Some(calls) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                for call in calls {
                    let id = call
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = call
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let raw_args = call
                        .pointer("/function/arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("{}");
                    let arguments =
                        serde_json::from_str(raw_args).unwrap_or_else(|_| serde_json::json!({}));
                    if !name.is_empty() {
                        turn.tool_calls.push(AgentToolCall {
                            id: if id.is_empty() {
                                format!("tc-{}", Uuid::new_v4().simple())
                            } else {
                                id
                            },
                            name,
                            arguments,
                        });
                    }
                }
            }
        }
    }
    extract_openai_usage(val, &mut turn.usage);
    if turn.finish_reason.is_empty() {
        turn.finish_reason = "stop".to_string();
    }
    turn
}

async fn apply_openai_sse_chunk(
    val: &serde_json::Value,
    turn: &mut ModelTurnResponse,
    thinking_acc: &mut String,
    pending_calls: &mut HashMap<usize, (String, String, String)>,
    chunk_tx: &mpsc::Sender<ModelStreamChunk>,
) {
    extract_openai_usage(val, &mut turn.usage);
    let Some(choice) = val.pointer("/choices/0") else {
        return;
    };
    if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
        turn.finish_reason = reason.to_string();
    }
    let Some(delta) = choice.get("delta") else {
        return;
    };
    if let Some(reasoning) = delta
        .get("reasoning_content")
        .or_else(|| delta.get("reasoning"))
        .and_then(|v| v.as_str())
        && !reasoning.is_empty()
    {
        thinking_acc.push_str(reasoning);
        let _ = chunk_tx
            .send(ModelStreamChunk::ThinkingDelta(reasoning.to_string()))
            .await;
    }
    if let Some(content) = delta.get("content").and_then(|v| v.as_str())
        && !content.is_empty()
    {
        turn.text.push_str(content);
        let _ = chunk_tx
            .send(ModelStreamChunk::TextDelta(content.to_string()))
            .await;
    }
    if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
        for tc in tcs {
            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let entry = pending_calls
                .entry(idx)
                .or_insert_with(|| (String::new(), String::new(), String::new()));
            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                entry.0.push_str(id);
            }
            if let Some(name) = tc.pointer("/function/name").and_then(|v| v.as_str()) {
                entry.1.push_str(name);
            }
            if let Some(args) = tc.pointer("/function/arguments").and_then(|v| v.as_str()) {
                entry.2.push_str(args);
            }
        }
    }
}

fn finalize_pending_openai_tool_calls(
    turn: &mut ModelTurnResponse,
    pending_calls: HashMap<usize, (String, String, String)>,
) {
    let mut ordered: Vec<(usize, (String, String, String))> = pending_calls.into_iter().collect();
    ordered.sort_by_key(|(idx, _)| *idx);
    for (_, (id, name, raw_args)) in ordered {
        if name.is_empty() {
            continue;
        }
        let arguments = serde_json::from_str(&raw_args).unwrap_or_else(|_| serde_json::json!({}));
        turn.tool_calls.push(AgentToolCall {
            id: if id.is_empty() {
                format!("tc-{}", Uuid::new_v4().simple())
            } else {
                id
            },
            name,
            arguments,
        });
    }
}

fn extract_openai_usage(val: &serde_json::Value, usage: &mut AgentUsage) {
    let Some(u) = val.get("usage").and_then(|v| v.as_object()) else {
        return;
    };
    if let Some(pt) = u.get("prompt_tokens").and_then(|v| v.as_u64()) {
        usage.prompt_tokens = pt;
    }
    if let Some(ct) = u.get("completion_tokens").and_then(|v| v.as_u64()) {
        usage.completion_tokens = ct;
    }
    if let Some(tt) = u.get("total_tokens").and_then(|v| v.as_u64()) {
        usage.total_tokens = tt;
    } else {
        usage.total_tokens = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    }
}

/// Slot 4a (`AgentApprovalHandler`): bridges ZeroClaw HITL approval requests into
/// `RunRaceStateMachine` and emits `LocalHarnessEventPayload::PermissionRequest`.
pub struct LocalHitlApprovalHandler {
    run_id: String,
    server_id: Option<String>,
    conversation_id: Option<String>,
    state_machine: Arc<Mutex<RunRaceStateMachine>>,
    event_tx: mpsc::Sender<LocalHarnessEvent>,
    session_approved_tools: Mutex<HashSet<String>>,
}

impl LocalHitlApprovalHandler {
    pub fn new(
        run_id: String,
        server_id: Option<String>,
        conversation_id: Option<String>,
        state_machine: Arc<Mutex<RunRaceStateMachine>>,
        event_tx: mpsc::Sender<LocalHarnessEvent>,
    ) -> Self {
        Self {
            run_id,
            server_id,
            conversation_id,
            state_machine,
            event_tx,
            session_approved_tools: Mutex::new(HashSet::new()),
        }
    }
}

impl AgentApprovalHandler for LocalHitlApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        request: ApprovalRequest,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        Box::pin(async move {
            if self
                .session_approved_tools
                .lock()
                .await
                .contains(&request.tool_name)
            {
                return Ok(ApprovalDecision::Allow);
            }

            let request_id = format!("perm-{}", Uuid::new_v4().simple());
            let (tx, rx) = oneshot::channel::<PermissionDecision>();
            let event = {
                let mut sm = self.state_machine.lock().await;
                let ok = sm.register_permission(
                    request_id.clone(),
                    Box::new(move |decision| {
                        let _ = tx.send(decision);
                    }),
                );
                if ok {
                    let seq = sm.next_seq();
                    Some(LocalHarnessEvent::new(
                        self.run_id.clone(),
                        self.server_id.clone(),
                        self.conversation_id.clone(),
                        seq,
                        LocalHarnessEventPayload::PermissionRequest {
                            request_id: request_id.clone(),
                            tool_name: request.tool_name.clone(),
                            title: Some(format!("Approve local tool '{}'", request.tool_name)),
                            description: Some(request.description.clone()),
                            input: Some(request.arguments.clone()),
                            options: vec![
                                PermissionOption {
                                    option_id: "allow_once".to_string(),
                                    label: "Allow once".to_string(),
                                    kind: Some("allow_once".to_string()),
                                },
                                PermissionOption {
                                    option_id: "allow_session".to_string(),
                                    label: "Allow for session".to_string(),
                                    kind: Some("allow_always".to_string()),
                                },
                                PermissionOption {
                                    option_id: "deny".to_string(),
                                    label: "Deny".to_string(),
                                    kind: Some("reject_once".to_string()),
                                },
                            ],
                            raw_kind: Some("write_requires_approval".to_string()),
                        },
                    ))
                } else {
                    None
                }
            };

            let Some(ev) = event else {
                return Err(AgentError::Cancelled);
            };
            let _ = self.event_tx.send(ev).await;

            let decision = tokio::select! {
                _ = cancel.cancelled() => return Err(AgentError::Cancelled),
                res = rx => match res {
                    Ok(d) => d,
                    Err(_) => return Err(AgentError::Cancelled),
                },
            };

            if decision.behavior.eq_ignore_ascii_case("allow") {
                let session_scope = decision
                    .scope
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("session"))
                    || decision
                        .option_id
                        .as_deref()
                        .is_some_and(|s| s == "allow_session");
                if session_scope {
                    self.session_approved_tools
                        .lock()
                        .await
                        .insert(request.tool_name);
                }
                Ok(ApprovalDecision::Allow)
            } else {
                Ok(ApprovalDecision::Deny {
                    reason: decision
                        .reason
                        .unwrap_or_else(|| format!("user denied tool '{}'", request.tool_name)),
                })
            }
        })
    }
}

/// Slot 4b (`AgentEventSink`): normalizes `fdbase-agent-zeroclaw::AgentEvent`
/// stream into `LocalHarnessEvent` (including synthesized `DiffPatch` extraction).
pub struct LocalHarnessEventSink {
    run_id: String,
    server_id: Option<String>,
    conversation_id: Option<String>,
    billing_mode: String,
    state_machine: Arc<Mutex<RunRaceStateMachine>>,
    event_tx: mpsc::Sender<LocalHarnessEvent>,
}

impl LocalHarnessEventSink {
    pub fn new(
        run_id: String,
        server_id: Option<String>,
        conversation_id: Option<String>,
        billing_mode: String,
        state_machine: Arc<Mutex<RunRaceStateMachine>>,
        event_tx: mpsc::Sender<LocalHarnessEvent>,
    ) -> Self {
        Self {
            run_id,
            server_id,
            conversation_id,
            billing_mode,
            state_machine,
            event_tx,
        }
    }

    async fn send_payload(&self, payload: LocalHarnessEventPayload) {
        let seq = self.state_machine.lock().await.next_seq();
        let _ = self
            .event_tx
            .send(LocalHarnessEvent::new(
                self.run_id.clone(),
                self.server_id.clone(),
                self.conversation_id.clone(),
                seq,
                payload,
            ))
            .await;
    }
}

impl AgentEventSink for LocalHarnessEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        Box::pin(async move {
            match event {
                AgentEvent::TextDelta { text } => {
                    if !text.is_empty() {
                        self.send_payload(LocalHarnessEventPayload::TextDelta {
                            text,
                            message_id: None,
                        })
                        .await;
                    }
                }
                AgentEvent::ThinkingDelta { text } => {
                    if !text.is_empty() {
                        self.send_payload(LocalHarnessEventPayload::ThinkingDelta {
                            text,
                            message_id: None,
                        })
                        .await;
                    }
                }
                AgentEvent::ToolStarted {
                    call_id,
                    tool_name,
                    arguments,
                    ..
                } => {
                    self.send_payload(LocalHarnessEventPayload::ToolCall {
                        tool_call_id: call_id,
                        tool_name,
                        input: Some(arguments),
                        status: Some("running".to_string()),
                    })
                    .await;
                }
                AgentEvent::ToolCompleted { record } => {
                    if let Some(patch_val) =
                        record.metadata.as_ref().and_then(|m| m.get("diffPatch"))
                        && let Ok(patch) =
                            serde_json::from_value::<LocalDiffPatch>(patch_val.clone())
                    {
                        self.send_payload(LocalHarnessEventPayload::DiffPatch {
                            path: patch.path,
                            diff: patch.diff,
                            worktree_id: None,
                            language: patch.language,
                        })
                        .await;
                    }

                    let parsed_output = serde_json::from_str::<serde_json::Value>(&record.output)
                        .unwrap_or_else(|_| {
                            if !record.approved && !record.success {
                                serde_json::json!({
                                    "error": record.output,
                                    "denied": true,
                                })
                            } else {
                                serde_json::json!({ "output": record.output })
                            }
                        });
                    self.send_payload(LocalHarnessEventPayload::ToolResult {
                        tool_call_id: record.call_id,
                        tool_name: Some(record.tool_name),
                        output: Some(parsed_output),
                        is_error: Some(!record.success),
                    })
                    .await;
                }
                AgentEvent::Usage { usage } => {
                    self.send_payload(LocalHarnessEventPayload::Usage {
                        usage: agent_usage_to_local(&usage),
                        billing_mode: Some(self.billing_mode.clone()),
                    })
                    .await;
                }
                // PermissionRequest is emitted by `LocalHitlApprovalHandler` with the
                // registered CAS `request_id`; terminal `Done` is emitted after `run_turn`.
                AgentEvent::ApprovalRequired { .. }
                | AgentEvent::CompactionNotice { .. }
                | AgentEvent::LoopGuardNotice { .. }
                | AgentEvent::SopStepChanged { .. }
                | AgentEvent::Finished { .. } => {}
            }
        })
    }
}

fn agent_usage_to_local(u: &AgentUsage) -> LocalHarnessUsage {
    LocalHarnessUsage {
        input_tokens: Some(u.prompt_tokens),
        output_tokens: Some(u.completion_tokens),
        cache_read_tokens: None,
        cache_write_tokens: None,
    }
}

fn finish_reason_to_str(reason: AgentFinishReason) -> &'static str {
    match reason {
        AgentFinishReason::Completed => "end_turn",
        AgentFinishReason::MaxStepsReached => "max_steps",
        AgentFinishReason::LoopBroken => "loop_broken",
        AgentFinishReason::BudgetExhausted => "budget_exhausted",
        AgentFinishReason::SuspendedForApproval => "suspended_for_approval",
        AgentFinishReason::Cancelled => "cancelled",
    }
}

/// Built-in zero-external-binary local Coding Agent adapter (`LocalHarnessProtocol::ZeroClawBuiltin`)
/// powered by `fdbase-agent-zeroclaw::FdbZeroClawEngine`.
pub struct ZeroClawLocalAdapter;

impl ZeroClawLocalAdapter {
    pub const PROTOCOL: LocalHarnessProtocol = LocalHarnessProtocol::ZeroClawBuiltin;
    pub const DEFAULT_MAX_STEPS: usize = 24;

    /// Starts an in-process sandboxed ZeroClaw local session using the configured pure-Rust
    /// `rustls/ring` HTTP LLM provider bridge.
    pub async fn start(ctx: AdapterStartContext) -> EdgeResult<LocalHarnessSession> {
        let llm_config = EdgeLlmConfig::resolve(ctx.request.model.as_deref(), &ctx.env)?;
        let billing_mode = llm_config.billing_mode.to_string();
        let provider: Arc<dyn AgentModelProvider> =
            Arc::new(EdgeHttpModelProvider::new(llm_config)?);
        Self::start_with_provider(ctx, provider, billing_mode, None).await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with an injected
    /// `AgentModelProvider` and optional `FolderTrustStore` (enables deterministic testing).
    pub async fn start_with_provider(
        ctx: AdapterStartContext,
        provider: Arc<dyn AgentModelProvider>,
        billing_mode: String,
        trust_store: Option<Arc<FolderTrustStore>>,
    ) -> EdgeResult<LocalHarnessSession> {
        let sandbox = Arc::new(LocalWorkspaceSandbox::open(
            &ctx.resolved_cwd.to_string_lossy(),
            &ctx.allowed_roots,
            trust_store,
            ctx.home_dir.clone(),
            &ctx.env,
            ctx.kill_grace,
        )?);
        let tool_registry: Arc<dyn AgentToolRegistry> =
            Arc::new(LocalWorkspaceToolRegistry::new(sandbox));

        let state_machine = Arc::new(Mutex::new(RunRaceStateMachine::new()));
        state_machine.lock().await.mark_starting()?;

        let cancel_token = CancellationToken::new();
        let done_token = CancellationToken::new();
        let process = ManagedProcess::in_process_handle(cancel_token.clone(), done_token.clone());

        let (steer_tx, mut steer_rx) = mpsc::channel::<(String, String)>(16);
        let (cancel_tx, mut cancel_rx) = mpsc::channel::<String>(4);

        let sm_steer = state_machine.clone();
        let done_steer = done_token.clone();
        tokio::spawn(async move {
            loop {
                let maybe_item = tokio::select! {
                    _ = done_steer.cancelled() => None,
                    item = steer_rx.recv() => item,
                };
                let Some((prompt, mode)) = maybe_item else {
                    break;
                };
                let _ = sm_steer.lock().await.prepare_steer(prompt, mode);
            }
        });

        let sm_cancel = state_machine.clone();
        let cancel_for_rx = cancel_token.clone();
        let done_cancel = done_token.clone();
        tokio::spawn(async move {
            let maybe_reason = tokio::select! {
                _ = done_cancel.cancelled() => None,
                r = cancel_rx.recv() => r,
            };
            if let Some(reason) = maybe_reason {
                let _ = sm_cancel.lock().await.begin_cancel(&reason);
                cancel_for_rx.cancel();
            }
        });

        state_machine.lock().await.mark_running();

        let run_id = ctx.request.run_id.clone();
        let run_id_loop = run_id.clone();
        let engine_name = ctx.request.engine.clone();
        let server_id = ctx.request.server_id.clone();
        let conversation_id = ctx.request.conversation_id.clone();
        let initial_prompt = ctx.request.prompt.clone();
        let external_session_id = ctx
            .request
            .external_session_id
            .clone()
            .unwrap_or_else(|| format!("zc-{}", Uuid::new_v4().simple()));
        let timeout_ms = ctx.request.timeout_ms;

        let sm_loop = state_machine.clone();
        let event_tx = ctx.event_tx.clone();
        let cancel_loop = cancel_token.clone();
        let done_loop = done_token.clone();

        let exit_handle = tokio::spawn(async move {
            let approvals: Arc<dyn AgentApprovalHandler> = Arc::new(LocalHitlApprovalHandler::new(
                run_id_loop.clone(),
                server_id.clone(),
                conversation_id.clone(),
                sm_loop.clone(),
                event_tx.clone(),
            ));
            let event_sink: Arc<dyn AgentEventSink> = Arc::new(LocalHarnessEventSink::new(
                run_id_loop.clone(),
                server_id.clone(),
                conversation_id.clone(),
                billing_mode.clone(),
                sm_loop.clone(),
                event_tx.clone(),
            ));

            let engine = FdbZeroClawEngine::new(provider, tool_registry)
                .with_memory(Arc::new(NoopMemoryProvider))
                .with_approvals(approvals);

            let run_cfg = AgentRunConfig {
                session_id: Some(external_session_id.clone()),
                system_prompt: Some(LOCAL_ZEROCLAW_SYSTEM_PROMPT.to_string()),
                max_steps: Self::DEFAULT_MAX_STEPS,
                parallel_tool_calls: true,
                auto_approve_read_only: true,
                turn_timeout: timeout_ms.map(|ms| Duration::from_millis(ms.max(50))),
                ..Default::default()
            };

            let turn_res = engine
                .run_turn(
                    Some(initial_prompt),
                    run_cfg,
                    event_sink,
                    cancel_loop.clone(),
                )
                .await;

            let terminal_event = {
                let mut sm = sm_loop.lock().await;
                match turn_res {
                    Ok(AgentTurnOutcome::Completed {
                        text,
                        finish_reason,
                        usage,
                        ..
                    }) => {
                        if sm.mark_completed() {
                            let seq = sm.next_seq();
                            Some(LocalHarnessEvent::new(
                                run_id_loop.clone(),
                                server_id.clone(),
                                conversation_id.clone(),
                                seq,
                                LocalHarnessEventPayload::Done {
                                    stop_reason: Some(
                                        finish_reason_to_str(finish_reason).to_string(),
                                    ),
                                    external_session_id: Some(external_session_id.clone()),
                                    content: if text.is_empty() { None } else { Some(text) },
                                    usage: Some(agent_usage_to_local(&usage)),
                                    billing_mode: Some(billing_mode),
                                },
                            ))
                        } else {
                            None
                        }
                    }
                    Ok(AgentTurnOutcome::Cancelled {
                        partial_text,
                        usage,
                        ..
                    }) => {
                        if sm.mark_cancelled() {
                            let seq = sm.next_seq();
                            Some(LocalHarnessEvent::new(
                                run_id_loop.clone(),
                                server_id.clone(),
                                conversation_id.clone(),
                                seq,
                                LocalHarnessEventPayload::Done {
                                    stop_reason: Some("cancelled".to_string()),
                                    external_session_id: Some(external_session_id.clone()),
                                    content: if partial_text.is_empty() {
                                        None
                                    } else {
                                        Some(partial_text)
                                    },
                                    usage: Some(agent_usage_to_local(&usage)),
                                    billing_mode: Some(billing_mode),
                                },
                            ))
                        } else {
                            None
                        }
                    }
                    Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
                        if sm.mark_completed() {
                            let seq = sm.next_seq();
                            Some(LocalHarnessEvent::new(
                                run_id_loop.clone(),
                                server_id.clone(),
                                conversation_id.clone(),
                                seq,
                                LocalHarnessEventPayload::Done {
                                    stop_reason: Some("suspended_for_approval".to_string()),
                                    external_session_id: Some(external_session_id.clone()),
                                    content: if susp.partial_text.is_empty() {
                                        None
                                    } else {
                                        Some(susp.partial_text)
                                    },
                                    usage: Some(agent_usage_to_local(&susp.usage)),
                                    billing_mode: Some(billing_mode),
                                },
                            ))
                        } else {
                            None
                        }
                    }
                    Err(AgentError::Cancelled) => {
                        if sm.mark_cancelled() {
                            let seq = sm.next_seq();
                            Some(LocalHarnessEvent::new(
                                run_id_loop.clone(),
                                server_id.clone(),
                                conversation_id.clone(),
                                seq,
                                LocalHarnessEventPayload::Done {
                                    stop_reason: Some("cancelled".to_string()),
                                    external_session_id: Some(external_session_id.clone()),
                                    content: None,
                                    usage: None,
                                    billing_mode: Some(billing_mode),
                                },
                            ))
                        } else {
                            None
                        }
                    }
                    Err(err) => {
                        if sm.mark_failed() {
                            let seq = sm.next_seq();
                            let code = match err {
                                AgentError::TurnTimeout { .. } | AgentError::StepTimeout { .. } => {
                                    "TIMEOUT"
                                }
                                AgentError::LoopBroken(_) => "LOOP_BROKEN",
                                AgentError::BudgetExhausted(_) => "BUDGET_EXHAUSTED",
                                _ => "ZEROCLAW_ERROR",
                            };
                            Some(LocalHarnessEvent::new(
                                run_id_loop.clone(),
                                server_id.clone(),
                                conversation_id.clone(),
                                seq,
                                LocalHarnessEventPayload::Error {
                                    code: code.to_string(),
                                    message: err.to_string(),
                                    recoverable: Some(false),
                                },
                            ))
                        } else {
                            None
                        }
                    }
                }
            };

            if let Some(ev) = terminal_event {
                let _ = event_tx.send(ev).await;
            }
            done_loop.cancel();
        });

        Ok(LocalHarnessSession {
            run_id,
            engine: engine_name,
            protocol: Self::PROTOCOL,
            pid: None,
            state_machine,
            process,
            steer_tx,
            cancel_tx,
            control_tx: None,
            exit_handle: Mutex::new(Some(exit_handle)),
        })
    }
}
