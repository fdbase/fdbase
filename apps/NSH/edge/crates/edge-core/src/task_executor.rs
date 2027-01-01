//! Sandboxed local compute task executor (`local_file_read`, `local_ollama_chat`, `system_probe`).
//!
//! Aligned with `desktop/src/task-executor.ts`:
//! - `local_file_read`: fail-closed `allowed_roots` `canonicalize` jail, symlink escape
//!   detection, `..` traversal block, hardcoded sensitive path blocklist, 2 MiB byte ceiling.
//! - `local_ollama_chat`: strict loopback-only URL validation, HTTP redirect disabled, `/api/chat`.
//! - `system_probe`: real host CPU/memory/OS/arch metrics + graceful-degrade Ollama `/api/tags`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sysinfo::System;
use tokio::io::AsyncReadExt;
use tokio::sync::{Notify, RwLock};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::compute_node::{read_reqwest_body_bounded, truncate_utf8_bytes};
use crate::discovery::build_loopback_http_client;
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};

pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://127.0.0.1:11434";
pub const DEFAULT_OLLAMA_CHAT_PATH: &str = "/api/chat";
pub const DEFAULT_OLLAMA_TAGS_PATH: &str = "/api/tags";
pub const DEFAULT_MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_OLLAMA_CHAT_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_TASK_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_OLLAMA_PROBE_TIMEOUT_MS: u64 = 2_000;
pub const DEFAULT_MAX_SLOTS: usize = 4;
pub const MAX_NODE_TASK_OUTPUT_BYTES: usize = 32 * 1024;
pub const MAX_NODE_TASK_DIFF_BYTES: usize = 64 * 1024;
pub const MAX_NODE_TASK_TIMEOUT_SECS: u64 = 300;
pub const DEFAULT_NODE_TASK_TIMEOUT_SECS: u64 = 60;
/// 10-minute idempotency retention window for `node.run_task` `task_id` deduplication.
pub const TASK_IDEMPOTENCY_TTL_SECS: u64 = 600;
/// Synchronous wait ceiling after which a running `node.run_task` promotes to a background Job.
pub const BACKGROUND_JOB_PROMOTE_SECS: u64 = 60;
/// Maximum cascade kill budget when revoking/offboarding a compute node (3 seconds).
pub const JOB_REVOKE_KILL_TIMEOUT_SECS: u64 = 3;
const MAX_IDEMPOTENCY_CACHE_ENTRIES: usize = 512;
const MAX_TRACKED_BACKGROUND_JOBS: usize = 256;

const SENSITIVE_DIR_SEGMENTS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".azure",
    ".gcloud",
    ".docker",
    ".terraform",
    ".git-credentials",
    ".fdbase",
    ".fdbase-edge",
];

const SENSITIVE_FILE_NAMES: &[&str] = &[
    ".env",
    ".envrc",
    ".master.key",
    "master.key",
    "secret.key",
    "credentials.enc.json",
    "auth.json",
    "tokens.json",
    "oauth_creds.json",
    "id_rsa",
    "id_rsa.pub",
    "id_ed25519",
    "id_ed25519.pub",
    "id_ecdsa",
    "id_ecdsa.pub",
    "id_dsa",
    "id_dsa.pub",
    "authorized_keys",
    "known_hosts",
    "credentials.json",
    "application_default_credentials.json",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".pgpass",
    ".my.cnf",
    ".git-credentials",
    "kubeconfig",
    "terraform.tfstate",
    "terraform.tfstate.backup",
    "shadow",
    "passwd",
    "htpasswd",
    ".htpasswd",
];

const SENSITIVE_FILE_PREFIXES: &[&str] = &[
    ".env.",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "terraform.tfstate.",
];
const SENSITIVE_FILE_SUFFIXES: &[&str] = &[
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".kdbx",
    ".keystore",
    ".jks",
    ".tfstate",
    ".tfvars",
    ".tfvars.json",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostHardwareInfo {
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub cpu_count: usize,
    pub total_mem_bytes: u64,
    pub total_mem_mb: u64,
    pub runtime_version: String,
}

pub fn collect_host_hardware_info() -> HostHardwareInfo {
    let mut sys = System::new();
    sys.refresh_memory();
    let cpu_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let total_mem_bytes = sys.total_memory();
    let hostname = System::host_name().unwrap_or_else(|| "localhost".to_string());
    HostHardwareInfo {
        hostname,
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        cpu_count,
        total_mem_bytes,
        total_mem_mb: total_mem_bytes / (1024 * 1024),
        runtime_version: format!("rust-edge/{}", env!("CARGO_PKG_VERSION")),
    }
}

#[inline]
fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

#[inline]
fn ends_with_ignore_ascii_case(s: &str, suffix: &str) -> bool {
    s.len() >= suffix.len()
        && s.as_bytes()[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

/// Checks if a single path segment matches hardcoded sensitive credential/key patterns
/// (zero heap allocations).
pub fn is_sensitive_path_segment(segment: &str) -> bool {
    if SENSITIVE_DIR_SEGMENTS
        .iter()
        .any(|d| segment.eq_ignore_ascii_case(d))
        || SENSITIVE_FILE_NAMES
            .iter()
            .any(|f| segment.eq_ignore_ascii_case(f))
    {
        return true;
    }
    if SENSITIVE_FILE_PREFIXES
        .iter()
        .any(|p| starts_with_ignore_ascii_case(segment, p))
    {
        return true;
    }
    if SENSITIVE_FILE_SUFFIXES
        .iter()
        .any(|s| ends_with_ignore_ascii_case(segment, s))
    {
        return true;
    }
    false
}

/// Rejects empty paths, NUL/control characters, and `..` traversal segments.
pub fn assert_no_traversal_or_control_chars(raw_path: &str) -> EdgeResult<()> {
    if raw_path.trim().is_empty() {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: "path must be a non-empty string".to_string(),
        });
    }
    if raw_path.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: "path contains disallowed control or NUL characters".to_string(),
        });
    }
    for seg in raw_path.split(['/', '\\']).filter(|s| !s.is_empty()) {
        if seg == ".." {
            return Err(EdgeError::Sandbox {
                code: "PATH_TRAVERSAL",
                message: format!("path traversal segment '..' is strictly forbidden: {raw_path}"),
            });
        }
    }
    Ok(())
}

