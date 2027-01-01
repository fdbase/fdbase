//! Worktree-bound L3 PTY terminal runtime with process-group cleanup (ADR-0001).
//!
//! Pure-Rust Unix PTY implementation built directly on `libc` (`openpty`, `setsid`, `TIOCSCTTY`,
//! `TIOCSWINSZ`, `killpg`) with zero additional external dependencies. Enforces
//! [`FolderTrustStore`] (`FolderTrustLevel::Standard`) and environment sanitization before
//! spawning any interactive shell or CLI process.

use std::collections::HashMap;
use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::sync::Mutex;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(unix)]
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
#[cfg(unix)]
use uuid::Uuid;

use crate::error::{EdgeError, EdgeResult};
use crate::folder_trust::{FolderTrustLevel, FolderTrustStore};

/// Hard cap on concurrent PTY sessions managed by a single [`PtyManager`].
pub const MAX_CONCURRENT_PTY_SESSIONS: usize = 16;

/// Maximum bytes read and emitted per PTY output event chunk (16 KiB).
pub const MAX_OUTPUT_CHUNK_BYTES: usize = 16 * 1024;

/// Maximum bytes accepted per [`PtyManager::write_input`] call (64 KiB).
pub const MAX_INPUT_WRITE_BYTES: usize = 64 * 1024;

/// Minimum allowed terminal columns.
pub const MIN_PTY_COLS: u16 = 20;
/// Maximum allowed terminal columns.
pub const MAX_PTY_COLS: u16 = 500;
/// Minimum allowed terminal rows.
pub const MIN_PTY_ROWS: u16 = 5;
/// Maximum allowed terminal rows.
pub const MAX_PTY_ROWS: u16 = 200;

/// Bounded broadcast channel capacity per PTY session.
pub const PTY_EVENT_CHANNEL_CAPACITY: usize = 256;

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

/// Configuration for spawning a new worktree-bound PTY session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PtySpawnConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub cwd: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
}

/// Metadata snapshot of a managed PTY session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PtySessionInfo {
    pub session_id: String,
    pub cwd: PathBuf,
    pub command: String,
    pub cols: u16,
    pub rows: u16,
    pub pid: u32,
    pub pgid: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
    pub created_at: String,
    pub alive: bool,
}

/// Event emitted on a PTY session's broadcast stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PtyEvent {
    Output { data_b64: String, seq: u64 },
    Exited { exit_code: Option<i32> },
}

/// Clamps terminal dimensions to safe bounds (`cols: 20..=500`, `rows: 5..=200`).
pub fn clamp_pty_dimensions(cols: u16, rows: u16) -> (u16, u16) {
    (
        cols.clamp(MIN_PTY_COLS, MAX_PTY_COLS),
        rows.clamp(MIN_PTY_ROWS, MAX_PTY_ROWS),
    )
}

#[cfg(unix)]
mod imp {
    use super::*;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    use base64::Engine;

    struct PtySessionHandle {
        session_id: String,
        cwd: PathBuf,
        command: String,
        cols: Mutex<u16>,
        rows: Mutex<u16>,
        pid: u32,
        pgid: libc::pid_t,
        worktree_id: Option<String>,
        created_at: String,
        alive: Arc<AtomicBool>,
        master_write: Mutex<Option<OwnedFd>>,
        child: Arc<Mutex<Option<Child>>>,
        events_tx: broadcast::Sender<PtyEvent>,
    }

    impl PtySessionHandle {
        fn snapshot(&self) -> PtySessionInfo {
            let cols = self
                .cols
                .lock()
                .map(|g| *g)
                .unwrap_or_else(|p| *p.into_inner());
            let rows = self
                .rows
                .lock()
                .map(|g| *g)
                .unwrap_or_else(|p| *p.into_inner());
            PtySessionInfo {
                session_id: self.session_id.clone(),
                cwd: self.cwd.clone(),
                command: self.command.clone(),
                cols,
                rows,
                pid: self.pid,
                pgid: self.pgid,
                worktree_id: self.worktree_id.clone(),
                created_at: self.created_at.clone(),
                alive: self.alive.load(Ordering::SeqCst),
            }
        }

