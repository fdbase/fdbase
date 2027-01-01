//! Sandboxed `run_shell` tool with `process-wrap` tree supervision, OS confinement,
//! disk-spooled background execution (`0600` + `O_NOFOLLOW`, 5 GiB watchdog),
//! and bounded 8 KiB read-only tail reader (`ZC-28`).

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::credentials::ensure_private_dir;
use crate::discovery::default_edge_data_dir;
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::sandbox::SandboxConfig;
use crate::harness::types::{ManagedProcess, append_bounded_text};

use super::sandbox::{
    DEFAULT_SHELL_TIMEOUT_MS, LocalToolExecution, LocalWorkspaceSandbox, MAX_SHELL_OUTPUT_BYTES,
    MAX_SHELL_TIMEOUT_MS,
};

/// Default and hard ceiling for read-only background shell tail reads (8 KiB, `ZC-28`).
pub const BACKGROUND_SHELL_TAIL_BYTES: usize = 8 * 1024;
/// Maximum output bytes written to a single background shell log file before watchdog kill (5 GiB).
pub const MAX_BACKGROUND_SHELL_LOG_BYTES: u64 = 5 * 1024 * 1024 * 1024;
/// Maximum retained background shell records in the in-memory registry.
const MAX_BACKGROUND_SHELL_RECORDS: usize = 64;

/// Summary metadata for a disk-spooled background shell execution.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundShellInfo {
    pub task_id: String,
    pub command: String,
    pub cwd: PathBuf,
    pub log_path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub total_bytes: u64,
    pub watchdog_killed: bool,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

/// Bounded 8 KiB read-only tail snapshot of a disk-spooled background shell output log.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundShellTail {
    pub task_id: String,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub total_bytes: u64,
    pub tail_bytes: usize,
    pub truncated: bool,
    pub watchdog_killed: bool,
    pub content: String,
}

struct BackgroundShellEntry {
    task_id: String,
    command: String,
    cwd: PathBuf,
    log_path: PathBuf,
    pid: Option<u32>,
    running: AtomicBool,
    watchdog_killed: AtomicBool,
    total_bytes: AtomicU64,
    exit_code: Mutex<Option<i32>>,
    started_at: String,
    finished_at: Mutex<Option<String>>,
    cancel: CancellationToken,
    process: Arc<ManagedProcess>,
    kill_grace: Duration,
}

impl BackgroundShellEntry {
    fn snapshot(&self) -> BackgroundShellInfo {
        let exit_code = self.exit_code.lock().ok().and_then(|g| *g);
        let finished_at = self.finished_at.lock().ok().and_then(|g| g.clone());
        BackgroundShellInfo {
            task_id: self.task_id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            log_path: self.log_path.clone(),
            pid: self.pid,
            running: self.running.load(Ordering::SeqCst),
            exit_code,
            total_bytes: self.total_bytes.load(Ordering::SeqCst),
            watchdog_killed: self.watchdog_killed.load(Ordering::SeqCst),
            started_at: self.started_at.clone(),
            finished_at,
        }
    }
}

static BG_SHELL_REGISTRY: OnceLock<Mutex<HashMap<String, Arc<BackgroundShellEntry>>>> =
    OnceLock::new();

fn bg_registry() -> &'static Mutex<HashMap<String, Arc<BackgroundShellEntry>>> {
    BG_SHELL_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_bg_entry(entry: Arc<BackgroundShellEntry>) {
    let Ok(mut guard) = bg_registry().lock() else {
        return;
    };
    if guard.len() >= MAX_BACKGROUND_SHELL_RECORDS {
        let finished_key = guard
            .iter()
            .find(|(_, v)| !v.running.load(Ordering::SeqCst))
            .map(|(k, _)| k.clone());
        if let Some(k) = finished_key {
            guard.remove(&k);
        }
    }
    guard.insert(entry.task_id.clone(), entry);
}

/// Lists all tracked background shell tasks (newest/running first).
pub fn list_background_shells() -> Vec<BackgroundShellInfo> {
    let Ok(guard) = bg_registry().lock() else {
        return Vec::new();
    };
    let mut items: Vec<BackgroundShellInfo> = guard.values().map(|e| e.snapshot()).collect();
    items.sort_by(|a, b| {
        b.running
            .cmp(&a.running)
            .then_with(|| b.started_at.cmp(&a.started_at))
    });
    items
}

