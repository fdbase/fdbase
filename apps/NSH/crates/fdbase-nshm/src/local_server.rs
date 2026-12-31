//! Native Rust supervisor for the bundled zero-config local `fdbase` server + portable PG17.
//!
//! Replaces legacy Electron `local-instance.ts` with zero Node/Electron dependency:
//! - Spawns `fdbase local --bind 127.0.0.1:0 --data-dir <dir> --pg-bin-dir <pg17/bin>
//!   --parent-pid <pid> --bootstrap-token-stdin` inside a `process-wrap` process group / Job Object.
//! - Generates a 256-bit CSPRNG bootstrap token in `Zeroizing<String>`, writes
//!   `{"bootstrap_token":"..."}\n` over `stdin`, and keeps `stdin` open as a parent-alive pipe watchdog.
//! - Parses `{"event":"fdbase_local_ready","url":"http://127.0.0.1:<port>"}` from stdout.
//! - Exchanges session tokens in-process via `POST /api/v1/local/bootstrap-session` so the
//!   one-time bootstrap token never leaves Rust memory.
//! - Shuts down gracefully (drops stdin + SIGTERM + 9s PG17 flush budget before SIGKILL).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use process_wrap::tokio::{ChildWrapper, CommandWrap};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::{Mutex, RwLock, broadcast};
use tracing::{info, warn};
use url::Url;
use zeroize::Zeroizing;

use edge_core::credentials::ensure_private_dir;
use edge_core::discovery::build_loopback_http_client;
use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing};