        fn terminate_and_reap(&self) {
            // Escalate SIGHUP -> SIGTERM -> SIGKILL across the entire process group (-pgid)
            // so backgrounded children spawned inside the PTY never become orphans.
            if self.pgid > 0 {
                // SAFETY: `self.pgid` is a positive process group ID created by `setsid()` in the child.
                unsafe {
                    libc::killpg(self.pgid, libc::SIGHUP);
                }
            }
            if !self.wait_reaped(Duration::from_millis(80)) && self.pgid > 0 {
                // SAFETY: sending SIGTERM to our owned child process group.
                unsafe {
                    libc::killpg(self.pgid, libc::SIGTERM);
                }
            }
            if !self.wait_reaped(Duration::from_millis(150)) && self.pgid > 0 {
                // SAFETY: sending SIGKILL to force-terminate remaining processes in our child group.
                unsafe {
                    libc::killpg(self.pgid, libc::SIGKILL);
                }
            }

            // Final blocking reap so zero zombie process remains.
            if let Ok(mut guard) = self.child.lock()
                && let Some(mut child) = guard.take()
            {
                let _ = child.wait();
            }
            self.alive.store(false, Ordering::SeqCst);

            // Close the master fd after the child group has terminated.
            if let Ok(mut fd_guard) = self.master_write.lock() {
                let _ = fd_guard.take();
            }
        }