/// Hard-blocks paths containing sensitive credential directories/files (`.ssh`, `.env`, `.master.key`, etc.).
pub fn assert_not_sensitive_path(target_path: &Path) -> EdgeResult<()> {
    for comp in target_path.components() {
        if let Component::Normal(os_seg) = comp {
            let seg = os_seg.to_string_lossy();
            if is_sensitive_path_segment(&seg) {
                return Err(EdgeError::Sandbox {
                    code: "SENSITIVE_PATH",
                    message: format!(
                        "access to sensitive path segment '{seg}' is strictly forbidden"
                    ),
                });
            }
        }
    }
    // Also explicitly block multi-segment credential configs even when scanning under allowed roots.
    let normalized = target_path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    for forbidden_rel in [
        ".git/config",
        ".docker/config.json",
        ".config/gh/hosts.yml",
        "gh/hosts.yml",
        ".kube/config",
    ] {
        if normalized == forbidden_rel || normalized.ends_with(&format!("/{forbidden_rel}")) {
            return Err(EdgeError::Sandbox {
                code: "SENSITIVE_PATH",
                message: format!("access to '{forbidden_rel}' is strictly forbidden"),
            });
        }
    }
    Ok(())
}

/// Returns true iff `candidate` is strictly inside `root` (or equal to `root` when `allow_equal`).
pub fn is_path_within_root(candidate: &Path, root: &Path, allow_equal: bool) -> bool {
    if allow_equal && candidate == root {
        return true;
    }
    candidate.starts_with(root) && candidate != root
}

/// Normalizes and canonicalizes an allowed root directory, rejecting filesystem root and sensitive dirs.
pub fn normalize_and_validate_allowed_root(raw_dir: &str) -> EdgeResult<PathBuf> {
    assert_no_traversal_or_control_chars(raw_dir)?;
    let path = PathBuf::from(raw_dir.trim());
    let resolved = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()?.join(path)
    };
    if resolved.parent().is_none() {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: format!(
                "refusing to whitelist filesystem root '{}'",
                resolved.display()
            ),
        });
    }
    assert_not_sensitive_path(&resolved)?;

    let canonical = match fs::metadata(&resolved) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(EdgeError::Sandbox {
                    code: "INVALID_PATH",
                    message: format!("allowed root must be a directory: {raw_dir}"),
                });
            }
            fs::canonicalize(&resolved)?
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => resolved,
        Err(err) => {
            return Err(EdgeError::Sandbox {
                code: "INVALID_PATH",
                message: format!("cannot access allowed root '{raw_dir}': {err}"),
            });
        }
    };
    if canonical.parent().is_none() {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: format!(
                "refusing to whitelist filesystem root '{}'",
                canonical.display()
            ),
        });
    }
    assert_not_sensitive_path(&canonical)?;
    Ok(canonical)
}

/// Validates that `candidate_raw` is confined inside `allowed_roots` after `canonicalize()`,
/// detecting symlink jailbreaks (`SYMLINK_ESCAPE`) vs out-of-root paths (`OUTSIDE_ALLOWED_ROOTS`).
pub fn validate_path_in_allowed_roots(
    candidate_raw: &str,
    allowed_roots: &[PathBuf],
    allow_equal_root: bool,
) -> EdgeResult<PathBuf> {
    if allowed_roots.is_empty() {
        return Err(EdgeError::Sandbox {
            code: "ALLOWED_ROOTS_EMPTY",
            message: "blocked (fail-closed): no allowed_roots directories configured".to_string(),
        });
    }
    assert_no_traversal_or_control_chars(candidate_raw)?;
    let raw_path = PathBuf::from(candidate_raw.trim());
    assert_not_sensitive_path(&raw_path)?;

    let resolved = if raw_path.is_absolute() {
        raw_path
    } else {
        allowed_roots[0].join(raw_path)
    };

    let real_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .collect();
    if real_roots.is_empty() {
        return Err(EdgeError::Sandbox {
            code: "ALLOWED_ROOTS_EMPTY",
            message: "blocked (fail-closed): no accessible allowed_roots exist on disk".to_string(),
        });
    }

    let canonical = fs::canonicalize(&resolved).map_err(|e| EdgeError::Sandbox {
        code: "FILE_NOT_FOUND",
        message: format!("path not accessible '{}': {e}", resolved.display()),
    })?;
    assert_not_sensitive_path(&canonical)?;

    if real_roots
        .iter()
        .any(|root| is_path_within_root(&canonical, root, allow_equal_root))
    {
        return Ok(canonical);
    }

    // Check if an ancestor resided in allowed_roots -> distinguish symlink escape.
    let mut cursor = resolved.parent();
    let mut originated_inside = false;
    while let Some(anc) = cursor {
        if let Ok(real_anc) = fs::canonicalize(anc)
            && real_roots
                .iter()
                .any(|root| is_path_within_root(&real_anc, root, true))
        {
            originated_inside = true;
            break;
        }
        cursor = anc.parent();
    }

    Err(EdgeError::Sandbox {
        code: if originated_inside {
            "SYMLINK_ESCAPE"
        } else {
            "OUTSIDE_ALLOWED_ROOTS"
        },
        message: if originated_inside {
            format!(
                "symlink '{}' escapes allowed_roots jail",
                resolved.display()
            )
        } else {
            format!("path '{}' is outside all allowed_roots", resolved.display())
        },
    })
}

/// Validates that a URL targets strictly loopback (`127.0.0.1`, `localhost`, `::1`) over `http`/`https`.
pub fn assert_loopback_url(raw_url: &str) -> EdgeResult<Url> {
    if raw_url.is_empty()
        || raw_url != raw_url.trim()
        || raw_url.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(EdgeError::SsrfBlocked(
            "URL must be a clean non-empty loopback URL".to_string(),
        ));
    }
    let parsed = Url::parse(raw_url)
        .map_err(|e| EdgeError::SsrfBlocked(format!("invalid URL '{raw_url}': {e}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(EdgeError::SsrfBlocked(format!(
            "disallowed protocol '{}'; only http/https on loopback permitted",
            parsed.scheme()
        )));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(EdgeError::SsrfBlocked(
            "loopback URL must not contain embedded credentials".to_string(),
        ));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1") {
        return Err(EdgeError::SsrfBlocked(format!(
            "non-loopback host '{host}' is blocked (SSRF protection)"
        )));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(EdgeError::SsrfBlocked(
            "loopback URL must not contain query parameters or fragments".to_string(),
        ));
    }
    Ok(parsed)
}

