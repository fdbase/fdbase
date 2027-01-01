//! Sandboxed `run_shell` tool with `process-wrap` tree supervision, OS confinement,
//! direct `0600` + `O_NOFOLLOW` temp-file output streaming, 5 GiB disk watchdog,
//! foreground-timeout promotion to background, and cooperative cancellation (ZC-28).

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::credentials::ensure_private_dir;
use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::sandbox::SandboxConfig;
use crate::harness::types::{ManagedProcess, append_bounded_text};

use super::sandbox::{
    DEFAULT_SHELL_TIMEOUT_MS, LocalToolExecution, LocalWorkspaceSandbox, MAX_SHELL_OUTPUT_BYTES,
    MAX_SHELL_TIMEOUT_MS,
};

/// Hard disk watchdog ceiling (5 GiB) for combined stdout + stderr streamed to temp files.
pub const MAX_SHELL_SPOOL_BYTES: u64 = 5 * 1024 * 1024 * 1024;

/// Opens a brand-new private (`0600`, `O_NOFOLLOW`, `O_EXCL`) spool file for shell output.
pub fn create_private_shell_spool_file(prefix: &str) -> EdgeResult<(PathBuf, std::fs::File)> {
    let dir = std::env::temp_dir().join("fdbase-shell-spool");
    ensure_private_dir(&dir)?;
    let filename = format!(
        "{}-{}-{}.log",
        prefix,
        std::process::id(),
        Uuid::new_v4().simple()
    );
    let path = dir.join(filename);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    Ok((path, file))
}