        fn wait_reaped(&self, timeout: Duration) -> bool {
            let deadline = Instant::now() + timeout;
            loop {
                {
                    let Ok(mut guard) = self.child.lock() else {
                        return true;
                    };
                    let Some(child) = guard.as_mut() else {
                        return true;
                    };
                    if let Ok(Some(_)) = child.try_wait() {
                        let _ = guard.take();
                        self.alive.store(false, Ordering::SeqCst);
                        return true;
                    }
                }
                if Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    impl Drop for PtySessionHandle {
        fn drop(&mut self) {
            self.terminate_and_reap();
        }
    }

    /// Concurrent manager for worktree-bound L3 PTY sessions.
    pub struct PtyManager {
        sessions: Mutex<HashMap<String, Arc<PtySessionHandle>>>,
    }

    impl Default for PtyManager {
        fn default() -> Self {
            Self::new()
        }
    }

    impl PtyManager {
        /// Creates a new empty [`PtyManager`].
        pub fn new() -> Self {
            Self {
                sessions: Mutex::new(HashMap::new()),
            }
        }

        /// Spawns a new PTY session bound to `config.cwd` after verifying
        /// [`FolderTrustLevel::Standard`] via `trust_store`.
        pub fn spawn(
            &self,
            config: PtySpawnConfig,
            trust_store: &FolderTrustStore,
        ) -> EdgeResult<PtySessionInfo> {
            // Mandatory folder trust check before any process creation.
            trust_store.check_access(&config.cwd, FolderTrustLevel::Standard)?;
            let canonical_cwd =
                std::fs::canonicalize(&config.cwd).map_err(|e| EdgeError::Harness {
                    code: "PTY_INVALID_CWD",
                    message: format!("failed to canonicalize cwd {}: {e}", config.cwd.display()),
                })?;
            if !canonical_cwd.is_dir() {
                return Err(EdgeError::Harness {
                    code: "PTY_INVALID_CWD",
                    message: format!("cwd is not a directory: {}", canonical_cwd.display()),
                });
            }

            let session_id = match config.session_id {
                Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
                _ => format!("pty-{}", Uuid::new_v4().simple()),
            };

            {
                let guard = self.lock_sessions()?;
                if guard.len() >= MAX_CONCURRENT_PTY_SESSIONS {
                    return Err(EdgeError::Harness {
                        code: "PTY_LIMIT_REACHED",
                        message: format!(
                            "maximum concurrent PTY sessions ({MAX_CONCURRENT_PTY_SESSIONS}) reached"
                        ),
                    });
                }
                if guard.contains_key(&session_id) {
                    return Err(EdgeError::Harness {
                        code: "PTY_DUPLICATE_SESSION",
                        message: format!("PTY session already exists: {session_id}"),
                    });
                }
            }

            let (cols, rows) = clamp_pty_dimensions(config.cols, config.rows);
            let command = config
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    std::env::var("SHELL")
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| "/bin/sh".to_string());

            let mut sanitized_env = crate::discovery::build_sanitized_env(&[]);
            crate::discovery::apply_sanitized_extra_env(&mut sanitized_env, &config.env, &[]);
            sanitized_env.insert("TERM".to_string(), "xterm-256color".to_string());
            sanitized_env.insert("COLORTERM".to_string(), "truecolor".to_string());

            let (master_fd, slave_fd) = open_pty_pair(cols, rows)?;

            let slave_in = slave_fd.try_clone()?;
            let slave_out = slave_fd.try_clone()?;
            let slave_err = slave_fd.try_clone()?;

            let mut cmd = Command::new(&command);
            cmd.args(&config.args)
                .current_dir(&canonical_cwd)
                .env_clear()
                .envs(&sanitized_env)
                .stdin(Stdio::from(slave_in))
                .stdout(Stdio::from(slave_out))
                .stderr(Stdio::from(slave_err));

            // SAFETY: The `pre_exec` closure runs after `fork()` and before `exec()` in the child
            // process and invokes only async-signal-safe syscalls (`setsid` and `ioctl(TIOCSCTTY)`).
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }

            let child = cmd.spawn().map_err(|e| EdgeError::Harness {
                code: "PTY_SPAWN_FAILED",
                message: format!("failed to spawn PTY command '{command}': {e}"),
            })?;

            // Close the parent's reference to the slave end immediately so EOF/EIO propagates
            // cleanly to the master reader when the child exits.
            drop(slave_fd);

            let pid = child.id();
            let pgid = i32::try_from(pid).unwrap_or(-1) as libc::pid_t;

            let master_read_fd = master_fd.try_clone()?;
            let (events_tx, _) = broadcast::channel(PTY_EVENT_CHANNEL_CAPACITY);
            let alive = Arc::new(AtomicBool::new(true));
            let child_arc = Arc::new(Mutex::new(Some(child)));

            let handle = Arc::new(PtySessionHandle {
                session_id: session_id.clone(),
                cwd: canonical_cwd,
                command,
                cols: Mutex::new(cols),
                rows: Mutex::new(rows),
                pid,
                pgid,
                worktree_id: config.worktree_id,
                created_at: Utc::now().to_rfc3339(),
                alive: Arc::clone(&alive),
                master_write: Mutex::new(Some(master_fd)),
                child: Arc::clone(&child_arc),
                events_tx: events_tx.clone(),
            });

            {
                let mut guard = self.lock_sessions()?;
                if guard.len() >= MAX_CONCURRENT_PTY_SESSIONS {
                    drop(guard);
                    handle.terminate_and_reap();
                    return Err(EdgeError::Harness {
                        code: "PTY_LIMIT_REACHED",
                        message: format!(
                            "maximum concurrent PTY sessions ({MAX_CONCURRENT_PTY_SESSIONS}) reached"
                        ),
                    });
                }
                guard.insert(session_id.clone(), Arc::clone(&handle));
            }

            spawn_reader_thread(master_read_fd, child_arc, alive, events_tx);

            Ok(handle.snapshot())
        }

        /// Writes raw bytes (up to 64 KiB) to a running PTY session's master fd.
        pub fn write_input(&self, session_id: &str, data: &[u8]) -> EdgeResult<()> {
            if data.len() > MAX_INPUT_WRITE_BYTES {
                return Err(EdgeError::Harness {
                    code: "PTY_INPUT_TOO_LARGE",
                    message: format!(
                        "PTY write exceeds maximum size of {MAX_INPUT_WRITE_BYTES} bytes"
                    ),
                });
            }
            if data.is_empty() {
                return Ok(());
            }

            let handle = self.get_session(session_id)?;
            let write_fd = {
                let fd_guard = handle.master_write.lock().map_err(|_| EdgeError::Harness {
                    code: "PTY_LOCK_POISONED",
                    message: "PTY master fd lock poisoned".to_string(),
                })?;
                let Some(ref fd) = *fd_guard else {
                    return Err(EdgeError::Harness {
                        code: "PTY_CLOSED",
                        message: format!("PTY session is closed: {session_id}"),
                    });
                };
                fd.try_clone()?
            };

            let mut file = std::fs::File::from(write_fd);
            file.write_all(data).map_err(|e| EdgeError::Harness {
                code: "PTY_WRITE_FAILED",
                message: format!("failed to write to PTY session {session_id}: {e}"),
            })?;
            Ok(())
        }

        /// Resizes the PTY window via `TIOCSWINSZ` (clamping `cols` to `20..=500`, `rows` to `5..=200`).
        pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> EdgeResult<()> {
            let (cols, rows) = clamp_pty_dimensions(cols, rows);
            let handle = self.get_session(session_id)?;
            let fd_guard = handle.master_write.lock().map_err(|_| EdgeError::Harness {
                code: "PTY_LOCK_POISONED",
                message: "PTY master fd lock poisoned".to_string(),
            })?;
            let Some(ref fd) = *fd_guard else {
                return Err(EdgeError::Harness {
                    code: "PTY_CLOSED",
                    message: format!("PTY session is closed: {session_id}"),
                });
            };

            let winsize = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            // SAFETY: `fd` is an open PTY master file descriptor and `winsize` is a valid stack pointer.
            let rc = unsafe { libc::ioctl(fd.as_raw_fd(), libc::TIOCSWINSZ as _, &winsize) };
            if rc == -1 {
                return Err(EdgeError::Harness {
                    code: "PTY_RESIZE_FAILED",
                    message: format!(
                        "TIOCSWINSZ failed for PTY session {session_id}: {}",
                        std::io::Error::last_os_error()
                    ),
                });
            }

            if let Ok(mut c) = handle.cols.lock() {
                *c = cols;
            }
            if let Ok(mut r) = handle.rows.lock() {
                *r = rows;
            }
            Ok(())
        }

        /// Subscribes to live [`PtyEvent`] broadcasts for `session_id`.
        pub fn subscribe(&self, session_id: &str) -> EdgeResult<broadcast::Receiver<PtyEvent>> {
            let handle = self.get_session(session_id)?;
            Ok(handle.events_tx.subscribe())
        }

        /// Lists all tracked PTY sessions sorted deterministically by `session_id`.
        pub fn list_sessions(&self) -> Vec<PtySessionInfo> {
            let guard = match self.sessions.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let mut list: Vec<PtySessionInfo> = guard.values().map(|h| h.snapshot()).collect();
            list.sort_by(|a, b| a.session_id.cmp(&b.session_id));
            list
        }

        /// Terminates `session_id`'s process group (`SIGHUP` -> `SIGTERM` -> `SIGKILL`), reaps the
        /// child, closes the master fd, and removes the session. Returns `Ok(true)` if removed.
        pub fn close(&self, session_id: &str) -> EdgeResult<bool> {
            let handle = {
                let mut guard = self.lock_sessions()?;
                guard.remove(session_id)
            };
            let Some(handle) = handle else {
                return Ok(false);
            };
            handle.terminate_and_reap();
            Ok(true)
        }

        fn lock_sessions(
            &self,
        ) -> EdgeResult<std::sync::MutexGuard<'_, HashMap<String, Arc<PtySessionHandle>>>> {
            self.sessions.lock().map_err(|_| EdgeError::Harness {
                code: "PTY_LOCK_POISONED",
                message: "PTY manager lock poisoned".to_string(),
            })
        }