/// Reads at most `max_bytes` (clamped to `1..=BACKGROUND_SHELL_TAIL_BYTES`, default 8 KiB)
/// from the tail of a disk-spooled background shell log file with O(8 KiB) memory usage.
pub fn read_background_shell_tail(
    task_id: &str,
    max_bytes: Option<usize>,
) -> EdgeResult<BackgroundShellTail> {
    let entry = {
        let guard = bg_registry().lock().map_err(|_| EdgeError::Harness {
            code: "LOCK_POISONED",
            message: "background shell registry lock poisoned".to_string(),
        })?;
        guard
            .get(task_id)
            .cloned()
            .ok_or_else(|| EdgeError::Harness {
                code: "TASK_NOT_FOUND",
                message: format!("background shell task '{task_id}' not found"),
            })?
    };

    let cap = max_bytes
        .unwrap_or(BACKGROUND_SHELL_TAIL_BYTES)
        .clamp(1, BACKGROUND_SHELL_TAIL_BYTES);
    let (content, file_len, truncated) = read_file_tail_utf8(&entry.log_path, cap)?;
    let total_bytes = entry.total_bytes.load(Ordering::SeqCst).max(file_len);
    let exit_code = entry.exit_code.lock().ok().and_then(|g| *g);

    Ok(BackgroundShellTail {
        task_id: entry.task_id.clone(),
        running: entry.running.load(Ordering::SeqCst),
        exit_code,
        total_bytes,
        tail_bytes: content.len(),
        truncated,
        watchdog_killed: entry.watchdog_killed.load(Ordering::SeqCst),
        content,
    })
}

/// Terminates a running background shell task's entire process group cleanly.
pub async fn cancel_background_shell(task_id: &str) -> EdgeResult<bool> {
    let entry = {
        let guard = bg_registry().lock().map_err(|_| EdgeError::Harness {
            code: "LOCK_POISONED",
            message: "background shell registry lock poisoned".to_string(),
        })?;
        guard.get(task_id).cloned()
    };
    let Some(entry) = entry else {
        return Ok(false);
    };
    if !entry.running.load(Ordering::SeqCst) {
        return Ok(false);
    }
    entry.cancel.cancel();
    entry.process.kill_tree(entry.kill_grace).await;
    Ok(true)
}

/// Reads the final `max_bytes` of a regular non-symlink file into a valid UTF-8 string without
/// loading the entire file into memory.
pub fn read_file_tail_utf8(path: &Path, max_bytes: usize) -> EdgeResult<(String, u64, bool)> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(EdgeError::Sandbox {
            code: "INVALID_PATH",
            message: format!("refusing to tail non-regular file '{}'", path.display()),
        });
    }
    let file_len = meta.len();
    let cap = max_bytes.clamp(1, BACKGROUND_SHELL_TAIL_BYTES) as u64;
    let start = file_len.saturating_sub(cap);
    let truncated = start > 0;
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let mut buf = Vec::with_capacity((file_len - start) as usize);
    file.take(cap).read_to_end(&mut buf)?;

    // Drop any incomplete leading UTF-8 continuation bytes when seeking mid-codepoint.
    let mut offset = 0usize;
    if truncated {
        while offset < buf.len() && (buf[offset] & 0b1100_0000) == 0b1000_0000 {
            offset += 1;
        }
    }
    let text = String::from_utf8_lossy(&buf[offset..]).into_owned();
    Ok((text, file_len, truncated))
}

fn open_private_log_file(dir: &Path, task_id: &str) -> EdgeResult<(PathBuf, std::fs::File)> {
    ensure_private_dir(dir)?;
    let path = dir.join(format!("{task_id}.log"));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        let file = opts.open(&path)?;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        Ok((path, file))
    }
    #[cfg(not(unix))]
    {
        let file = opts.open(&path)?;
        Ok((path, file))
    }
}

fn spawn_disk_spool_reader<R>(
    mut reader: R,
    log_file: Arc<Mutex<std::fs::File>>,
    total_bytes: Arc<AtomicU64>,
    watchdog_killed: Arc<AtomicBool>,
    max_log_bytes: u64,
    watchdog_cancel: CancellationToken,
) -> tokio::task::JoinHandle<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let prev = total_bytes.fetch_add(n as u64, Ordering::SeqCst);
                    if prev.saturating_add(n as u64) > max_log_bytes {
                        watchdog_killed.store(true, Ordering::SeqCst);
                        watchdog_cancel.cancel();
                        break;
                    }
                    let slice = &chunk[..n];
                    if let Ok(mut file) = log_file.lock() {
                        let _ = file.write_all(slice);
                    }
                }
            }
        }
    })
}

impl LocalWorkspaceSandbox {
    /// `run_shell`: Executes a shell command confined to `cwd` + `SandboxConfig`
    /// with `process-wrap` process tree supervision, cancellation, timeout, and optional
    /// disk-spooled background execution (`background: true` or `background_on_timeout: true`).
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

