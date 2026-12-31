//! Sandboxed `run_shell` tool with `process-wrap` tree supervision, OS confinement,
//! bounded stdout/stderr capture, timeout, and cooperative cancellation.

use std::path::PathBuf;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::sandbox::SandboxConfig;
use crate::harness::types::{ManagedProcess, append_bounded_text};

use super::sandbox::{
    DEFAULT_SHELL_TIMEOUT_MS, LocalToolExecution, LocalWorkspaceSandbox, MAX_SHELL_OUTPUT_BYTES,
    MAX_SHELL_TIMEOUT_MS,
};

impl LocalWorkspaceSandbox {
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
