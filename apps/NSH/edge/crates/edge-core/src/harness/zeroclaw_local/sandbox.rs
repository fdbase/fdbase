//! Capability-hardened local workspace sandbox backed by `cap_std::fs::Dir`,
//! `allowed_roots`, optional `FolderTrustStore`, and `.env`/`.ssh` secret-path denylist.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use cap_std::ambient_authority;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::discovery::{apply_sanitized_extra_env, build_sanitized_env};
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};
use crate::harness::types::resolve_sandboxed_cwd;
use crate::task_executor::{assert_not_sensitive_path, is_sensitive_path_segment};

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

/// Directories always skipped by `file_search` and `grep_files`.
pub(crate) const SKIP_SEARCH_DIRS: &[&str] = &[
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
pub(crate) const STRIPPED_OAUTH_ENV_VARS: &[&str] =
    &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"];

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
    pub(crate) cwd: PathBuf,
    pub(crate) allowed_roots: Vec<PathBuf>,
    pub(crate) dir: Dir,
    pub(crate) trust_store: Option<Arc<FolderTrustStore>>,
    pub(crate) home_dir: Option<PathBuf>,
    pub(crate) env: HashMap<String, String>,
    pub(crate) kill_grace: Duration,
    pub(crate) plan_mode: bool,
    pub(crate) bg_shell_dir: Option<PathBuf>,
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
        Self::open_with_mode(
            raw_cwd,
            allowed_roots,
            trust_store,
            home_dir,
            extra_env,
            kill_grace,
            false,
        )
    }

    /// Opens a strictly read-only workspace sandbox for `/plan` threads where write/shell
    /// tool invocations are deterministically rejected at the sandbox layer as well.
    pub fn open_read_only(
        raw_cwd: &str,
        allowed_roots: &[PathBuf],
        trust_store: Option<Arc<FolderTrustStore>>,
        home_dir: Option<PathBuf>,
        extra_env: &HashMap<String, String>,
        kill_grace: Duration,
    ) -> EdgeResult<Self> {
        Self::open_with_mode(
            raw_cwd,
            allowed_roots,
            trust_store,
            home_dir,
            extra_env,
            kill_grace,
            true,
        )
    }

    /// Opens a capability-hardened sandbox rooted at `cwd` with explicit `read_only_mode`.
    pub fn open_with_mode(
        raw_cwd: &str,
        allowed_roots: &[PathBuf],
        trust_store: Option<Arc<FolderTrustStore>>,
        home_dir: Option<PathBuf>,
        extra_env: &HashMap<String, String>,
        kill_grace: Duration,
        read_only_mode: bool,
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
            plan_mode: read_only_mode,
            bg_shell_dir: None,
        })
    }

    /// Returns `true` when this sandbox is locked to read-only `/plan` mode.
    #[must_use]
    pub const fn is_read_only(&self) -> bool {
        self.plan_mode
    }

    /// Configures read-only Plan mode confinement (defense-in-depth blocking writes and shell).
    pub fn with_plan_mode(mut self, plan_mode: bool) -> Self {
        self.plan_mode = plan_mode;
        self
    }

    /// Configures the private directory used for disk-spooled background shell output logs.
    pub fn with_bg_shell_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.bg_shell_dir = dir;
        self
    }

    /// Injects internal trusted proxy/CA environment variables after caller env sanitization.
    pub fn with_trusted_proxy_env(mut self, proxy_env: &HashMap<String, String>) -> Self {
        for (k, v) in proxy_env {
            self.env.insert(k.clone(), v.clone());
        }
        self
    }

    /// Returns the canonical workspace working directory.
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// Checks `FolderTrustStore` (if configured) for the required trust level.
    pub(crate) fn require_trust(&self, level: FolderTrustLevel) -> EdgeResult<()> {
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
    pub(crate) fn check_symlink_safety(&self, rel: &Path) -> EdgeResult<()> {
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

    /// Dispatches a local Coding Agent tool call by name.
    pub async fn execute_tool(
        &self,
        tool_name: &str,
        input: &serde_json::Value,
        cancel_token: CancellationToken,
    ) -> EdgeResult<LocalToolExecution> {
        if self.plan_mode && matches!(tool_name, "file_edit" | "file_write" | "run_shell") {
            return Err(EdgeError::Sandbox {
                code: "PLAN_MODE_READ_ONLY",
                message: format!(
                    "tool '{tool_name}' is blocked in Plan (read-only) mode; only inspection tools are permitted"
                ),
            });
        }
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