        let background = input
            .get("background")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let background_on_timeout = input
            .get("background_on_timeout")
            .or_else(|| input.get("backgroundOnTimeout"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let timeout_ms = input
            .get("timeout_ms")
            .or_else(|| input.get("timeoutMs"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_SHELL_TIMEOUT_MS)
            .clamp(500, MAX_SHELL_TIMEOUT_MS);

        if background || background_on_timeout {
            return self
                .run_shell_spooled(
                    command,
                    background,
                    timeout_ms,
                    MAX_BACKGROUND_SHELL_LOG_BYTES,
                    cancel_token,
                )
                .await;
        }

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
        let stdout_task = spawn_bounded_reader(spawned.stdout);
        let stderr_task = spawn_bounded_reader(spawned.stderr);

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

    /// Executes a command streaming stdout/stderr directly to a `0600` + `O_NOFOLLOW` log file
    /// (zero unbounded memory accumulation) with 5 GiB watchdog and 8 KiB tail read (`ZC-28`).
    pub async fn run_shell_spooled(
        &self,
        command: &str,
        immediate_background: bool,
        foreground_timeout_ms: u64,
        max_log_bytes: u64,
        cancel_token: CancellationToken,
    ) -> EdgeResult<LocalToolExecution> {
        let log_dir = self
            .bg_shell_dir
            .clone()
            .unwrap_or_else(|| default_edge_data_dir().join("bg-shells"));
        let task_id = format!("bg-{}", Uuid::new_v4().simple());
        let (log_path, log_file) = open_private_log_file(&log_dir, &task_id)?;
        let shared_file = Arc::new(Mutex::new(log_file));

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

        let bg_cancel = CancellationToken::new();
        let total_bytes = Arc::new(AtomicU64::new(0));
        let watchdog_killed = Arc::new(AtomicBool::new(false));
        let stdout_task = spawn_disk_spool_reader(
            spawned.stdout,
            shared_file.clone(),
            total_bytes.clone(),
            watchdog_killed.clone(),
            max_log_bytes,
            bg_cancel.clone(),
        );
        let stderr_task = spawn_disk_spool_reader(
            spawned.stderr,
            shared_file.clone(),
            total_bytes.clone(),
            watchdog_killed.clone(),
            max_log_bytes,
            bg_cancel.clone(),
        );

        let proc_handle = spawned.process;
        let entry = Arc::new(BackgroundShellEntry {
            task_id: task_id.clone(),
            command: command.to_string(),
            cwd: self.cwd.clone(),
            log_path: log_path.clone(),
            pid: proc_handle.pid(),
            running: AtomicBool::new(true),
            watchdog_killed: AtomicBool::new(false),
            total_bytes: AtomicU64::new(0),
            exit_code: Mutex::new(None),
            started_at: Utc::now().to_rfc3339(),
            finished_at: Mutex::new(None),
            cancel: bg_cancel.clone(),
            process: proc_handle.clone(),
            kill_grace: self.kill_grace,
        });
        register_bg_entry(entry.clone());

        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Option<i32>>();
        let entry_bg = entry.clone();
        let total_bg = total_bytes.clone();
        let wd_bg = watchdog_killed.clone();
        let proc_bg = proc_handle.clone();
        let grace = self.kill_grace;
        tokio::spawn(async move {
            let exit_res = tokio::select! {
                res = proc_bg.wait() => res,
                _ = bg_cancel.cancelled() => {
                    proc_bg.kill_tree(grace).await;
                    proc_bg.wait().await
                }
            };
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            let bytes_written = total_bg.load(Ordering::SeqCst);
            let wd = wd_bg.load(Ordering::SeqCst);
            let code = exit_res.ok().and_then(|s| s.code());
            entry_bg.total_bytes.store(bytes_written, Ordering::SeqCst);
            entry_bg.watchdog_killed.store(wd, Ordering::SeqCst);
            if let Ok(mut g) = entry_bg.exit_code.lock() {
                *g = code;
            }
            if let Ok(mut g) = entry_bg.finished_at.lock() {
                *g = Some(Utc::now().to_rfc3339());
            }
            entry_bg.running.store(false, Ordering::SeqCst);
            let _ = done_tx.send(code);
        });

        if immediate_background {
            let (tail, file_len, truncated) =
                read_file_tail_utf8(&log_path, BACKGROUND_SHELL_TAIL_BYTES).unwrap_or_default();
            let written = total_bytes.load(Ordering::SeqCst).max(file_len);
            return Ok(LocalToolExecution {
                output: serde_json::json!({
                    "taskId": task_id,
                    "background": true,
                    "running": entry.running.load(Ordering::SeqCst),
                    "logPath": log_path,
                    "totalBytes": written,
                    "tail": tail,
                    "truncated": truncated,
                }),
                is_error: false,
                diff_patch: None,
            });
        }

        // Foreground with graceful promotion to background upon timeout.
        tokio::select! {
            res = done_rx => {
                let exit_code = res.ok().flatten();
                let (tail, file_len, truncated) =
                    read_file_tail_utf8(&log_path, BACKGROUND_SHELL_TAIL_BYTES).unwrap_or_default();
                let written = total_bytes.load(Ordering::SeqCst).max(file_len);
                let wd = watchdog_killed.load(Ordering::SeqCst);
                let is_error = wd || exit_code != Some(0);
                Ok(LocalToolExecution {
                    output: serde_json::json!({
                        "taskId": task_id,
                        "background": false,
                        "running": false,
                        "exitCode": exit_code,
                        "stdout": tail,
                        "stderr": "",
                        "totalBytes": written,
                        "truncated": truncated,
                        "watchdogKilled": wd,
                        "logPath": log_path,
                    }),
                    is_error,
                    diff_patch: None,
                })
            }
            _ = tokio::time::sleep(Duration::from_millis(foreground_timeout_ms)) => {
                let (tail, file_len, truncated) =
                    read_file_tail_utf8(&log_path, BACKGROUND_SHELL_TAIL_BYTES).unwrap_or_default();
                let written = total_bytes.load(Ordering::SeqCst).max(file_len);
                Ok(LocalToolExecution {
                    output: serde_json::json!({
                        "taskId": task_id,
                        "background": true,
                        "promotedToBackground": true,
                        "running": entry.running.load(Ordering::SeqCst),
                        "logPath": log_path,
                        "totalBytes": written,
                        "tail": tail,
                        "truncated": truncated,
                    }),
                    is_error: false,
                    diff_patch: None,
                })
            }
            _ = cancel_token.cancelled() => {
                entry.cancel.cancel();
                proc_handle.kill_tree(self.kill_grace).await;
                Ok(LocalToolExecution {
                    output: serde_json::json!({
                        "taskId": task_id,
                        "background": false,
                        "running": false,
                        "cancelled": true,
                    }),
                    is_error: true,
                    diff_patch: None,
                })
            }
        }
    }
}

fn spawn_bounded_reader<R>(mut reader: R) -> tokio::task::JoinHandle<(String, bool)>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut out = String::new();
        let mut truncated = false;
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk).await {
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
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn read_file_tail_utf8_caps_at_8kib_and_handles_multibyte_boundary() {
        let dir = tempdir().expect("tempdir");
        let log_path = dir.path().join("big.log");
        let line = "中文日志输出-0123456789abcdef\n";
        let payload = line.repeat(600);
        assert!(payload.len() > BACKGROUND_SHELL_TAIL_BYTES * 2);
        std::fs::write(&log_path, &payload).expect("write");

        let (tail, file_len, truncated) =
            read_file_tail_utf8(&log_path, BACKGROUND_SHELL_TAIL_BYTES).expect("tail");
        assert_eq!(file_len, payload.len() as u64);
        assert!(truncated);
        assert!(tail.len() <= BACKGROUND_SHELL_TAIL_BYTES);
        assert!(tail.ends_with(line));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn background_shell_spools_to_0600_file_and_supports_8kib_tail() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().expect("tempdir");
        let ws = dir.path().join("ws");
        let logs = dir.path().join("bg-shells");
        std::fs::create_dir_all(&ws).expect("ws");
        let sandbox = LocalWorkspaceSandbox::open(
            &ws.to_string_lossy(),
            &[dir.path().to_path_buf()],
            None,
            None,
            &HashMap::new(),
            Duration::from_millis(150),
        )
        .expect("sandbox")
        .with_bg_shell_dir(Some(logs));

        let res = sandbox
            .run_shell(
                &serde_json::json!({
                    "command": "i=0; while [ $i -lt 400 ]; do echo \"line-$i-0123456789abcdef0123456789\"; i=$((i+1)); done",
                    "background": true,
                }),
                CancellationToken::new(),
            )
            .await
            .expect("bg shell");
        assert!(!res.is_error);
        let task_id = res.output["taskId"].as_str().expect("taskId").to_string();
        let log_path = PathBuf::from(res.output["logPath"].as_str().expect("logPath"));

        let mode = std::fs::metadata(&log_path)
            .expect("meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "background shell log must be 0600");

        for _ in 0..40 {
            let tail = read_background_shell_tail(&task_id, None).expect("tail");
            if !tail.running {
                assert_eq!(tail.exit_code, Some(0));
                assert!(tail.tail_bytes <= BACKGROUND_SHELL_TAIL_BYTES);
                assert!(tail.truncated);
                assert!(tail.content.contains("line-399-"));
                return;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        panic!("background shell did not finish in time");
    }
}