        fn get_session(&self, session_id: &str) -> EdgeResult<Arc<PtySessionHandle>> {
            let guard = self.lock_sessions()?;
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| EdgeError::Harness {
                    code: "PTY_NOT_FOUND",
                    message: format!("PTY session not found: {session_id}"),
                })
        }
    }

    impl Drop for PtyManager {
        fn drop(&mut self) {
            let handles: Vec<Arc<PtySessionHandle>> = match self.sessions.lock() {
                Ok(mut guard) => guard.drain().map(|(_, h)| h).collect(),
                Err(poisoned) => poisoned.into_inner().drain().map(|(_, h)| h).collect(),
            };
            for handle in handles {
                handle.terminate_and_reap();
            }
        }
    }

    fn open_pty_pair(cols: u16, rows: u16) -> EdgeResult<(OwnedFd, OwnedFd)> {
        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        let mut winsize = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };

        // SAFETY: `master_raw`, `slave_raw`, and `winsize` are valid stack pointers; `name` and `termp` are null.
        let rc = unsafe {
            libc::openpty(
                &mut master_raw,
                &mut slave_raw,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut winsize,
            )
        };
        if rc == -1 {
            return Err(EdgeError::Harness {
                code: "PTY_OPEN_FAILED",
                message: format!("openpty failed: {}", std::io::Error::last_os_error()),
            });
        }

        // SAFETY: `openpty` returned 0, guaranteeing both `master_raw` and `slave_raw` are valid owned fds.
        let master = unsafe { OwnedFd::from_raw_fd(master_raw) };
        // SAFETY: `slave_raw` is a valid owned fd from `openpty`.
        let slave = unsafe { OwnedFd::from_raw_fd(slave_raw) };

        set_cloexec(master.as_raw_fd())?;
        set_cloexec(slave.as_raw_fd())?;

        Ok((master, slave))
    }

    fn set_cloexec(fd: libc::c_int) -> EdgeResult<()> {
        // SAFETY: `fd` is a valid open file descriptor; `F_GETFD` / `F_SETFD` take no pointers.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags == -1 {
            return Err(EdgeError::Harness {
                code: "PTY_OPEN_FAILED",
                message: format!("fcntl(F_GETFD) failed: {}", std::io::Error::last_os_error()),
            });
        }
        // SAFETY: setting `FD_CLOEXEC` on our own valid fd.
        if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1 {
            return Err(EdgeError::Harness {
                code: "PTY_OPEN_FAILED",
                message: format!("fcntl(F_SETFD) failed: {}", std::io::Error::last_os_error()),
            });
        }
        Ok(())
    }

    fn spawn_reader_thread(
        master_read_fd: OwnedFd,
        child: Arc<Mutex<Option<Child>>>,
        alive: Arc<AtomicBool>,
        events_tx: broadcast::Sender<PtyEvent>,
    ) {
        let _ = std::thread::Builder::new()
            .name("fdbase-pty-reader".to_string())
            .spawn(move || {
                let mut reader = std::fs::File::from(master_read_fd);
                let mut buf = vec![0u8; MAX_OUTPUT_CHUNK_BYTES];
                let mut seq: u64 = 0;

                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            seq = seq.saturating_add(1);
                            let data_b64 =
                                base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                            let _ = events_tx.send(PtyEvent::Output { data_b64, seq });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        // Linux returns EIO from master PTY when all slave fds have been closed.
                        Err(e) if e.raw_os_error() == Some(libc::EIO) => break,
                        Err(_) => break,
                    }
                }

                let exit_code = if let Ok(mut guard) = child.lock()
                    && let Some(mut c) = guard.take()
                {
                    c.wait().ok().and_then(|status| status.code())
                } else {
                    None
                };
                alive.store(false, Ordering::SeqCst);
                let _ = events_tx.send(PtyEvent::Exited { exit_code });
            });
    }
}