const DEFAULT_READY_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 9_000;
const MAX_STDERR_LINES: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalServerStateKind {
    Stopped,
    Starting,
    Running,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerStatus {
    pub phase: LocalServerStateKind,
    pub state: LocalServerStateKind,
    pub url: Option<String>,
    pub base_url: Option<String>,
    pub data_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub pg_bin_dir: Option<String>,
    pub bundled_available: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerStartOptions {
    pub ready_timeout_ms: Option<u64>,
    pub binary_path: Option<String>,
    pub pg_bin_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBootstrapSessionResult {
    pub token: String,
    pub user: serde_json::Value,
    pub org: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct LocalServerError {
    pub code: &'static str,
    pub message: String,
}

impl LocalServerError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for LocalServerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for LocalServerError {}

struct RunningChild {
    child: Box<dyn ChildWrapper>,
    /// Held open intentionally so `fdbase local` detects parent exit via stdin EOF.
    _stdin_watchdog: Option<ChildStdin>,
    bootstrap_token: Zeroizing<String>,
    url: String,
}

impl Drop for RunningChild {
    fn drop(&mut self) {
        let _ = self._stdin_watchdog.take();
        #[cfg(unix)]
        {
            let _ = self.child.signal(libc::SIGTERM);
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.start_kill();
        }
    }
}

struct SupervisorInner {
    state: LocalServerStateKind,
    url: Option<String>,
    error: Option<String>,
    running: Option<RunningChild>,
}

pub struct LocalServerSupervisor {
    data_dir: PathBuf,
    resources_dir: Option<PathBuf>,
    events_tx: broadcast::Sender<EdgeEvent>,
    event_replay: Arc<EdgeEventReplayRing>,
    lifecycle_lock: Mutex<()>,
    inner: RwLock<SupervisorInner>,
}

impl LocalServerSupervisor {
    pub fn new(
        data_dir: PathBuf,
        resources_dir: Option<PathBuf>,
        events_tx: broadcast::Sender<EdgeEvent>,
        event_replay: Arc<EdgeEventReplayRing>,
    ) -> Self {
        Self {
            data_dir,
            resources_dir,
            events_tx,
            event_replay,
            lifecycle_lock: Mutex::new(()),
            inner: RwLock::new(SupervisorInner {
                state: LocalServerStateKind::Stopped,
                url: None,
                error: None,
                running: None,
            }),
        }
    }

    pub fn resolve_binary(&self, override_path: Option<&str>) -> Option<PathBuf> {
        resolve_local_server_binary(override_path, self.resources_dir.as_deref())
    }

    pub fn resolve_pg_bin(&self, override_dir: Option<&str>) -> Option<PathBuf> {
        resolve_portable_pg_bin_dir(override_dir, self.resources_dir.as_deref())
    }

    pub async fn status(&self) -> LocalServerStatus {
        let bin = self.resolve_binary(None);
        let pg = self.resolve_pg_bin(None);
        let bundled_available = bin.is_some() && pg.is_some();
        let guard = self.inner.read().await;
        LocalServerStatus {
            phase: guard.state,
            state: guard.state,
            url: guard.url.clone(),
            base_url: guard.url.clone(),
            data_dir: self.data_dir.to_string_lossy().to_string(),
            binary_path: bin.map(|p| p.to_string_lossy().to_string()),
            pg_bin_dir: pg.map(|p| p.to_string_lossy().to_string()),
            bundled_available,
            error: guard.error.clone(),
        }
    }

    fn emit_state(&self, status: &LocalServerStatus) {
        if let Ok(val) = serde_json::to_value(status) {
            self.event_replay
                .emit(&self.events_tx, "local_server_state", val);
        }
    }

    /// Starts the local `fdbase` + portable PG17 instance if not already running & healthy.
    pub async fn start(
        &self,
        opts: LocalServerStartOptions,
    ) -> Result<LocalServerStatus, LocalServerError> {
        let _guard = self.lifecycle_lock.lock().await;

        // Fast path: already running and child process still alive.
        {
            let mut inner = self.inner.write().await;
            if inner.state == LocalServerStateKind::Running
                && let Some(ref mut running) = inner.running
                && matches!(running.child.try_wait(), Ok(None))
            {
                drop(inner);
                return Ok(self.status().await);
            }
        }

        let bin_path = self
            .resolve_binary(opts.binary_path.as_deref())
            .ok_or_else(|| {
                LocalServerError::new("LOCAL_BIN_MISSING", "bundled fdbase binary not found")
            })?;
        if !is_valid_helper_binary(&bin_path) {
            return Err(LocalServerError::new(
                "LOCAL_BIN_INVALID",
                format!(
                    "refusing to spawn invalid or self-referential binary '{}'",
                    bin_path.display()
                ),
            ));
        }
        let pg_bin_dir = self
            .resolve_pg_bin(opts.pg_bin_dir.as_deref())
            .ok_or_else(|| {
                LocalServerError::new(
                    "LOCAL_PG_BIN_MISSING",
                    "bundled portable PostgreSQL 17 bin directory not found",
                )
            })?;

        self.stop_locked().await;

        ensure_private_dir(&self.data_dir).map_err(|e| {
            LocalServerError::new(
                "LOCAL_DATA_DIR_FAILED",
                format!("failed to create local data dir: {e}"),
            )
        })?;

        {
            let mut inner = self.inner.write().await;
            inner.state = LocalServerStateKind::Starting;
            inner.url = None;
            inner.error = None;
        }
        self.emit_state(&self.status().await);

        let mut token_bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut token_bytes);
        let bootstrap_token = Zeroizing::new(hex::encode(token_bytes));

        let mut wrap = CommandWrap::with_new(&bin_path, |cmd| {
            cmd.arg("local")
                .arg("--bind")
                .arg("127.0.0.1:0")
                .arg("--data-dir")
                .arg(&self.data_dir)
                .arg("--pg-bin-dir")
                .arg(&pg_bin_dir)
                .arg("--parent-pid")
                .arg(std::process::id().to_string())
                .arg("--bootstrap-token-stdin")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
        });

        #[cfg(unix)]
        {
            wrap.wrap(process_wrap::tokio::ProcessGroup::leader());
        }
        #[cfg(windows)]
        {
            wrap.wrap(process_wrap::tokio::CreationFlags(
                windows_sys::Win32::System::Threading::CREATE_NO_WINDOW,
            ));
            wrap.wrap(process_wrap::tokio::JobObject);
        }

        let mut child = wrap.spawn().map_err(|e| {
            LocalServerError::new(
                "LOCAL_SPAWN_FAILED",
                format!("failed to spawn local fdbase: {e}"),
            )
        })?;

        let mut stdin = child.stdin().take();
        let stdout = child.stdout().take().ok_or_else(|| {
            LocalServerError::new("LOCAL_SPAWN_FAILED", "local fdbase stdout pipe unavailable")
        })?;
        let stderr = child.stderr().take();

        if let Some(ref mut s) = stdin {
            let line = Zeroizing::new(format!(
                "{{\"bootstrap_token\":\"{}\"}}\n",
                bootstrap_token.as_str()
            ));
            if let Err(err) = s.write_all(line.as_bytes()).await {
                warn!(%err, "failed writing bootstrap token to local fdbase stdin");
            } else {
                let _ = s.flush().await;
            }
        }

        let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(
            MAX_STDERR_LINES,
        )));
        if let Some(err_pipe) = stderr {
            let tail_ref = stderr_tail.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_pipe).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let mut q = tail_ref.lock().await;
                    if q.len() >= MAX_STDERR_LINES {
                        q.pop_front();
                    }
                    q.push_back(trimmed.to_string());
                }
            });
        }

        let timeout_ms = opts
            .ready_timeout_ms
            .unwrap_or(DEFAULT_READY_TIMEOUT_MS)
            .max(500);
        let ready_res = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Some(origin) = parse_ready_line(&line) {
                    // Keep draining stdout in the background so the child never sees EPIPE.
                    tokio::spawn(
                        async move { while let Ok(Some(_)) = reader.next_line().await {} },
                    );
                    return Ok::<String, LocalServerError>(origin);
                }
            }
            let tail = stderr_tail
                .lock()
                .await
                .iter()
                .rev()
                .take(4)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join(" | ");
            Err(LocalServerError::new(
                "LOCAL_EXITED_EARLY",
                if tail.is_empty() {
                    "local fdbase exited before ready announcement".to_string()
                } else {
                    format!("local fdbase exited early: {tail}")
                },
            ))
        })
        .await;

        let ready_url = match ready_res {
            Ok(Ok(url)) => url,
            Ok(Err(err)) => {
                drop(stdin);
                terminate_child_bounded(
                    &mut child,
                    Duration::from_millis(DEFAULT_SHUTDOWN_TIMEOUT_MS),
                )
                .await;
                let mut inner = self.inner.write().await;
                inner.state = LocalServerStateKind::Error;
                inner.url = None;
                inner.error = Some(err.message.clone());
                drop(inner);
                self.emit_state(&self.status().await);
                return Err(err);
            }
            Err(_) => {
                drop(stdin);
                terminate_child_bounded(
                    &mut child,
                    Duration::from_millis(DEFAULT_SHUTDOWN_TIMEOUT_MS),
                )
                .await;
                let msg = format!("LOCAL_START_TIMEOUT:{timeout_ms}ms");
                let mut inner = self.inner.write().await;
                inner.state = LocalServerStateKind::Error;
                inner.url = None;
                inner.error = Some(msg.clone());
                drop(inner);
                self.emit_state(&self.status().await);
                return Err(LocalServerError::new("LOCAL_START_TIMEOUT", msg));
            }
        };

        info!(url = %ready_url, "local fdbase + portable PG17 ready");
        {
            let mut inner = self.inner.write().await;
            inner.state = LocalServerStateKind::Running;
            inner.url = Some(ready_url.clone());
            inner.error = None;
            inner.running = Some(RunningChild {
                child,
                _stdin_watchdog: stdin,
                bootstrap_token,
                url: ready_url,
            });
        }
        let snap = self.status().await;
        self.emit_state(&snap);
        Ok(snap)
    }

    /// Exchanges the in-memory CSPRNG bootstrap token for an authenticated FDBase session JWT.
    pub async fn exchange_session(&self) -> Result<LocalBootstrapSessionResult, LocalServerError> {
        let (url, token) = {
            let inner = self.inner.read().await;
            let Some(ref running) = inner.running else {
                return Err(LocalServerError::new(
                    "LOCAL_INSTANCE_NOT_READY",
                    "local fdbase instance is not running",
                ));
            };
            (running.url.clone(), running.bootstrap_token.clone())
        };

        let client = build_loopback_http_client(Duration::from_secs(10)).map_err(|e| {
            LocalServerError::new("LOCAL_BOOTSTRAP_FAILED", format!("http client error: {e}"))
        })?;
        let endpoint = format!("{url}/api/v1/local/bootstrap-session");
        let resp = client
            .post(&endpoint)
            .header("X-FDBase-Bootstrap-Token", token.as_str())
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| {
                LocalServerError::new(
                    "LOCAL_BOOTSTRAP_FAILED",
                    format!("bootstrap request failed: {e}"),
                )
            })?;
        if !resp.status().is_success() {
            return Err(LocalServerError::new(
                "LOCAL_BOOTSTRAP_HTTP_ERROR",
                format!("LOCAL_BOOTSTRAP_HTTP_{}", resp.status().as_u16()),
            ));
        }
        let data: serde_json::Value = resp.json().await.map_err(|e| {
            LocalServerError::new(
                "LOCAL_BOOTSTRAP_INVALID_RESPONSE",
                format!("invalid bootstrap JSON: {e}"),
            )
        })?;
        let jwt = data
            .get("token")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                LocalServerError::new(
                    "LOCAL_BOOTSTRAP_INVALID_RESPONSE",
                    "missing session token in bootstrap response",
                )
            })?
            .to_string();
        Ok(LocalBootstrapSessionResult {
            token: jwt,
            user: data.get("user").cloned().unwrap_or(serde_json::Value::Null),
            org: data.get("org").cloned().unwrap_or(serde_json::Value::Null),
        })
    }

    /// Checks `GET /api/v1/health` against the running local instance over loopback.
    pub async fn health_check(&self) -> bool {
        let url = {
            let mut inner = self.inner.write().await;
            let Some(ref mut running) = inner.running else {
                return false;
            };
            if !matches!(running.child.try_wait(), Ok(None)) {
                inner.running = None;
                inner.url = None;
                inner.state = LocalServerStateKind::Error;
                inner.error = Some("LOCAL_EXITED_UNEXPECTEDLY".to_string());
                return false;
            }
            running.url.clone()
        };
        let Ok(client) = build_loopback_http_client(Duration::from_secs(3)) else {
            return false;
        };
        if client
            .get(format!("{url}/healthz"))
            .header("Accept", "application/json")
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            return true;
        }
        client
            .get(format!("{url}/api/v1/health"))
            .header("Accept", "application/json")
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    /// Gracefully stops local `fdbase` + portable PG17 with a 9s flush timeout.
    pub async fn stop(&self) {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_locked().await;
    }

    async fn stop_locked(&self) {
        let running = {
            let mut inner = self.inner.write().await;
            inner.url = None;
            inner.error = None;
            inner.state = LocalServerStateKind::Stopped;
            inner.running.take()
        };
        if let Some(mut r) = running {
            drop(r._stdin_watchdog.take());
            terminate_child_bounded(
                &mut r.child,
                Duration::from_millis(DEFAULT_SHUTDOWN_TIMEOUT_MS),
            )
            .await;
            self.emit_state(&self.status().await);
        }
    }
}