pub fn assert_loopback_ollama_chat_url(raw_url: &str) -> EdgeResult<String> {
    let parsed = assert_loopback_url(raw_url)?;
    let path = parsed.path();
    if !path.is_empty() && path != "/" && path != DEFAULT_OLLAMA_CHAT_PATH {
        return Err(EdgeError::SsrfBlocked(format!(
            "disallowed Ollama endpoint path '{path}'; only {DEFAULT_OLLAMA_CHAT_PATH} is allowed"
        )));
    }
    Ok(format!(
        "{}{DEFAULT_OLLAMA_CHAT_PATH}",
        parsed.origin().ascii_serialization()
    ))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileReadInput {
    pub path: String,
    #[serde(default = "default_utf8")]
    pub encoding: String,
    pub max_bytes: Option<usize>,
}

fn default_utf8() -> String {
    "utf8".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileReadOutput {
    pub path: String,
    pub size_bytes: usize,
    pub encoding: String,
    pub content: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OllamaChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOllamaChatInput {
    pub model: String,
    pub messages: Vec<OllamaChatMessage>,
    pub endpoint_url: Option<String>,
    pub options: Option<serde_json::Value>,
    pub keep_alive: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOllamaChatOutput {
    pub model: String,
    pub endpoint_url: String,
    pub message: OllamaChatMessage,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_duration_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_eval_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eval_count: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProbeInput {
    pub ollama_base_url: Option<String>,
    pub ollama_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelSummary {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProbeOutput {
    pub hardware: HostHardwareInfo,
    pub free_mem_bytes: u64,
    pub free_mem_mb: u64,
    pub uptime_sec: u64,
    pub allowed_root_count: usize,
    pub max_slots: usize,
    pub active_slots: usize,
    pub ollama_base_url: String,
    pub ollama_reachable: bool,
    pub ollama_models: Vec<OllamaModelSummary>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalTaskRequest {
    LocalFileRead {
        #[serde(rename = "taskId")]
        task_id: Option<String>,
        payload: LocalFileReadInput,
        #[serde(rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    LocalOllamaChat {
        #[serde(rename = "taskId")]
        task_id: Option<String>,
        payload: LocalOllamaChatInput,
        #[serde(rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    SystemProbe {
        #[serde(rename = "taskId")]
        task_id: Option<String>,
        #[serde(default)]
        payload: SystemProbeInput,
        #[serde(rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTaskResult {
    pub task_id: String,
    pub kind: String,
    pub ok: bool,
    pub started_at: String,
    pub finished_at: String,
    pub duration_ms: u64,
    pub output: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskExecutorSnapshot {
    pub max_slots: usize,
    pub active_slots: usize,
    pub allowed_roots: Vec<String>,
    pub allowed_root_count: usize,
    pub fail_closed: bool,
    pub ollama_base_url: String,
    pub max_file_bytes: usize,
    pub default_timeout_ms: u64,
    pub completed_count: u64,
    pub failed_count: u64,
    pub rejected_count: u64,
}

/// Inbound payload for `node.run_task` dispatched from cloud `fdbase-server`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeRunTaskInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub task_prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    /// Optional synchronous promotion threshold in ms (defaults to 60s; configurable for tests).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_wait_ms: Option<u64>,
}

/// Structured file diff emitted by a local harness during `node.run_task`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NodeRunTaskDiffPatch {
    pub path: String,
    pub diff: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
}

/// Truncation-safe structured result returned from `node.run_task`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeRunTaskOutput {
    pub task_id: String,
    pub harness: String,
    pub working_dir: String,
    pub status: String,
    pub exit_code: i32,
    pub summary: String,
    pub stdout: String,
    pub truncated: bool,
    pub diff_patches: Vec<NodeRunTaskDiffPatch>,
    pub duration_ms: u64,
    #[serde(default)]
    pub backgrounded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

/// Lifecycle state of an asynchronous compute-node background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeJobState {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl NodeJobState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Inbound JSON-RPC params for `node.job_status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeJobStatusRequest {
    pub job_id: String,
}

/// Inbound JSON-RPC params for `node.job_cancel`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeJobCancelRequest {
    pub job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Snapshot returned by `node.job_status` / `node.job_cancel` (survives WS reconnects).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeJobSnapshot {
    pub job_id: String,
    pub task_id: String,
    pub harness: String,
    pub working_dir: String,
    pub status: String,
    pub backgrounded: bool,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub summary: String,
    pub stdout: String,
    pub truncated: bool,
    pub diff_patches: Vec<NodeRunTaskDiffPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct CachedTaskOutput {
    stored_at: Instant,
    output: NodeRunTaskOutput,
}

struct TrackedNodeJob {
    job_id: String,
    task_id: String,
    harness: String,
    working_dir: String,
    state: NodeJobState,
    backgrounded: bool,
    started_at: String,
    started_instant: Instant,
    finished_at: Option<String>,
    finished_instant: Option<Instant>,
    cancel_token: CancellationToken,
    done_notify: Arc<Notify>,
    output: Option<NodeRunTaskOutput>,
    error: Option<String>,
}

impl TrackedNodeJob {
    fn to_snapshot(&self) -> NodeJobSnapshot {
        let duration_ms = self
            .output
            .as_ref()
            .map(|o| o.duration_ms)
            .unwrap_or_else(|| {
                self.finished_instant
                    .unwrap_or_else(Instant::now)
                    .saturating_duration_since(self.started_instant)
                    .as_millis() as u64
            });
        match &self.output {
            Some(out) => NodeJobSnapshot {
                job_id: self.job_id.clone(),
                task_id: self.task_id.clone(),
                harness: out.harness.clone(),
                working_dir: out.working_dir.clone(),
                status: self.state.as_str().to_string(),
                backgrounded: self.backgrounded,
                started_at: self.started_at.clone(),
                finished_at: self.finished_at.clone(),
                duration_ms,
                exit_code: Some(out.exit_code),
                summary: out.summary.clone(),
                stdout: out.stdout.clone(),
                truncated: out.truncated,
                diff_patches: out.diff_patches.clone(),
                error: self.error.clone(),
            },
            None => NodeJobSnapshot {
                job_id: self.job_id.clone(),
                task_id: self.task_id.clone(),
                harness: self.harness.clone(),
                working_dir: self.working_dir.clone(),
                status: self.state.as_str().to_string(),
                backgrounded: self.backgrounded,
                started_at: self.started_at.clone(),
                finished_at: self.finished_at.clone(),
                duration_ms,
                exit_code: None,
                summary: match self.state {
                    NodeJobState::Running => format!(
                        "Background job '{}' ({}) is running",
                        self.job_id, self.harness
                    ),
                    NodeJobState::Cancelled => self
                        .error
                        .clone()
                        .unwrap_or_else(|| "Background job cancelled".to_string()),
                    NodeJobState::Failed => self
                        .error
                        .clone()
                        .unwrap_or_else(|| "Background job failed".to_string()),
                    NodeJobState::Completed => "Background job completed".to_string(),
                },
                stdout: String::new(),
                truncated: false,
                diff_patches: Vec::new(),
                error: self.error.clone(),
            },
        }
    }
}

/// Manages 10-minute `task_id` idempotency caching and background Job promotion/reconnection
/// for `node.run_task`, plus 3-second cascade kill on node revocation/offboarding.
pub struct NodeBackgroundJobRegistry {
    idempotency_ttl: Duration,
    idempotency_cache: RwLock<HashMap<String, CachedTaskOutput>>,
    jobs: RwLock<HashMap<String, TrackedNodeJob>>,
}

impl Default for NodeBackgroundJobRegistry {
    fn default() -> Self {
        Self::new(Duration::from_secs(TASK_IDEMPOTENCY_TTL_SECS))
    }
}

impl NodeBackgroundJobRegistry {
    #[must_use]
    pub fn new(idempotency_ttl: Duration) -> Self {
        Self {
            idempotency_ttl,
            idempotency_cache: RwLock::new(HashMap::new()),
            jobs: RwLock::new(HashMap::new()),
        }
    }

    /// Returns a cached `NodeRunTaskOutput` if `task_id` completed within the 10-minute TTL.
    pub async fn lookup_idempotent(
        &self,
        task_id: &str,
        now: Instant,
    ) -> Option<NodeRunTaskOutput> {
        let mut cache = self.idempotency_cache.write().await;
        cache.retain(|_, entry| {
            now.saturating_duration_since(entry.stored_at) < self.idempotency_ttl
        });
        cache.get(task_id).map(|entry| entry.output.clone())
    }

    /// Stores a completed `NodeRunTaskOutput` under `task_id` for 10-minute idempotent replay.
    pub async fn record_idempotent(&self, task_id: &str, output: NodeRunTaskOutput, now: Instant) {
        let mut cache = self.idempotency_cache.write().await;
        cache.retain(|_, entry| {
            now.saturating_duration_since(entry.stored_at) < self.idempotency_ttl
        });
        if cache.len() >= MAX_IDEMPOTENCY_CACHE_ENTRIES
            && let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.stored_at)
                .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest_key);
        }
        cache.insert(
            task_id.to_string(),
            CachedTaskOutput {
                stored_at: now,
                output,
            },
        );
    }

    /// Registers a newly started `node.run_task` job so it can promote to background on >60s wait
    /// and survive transient WS reconnects.
    pub async fn register_running_job(
        &self,
        job_id: String,
        task_id: String,
        harness: String,
        working_dir: String,
        cancel_token: CancellationToken,
    ) -> EdgeResult<Arc<Notify>> {
        let mut jobs = self.jobs.write().await;
        let now = Instant::now();
        // Prune expired finished jobs before enforcing cap.
        jobs.retain(|_, j| {
            j.state == NodeJobState::Running
                || j.finished_instant
                    .is_none_or(|t| now.saturating_duration_since(t) < self.idempotency_ttl)
        });
        if jobs
            .get(&job_id)
            .is_some_and(|existing| existing.state == NodeJobState::Running)
        {
            return Err(EdgeError::TaskExecutor {
                code: "DUPLICATE_RUN_ID",
                message: format!("job '{job_id}' is already running"),
            });
        }
        if jobs.len() >= MAX_TRACKED_BACKGROUND_JOBS
            && let Some(evict_id) = jobs
                .iter()
                .filter(|(_, j)| j.state != NodeJobState::Running)
                .min_by_key(|(_, j)| j.finished_instant.unwrap_or(j.started_instant))
                .map(|(k, _)| k.clone())
        {
            jobs.remove(&evict_id);
        }
        let done_notify = Arc::new(Notify::new());
        jobs.insert(
            job_id.clone(),
            TrackedNodeJob {
                job_id,
                task_id,
                harness,
                working_dir,
                state: NodeJobState::Running,
                backgrounded: false,
                started_at: Utc::now().to_rfc3339(),
                started_instant: now,
                finished_at: None,
                finished_instant: None,
                cancel_token,
                done_notify: Arc::clone(&done_notify),
                output: None,
                error: None,
            },
        );
        Ok(done_notify)
    }

    /// Marks an in-flight job as promoted to background (>60s sync wait exceeded).
    pub async fn mark_backgrounded(&self, job_id: &str) -> Option<NodeJobSnapshot> {
        let mut jobs = self.jobs.write().await;
        let job = jobs.get_mut(job_id)?;
        job.backgrounded = true;
        Some(job.to_snapshot())
    }

    /// Completes a tracked job with its truncated output and populates the 10-minute idempotency cache.
    pub async fn complete_job(&self, job_id: &str, output: NodeRunTaskOutput) {
        let now = Instant::now();
        let task_id = output.task_id.clone();
        self.record_idempotent(&task_id, output.clone(), now).await;
        let mut jobs = self.jobs.write().await;
        if let Some(job) = jobs.get_mut(job_id) {
            if job.state == NodeJobState::Running {
                job.state = NodeJobState::Completed;
                job.finished_at = Some(Utc::now().to_rfc3339());
                job.finished_instant = Some(now);
                job.output = Some(output);
            }
            job.done_notify.notify_waiters();
        }
    }

    /// Marks a tracked job as failed and wakes any waiters.
    pub async fn fail_job(&self, job_id: &str, error: String) {
        let now = Instant::now();
        let mut jobs = self.jobs.write().await;
        if let Some(job) = jobs.get_mut(job_id) {
            if job.state == NodeJobState::Running {
                job.state = NodeJobState::Failed;
                job.finished_at = Some(Utc::now().to_rfc3339());
                job.finished_instant = Some(now);
                job.error = Some(error);
            }
            job.done_notify.notify_waiters();
        }
    }

    /// Returns the current snapshot for `job_id`, including completed stdout & diff_patches.
    pub async fn get_job_status(&self, job_id: &str) -> Option<NodeJobSnapshot> {
        let jobs = self.jobs.read().await;
        jobs.get(job_id).map(TrackedNodeJob::to_snapshot)
    }

    /// Returns the current snapshot if `task_id` is currently running as an active job.
    pub async fn active_job_for_task(&self, task_id: &str) -> Option<NodeJobSnapshot> {
        let jobs = self.jobs.read().await;
        jobs.values()
            .find(|j| j.task_id == task_id && j.state == NodeJobState::Running)
            .map(TrackedNodeJob::to_snapshot)
    }

    /// Cancels a single background job and returns its updated snapshot.
    pub async fn cancel_job(&self, job_id: &str, reason: Option<&str>) -> Option<NodeJobSnapshot> {
        let (cancel_token, done_notify) = {
            let mut jobs = self.jobs.write().await;
            let job = jobs.get_mut(job_id)?;
            if job.state == NodeJobState::Running {
                job.state = NodeJobState::Cancelled;
                job.finished_at = Some(Utc::now().to_rfc3339());
                job.finished_instant = Some(Instant::now());
                job.error = Some(
                    reason
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("cancelled by caller")
                        .to_string(),
                );
                let tok = job.cancel_token.clone();
                let notify = Arc::clone(&job.done_notify);
                (Some(tok), Some(notify))
            } else {
                return Some(job.to_snapshot());
            }
        };

        if let Some(tok) = cancel_token {
            tok.cancel();
        }
        if let Some(notify) = done_notify {
            let _ = tokio::time::timeout(
                Duration::from_secs(JOB_REVOKE_KILL_TIMEOUT_SECS),
                notify.notified(),
            )
            .await;
        }
        self.get_job_status(job_id).await
    }

    /// Revocation / offboarding cascade kill: cancels every running background job and waits
    /// up to `timeout` (3s) for all tasks to observe cancellation.
    pub async fn cancel_all_cascade(&self, timeout: Duration) -> usize {
        let targets: Vec<(CancellationToken, Arc<Notify>)> = {
            let mut jobs = self.jobs.write().await;
            let now_rfc = Utc::now().to_rfc3339();
            let now_inst = Instant::now();
            let mut out = Vec::new();
            for job in jobs.values_mut() {
                if job.state == NodeJobState::Running {
                    job.state = NodeJobState::Cancelled;
                    job.finished_at = Some(now_rfc.clone());
                    job.finished_instant = Some(now_inst);
                    job.error =
                        Some("cascade killed due to node revocation/offboarding".to_string());
                    out.push((job.cancel_token.clone(), Arc::clone(&job.done_notify)));
                }
            }
            out
        };
        let count = targets.len();
        for (tok, _) in &targets {
            tok.cancel();
        }
        if !targets.is_empty() {
            let _ = tokio::time::timeout(timeout, async {
                for (_, notify) in targets {
                    notify.notify_waiters();
                }
            })
            .await;
        }
        count
    }

    /// Count of currently running background jobs.
    pub async fn running_count(&self) -> usize {
        let jobs = self.jobs.read().await;
        jobs.values()
            .filter(|j| j.state == NodeJobState::Running)
            .count()
    }
}

/// Validates `working_dir` for `node.run_task` against `allowed_roots` (fail-closed)
/// and optional `FolderTrustStore` (`FolderTrustLevel::Standard`).
pub fn validate_node_run_task_dir(
    working_dir: Option<&str>,
    allowed_roots: &[PathBuf],
    folder_trust: Option<&FolderTrustStore>,
) -> EdgeResult<PathBuf> {
    let candidate = match working_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => dir.to_string(),
        None => allowed_roots
            .first()
            .map(|p| p.to_string_lossy().to_string())
            .ok_or_else(|| EdgeError::Sandbox {
                code: "ALLOWED_ROOTS_EMPTY",
                message: "blocked (fail-closed): no allowed_roots directories configured"
                    .to_string(),
            })?,
    };
    let canonical = validate_path_in_allowed_roots(&candidate, allowed_roots, true)?;
    if !canonical.is_dir() {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: format!("working_dir is not a directory: {}", canonical.display()),
        });
    }
    if let Some(store) = folder_trust {
        store.check_access(&canonical, FolderTrustLevel::Standard)?;
    }
    Ok(canonical)
}

/// UTF-8 char-boundary-safe truncation returning `(truncated_text, was_truncated)`.
pub fn truncate_node_task_output(raw: &str, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw.to_string(), false);
    }
    (truncate_utf8_bytes(raw, max_bytes).to_string(), true)
}