#[cfg(not(unix))]
mod imp {
    use super::*;

    /// Stub PTY manager on non-Unix targets (returns `PTY_UNSUPPORTED`).
    #[derive(Default)]
    pub struct PtyManager;

    impl PtyManager {
        pub fn new() -> Self {
            Self
        }

        pub fn spawn(
            &self,
            _config: PtySpawnConfig,
            _trust_store: &FolderTrustStore,
        ) -> EdgeResult<PtySessionInfo> {
            Err(EdgeError::Harness {
                code: "PTY_UNSUPPORTED",
                message: "Unix PTY sessions are not supported on this platform".to_string(),
            })
        }

        pub fn write_input(&self, _session_id: &str, _data: &[u8]) -> EdgeResult<()> {
            Err(EdgeError::Harness {
                code: "PTY_UNSUPPORTED",
                message: "Unix PTY sessions are not supported on this platform".to_string(),
            })
        }

        pub fn resize(&self, _session_id: &str, _cols: u16, _rows: u16) -> EdgeResult<()> {
            Err(EdgeError::Harness {
                code: "PTY_UNSUPPORTED",
                message: "Unix PTY sessions are not supported on this platform".to_string(),
            })
        }

        pub fn subscribe(&self, _session_id: &str) -> EdgeResult<broadcast::Receiver<PtyEvent>> {
            Err(EdgeError::Harness {
                code: "PTY_UNSUPPORTED",
                message: "Unix PTY sessions are not supported on this platform".to_string(),
            })
        }