async fn terminate_child_bounded(child: &mut Box<dyn ChildWrapper>, timeout: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    {
        let _ = child.signal(libc::SIGTERM);
    }
    #[cfg(not(unix))]
    {
        let _ = Box::into_pin(child.kill()).await;
    }
    let wait_fut = child.wait();
    if tokio::time::timeout(timeout, wait_fut).await.is_err() {
        let _ = Box::into_pin(child.kill()).await;
    }
}

/// Parses `{"event":"fdbase_local_ready","url":"http://127.0.0.1:<port>"}` or `{"event":"fdbase_local_ready","port":N}`.
pub fn parse_ready_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    if val.get("event").and_then(|v| v.as_str()) != Some("fdbase_local_ready") {
        return None;
    }
    if let Some(raw_url) = val.get("url").and_then(|v| v.as_str())
        && let Ok(parsed) = Url::parse(raw_url)
        && matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str() == Some("127.0.0.1")
        && parsed.port().is_some()
    {
        return Some(parsed.origin().ascii_serialization());
    }
    if let Some(port) = val.get("port").and_then(|v| v.as_u64())
        && (1..=65535).contains(&port)
    {
        return Some(format!("http://127.0.0.1:{port}"));
    }
    None
}

fn is_existing_file(p: &Path) -> bool {
    std::fs::metadata(p).is_ok_and(|m| m.is_file())
}