/// Truncates a list of `NodeRunTaskDiffPatch` entries so total diff bytes stay within `max_bytes`.
pub fn truncate_node_task_diffs(
    diffs: Vec<NodeRunTaskDiffPatch>,
    max_bytes: usize,
) -> (Vec<NodeRunTaskDiffPatch>, bool) {
    let mut out = Vec::new();
    let mut used = 0usize;
    let mut truncated = false;
    for mut patch in diffs {
        let remaining = max_bytes.saturating_sub(used);
        if remaining == 0 {
            truncated = true;
            break;
        }
        let (cut_diff, was_cut) = truncate_node_task_output(&patch.diff, remaining);
        used = used.saturating_add(cut_diff.len());
        if was_cut {
            truncated = true;
        }
        patch.diff = cut_diff;
        out.push(patch);
    }
    (out, truncated)
}

/// Sandboxed executor for local tasks (`local_file_read`, `local_ollama_chat`, `system_probe`).
pub struct LocalTaskExecutor {
    allowed_roots: RwLock<Vec<PathBuf>>,
    max_slots: AtomicUsize,
    active_slots: AtomicUsize,
    max_file_bytes: usize,
    default_timeout_ms: u64,
    ollama_base_url: String,
    ollama_probe_timeout_ms: u64,
    http_client: reqwest::Client,
    completed_count: AtomicU64,
    failed_count: AtomicU64,
    rejected_count: AtomicU64,
    task_seq: AtomicU64,
}