impl LocalWorkspaceSandbox {
    /// `run_shell`: Executes a shell command confined to `cwd` + `SandboxConfig`
    /// with `process-wrap` process tree supervision, `0600` + `O_NOFOLLOW` temp-file streaming,
    /// 5 GiB disk watchdog, optional foreground-timeout background promotion, and cancellation.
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
        let promote_on_timeout = input
            .get("background_on_timeout")
            .or_else(|| input.get("backgroundOnTimeout"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let max_spool_bytes = input
            .get("max_spool_bytes")
            .or_else(|| input.get("maxSpoolBytes"))
            .and_then(|v| v.as_u64())
            .unwrap_or(MAX_SHELL_SPOOL_BYTES)
            .min(MAX_SHELL_SPOOL_BYTES);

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

        let (stdout_path, stdout_file) = create_private_shell_spool_file("stdout")?;
        let (stderr_path, stderr_file) = create_private_shell_spool_file("stderr")?;
        let total_spool_bytes = Arc::new(AtomicU64::new(0));
        let watchdog_triggered = Arc::new(AtomicBool::new(false));
        let watchdog_cancel = CancellationToken::new();

        let stdout_task = spawn_spooled_reader(
            spawned.stdout,
            stdout_file,
            total_spool_bytes.clone(),
            max_spool_bytes,
            watchdog_triggered.clone(),
            watchdog_cancel.clone(),
        );
        let stderr_task = spawn_spooled_reader(
            spawned.stderr,
            stderr_file,
            total_spool_bytes.clone(),
            max_spool_bytes,
            watchdog_triggered.clone(),
            watchdog_cancel.clone(),
        );

        let proc_handle = spawned.process;
        let kill_grace = self.kill_grace;
        let mut timed_out = false;
        let mut cancelled = false;
        let mut promoted_to_background = false;

        let exit_res = tokio::select! {
            res = proc_handle.wait() => Some(res),
            _ = watchdog_cancel.cancelled() => {
                proc_handle.kill_tree(kill_grace).await;
                Some(proc_handle.wait().await)
            }
            _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                if promote_on_timeout {
                    promoted_to_background = true;
                    None
                } else {
                    timed_out = true;
                    proc_handle.kill_tree(kill_grace).await;
                    Some(proc_handle.wait().await)
                }
            }
            _ = cancel_token.cancelled() => {
                cancelled = true;
                proc_handle.kill_tree(kill_grace).await;
                Some(proc_handle.wait().await)
            }
        };

        if promoted_to_background {
            let bg_id = format!("bg-shell-{}", Uuid::new_v4().simple());
            let bg_pid = proc_handle.pid();
            let bg_proc = proc_handle;
            let bg_cancel = cancel_token.clone();
            let bg_watchdog = watchdog_cancel.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _ = bg_proc.wait() => {}
                    _ = bg_watchdog.cancelled() => {
                        bg_proc.kill_tree(kill_grace).await;
                    }
                    _ = bg_cancel.cancelled() => {
                        bg_proc.kill_tree(kill_grace).await;
                    }
                }
                let _ = stdout_task.await;
                let _ = stderr_task.await;
            });
            let stdout_preview = read_file_preview(&stdout_path, MAX_SHELL_OUTPUT_BYTES);
            let stderr_preview = read_file_preview(&stderr_path, MAX_SHELL_OUTPUT_BYTES);
            return Ok(LocalToolExecution {
                output: serde_json::json!({
                    "exitCode": serde_json::Value::Null,
                    "stdout": stdout_preview,
                    "stderr": stderr_preview,
                    "stdoutPath": stdout_path.to_string_lossy(),
                    "stderrPath": stderr_path.to_string_lossy(),
                    "truncated": false,
                    "timedOut": false,
                    "promotedToBackground": true,
                    "backgroundTaskId": bg_id,
                    "pid": bg_pid,
                    "diskWatchdogTriggered": watchdog_triggered.load(Ordering::SeqCst),
                    "cancelled": false,
                }),
                is_error: false,
                diff_patch: None,
            });
        }

        let (stdout_text, stdout_trunc) = stdout_task.await.unwrap_or_default();
        let (stderr_text, stderr_trunc) = stderr_task.await.unwrap_or_default();
        let hit_watchdog = watchdog_triggered.load(Ordering::SeqCst);
        let exit_code = exit_res.and_then(|r| r.ok()).and_then(|s| s.code());
        let is_error = timed_out || cancelled || hit_watchdog || exit_code != Some(0);

        // Clean up temp spool files once foreground output is captured unless truncated.
        let keep_spool = stdout_trunc || stderr_trunc;
        if !keep_spool {
            let _ = std::fs::remove_file(&stdout_path);
            let _ = std::fs::remove_file(&stderr_path);
        }

        Ok(LocalToolExecution {
            output: serde_json::json!({
                "exitCode": exit_code,
                "stdout": stdout_text,
                "stderr": stderr_text,
                "stdoutPath": if keep_spool { Some(stdout_path.to_string_lossy().to_string()) } else { None },
                "stderrPath": if keep_spool { Some(stderr_path.to_string_lossy().to_string()) } else { None },
                "truncated": stdout_trunc || stderr_trunc,
                "timedOut": timed_out,
                "promotedToBackground": false,
                "diskWatchdogTriggered": hit_watchdog,
                "cancelled": cancelled,
            }),
            is_error,
            diff_patch: None,
        })
    }
}

fn spawn_spooled_reader<R>(
    mut reader: R,
    mut file: std::fs::File,
    total_spool_bytes: Arc<AtomicU64>,
    max_spool_bytes: u64,
    watchdog_triggered: Arc<AtomicBool>,
    watchdog_cancel: CancellationToken,
) -> tokio::task::JoinHandle<(String, bool)>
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
                    let prev_total = total_spool_bytes.fetch_add(n as u64, Ordering::SeqCst);
                    if prev_total.saturating_add(n as u64) > max_spool_bytes {
                        watchdog_triggered.store(true, Ordering::SeqCst);
                        watchdog_cancel.cancel();
                        truncated = true;
                        break;
                    }
                    let _ = file.write_all(&chunk[..n]);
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
        let _ = file.flush();
        (out, truncated)
    })
}

fn read_file_preview(path: &Path, max_bytes: usize) -> String {
    let Ok(bytes) = std::fs::read(path) else {
        return String::new();
    };
    let slice = if bytes.len() > max_bytes {
        &bytes[..max_bytes]
    } else {
        &bytes
    };
    String::from_utf8_lossy(slice).into_owned()
}