/// Returns `true` iff `candidate` is an existing regular file AND is NOT the currently
/// running GUI executable (preventing recursive self-spawn on case-insensitive macOS APFS
/// where `Contents/MacOS/fdbase` resolves to the same inode as `Contents/MacOS/FDBase`).
pub fn is_valid_helper_binary(candidate: &Path) -> bool {
    let Ok(cand_meta) = std::fs::metadata(candidate) else {
        return false;
    };
    if !cand_meta.is_file() {
        return false;
    }
    let Ok(self_exe) = std::env::current_exe() else {
        return true;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(self_meta) = std::fs::metadata(&self_exe)
            && cand_meta.dev() == self_meta.dev()
            && cand_meta.ino() == self_meta.ino()
        {
            return false;
        }
    }
    if let (Ok(cand_canon), Ok(self_canon)) = (
        std::fs::canonicalize(candidate),
        std::fs::canonicalize(&self_exe),
    ) {
        if cand_canon == self_canon {
            return false;
        }
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if cand_canon
            .to_string_lossy()
            .eq_ignore_ascii_case(&self_canon.to_string_lossy())
        {
            return false;
        }
    }
    true
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Resolves the `fdbase` helper binary from explicit override, env, `.app` bundle, or dev build.
/// Strictly checks [`is_valid_helper_binary`] on every candidate so it can never return `current_exe()`.
pub fn resolve_local_server_binary(
    override_path: Option<&str>,
    resources_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(direct) = override_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        && is_valid_helper_binary(&direct)
    {
        return Some(direct);
    }
    if let Ok(env_bin) = std::env::var("FDBASE_LOCAL_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if !env_bin.trim().is_empty() && is_valid_helper_binary(&p) {
            return Some(p);
        }
    }

    let bin = exe_name("fdbase");
    let mut candidates = Vec::new();
    if let Some(res) = resources_dir {
        if let Some(parent) = res.parent() {
            candidates.push(parent.join("Helpers").join(&bin));
        }
        candidates.push(res.join("bin").join(&bin));
        candidates.push(res.join(&bin));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(macos_dir) = exe.parent()
        && let Some(contents) = macos_dir.parent()
    {
        candidates.push(contents.join("Helpers").join(&bin));
        candidates.push(contents.join("Resources").join("bin").join(&bin));
        candidates.push(
            contents
                .join("Resources")
                .join("nsh")
                .join("assets")
                .join(&bin),
        );
    }
    // Monorepo dev fallbacks relative to CARGO_MANIFEST_DIR or CWD.
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for ancestor in manifest_root.ancestors().take(6) {
        candidates.push(ancestor.join("server/target/release").join(&bin));
        candidates.push(ancestor.join("server/target/debug").join(&bin));
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(5) {
            candidates.push(ancestor.join("server/target/release").join(&bin));
            candidates.push(ancestor.join("server/target/debug").join(&bin));
        }
    }
    candidates.into_iter().find(|c| is_valid_helper_binary(c))
}

/// Resolves the trimmed portable PostgreSQL 17 `bin/` directory.
pub fn resolve_portable_pg_bin_dir(
    override_dir: Option<&str>,
    resources_dir: Option<&Path>,
) -> Option<PathBuf> {
    let pg_exe = exe_name("postgres");
    if let Some(direct) = override_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        && is_existing_file(&direct.join(&pg_exe))
    {
        return Some(direct);
    }
    if let Ok(env_dir) = std::env::var("FDBASE_PG_BIN_DIR") {
        let p = PathBuf::from(env_dir.trim());
        if !env_dir.trim().is_empty() && is_existing_file(&p.join(&pg_exe)) {
            return Some(p);
        }
    }

    let mut candidates = Vec::new();
    if let Some(res) = resources_dir {
        candidates.push(res.join("pg17").join("bin"));
        candidates.push(res.join("nsh").join("assets").join("pg17").join("bin"));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(macos_dir) = exe.parent()
        && let Some(contents) = macos_dir.parent()
    {
        candidates.push(contents.join("Resources").join("pg17").join("bin"));
        candidates.push(
            contents
                .join("Resources")
                .join("nsh")
                .join("assets")
                .join("pg17")
                .join("bin"),
        );
    }
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for ancestor in manifest_root.ancestors().take(5) {
        candidates.push(ancestor.join("build/pg17/bin"));
        candidates.push(ancestor.join("apps/NSH/build/pg17/bin"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(5) {
            candidates.push(ancestor.join("build/pg17/bin"));
            candidates.push(ancestor.join("apps/NSH/build/pg17/bin"));
        }
    }
    candidates
        .into_iter()
        .find(|c| is_existing_file(&c.join(&pg_exe)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ready_lines_strictly() {
        assert_eq!(
            parse_ready_line(r#"{"event":"fdbase_local_ready","url":"http://127.0.0.1:43210"}"#),
            Some("http://127.0.0.1:43210".to_string())
        );
        assert_eq!(
            parse_ready_line(r#"{"event":"fdbase_local_ready","port":51234}"#),
            Some("http://127.0.0.1:51234".to_string())
        );
        // Reject non-loopback origins and unrelated events.
        assert_eq!(
            parse_ready_line(r#"{"event":"fdbase_local_ready","url":"https://evil.example:443"}"#),
            None
        );
        assert_eq!(parse_ready_line("normal log line"), None);
    }

    #[test]
    fn rejects_current_exe_and_case_folded_sibling_against_self_spawn() {
        let self_exe = std::env::current_exe().expect("current_exe");
        assert!(!is_valid_helper_binary(&self_exe));

        // Passing current_exe as explicit override MUST NOT resolve to current_exe.
        let self_str = self_exe.to_string_lossy().to_string();
        if let Some(resolved) = resolve_local_server_binary(Some(&self_str), None) {
            assert!(is_valid_helper_binary(&resolved));
            assert_ne!(
                std::fs::canonicalize(&resolved).ok(),
                std::fs::canonicalize(&self_exe).ok()
            );
        }

        // Case-folded sibling (macOS APFS case-insensitive collision regression test).
        if let (Some(parent), Some(fname)) = (self_exe.parent(), self_exe.file_name()) {
            let flipped = parent.join(fname.to_string_lossy().to_ascii_uppercase());
            assert!(!is_valid_helper_binary(&flipped));
        }
    }
}