impl LocalTaskExecutor {
    pub fn new(
        allowed_roots: &[String],
        max_slots: usize,
        ollama_base_url: Option<&str>,
    ) -> EdgeResult<Arc<Self>> {
        let base_url = assert_loopback_url(ollama_base_url.unwrap_or(DEFAULT_OLLAMA_BASE_URL))?
            .origin()
            .ascii_serialization();
        let mut normalized = Vec::new();
        let mut seen = HashSet::new();
        for raw in allowed_roots {
            let clean = normalize_and_validate_allowed_root(raw)?;
            if seen.insert(clean.clone()) {
                normalized.push(clean);
            }
        }
        let http_client =
            build_loopback_http_client(Duration::from_millis(DEFAULT_TASK_TIMEOUT_MS))?;
        Ok(Arc::new(Self {
            allowed_roots: RwLock::new(normalized),
            max_slots: AtomicUsize::new(max_slots.max(1)),
            active_slots: AtomicUsize::new(0),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            default_timeout_ms: DEFAULT_TASK_TIMEOUT_MS,
            ollama_base_url: base_url,
            ollama_probe_timeout_ms: DEFAULT_OLLAMA_PROBE_TIMEOUT_MS,
            http_client,
            completed_count: AtomicU64::new(0),
            failed_count: AtomicU64::new(0),
            rejected_count: AtomicU64::new(0),
            task_seq: AtomicU64::new(0),
        }))
    }

    pub async fn get_allowed_roots(&self) -> Vec<PathBuf> {
        self.allowed_roots.read().await.clone()
    }