        pub fn list_sessions(&self) -> Vec<PtySessionInfo> {
            Vec::new()
        }

        pub fn close(&self, _session_id: &str) -> EdgeResult<bool> {
            Err(EdgeError::Harness {
                code: "PTY_UNSUPPORTED",
                message: "Unix PTY sessions are not supported on this platform".to_string(),
            })
        }
    }
}

pub use imp::PtyManager;

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use base64::Engine;
    use std::time::Duration;
    use tempfile::tempdir;

    fn make_trust_store(
        store_dir: &std::path::Path,
        fake_home: &std::path::Path,
    ) -> FolderTrustStore {
        FolderTrustStore::open_with_context(
            store_dir,
            Some(fake_home.to_path_buf()),
            store_dir.join("edge-data"),
        )
        .unwrap()
    }

    #[test]
    fn clamps_dimensions_and_rejects_untrusted_directory() {
        assert_eq!(clamp_pty_dimensions(1, 1), (MIN_PTY_COLS, MIN_PTY_ROWS));
        assert_eq!(clamp_pty_dimensions(999, 999), (MAX_PTY_COLS, MAX_PTY_ROWS));
        assert_eq!(clamp_pty_dimensions(120, 40), (120, 40));

        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let untrusted = fake_home.path().join("untrusted-ws");
        std::fs::create_dir_all(&untrusted).unwrap();

        let store = make_trust_store(store_dir.path(), fake_home.path());
        let manager = PtyManager::new();

        let err = manager
            .spawn(
                PtySpawnConfig {
                    session_id: None,
                    cwd: untrusted.clone(),
                    command: Some("/bin/sh".to_string()),
                    args: Vec::new(),
                    cols: 80,
                    rows: 24,
                    env: HashMap::new(),
                    worktree_id: None,
                },
                &store,
            )
            .unwrap_err();
        assert!(matches!(
            err,
            EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                ..
            }
        ));

        // ReadOnly trust is also insufficient for PTY (requires Standard)
        store
            .grant(&untrusted, FolderTrustLevel::ReadOnly, None, "test")
            .unwrap();
        let err_ro = manager
            .spawn(
                PtySpawnConfig {
                    session_id: None,
                    cwd: untrusted,
                    command: Some("/bin/sh".to_string()),
                    args: Vec::new(),
                    cols: 80,
                    rows: 24,
                    env: HashMap::new(),
                    worktree_id: None,
                },
                &store,
            )
            .unwrap_err();
        assert!(matches!(
            err_ro,
            EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                ..
            }
        ));
    }

    #[tokio::test]
    async fn spawns_shell_writes_command_receives_output_and_resizes() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let workspace = fake_home.path().join("trusted-ws");
        std::fs::create_dir_all(&workspace).unwrap();

        let store = make_trust_store(store_dir.path(), fake_home.path());
        store
            .grant(&workspace, FolderTrustLevel::Standard, None, "test")
            .unwrap();

        let manager = PtyManager::new();
        let info = manager
            .spawn(
                PtySpawnConfig {
                    session_id: Some("test-pty-echo".to_string()),
                    cwd: workspace,
                    command: Some("/bin/sh".to_string()),
                    args: Vec::new(),
                    cols: 80,
                    rows: 24,
                    env: HashMap::new(),
                    worktree_id: Some("wt-1".to_string()),
                },
                &store,
            )
            .unwrap();
        assert_eq!(info.session_id, "test-pty-echo");
        assert_eq!(info.worktree_id.as_deref(), Some("wt-1"));
        assert!(info.alive);

        let mut rx = manager.subscribe(&info.session_id).unwrap();

        // Test resize(120, 40)
        manager.resize(&info.session_id, 120, 40).unwrap();
        let listed = manager.list_sessions();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].cols, 120);
        assert_eq!(listed[0].rows, 40);

        // Write command and verify output + clean exit
        manager
            .write_input(&info.session_id, b"echo PTY_OK_123 && exit 0\n")
            .unwrap();

        let mut collected = String::new();
        let mut saw_exit = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Ok(PtyEvent::Output { data_b64, .. })) => {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(&data_b64)
                        .unwrap();
                    collected.push_str(&String::from_utf8_lossy(&bytes));
                }
                Ok(Ok(PtyEvent::Exited { exit_code })) => {
                    assert_eq!(exit_code, Some(0));
                    saw_exit = true;
                    break;
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) => break,
                Err(_) => {
                    if collected.contains("PTY_OK_123") && saw_exit {
                        break;
                    }
                }
            }
        }

        assert!(
            collected.contains("PTY_OK_123"),
            "expected PTY_OK_123 in output, got: {collected:?}"
        );
        assert!(saw_exit, "expected Exited event after exit 0");
        assert!(manager.close(&info.session_id).unwrap());
        assert!(!manager.close(&info.session_id).unwrap());
    }

    #[tokio::test]
    async fn close_kills_long_running_child_process_group_cleanly() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let workspace = fake_home.path().join("trusted-sleep");
        std::fs::create_dir_all(&workspace).unwrap();

        let store = make_trust_store(store_dir.path(), fake_home.path());
        store
            .grant(&workspace, FolderTrustLevel::Standard, None, "test")
            .unwrap();

        let manager = PtyManager::new();
        let info = manager
            .spawn(
                PtySpawnConfig {
                    session_id: Some("test-pty-sleep".to_string()),
                    cwd: workspace,
                    command: Some("/bin/sh".to_string()),
                    args: vec!["-c".to_string(), "sleep 60 & wait".to_string()],
                    cols: 80,
                    rows: 24,
                    env: HashMap::new(),
                    worktree_id: None,
                },
                &store,
            )
            .unwrap();

        // Give the shell a moment to spawn its background `sleep 60` child inside the process group.
        tokio::time::sleep(Duration::from_millis(150)).await;

        assert!(manager.close(&info.session_id).unwrap());
        assert!(manager.list_sessions().is_empty());

        // Verify the entire process group (-pgid) is gone (ESRCH).
        // SAFETY: `killpg(pgid, 0)` only checks process group existence without delivering a signal.
        let probe = unsafe { libc::killpg(info.pgid, 0) };
        assert_eq!(
            probe, -1,
            "expected process group {} to be completely terminated",
            info.pgid
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH),
            "expected ESRCH after closing PTY process group"
        );
    }
}