    pub async fn set_allowed_roots(&self, roots: &[String]) -> EdgeResult<Vec<String>> {
        let owned = roots.to_vec();
        let normalized = tokio::task::spawn_blocking(move || -> EdgeResult<Vec<PathBuf>> {
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            for raw in &owned {
                let clean = normalize_and_validate_allowed_root(raw)?;
                if seen.insert(clean.clone()) {
                    out.push(clean);
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| EdgeError::TaskExecutor {
            code: "INTERNAL_ERROR",
            message: format!("allowed_roots validation task failed: {e}"),
        })??;
        let strings = normalized
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        *self.allowed_roots.write().await = normalized;
        Ok(strings)
    }

    pub async fn add_allowed_root(&self, raw: &str) -> EdgeResult<Vec<String>> {
        let owned = raw.to_string();
        let clean =
            tokio::task::spawn_blocking(move || normalize_and_validate_allowed_root(&owned))
                .await
                .map_err(|e| EdgeError::TaskExecutor {
                    code: "INTERNAL_ERROR",
                    message: format!("allowed_root validation task failed: {e}"),
                })??;
        let mut guard = self.allowed_roots.write().await;
        if !guard.contains(&clean) {
            guard.push(clean);
        }
        Ok(guard
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect())
    }

    pub fn active_slots(&self) -> usize {
        self.active_slots.load(Ordering::Relaxed)
    }

    pub fn max_slots(&self) -> usize {
        self.max_slots.load(Ordering::Relaxed)
    }

    pub async fn snapshot(&self) -> TaskExecutorSnapshot {
        let roots: Vec<String> = self
            .allowed_roots
            .read()
            .await
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        TaskExecutorSnapshot {
            max_slots: self.max_slots(),
            active_slots: self.active_slots(),
            allowed_root_count: roots.len(),
            fail_closed: roots.is_empty(),
            allowed_roots: roots,
            ollama_base_url: self.ollama_base_url.clone(),
            max_file_bytes: self.max_file_bytes,
            default_timeout_ms: self.default_timeout_ms,
            completed_count: self.completed_count.load(Ordering::Relaxed),
            failed_count: self.failed_count.load(Ordering::Relaxed),
            rejected_count: self.rejected_count.load(Ordering::Relaxed),
        }
    }

    pub async fn execute(&self, request: LocalTaskRequest) -> EdgeResult<LocalTaskResult> {
        struct SlotGuard<'a>(&'a AtomicUsize);
        impl Drop for SlotGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }

        // Acquire concurrency slot atomically via CAS and release via RAII Drop guard so
        // cancelling/dropping the future mid-await NEVER leaks slots.
        let max = self.max_slots.load(Ordering::Relaxed);
        let mut cur = self.active_slots.load(Ordering::Acquire);
        loop {
            if cur >= max {
                self.rejected_count.fetch_add(1, Ordering::Relaxed);
                return Err(EdgeError::TaskExecutor {
                    code: "SLOTS_EXHAUSTED",
                    message: format!("local task concurrency limit reached ({cur}/{max})"),
                });
            }
            match self.active_slots.compare_exchange_weak(
                cur,
                cur + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(next) => cur = next,
            }
        }
        let _slot_guard = SlotGuard(&self.active_slots);

        let started_at = Utc::now().to_rfc3339();
        let started = Instant::now();
        let seq = self.task_seq.fetch_add(1, Ordering::Relaxed) + 1;

        let (task_id, kind, timeout_ms) = match &request {
            LocalTaskRequest::LocalFileRead {
                task_id,
                timeout_ms,
                ..
            } => (
                task_id
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("local-task-{seq}")),
                "local_file_read",
                timeout_ms.unwrap_or(self.default_timeout_ms),
            ),
            LocalTaskRequest::LocalOllamaChat {
                task_id,
                timeout_ms,
                ..
            } => (
                task_id
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("local-task-{seq}")),
                "local_ollama_chat",
                timeout_ms.unwrap_or(self.default_timeout_ms),
            ),
            LocalTaskRequest::SystemProbe {
                task_id,
                timeout_ms,
                ..
            } => (
                task_id
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("local-task-{seq}")),
                "system_probe",
                timeout_ms.unwrap_or(self.default_timeout_ms),
            ),
        };

        let timeout = Duration::from_millis(timeout_ms.max(20));
        let exec_res = tokio::time::timeout(timeout, async {
            match request {
                LocalTaskRequest::LocalFileRead { payload, .. } => {
                    let out = self.run_local_file_read(payload).await?;
                    Ok(serde_json::to_value(out)?)
                }
                LocalTaskRequest::LocalOllamaChat { payload, .. } => {
                    let out = self.run_local_ollama_chat(payload, timeout).await?;
                    Ok(serde_json::to_value(out)?)
                }
                LocalTaskRequest::SystemProbe { payload, .. } => {
                    let out = self.run_system_probe(payload).await?;
                    Ok(serde_json::to_value(out)?)
                }
            }
        })
        .await;

        drop(_slot_guard);

        match exec_res {
            Ok(Ok(output)) => {
                self.completed_count.fetch_add(1, Ordering::Relaxed);
                Ok(LocalTaskResult {
                    task_id,
                    kind: kind.to_string(),
                    ok: true,
                    started_at,
                    finished_at: Utc::now().to_rfc3339(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    output,
                })
            }
            Ok(Err(err)) => {
                self.failed_count.fetch_add(1, Ordering::Relaxed);
                Err(err)
            }
            Err(_) => {
                self.failed_count.fetch_add(1, Ordering::Relaxed);
                Err(EdgeError::TaskExecutor {
                    code: "TASK_TIMEOUT",
                    message: format!("task '{task_id}' timed out after {timeout_ms}ms"),
                })
            }
        }
    }

    async fn run_local_file_read(
        &self,
        input: LocalFileReadInput,
    ) -> EdgeResult<LocalFileReadOutput> {
        let roots = self.allowed_roots.read().await.clone();
        let req_path = input.path.clone();
        let canonical = tokio::task::spawn_blocking(move || {
            validate_path_in_allowed_roots(&req_path, &roots, false)
        })
        .await
        .map_err(|e| EdgeError::TaskExecutor {
            code: "INTERNAL_ERROR",
            message: format!("path validation task failed: {e}"),
        })??;

        // Open with O_NOFOLLOW on Unix and inspect `fstat` on the open descriptor to eliminate
        // symlink-swap TOCTOU between canonicalization and open.
        let mut open_opts = tokio::fs::OpenOptions::new();
        open_opts.read(true);
        #[cfg(unix)]
        open_opts.custom_flags(libc::O_NOFOLLOW);
        let mut file = open_opts.open(&canonical).await?;
        let meta = file.metadata().await?;
        if !meta.is_file() {
            return Err(EdgeError::TaskExecutor {
                code: "NOT_A_REGULAR_FILE",
                message: format!("target is not a regular file: {}", canonical.display()),
            });
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() > 1 {
                return Err(EdgeError::Sandbox {
                    code: "HARDLINK_ESCAPE",
                    message: format!(
                        "refusing to read multi-linked hardlink file (nlink={}): {}",
                        meta.nlink(),
                        canonical.display()
                    ),
                });
            }
        }

        let max_bytes = input
            .max_bytes
            .unwrap_or(self.max_file_bytes)
            .min(self.max_file_bytes)
            .max(1);
        if meta.len() as usize > max_bytes {
            return Err(EdgeError::TaskExecutor {
                code: "FILE_TOO_LARGE",
                message: format!("file exceeds maximum allowed size of {max_bytes} bytes"),
            });
        }

        // Bounded read guarding against TOCTOU file growth beyond `max_bytes`.
        let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
        let mut limited = (&mut file).take((max_bytes + 1) as u64);
        limited.read_to_end(&mut buf).await?;
        if buf.len() > max_bytes {
            return Err(EdgeError::TaskExecutor {
                code: "FILE_TOO_LARGE",
                message: format!("file grew past maximum allowed size of {max_bytes} bytes"),
            });
        }

        let sha256 = hex::encode(Sha256::digest(&buf));
        let encoding = if input.encoding.eq_ignore_ascii_case("base64") {
            "base64"
        } else {
            "utf8"
        };
        let content = if encoding == "base64" {
            BASE64.encode(&buf)
        } else {
            String::from_utf8_lossy(&buf).to_string()
        };

        Ok(LocalFileReadOutput {
            path: canonical.to_string_lossy().to_string(),
            size_bytes: buf.len(),
            encoding: encoding.to_string(),
            content,
            sha256,
        })
    }

    async fn run_local_ollama_chat(
        &self,
        input: LocalOllamaChatInput,
        timeout: Duration,
    ) -> EdgeResult<LocalOllamaChatOutput> {
        if input.model.trim().is_empty() || input.messages.is_empty() {
            return Err(EdgeError::TaskExecutor {
                code: "INVALID_TASK_INPUT",
                message: "local_ollama_chat requires non-empty model and messages".to_string(),
            });
        }
        let target_url = assert_loopback_ollama_chat_url(
            input
                .endpoint_url
                .as_deref()
                .unwrap_or(&self.ollama_base_url),
        )?;

        let mut body = serde_json::json!({
            "model": input.model.trim(),
            "messages": input.messages,
            "stream": false,
        });
        if let Some(opts) = input.options {
            body["options"] = opts;
        }
        if let Some(ka) = input.keep_alive {
            body["keep_alive"] = ka;
        }

        let resp = self
            .http_client
            .post(&target_url)
            .timeout(timeout)
            .json(&body)
            .send()
            .await
            .map_err(|e| EdgeError::TaskExecutor {
                code: if e.is_timeout() {
                    "TASK_TIMEOUT"
                } else {
                    "OLLAMA_ERROR"
                },
                message: format!("Ollama chat request failed: {e}"),
            })?;

        if resp.status().is_redirection() {
            return Err(EdgeError::SsrfBlocked(
                "HTTP redirect blocked on local_ollama_chat".to_string(),
            ));
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let raw = read_reqwest_body_bounded(resp, 4096)
                .await
                .unwrap_or_default();
            let detail = String::from_utf8_lossy(&raw);
            return Err(EdgeError::TaskExecutor {
                code: "OLLAMA_ERROR",
                message: format!(
                    "Ollama returned HTTP {status}: {}",
                    truncate_utf8_bytes(&detail, 200)
                ),
            });
        }

        let bytes = read_reqwest_body_bounded(resp, MAX_OLLAMA_CHAT_RESPONSE_BYTES)
            .await
            .map_err(|msg| {
                if msg.contains("ceiling") {
                    EdgeError::TaskExecutor {
                        code: "OLLAMA_ERROR",
                        message: "Ollama response exceeded 4 MiB ceiling".to_string(),
                    }
                } else {
                    EdgeError::TaskExecutor {
                        code: "OLLAMA_ERROR",
                        message: format!("failed reading Ollama response: {msg}"),
                    }
                }
            })?;

        let parsed: serde_json::Value = serde_json::from_slice(&bytes)?;
        let role = parsed
            .pointer("/message/role")
            .and_then(|v| v.as_str())
            .unwrap_or("assistant")
            .to_string();
        let content = parsed
            .pointer("/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        Ok(LocalOllamaChatOutput {
            model: parsed
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or(&input.model)
                .to_string(),
            endpoint_url: target_url,
            message: OllamaChatMessage { role, content },
            done: parsed.get("done").and_then(|v| v.as_bool()).unwrap_or(true),
            done_reason: parsed
                .get("done_reason")
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
            total_duration_ns: parsed.get("total_duration").and_then(|v| v.as_u64()),
            prompt_eval_count: parsed.get("prompt_eval_count").and_then(|v| v.as_u64()),
            eval_count: parsed.get("eval_count").and_then(|v| v.as_u64()),
        })
    }

    async fn run_system_probe(&self, input: SystemProbeInput) -> EdgeResult<SystemProbeOutput> {
        let (hardware, free_mem_bytes, uptime_sec) = tokio::task::spawn_blocking(|| {
            let mut sys = System::new();
            sys.refresh_memory();
            (
                collect_host_hardware_info(),
                sys.available_memory(),
                System::uptime(),
            )
        })
        .await
        .map_err(|e| EdgeError::TaskExecutor {
            code: "INTERNAL_ERROR",
            message: format!("system probe task failed: {e}"),
        })?;
        let allowed_root_count = self.allowed_roots.read().await.len();

        let ollama_base = assert_loopback_url(
            input
                .ollama_base_url
                .as_deref()
                .unwrap_or(&self.ollama_base_url),
        )?
        .origin()
        .ascii_serialization();
        let probe_timeout = Duration::from_millis(
            input
                .ollama_timeout_ms
                .unwrap_or(self.ollama_probe_timeout_ms)
                .clamp(100, 10_000),
        );

        let tags_url = format!("{ollama_base}{DEFAULT_OLLAMA_TAGS_PATH}");
        let (ollama_reachable, ollama_models) = match self
            .http_client
            .get(&tags_url)
            .timeout(probe_timeout)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(raw) = read_reqwest_body_bounded(resp, 1024 * 1024).await
                    && let Ok(json) = serde_json::from_slice::<serde_json::Value>(&raw)
                {
                    let models = json
                        .get("models")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|m| {
                                    let name = m
                                        .get("name")
                                        .or_else(|| m.get("model"))
                                        .and_then(|v| v.as_str())?
                                        .trim()
                                        .to_string();
                                    if name.is_empty() {
                                        return None;
                                    }
                                    Some(OllamaModelSummary {
                                        name,
                                        size: m.get("size").and_then(|v| v.as_u64()),
                                        digest: m
                                            .get("digest")
                                            .and_then(|v| v.as_str())
                                            .map(ToString::to_string),
                                        modified_at: m
                                            .get("modified_at")
                                            .and_then(|v| v.as_str())
                                            .map(ToString::to_string),
                                    })
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    (true, models)
                } else {
                    (false, Vec::new())
                }
            }
            _ => (false, Vec::new()),
        };

        Ok(SystemProbeOutput {
            hardware,
            free_mem_bytes,
            free_mem_mb: free_mem_bytes / (1024 * 1024),
            uptime_sec,
            allowed_root_count,
            max_slots: self.max_slots(),
            active_slots: self.active_slots(),
            ollama_base_url: ollama_base,
            ollama_reachable,
            ollama_models,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn local_file_read_enforces_allowed_roots_and_blocks_sensitive_and_symlinks() {
        let root_dir = tempdir().unwrap();
        let outside_dir = tempdir().unwrap();

        let ok_file = root_dir.path().join("notes.md");
        fs::write(&ok_file, "hello fdbase").unwrap();
        let env_file = root_dir.path().join(".env");
        fs::write(&env_file, "SECRET=1").unwrap();
        let outside_file = outside_dir.path().join("secret.txt");
        fs::write(&outside_file, "outside").unwrap();

        #[cfg(unix)]
        {
            let escape_link = root_dir.path().join("escape.txt");
            std::os::unix::fs::symlink(&outside_file, &escape_link).unwrap();
        }

        // Fail-closed when empty
        let empty_exec = LocalTaskExecutor::new(&[], 2, None).unwrap();
        let err = empty_exec
            .execute(LocalTaskRequest::LocalFileRead {
                task_id: None,
                payload: LocalFileReadInput {
                    path: ok_file.to_string_lossy().to_string(),
                    encoding: "utf8".to_string(),
                    max_bytes: None,
                },
                timeout_ms: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            EdgeError::Sandbox {
                code: "ALLOWED_ROOTS_EMPTY",
                ..
            }
        ));

        // Allowed root permits regular file
        let exec =
            LocalTaskExecutor::new(&[root_dir.path().to_string_lossy().to_string()], 2, None)
                .unwrap();
        let res = exec
            .execute(LocalTaskRequest::LocalFileRead {
                task_id: Some("t1".to_string()),
                payload: LocalFileReadInput {
                    path: ok_file.to_string_lossy().to_string(),
                    encoding: "utf8".to_string(),
                    max_bytes: None,
                },
                timeout_ms: None,
            })
            .await
            .unwrap();
        assert_eq!(res.output["content"], "hello fdbase");

        // Blocks .env
        let env_err = exec
            .execute(LocalTaskRequest::LocalFileRead {
                task_id: None,
                payload: LocalFileReadInput {
                    path: env_file.to_string_lossy().to_string(),
                    encoding: "utf8".to_string(),
                    max_bytes: None,
                },
                timeout_ms: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            env_err,
            EdgeError::Sandbox {
                code: "SENSITIVE_PATH",
                ..
            }
        ));

        // Blocks symlink escape
        #[cfg(unix)]
        {
            let link_err = exec
                .execute(LocalTaskRequest::LocalFileRead {
                    task_id: None,
                    payload: LocalFileReadInput {
                        path: root_dir
                            .path()
                            .join("escape.txt")
                            .to_string_lossy()
                            .to_string(),
                        encoding: "utf8".to_string(),
                        max_bytes: None,
                    },
                    timeout_ms: None,
                })
                .await
                .unwrap_err();
            assert!(matches!(
                link_err,
                EdgeError::Sandbox {
                    code: "SYMLINK_ESCAPE",
                    ..
                }
            ));
        }

        // SSRF check rejects remote hosts
        assert!(
            assert_loopback_ollama_chat_url("http://169.254.169.254/latest/meta-data").is_err()
        );
        assert_eq!(
            assert_loopback_ollama_chat_url("http://127.0.0.1:11434").unwrap(),
            "http://127.0.0.1:11434/api/chat"
        );
    }

    #[tokio::test]
    async fn node_background_job_registry_supports_10m_idempotency_and_3s_cascade_kill() {
        let registry = NodeBackgroundJobRegistry::new(Duration::from_secs(600));
        let t0 = Instant::now();
        let output = NodeRunTaskOutput {
            task_id: "task-idem-1".to_string(),
            harness: "zeroclaw".to_string(),
            working_dir: "/tmp/work".to_string(),
            status: "completed".to_string(),
            exit_code: 0,
            summary: "Done".to_string(),
            stdout: "ok".to_string(),
            truncated: false,
            diff_patches: vec![NodeRunTaskDiffPatch {
                path: "src/main.rs".to_string(),
                diff: "@@ -1 +1 @@\n-a\n+b\n".to_string(),
                language: Some("rust".to_string()),
                worktree_id: None,
            }],
            duration_ms: 15,
            backgrounded: false,
            job_id: None,
        };
        registry
            .record_idempotent("task-idem-1", output.clone(), t0)
            .await;

        // Within 10 minutes -> hits cache
        let hit = registry
            .lookup_idempotent("task-idem-1", t0 + Duration::from_secs(599))
            .await;
        assert!(hit.is_some());
        assert_eq!(hit.unwrap().diff_patches[0].path, "src/main.rs");

        // After 10 minutes -> evicted
        let miss = registry
            .lookup_idempotent("task-idem-1", t0 + Duration::from_secs(601))
            .await;
        assert!(miss.is_none());

        // Background promotion + 3s cascade kill on revocation
        let tok1 = CancellationToken::new();
        let tok2 = CancellationToken::new();
        registry
            .register_running_job(
                "job-1".to_string(),
                "task-bg-1".to_string(),
                "zeroclaw".to_string(),
                "/tmp/work".to_string(),
                tok1.clone(),
            )
            .await
            .unwrap();
        registry
            .register_running_job(
                "job-2".to_string(),
                "task-bg-2".to_string(),
                "claude".to_string(),
                "/tmp/work".to_string(),
                tok2.clone(),
            )
            .await
            .unwrap();
        let bg = registry.mark_backgrounded("job-1").await.unwrap();
        assert!(bg.backgrounded);
        assert_eq!(bg.status, "running");
        assert_eq!(registry.running_count().await, 2);

        let killed = registry
            .cancel_all_cascade(Duration::from_secs(JOB_REVOKE_KILL_TIMEOUT_SECS))
            .await;
        assert_eq!(killed, 2);
        assert!(tok1.is_cancelled());
        assert!(tok2.is_cancelled());
        assert_eq!(registry.running_count().await, 0);
        assert_eq!(
            registry.get_job_status("job-1").await.unwrap().status,
            "cancelled"
        );
    }
}
