//! Detached `agent-shim` process keepalive and lossless UDS reconnection protocol (ADR-0001).
//!
//! Inspired by `containerd-shim`: each local agent subprocess is spawned in its own POSIX session
//! (`setsid`), its stdout/stderr is captured into a bounded monotonic ring journal (`ShimJournal`)
//! with optional `0600` JSONL disk spooling, and clients attach/detach over a `0600` peer-UID
//! verified Unix Domain Socket using bounded NDJSON frames with monotonic sequence ACKs and
//! persistent pending HITL approval cards.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::credentials::ensure_private_dir;
use crate::error::{EdgeError, EdgeResult};

/// Default maximum number of lines retained in the in-memory `ShimJournal` ring buffer.
pub const DEFAULT_RING_MAX_LINES: usize = 4096;
/// Default maximum total line bytes retained in the in-memory `ShimJournal` ring buffer (16 MiB).
pub const DEFAULT_RING_MAX_BYTES: usize = 16 * 1024 * 1024;
/// Hard ceiling on a single NDJSON wire frame or spool record (1 MiB) to prevent OOM.
pub const MAX_SHIM_FRAME_BYTES: usize = 1024 * 1024;
/// Default stdin-EOF exit grace period for external CLIs (10s) so OAuth refresh tokens flush cleanly.
pub const DEFAULT_EXIT_GRACE: Duration = Duration::from_secs(10);
/// Default SIGTERM grace period for nested child process groups (5s < 10s exit grace).
pub const DEFAULT_NESTED_GRACE: Duration = Duration::from_secs(5);
/// Hard deadline for nested child group shutdown before SIGKILL (7s < 10s exit grace).
pub const DEFAULT_NESTED_DEADLINE: Duration = Duration::from_secs(7);

const LOOPBACK_NO_PROXY_ENTRIES: &[&str] = &["127.0.0.1", "localhost", "::1"];
const PROXY_URL_ENV_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
];

#[cfg(unix)]
const LIVE_BROADCAST_CAPACITY: usize = 2048;
#[cfg(unix)]
const STDIN_CHANNEL_CAPACITY: usize = 256;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Output stream origin for a captured journal line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShimOutputStream {
    Stdout,
    Stderr,
    System,
}

/// Lifecycle state of a managed `agent-shim` child process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShimSessionState {
    Starting,
    Running,
    Exited,
    Failed,
}

/// Signal kind delivered to the detached child process group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShimSignalKind {
    Interrupt,
    Terminate,
    Kill,
}

/// Single monotonic output entry stored in `ShimJournal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub seq: u64,
    pub stream: ShimOutputStream,
    pub line: String,
    pub ts_ms: u64,
}

/// Pending human-in-the-loop (HITL) approval card tracked across client disconnects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingHitlCard {
    pub request_id: String,
    pub tool_name: String,
    pub title: String,
    pub description: String,
    pub risk_level: String,
    pub created_at_ms: u64,
    pub payload: serde_json::Value,
}

/// Result of `ShimJournal::replay_since(since_seq)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayBatch {
    pub entries: Vec<JournalEntry>,
    pub truncated_before_seq: u64,
    pub latest_seq: u64,
}

/// Internal NDJSON record format persisted to the optional `0600` disk spool.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SpoolRecord {
    Line(JournalEntry),
    Ack {
        seq: u64,
    },
    HitlAdded {
        card: PendingHitlCard,
    },
    HitlResolved {
        request_id: String,
        decision: String,
    },
}

/// Monotonic bounded ring journal with optional `0600` JSONL disk spool and persistent HITL state.
pub struct ShimJournal {
    entries: VecDeque<JournalEntry>,
    buffered_bytes: usize,
    max_lines: usize,
    max_bytes: usize,
    latest_seq: u64,
    truncated_before_seq: u64,
    last_acked_seq: u64,
    pending_hitl: BTreeMap<String, PendingHitlCard>,
    spool_path: Option<PathBuf>,
    spool_file: Option<fs::File>,
}

impl Default for ShimJournal {
    fn default() -> Self {
        Self::new()
    }
}

impl ShimJournal {
    /// Creates an in-memory `ShimJournal` using `DEFAULT_RING_MAX_LINES` and `DEFAULT_RING_MAX_BYTES`.
    pub fn new() -> Self {
        Self::with_limits(DEFAULT_RING_MAX_LINES, DEFAULT_RING_MAX_BYTES)
    }

    /// Creates an in-memory `ShimJournal` with explicit ring bounds.
    pub fn with_limits(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            buffered_bytes: 0,
            max_lines: max_lines.max(1),
            max_bytes: max_bytes.max(1),
            latest_seq: 0,
            truncated_before_seq: 0,
            last_acked_seq: 0,
            pending_hitl: BTreeMap::new(),
            spool_path: None,
            spool_file: None,
        }
    }

    /// Opens or creates a `ShimJournal` backed by a `0600` JSONL disk spool.
    /// Any existing records in `spool_path` are replayed into memory to recover lines,
    /// `last_acked_seq`, and pending HITL cards across host restarts.
    pub fn with_spool(
        spool_path: impl Into<PathBuf>,
        max_lines: usize,
        max_bytes: usize,
    ) -> EdgeResult<Self> {
        let spool_path = spool_path.into();
        if let Some(parent) = spool_path.parent() {
            ensure_private_dir(parent)?;
        }
        verify_not_symlink(&spool_path)?;

        let mut journal = Self::with_limits(max_lines, max_bytes);
        if spool_path.exists() {
            journal.replay_spool_file(&spool_path)?;
        }

        let file = open_private_append_file(&spool_path)?;
        journal.spool_path = Some(spool_path);
        journal.spool_file = Some(file);
        Ok(journal)
    }

    /// Reloads an existing JSONL disk spool using default ring limits.
    pub fn load_from_spool(spool_path: impl Into<PathBuf>) -> EdgeResult<Self> {
        Self::with_spool(spool_path, DEFAULT_RING_MAX_LINES, DEFAULT_RING_MAX_BYTES)
    }

    /// Appends a captured output line with the next strictly monotonic `seq` (starting at 1).
    pub fn append(
        &mut self,
        stream: ShimOutputStream,
        line: impl Into<String>,
    ) -> EdgeResult<JournalEntry> {
        self.append_with_ts(stream, line, now_epoch_ms())
    }

    /// Appends a captured output line with an explicit timestamp in epoch milliseconds.
    pub fn append_with_ts(
        &mut self,
        stream: ShimOutputStream,
        line: impl Into<String>,
        ts_ms: u64,
    ) -> EdgeResult<JournalEntry> {
        let seq = self.latest_seq.saturating_add(1);
        self.latest_seq = seq;
        let entry = JournalEntry {
            seq,
            stream,
            line: line.into(),
            ts_ms,
        };
        self.push_ring_entry(entry.clone());
        self.write_spool_record(&SpoolRecord::Line(entry.clone()))?;
        Ok(entry)
    }

    /// Advances the monotonic `last_acked_seq` watermark and persists it to the spool if enabled.
    pub fn ack(&mut self, seq: u64) -> EdgeResult<u64> {
        let bounded = seq.min(self.latest_seq);
        if bounded > self.last_acked_seq {
            self.last_acked_seq = bounded;
            self.write_spool_record(&SpoolRecord::Ack { seq: bounded })?;
        }
        Ok(self.last_acked_seq)
    }

    /// Returns all retained entries with `entry.seq > since_seq` along with truncation watermarks.
    pub fn replay_since(&self, since_seq: u64) -> ReplayBatch {
        let entries = self
            .entries
            .iter()
            .filter(|e| e.seq > since_seq)
            .cloned()
            .collect();
        ReplayBatch {
            entries,
            truncated_before_seq: self.truncated_before_seq,
            latest_seq: self.latest_seq,
        }
    }

    /// Registers or updates a pending HITL approval card so it survives client disconnects.
    pub fn register_hitl(&mut self, card: PendingHitlCard) -> EdgeResult<()> {
        self.pending_hitl
            .insert(card.request_id.clone(), card.clone());
        self.write_spool_record(&SpoolRecord::HitlAdded { card })?;
        Ok(())
    }

    /// Resolves and removes a pending HITL approval card by `request_id`.
    pub fn resolve_hitl(
        &mut self,
        request_id: &str,
        decision: &str,
    ) -> EdgeResult<Option<PendingHitlCard>> {
        let removed = self.pending_hitl.remove(request_id);
        if removed.is_some() {
            self.write_spool_record(&SpoolRecord::HitlResolved {
                request_id: request_id.to_string(),
                decision: decision.to_string(),
            })?;
        }
        Ok(removed)
    }

    /// Returns all currently pending HITL cards in deterministic `request_id` order.
    pub fn pending_hitl_cards(&self) -> Vec<PendingHitlCard> {
        self.pending_hitl.values().cloned().collect()
    }

    pub fn latest_seq(&self) -> u64 {
        self.latest_seq
    }

    pub fn last_acked_seq(&self) -> u64 {
        self.last_acked_seq
    }

    pub fn truncated_before_seq(&self) -> u64 {
        self.truncated_before_seq
    }

    pub fn buffered_lines(&self) -> usize {
        self.entries.len()
    }

    pub fn buffered_bytes(&self) -> usize {
        self.buffered_bytes
    }

    pub fn spool_path(&self) -> Option<&Path> {
        self.spool_path.as_deref()
    }

    fn push_ring_entry(&mut self, entry: JournalEntry) {
        let entry_bytes = entry.line.len();
        while self.entries.len() >= self.max_lines
            || (!self.entries.is_empty()
                && self.buffered_bytes.saturating_add(entry_bytes) > self.max_bytes)
        {
            if let Some(evicted) = self.entries.pop_front() {
                self.buffered_bytes = self.buffered_bytes.saturating_sub(evicted.line.len());
                self.truncated_before_seq = self.truncated_before_seq.max(evicted.seq);
            } else {
                break;
            }
        }
        self.buffered_bytes = self.buffered_bytes.saturating_add(entry_bytes);
        self.entries.push_back(entry);
    }

    fn write_spool_record(&mut self, record: &SpoolRecord) -> EdgeResult<()> {
        let Some(ref mut file) = self.spool_file else {
            return Ok(());
        };
        let mut encoded = serde_json::to_string(record)?;
        encoded.push('\n');
        file.write_all(encoded.as_bytes())?;
        file.flush()?;
        Ok(())
    }

    fn replay_spool_file(&mut self, path: &Path) -> EdgeResult<()> {
        let file = open_regular_read_file(path)?;
        let mut reader = BufReader::new(file);
        let mut raw = String::new();
        loop {
            raw.clear();
            let mut limited = (&mut reader).take((MAX_SHIM_FRAME_BYTES + 1) as u64);
            let n = limited.read_line(&mut raw)?;
            if n == 0 {
                break;
            }
            if raw.len() > MAX_SHIM_FRAME_BYTES {
                return Err(EdgeError::Ipc(format!(
                    "agent-shim spool line exceeded {MAX_SHIM_FRAME_BYTES} byte ceiling"
                )));
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let record: SpoolRecord = match serde_json::from_str(trimmed) {
                Ok(rec) => rec,
                Err(err) => {
                    tracing::warn!(
                        path = %path.display(),
                        %err,
                        "skipping malformed or truncated agent-shim spool line"
                    );
                    continue;
                }
            };
            match record {
                SpoolRecord::Line(entry) => {
                    self.latest_seq = self.latest_seq.max(entry.seq);
                    self.push_ring_entry(entry);
                }
                SpoolRecord::Ack { seq } => {
                    self.last_acked_seq = self.last_acked_seq.max(seq);
                }
                SpoolRecord::HitlAdded { card } => {
                    self.pending_hitl.insert(card.request_id.clone(), card);
                }
                SpoolRecord::HitlResolved { request_id, .. } => {
                    self.pending_hitl.remove(&request_id);
                }
            }
        }
        Ok(())
    }
}

fn verify_not_symlink(path: &Path) -> EdgeResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(EdgeError::Ipc(format!(
                    "refusing to use symlink or non-regular spool file '{}'",
                    path.display()
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(EdgeError::Io(err)),
    }
}

fn open_regular_read_file(path: &Path) -> EdgeResult<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(EdgeError::Ipc(format!(
            "refusing to read non-regular spool file '{}'",
            path.display()
        )));
    }
    Ok(file)
}

fn open_private_append_file(path: &Path) -> EdgeResult<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        let file = opts.open(path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        let file = opts.open(path)?;
        Ok(file)
    }
}

/// NDJSON frame sent from `AgentShimClient` to `AgentShimHost`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ShimClientFrame {
    Attach {
        since_seq: u64,
    },
    Ack {
        seq: u64,
    },
    Stdin {
        data: String,
    },
    ResolveHitl {
        request_id: String,
        decision: String,
    },
    Signal {
        kind: ShimSignalKind,
    },
    Ping,
}

/// NDJSON frame sent from `AgentShimHost` to `AgentShimClient`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ShimServerFrame {
    Attached {
        session_id: String,
        pid: u32,
        state: ShimSessionState,
        latest_seq: u64,
        truncated_before_seq: u64,
        pending_hitl: Vec<PendingHitlCard>,
    },
    Line {
        seq: u64,
        stream: ShimOutputStream,
        line: String,
        ts_ms: u64,
    },
    ReplayEnd {
        latest_seq: u64,
    },
    HitlAdded {
        card: PendingHitlCard,
    },
    HitlResolved {
        request_id: String,
        decision: String,
    },
    StateChanged {
        state: ShimSessionState,
        exit_code: Option<i32>,
    },
    Pong,
    Error {
        code: String,
        message: String,
    },
}

/// Reads a single newline-delimited frame bounded by `max_bytes` to prevent OOM from malformed peers.
pub async fn read_bounded_ndjson_line<R>(
    reader: &mut R,
    max_bytes: usize,
) -> EdgeResult<Option<String>>
where
    R: AsyncBufRead + Unpin,
{
    let mut buf = String::new();
    let limit = (max_bytes as u64).saturating_add(1);
    let n = {
        let mut limited = reader.take(limit);
        limited.read_line(&mut buf).await?
    };
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes {
        return Err(EdgeError::Ipc(format!(
            "shim NDJSON frame exceeded {max_bytes} byte ceiling"
        )));
    }
    if buf.ends_with('\n') {
        buf.pop();
        if buf.ends_with('\r') {
            buf.pop();
        }
    }
    Ok(Some(buf))
}

/// Serializes and writes a single NDJSON frame enforcing `MAX_SHIM_FRAME_BYTES`.
pub async fn write_ndjson_frame<W, T>(writer: &mut W, frame: &T) -> EdgeResult<()>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let mut encoded = serde_json::to_string(frame)?;
    encoded.push('\n');
    if encoded.len() > MAX_SHIM_FRAME_BYTES {
        return Err(EdgeError::Ipc(format!(
            "outbound shim NDJSON frame exceeded {MAX_SHIM_FRAME_BYTES} byte ceiling"
        )));
    }
    writer.write_all(encoded.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

/// Configuration for spawning a detached `agent-shim` host session.
#[derive(Debug, Clone)]
pub struct ShimSpawnConfig {
    pub session_id: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub socket_path: PathBuf,
    pub spool_path: Option<PathBuf>,
    pub pid_dir: Option<PathBuf>,
    pub ring_max_lines: usize,
    pub ring_max_bytes: usize,
}

impl ShimSpawnConfig {
    /// Constructs a `ShimSpawnConfig` with a generated session ID and default ring bounds.
    pub fn new(
        program: impl Into<String>,
        args: Vec<String>,
        socket_path: impl Into<PathBuf>,
    ) -> Self {
        Self {
            session_id: uuid::Uuid::new_v4().to_string(),
            program: program.into(),
            args,
            cwd: None,
            env: BTreeMap::new(),
            socket_path: socket_path.into(),
            spool_path: None,
            pid_dir: None,
            ring_max_lines: DEFAULT_RING_MAX_LINES,
            ring_max_bytes: DEFAULT_RING_MAX_BYTES,
        }
    }
}

fn is_socks_proxy_value(val: &str) -> bool {
    let trimmed = val.trim().to_ascii_lowercase();
    trimmed.starts_with("socks://")
        || trimmed.starts_with("socks4://")
        || trimmed.starts_with("socks4a://")
        || trimmed.starts_with("socks5://")
        || trimmed.starts_with("socks5h://")
}

fn merge_loopback_no_proxy(existing: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(raw) = existing {
        for part in raw.split(',') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                entries.push(trimmed.to_string());
            }
        }
    }
    for loopback in LOOPBACK_NO_PROXY_ENTRIES {
        if seen.insert((*loopback).to_string()) {
            entries.push((*loopback).to_string());
        }
    }
    entries.join(",")
}

/// Sanitizes system proxy environment variables in a `BTreeMap`:
/// - Strips SOCKS proxy schemes (`socks*://`) that break Python `urllib` and Node HTTP clients.
/// - Preserves HTTP/HTTPS proxies and guarantees loopback addresses (`127.0.0.1`, `localhost`, `::1`)
///   are included in both `no_proxy` and `NO_PROXY`.
pub fn sanitize_proxy_env_btreemap(env: &mut BTreeMap<String, String>) {
    let mut has_proxy = false;
    for key in PROXY_URL_ENV_KEYS {
        if let Some(val) = env.get(*key) {
            if is_socks_proxy_value(val) || val.trim().is_empty() {
                env.remove(*key);
            } else {
                has_proxy = true;
            }
        }
    }
    let existing_no_proxy = env.get("no_proxy").or_else(|| env.get("NO_PROXY")).cloned();
    if has_proxy || existing_no_proxy.is_some() {
        let merged = merge_loopback_no_proxy(existing_no_proxy.as_deref());
        env.insert("no_proxy".to_string(), merged.clone());
        env.insert("NO_PROXY".to_string(), merged);
    }
}

/// Sanitizes system proxy environment variables in a `HashMap` (same rules as
/// [`sanitize_proxy_env_btreemap`]).
pub fn sanitize_proxy_env_hashmap(env: &mut HashMap<String, String>) {
    let mut has_proxy = false;
    for key in PROXY_URL_ENV_KEYS {
        if let Some(val) = env.get(*key) {
            if is_socks_proxy_value(val) || val.trim().is_empty() {
                env.remove(*key);
            } else {
                has_proxy = true;
            }
        }
    }
    let existing_no_proxy = env.get("no_proxy").or_else(|| env.get("NO_PROXY")).cloned();
    if has_proxy || existing_no_proxy.is_some() {
        let merged = merge_loopback_no_proxy(existing_no_proxy.as_deref());
        env.insert("no_proxy".to_string(), merged.clone());
        env.insert("NO_PROXY".to_string(), merged);
    }
}

/// Pre-warms an external CLI binary by running `<binary> --version` with sanitized proxy env and
/// a bounded timeout, warming macOS Gatekeeper and dyld caches prior to live session launch.
pub async fn prewarm_cli_binary(
    binary_path: &Path,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> EdgeResult<bool> {
    let mut sanitized = env.clone();
    sanitize_proxy_env_btreemap(&mut sanitized);

    let mut cmd = tokio::process::Command::new(binary_path);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    for (k, v) in &sanitized {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => return Err(EdgeError::Io(err)),
    };

    match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => Ok(status.success()),
        Ok(Err(err)) => Err(EdgeError::Io(err)),
        Err(_) => {
            let _ = child.start_kill();
            Ok(false)
        }
    }
}

/// Returns a deterministic identifier for the current OS boot, used alongside PID & start-time
/// records in `.pids/` so orphan reaping never kills recycled PIDs after a machine reboot.
pub fn current_boot_id() -> String {
    static BOOT_ID: OnceLock<String> = OnceLock::new();
    BOOT_ID
        .get_or_init(|| {
            if let Some(id) = read_os_boot_id() {
                return id;
            }
            format!("boot-fallback-{}", uuid::Uuid::new_v4().simple())
        })
        .clone()
}

fn read_os_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = fs::read_to_string("/proc/sys/kernel/random/boot_id") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        let mut tv = libc::timeval {
            tv_sec: 0,
            tv_usec: 0,
        };
        let mut size = std::mem::size_of::<libc::timeval>();
        let mut mib = [libc::CTL_KERN, libc::KERN_BOOTTIME];
        // SAFETY: `mib` points to a 2-element CTL_KERN/KERN_BOOTTIME array, `tv` is properly
        // aligned for `libc::timeval`, and `size` equals `size_of::<libc::timeval>()`.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                2,
                (&mut tv as *mut libc::timeval).cast::<libc::c_void>(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 && tv.tv_sec > 0 {
            return Some(format!("macos-boot-{}-{}", tv.tv_sec, tv.tv_usec));
        }
        None
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        None
    }
}

fn query_process_start_time(pid: u32) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut sys = System::new();
    let target = Pid::from_u32(pid);
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target]),
        true,
        ProcessRefreshKind::nothing(),
    );
    sys.process(target).map(|p| p.start_time())
}

/// Persistent `.pids/<session>.json` record binding a spawned shim child to its OS boot ID and
/// process start time for safe orphan detection across IPC host restarts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PidRecord {
    pub session_id: String,
    pub pid: u32,
    pub boot_id: String,
    pub recorded_at_ms: u64,
    pub proc_start_time: Option<u64>,
    pub socket_path: PathBuf,
}

fn sanitize_pid_filename(session_id: &str) -> String {
    let clean: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if clean.is_empty() {
        "session".to_string()
    } else {
        clean
    }
}

/// Directory-backed store for `.pids/<session>.json` records with `boot_id` orphan reaping.
#[derive(Debug, Clone)]
pub struct ShimPidStore {
    dir: PathBuf,
}

impl ShimPidStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn record_path(&self, session_id: &str) -> PathBuf {
        self.dir
            .join(format!("{}.json", sanitize_pid_filename(session_id)))
    }

    /// Writes a `0600` `.pids/<session>.json` record (rejecting symlinks).
    pub fn record(&self, rec: &PidRecord) -> EdgeResult<PathBuf> {
        ensure_private_dir(&self.dir)?;
        let path = self.record_path(&rec.session_id);
        verify_not_symlink(&path)?;
        let bytes = serde_json::to_vec(rec)?;
        fs::write(&path, bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }
        Ok(path)
    }

    /// Removes the `.pids/<session>.json` record if it exists.
    pub fn remove(&self, session_id: &str) -> EdgeResult<()> {
        let path = self.record_path(session_id);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(EdgeError::Io(err)),
        }
    }

    /// Lists all valid `PidRecord` entries stored in `.pids/`.
    pub fn list(&self) -> EdgeResult<Vec<PidRecord>> {
        if !self.dir.exists() {
            return Ok(Vec::new());
        }
        let mut records = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if verify_not_symlink(&path).is_err() {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path)
                && let Ok(rec) = serde_json::from_str::<PidRecord>(&raw)
            {
                records.push(rec);
            }
        }
        Ok(records)
    }

    /// Reaps stale orphan shim records not present in `active_sessions`:
    /// - If `rec.boot_id != current_boot`: the machine rebooted; deletes stale metadata without
    ///   signaling any PID.
    /// - If `rec.boot_id == current_boot`: verifies process liveness and start-time match before
    ///   sending `SIGTERM`/`SIGKILL` to the detached process group, then deletes the PID file.
    pub fn reap_stale_orphans(
        &self,
        current_boot: &str,
        active_sessions: &HashSet<String>,
    ) -> EdgeResult<Vec<String>> {
        let mut reaped = Vec::new();
        for rec in self.list()? {
            if active_sessions.contains(&rec.session_id) {
                continue;
            }
            if rec.boot_id == current_boot {
                let live_start = query_process_start_time(rec.pid);
                let matches_live = match (live_start, rec.proc_start_time) {
                    (Some(actual), Some(expected)) => actual == expected,
                    (Some(_), None) => true,
                    (None, _) => false,
                };
                if matches_live {
                    #[cfg(unix)]
                    {
                        let _ = unix_impl::send_process_group_signal(
                            rec.pid,
                            ShimSignalKind::Terminate,
                        );
                        std::thread::sleep(Duration::from_millis(50));
                        if query_process_start_time(rec.pid) == live_start {
                            let _ =
                                unix_impl::send_process_group_signal(rec.pid, ShimSignalKind::Kill);
                        }
                    }
                }
                let _ = fs::remove_file(&rec.socket_path);
            }
            let _ = self.remove(&rec.session_id);
            reaped.push(rec.session_id);
        }
        Ok(reaped)
    }
}

/// Snapshot metadata for an active or exited shim session tracked in `ShimRegistry`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShimSessionInfo {
    pub session_id: String,
    pub pid: u32,
    pub socket_path: PathBuf,
    pub spool_path: Option<PathBuf>,
    pub state: ShimSessionState,
    pub exit_code: Option<i32>,
    pub latest_seq: u64,
    pub last_acked_seq: u64,
    pub pending_hitl_count: usize,
}

#[cfg(unix)]
mod unix_impl {
    use super::*;
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    use std::process::Stdio;
    use tokio::io::BufReader as AsyncBufReader;
    use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::process::Command;
    use tokio::sync::{broadcast, mpsc};
    use tokio_util::sync::CancellationToken;
    use tracing::{info, warn};

    static SHIM_UDS_UMASK_LOCK: Mutex<()> = Mutex::new(());

    struct UmaskGuard {
        prev: libc::mode_t,
    }

    impl UmaskGuard {
        fn set_owner_only() -> Self {
            // SAFETY: `umask` is a process-wide POSIX syscall; callers hold `SHIM_UDS_UMASK_LOCK`
            // so concurrent socket binds do not race on the process umask.
            let prev = unsafe { libc::umask(0o077) };
            Self { prev }
        }
    }

    impl Drop for UmaskGuard {
        fn drop(&mut self) {
            // SAFETY: Restores the exact previous umask saved in `set_owner_only`.
            unsafe {
                libc::umask(self.prev);
            }
        }
    }

    fn current_euid() -> u32 {
        // SAFETY: `geteuid()` is a thread-safe, infallible POSIX syscall.
        unsafe { libc::geteuid() }
    }

    pub(super) fn send_process_group_signal(pid: u32, kind: ShimSignalKind) -> EdgeResult<()> {
        let sig = match kind {
            ShimSignalKind::Interrupt => libc::SIGINT,
            ShimSignalKind::Terminate => libc::SIGTERM,
            ShimSignalKind::Kill => libc::SIGKILL,
        };
        send_raw_pgid_signal(pid, sig)
    }

    pub(super) fn send_raw_pgid_signal(pid: u32, sig: libc::c_int) -> EdgeResult<()> {
        let pgid = i32::try_from(pid)
            .map_err(|_| EdgeError::Ipc(format!("invalid pid {pid} for process group signal")))?;
        if pgid <= 0 {
            return Err(EdgeError::Ipc(format!("invalid pgid {pgid}")));
        }
        // SAFETY: `killpg` targets the detached child's own process group (`pgid == pid`,
        // established via `setsid()` in `pre_exec`).
        let rc = unsafe { libc::killpg(pgid, sig) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        Err(EdgeError::Io(err))
    }

    fn bind_private_uds(socket_path: &Path) -> EdgeResult<std::os::unix::net::UnixListener> {
        let expected_uid = current_euid();
        if socket_path.as_os_str().len() >= 104 {
            return Err(EdgeError::Ipc(format!(
                "agent-shim UDS path '{}' is {} bytes (>= 104-byte SUN_LEN limit)",
                socket_path.display(),
                socket_path.as_os_str().len()
            )));
        }
        if let Some(parent) = socket_path.parent() {
            let is_sticky_system_tmp = fs::metadata(parent)
                .map(|m| {
                    m.is_dir()
                        && m.uid() == 0
                        && (m.permissions().mode() & 0o1000) != 0
                        && (parent == Path::new("/tmp") || parent == Path::new("/private/tmp"))
                })
                .unwrap_or(false);
            if is_sticky_system_tmp {
                return Err(EdgeError::Ipc(format!(
                    "refusing to bind agent-shim socket directly in shared sticky temp root '{}'",
                    parent.display()
                )));
            }
            ensure_private_dir(parent)?;
            let pmeta = fs::symlink_metadata(parent)?;
            if pmeta.file_type().is_symlink() || !pmeta.is_dir() || pmeta.uid() != expected_uid {
                return Err(EdgeError::Ipc(format!(
                    "refusing to bind agent-shim socket in untrusted directory '{}'",
                    parent.display()
                )));
            }
        }
        if let Ok(smeta) = fs::symlink_metadata(socket_path) {
            if smeta.file_type().is_symlink() {
                return Err(EdgeError::Ipc(format!(
                    "refusing to unlink symlink at agent-shim socket path '{}'",
                    socket_path.display()
                )));
            }
            if smeta.file_type().is_socket() || smeta.is_file() {
                fs::remove_file(socket_path)?;
            }
        }

        let _lock = SHIM_UDS_UMASK_LOCK
            .lock()
            .map_err(|_| EdgeError::Ipc("agent-shim UDS umask mutex poisoned".to_string()))?;
        let _umask = UmaskGuard::set_owner_only();
        let listener = std::os::unix::net::UnixListener::bind(socket_path)?;
        if let Err(err) = fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600))
            .and_then(|()| listener.set_nonblocking(true))
        {
            let _ = fs::remove_file(socket_path);
            return Err(EdgeError::Io(err));
        }
        Ok(listener)
    }

    pub(super) struct ShimHostInner {
        pub(super) session_id: String,
        pub(super) pid: u32,
        pub(super) socket_path: PathBuf,
        pub(super) spool_path: Option<PathBuf>,
        pub(super) pid_dir: Option<PathBuf>,
        pub(super) journal: Mutex<ShimJournal>,
        pub(super) state: Mutex<(ShimSessionState, Option<i32>)>,
        pub(super) live_tx: broadcast::Sender<ShimServerFrame>,
        pub(super) stdin_tx: Mutex<Option<mpsc::Sender<String>>>,
        pub(super) shutdown: CancellationToken,
    }

    impl ShimHostInner {
        pub(super) fn close_stdin(&self) {
            if let Ok(mut guard) = self.stdin_tx.lock() {
                let _ = guard.take();
            }
        }

        pub(super) fn clone_stdin_tx(&self) -> Option<mpsc::Sender<String>> {
            self.stdin_tx.lock().ok().and_then(|g| g.clone())
        }

        pub(super) fn remove_pid_record(&self) {
            if let Some(ref pid_dir) = self.pid_dir {
                let _ = ShimPidStore::new(pid_dir).remove(&self.session_id);
            }
        }
        pub(super) fn append_and_broadcast(
            &self,
            stream: ShimOutputStream,
            line: String,
        ) -> EdgeResult<JournalEntry> {
            let entry = {
                let mut journal = self
                    .journal
                    .lock()
                    .map_err(|_| EdgeError::Ipc("shim journal mutex poisoned".to_string()))?;
                journal.append(stream, line)?
            };
            let _ = self.live_tx.send(ShimServerFrame::Line {
                seq: entry.seq,
                stream: entry.stream,
                line: entry.line.clone(),
                ts_ms: entry.ts_ms,
            });
            Ok(entry)
        }

        pub(super) fn register_hitl(&self, card: PendingHitlCard) -> EdgeResult<()> {
            {
                let mut journal = self
                    .journal
                    .lock()
                    .map_err(|_| EdgeError::Ipc("shim journal mutex poisoned".to_string()))?;
                journal.register_hitl(card.clone())?;
            }
            let _ = self.live_tx.send(ShimServerFrame::HitlAdded { card });
            Ok(())
        }

        pub(super) fn resolve_hitl(&self, request_id: &str, decision: &str) -> EdgeResult<bool> {
            let resolved = {
                let mut journal = self
                    .journal
                    .lock()
                    .map_err(|_| EdgeError::Ipc("shim journal mutex poisoned".to_string()))?;
                journal.resolve_hitl(request_id, decision)?.is_some()
            };
            if resolved {
                let _ = self.live_tx.send(ShimServerFrame::HitlResolved {
                    request_id: request_id.to_string(),
                    decision: decision.to_string(),
                });
            }
            Ok(resolved)
        }

        pub(super) fn set_state(&self, new_state: ShimSessionState, exit_code: Option<i32>) {
            if let Ok(mut guard) = self.state.lock() {
                *guard = (new_state, exit_code);
            }
            let _ = self.live_tx.send(ShimServerFrame::StateChanged {
                state: new_state,
                exit_code,
            });
        }

        pub(super) fn current_state(&self) -> (ShimSessionState, Option<i32>) {
            self.state
                .lock()
                .map(|g| *g)
                .unwrap_or((ShimSessionState::Failed, None))
        }

        pub(super) fn info(&self) -> ShimSessionInfo {
            let (state, exit_code) = self.current_state();
            let (latest_seq, last_acked_seq, pending_hitl_count) = self
                .journal
                .lock()
                .map(|j| {
                    (
                        j.latest_seq(),
                        j.last_acked_seq(),
                        j.pending_hitl_cards().len(),
                    )
                })
                .unwrap_or((0, 0, 0));
            ShimSessionInfo {
                session_id: self.session_id.clone(),
                pid: self.pid,
                socket_path: self.socket_path.clone(),
                spool_path: self.spool_path.clone(),
                state,
                exit_code,
                latest_seq,
                last_acked_seq,
                pending_hitl_count,
            }
        }
    }

    /// Host controller for a detached `agent-shim` process and its `0600` UDS server.
    pub struct AgentShimHost {
        inner: Arc<ShimHostInner>,
    }

    impl AgentShimHost {
        /// Spawns a child process in a detached POSIX session (`setsid`) and binds a `0600`
        /// peer-UID-verified UDS listener supporting lossless detach and re-attach.
        pub async fn spawn(config: ShimSpawnConfig) -> EdgeResult<Self> {
            let session_id = if config.session_id.trim().is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                config.session_id.trim().to_string()
            };

            let journal = match &config.spool_path {
                Some(path) => {
                    ShimJournal::with_spool(path, config.ring_max_lines, config.ring_max_bytes)?
                }
                None => ShimJournal::with_limits(config.ring_max_lines, config.ring_max_bytes),
            };

            let socket_path = config.socket_path.clone();
            let bind_path = socket_path.clone();
            let std_listener = tokio::task::spawn_blocking(move || bind_private_uds(&bind_path))
                .await
                .map_err(|e| EdgeError::Ipc(format!("agent-shim UDS bind join failed: {e}")))??;
            let listener = UnixListener::from_std(std_listener)?;

            let mut sanitized_env = config.env.clone();
            sanitize_proxy_env_btreemap(&mut sanitized_env);

            let mut cmd = Command::new(&config.program);
            cmd.args(&config.args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(ref cwd) = config.cwd {
                cmd.current_dir(cwd);
            }
            for (k, v) in &sanitized_env {
                cmd.env(k, v);
            }
            // SAFETY: `libc::setsid()` is async-signal-safe per POSIX.1-2008 and creates a new
            // session and process group (`pgid == child pid`) so the child survives parent/terminal
            // hangup and can be cleanly terminated as a process group via `killpg`.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) => {
                    let _ = fs::remove_file(&socket_path);
                    return Err(EdgeError::Io(err));
                }
            };

            let pid = match child.id() {
                Some(id) => id,
                None => {
                    let _ = child.start_kill();
                    let _ = fs::remove_file(&socket_path);
                    return Err(EdgeError::Ipc(
                        "spawned agent-shim child missing OS pid".to_string(),
                    ));
                }
            };

            let child_stdin = child.stdin.take();
            let child_stdout = child.stdout.take();
            let child_stderr = child.stderr.take();

            let (live_tx, _) = broadcast::channel(LIVE_BROADCAST_CAPACITY);
            let (stdin_tx, mut stdin_rx) = mpsc::channel::<String>(STDIN_CHANNEL_CAPACITY);
            let shutdown = CancellationToken::new();

            if let Some(ref pid_dir) = config.pid_dir {
                let rec = PidRecord {
                    session_id: session_id.clone(),
                    pid,
                    boot_id: current_boot_id(),
                    recorded_at_ms: now_epoch_ms(),
                    proc_start_time: query_process_start_time(pid),
                    socket_path: socket_path.clone(),
                };
                if let Err(err) = ShimPidStore::new(pid_dir).record(&rec) {
                    warn!(session_id = %session_id, %err, "failed to persist agent-shim pid record");
                }
            }

            let inner = Arc::new(ShimHostInner {
                session_id: session_id.clone(),
                pid,
                socket_path: socket_path.clone(),
                spool_path: config.spool_path.clone(),
                pid_dir: config.pid_dir.clone(),
                journal: Mutex::new(journal),
                state: Mutex::new((ShimSessionState::Running, None)),
                live_tx,
                stdin_tx: Mutex::new(Some(stdin_tx)),
                shutdown: shutdown.clone(),
            });

            // Stdin pump task
            if let Some(mut stdin_writer) = child_stdin {
                tokio::spawn(async move {
                    while let Some(chunk) = stdin_rx.recv().await {
                        if stdin_writer.write_all(chunk.as_bytes()).await.is_err() {
                            break;
                        }
                        if stdin_writer.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }

            // Stdout pump task
            let stdout_handle = child_stdout.map(|stdout| {
                let inner_out = Arc::clone(&inner);
                tokio::spawn(async move {
                    pump_child_stream(stdout, ShimOutputStream::Stdout, inner_out).await;
                })
            });

            // Stderr pump task
            let stderr_handle = child_stderr.map(|stderr| {
                let inner_err = Arc::clone(&inner);
                tokio::spawn(async move {
                    pump_child_stream(stderr, ShimOutputStream::Stderr, inner_err).await;
                })
            });

            // Child exit reaper: waits for child exit AND drains stdout/stderr pumps before
            // broadcasting `StateChanged`, guaranteeing zero lost trailing output lines.
            let inner_reap = Arc::clone(&inner);
            tokio::spawn(async move {
                let wait_res = child.wait().await;
                if let Some(h) = stdout_handle {
                    let _ = h.await;
                }
                if let Some(h) = stderr_handle {
                    let _ = h.await;
                }
                match wait_res {
                    Ok(status) => {
                        inner_reap.set_state(ShimSessionState::Exited, status.code());
                    }
                    Err(err) => {
                        warn!(session_id = %inner_reap.session_id, %err, "agent-shim child wait failed");
                        inner_reap.set_state(ShimSessionState::Failed, None);
                    }
                }
                inner_reap.remove_pid_record();
            });

            // UDS accept loop with SO_PEERCRED / getpeereid UID verification
            let inner_srv = Arc::clone(&inner);
            let expected_uid = current_euid();
            info!(
                session_id = %session_id,
                pid,
                path = %socket_path.display(),
                uid = expected_uid,
                "agent-shim UDS host listening (0600)"
            );
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = inner_srv.shutdown.cancelled() => break,
                        accept_res = listener.accept() => {
                            let (stream, _) = match accept_res {
                                Ok(pair) => pair,
                                Err(err) => {
                                    warn!(session_id = %inner_srv.session_id, %err, "agent-shim UDS accept failed");
                                    continue;
                                }
                            };
                            match stream.peer_cred() {
                                Ok(cred) if cred.uid() == expected_uid => {}
                                Ok(cred) => {
                                    warn!(
                                        peer_uid = cred.uid(),
                                        expected_uid,
                                        "rejected agent-shim UDS client from foreign UID"
                                    );
                                    continue;
                                }
                                Err(err) => {
                                    warn!(%err, "failed to verify agent-shim peer_cred; dropping connection");
                                    continue;
                                }
                            }
                            let conn_inner = Arc::clone(&inner_srv);
                            tokio::spawn(async move {
                                handle_client_connection(stream, conn_inner).await;
                            });
                        }
                    }
                }
                let _ = tokio::fs::remove_file(&inner_srv.socket_path).await;
            });

            Ok(Self { inner })
        }

        pub fn session_id(&self) -> &str {
            &self.inner.session_id
        }

        pub fn pid(&self) -> u32 {
            self.inner.pid
        }

        pub fn socket_path(&self) -> &Path {
            &self.inner.socket_path
        }

        pub fn info(&self) -> ShimSessionInfo {
            self.inner.info()
        }

        pub fn state(&self) -> (ShimSessionState, Option<i32>) {
            self.inner.current_state()
        }

        pub fn register_hitl(&self, card: PendingHitlCard) -> EdgeResult<()> {
            self.inner.register_hitl(card)
        }

        pub fn resolve_hitl(&self, request_id: &str, decision: &str) -> EdgeResult<bool> {
            self.inner.resolve_hitl(request_id, decision)
        }

        pub fn pending_hitl_cards(&self) -> Vec<PendingHitlCard> {
            self.inner
                .journal
                .lock()
                .map(|j| j.pending_hitl_cards())
                .unwrap_or_default()
        }

        pub fn push_system_line(&self, line: impl Into<String>) -> EdgeResult<JournalEntry> {
            self.inner
                .append_and_broadcast(ShimOutputStream::System, line.into())
        }

        /// Sends a POSIX signal to the entire detached process group (`killpg(pgid, sig)`).
        pub fn send_signal(&self, kind: ShimSignalKind) -> EdgeResult<()> {
            send_process_group_signal(self.inner.pid, kind)
        }

        /// Closes child `stdin` (sending EOF) so external CLIs can flush OAuth tokens and exit cleanly.
        pub fn close_stdin(&self) {
            self.inner.close_stdin();
        }

        /// Stops the detached CLI gracefully:
        /// 1. Closes `stdin` (EOF) and waits up to `stdin_grace` (default `DEFAULT_EXIT_GRACE` = 10s)
        ///    so external CLIs like Claude Code can flush OAuth refresh tokens to disk.
        /// 2. If still running, sends `SIGTERM` to the process group and waits up to `term_grace`.
        /// 3. If still running, sends `SIGKILL` to the process group.
        ///
        /// Returns `Ok(true)` if the child exited cleanly on `stdin` EOF before signals were needed.
        pub async fn graceful_stop(
            &self,
            stdin_grace: Duration,
            term_grace: Duration,
        ) -> EdgeResult<bool> {
            self.inner.close_stdin();
            let stdin_deadline = tokio::time::Instant::now() + stdin_grace;
            while tokio::time::Instant::now() < stdin_deadline {
                let (st, _) = self.state();
                if matches!(st, ShimSessionState::Exited | ShimSessionState::Failed) {
                    self.inner.shutdown.cancel();
                    let _ = tokio::fs::remove_file(&self.inner.socket_path).await;
                    self.inner.remove_pid_record();
                    return Ok(true);
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            let _ = send_process_group_signal(self.inner.pid, ShimSignalKind::Terminate);
            let term_deadline = tokio::time::Instant::now() + term_grace;
            while tokio::time::Instant::now() < term_deadline {
                let (st, _) = self.state();
                if matches!(st, ShimSessionState::Exited | ShimSessionState::Failed) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            let (st, _) = self.state();
            if !matches!(st, ShimSessionState::Exited | ShimSessionState::Failed) {
                let _ = send_process_group_signal(self.inner.pid, ShimSignalKind::Kill);
            }
            self.inner.shutdown.cancel();
            let _ = tokio::fs::remove_file(&self.inner.socket_path).await;
            self.inner.remove_pid_record();
            Ok(false)
        }

        /// Gracefully terminates the entire child process group (`SIGTERM` then `SIGKILL` after
        /// `grace`) and shuts down the UDS listener so zero orphan descendants survive.
        pub async fn terminate(&self, grace: Duration) -> EdgeResult<()> {
            self.inner.close_stdin();
            send_process_group_signal(self.inner.pid, ShimSignalKind::Terminate)?;
            let deadline = tokio::time::Instant::now() + grace;
            while tokio::time::Instant::now() < deadline {
                let (st, _) = self.state();
                if matches!(st, ShimSessionState::Exited | ShimSessionState::Failed) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let _ = send_process_group_signal(self.inner.pid, ShimSignalKind::Kill);
            self.inner.shutdown.cancel();
            let _ = tokio::fs::remove_file(&self.inner.socket_path).await;
            self.inner.remove_pid_record();
            Ok(())
        }

        /// Immediately kills the entire child process group (`SIGKILL` via `killpg`) and closes
        /// the UDS listener.
        pub async fn kill(&self) -> EdgeResult<()> {
            self.inner.close_stdin();
            send_process_group_signal(self.inner.pid, ShimSignalKind::Kill)?;
            self.inner.shutdown.cancel();
            let _ = tokio::fs::remove_file(&self.inner.socket_path).await;
            self.inner.remove_pid_record();
            Ok(())
        }

        /// Stops the UDS accept loop without terminating the child process.
        pub fn shutdown_listener(&self) {
            self.inner.shutdown.cancel();
        }
    }

    async fn pump_child_stream<R>(stream: R, kind: ShimOutputStream, inner: Arc<ShimHostInner>)
    where
        R: tokio::io::AsyncRead + Unpin,
    {
        let mut reader = AsyncBufReader::new(stream);
        let mut buf = Vec::with_capacity(1024);
        loop {
            buf.clear();
            let mut limited = (&mut reader).take((MAX_SHIM_FRAME_BYTES + 1) as u64);
            match limited.read_until(b'\n', &mut buf).await {
                Ok(0) => break,
                Ok(_) => {
                    if buf.len() > MAX_SHIM_FRAME_BYTES {
                        buf.truncate(MAX_SHIM_FRAME_BYTES);
                    }
                    if buf.last() == Some(&b'\n') {
                        buf.pop();
                        if buf.last() == Some(&b'\r') {
                            buf.pop();
                        }
                    }
                    let line = String::from_utf8_lossy(&buf).into_owned();
                    if let Err(err) = inner.append_and_broadcast(kind, line) {
                        warn!(session_id = %inner.session_id, %err, "failed to record shim child output");
                    }
                }
                Err(err) => {
                    warn!(session_id = %inner.session_id, %err, "shim child stream read failed");
                    break;
                }
            }
        }
    }

    async fn handle_client_connection(stream: UnixStream, inner: Arc<ShimHostInner>) {
        let (read_half, mut writer) = stream.into_split();
        let mut reader = AsyncBufReader::new(read_half);

        // Wait for initial `Attach` (while allowing `Ping` or control commands before attach).
        let (mut rx, mut last_sent_seq) = loop {
            let line_opt = match read_bounded_ndjson_line(&mut reader, MAX_SHIM_FRAME_BYTES).await {
                Ok(opt) => opt,
                Err(err) => {
                    let _ = write_ndjson_frame(
                        &mut writer,
                        &ShimServerFrame::Error {
                            code: "FRAME_TOO_LARGE".to_string(),
                            message: err.to_string(),
                        },
                    )
                    .await;
                    return;
                }
            };
            let Some(raw) = line_opt else {
                return;
            };
            if raw.trim().is_empty() {
                continue;
            }
            let frame: ShimClientFrame = match serde_json::from_str(&raw) {
                Ok(f) => f,
                Err(err) => {
                    let _ = write_ndjson_frame(
                        &mut writer,
                        &ShimServerFrame::Error {
                            code: "INVALID_FRAME".to_string(),
                            message: format!("invalid client frame JSON: {err}"),
                        },
                    )
                    .await;
                    continue;
                }
            };

            match frame {
                ShimClientFrame::Attach { since_seq } => {
                    // Subscribe BEFORE snapshotting journal so concurrent live lines cannot be missed.
                    let rx = inner.live_tx.subscribe();
                    match send_attach_replay(&mut writer, &inner, since_seq).await {
                        Ok(seq) => break (rx, seq),
                        Err(_) => return,
                    }
                }
                other => {
                    if handle_non_attach_frame(other, &mut writer, &inner)
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            }
        };

        // Attached live-tailing loop: multiplexes live server broadcasts and client frames.
        loop {
            tokio::select! {
                _ = inner.shutdown.cancelled() => break,
                live_res = rx.recv() => {
                    match live_res {
                        Ok(frame) => {
                            if let ShimServerFrame::Line { seq, .. } = &frame {
                                if *seq <= last_sent_seq {
                                    continue;
                                }
                                last_sent_seq = *seq;
                            }
                            if write_ndjson_frame(&mut writer, &frame).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let batch = match inner.journal.lock() {
                                Ok(j) => j.replay_since(last_sent_seq),
                                Err(_) => break,
                            };
                            for entry in batch.entries {
                                if entry.seq > last_sent_seq {
                                    last_sent_seq = entry.seq;
                                    let frame = ShimServerFrame::Line {
                                        seq: entry.seq,
                                        stream: entry.stream,
                                        line: entry.line,
                                        ts_ms: entry.ts_ms,
                                    };
                                    if write_ndjson_frame(&mut writer, &frame).await.is_err() {
                                        return;
                                    }
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                read_res = read_bounded_ndjson_line(&mut reader, MAX_SHIM_FRAME_BYTES) => {
                    let raw = match read_res {
                        Ok(Some(line)) => line,
                        Ok(None) => break,
                        Err(err) => {
                            let _ = write_ndjson_frame(
                                &mut writer,
                                &ShimServerFrame::Error {
                                    code: "FRAME_TOO_LARGE".to_string(),
                                    message: err.to_string(),
                                },
                            ).await;
                            break;
                        }
                    };
                    if raw.trim().is_empty() {
                        continue;
                    }
                    let frame: ShimClientFrame = match serde_json::from_str(&raw) {
                        Ok(f) => f,
                        Err(err) => {
                            if write_ndjson_frame(
                                &mut writer,
                                &ShimServerFrame::Error {
                                    code: "INVALID_FRAME".to_string(),
                                    message: format!("invalid client frame JSON: {err}"),
                                },
                            ).await.is_err() {
                                break;
                            }
                            continue;
                        }
                    };
                    match frame {
                        ShimClientFrame::Attach { since_seq } => {
                            rx = inner.live_tx.subscribe();
                            match send_attach_replay(&mut writer, &inner, since_seq).await {
                                Ok(seq) => last_sent_seq = seq,
                                Err(_) => break,
                            }
                        }
                        other => {
                            if handle_non_attach_frame(other, &mut writer, &inner).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    async fn send_attach_replay(
        writer: &mut OwnedWriteHalf,
        inner: &ShimHostInner,
        since_seq: u64,
    ) -> EdgeResult<u64> {
        let (batch, pending_hitl, cur_state) = {
            let journal = inner
                .journal
                .lock()
                .map_err(|_| EdgeError::Ipc("shim journal mutex poisoned".to_string()))?;
            let batch = journal.replay_since(since_seq);
            let pending = journal.pending_hitl_cards();
            let (st, _) = inner.current_state();
            (batch, pending, st)
        };

        write_ndjson_frame(
            writer,
            &ShimServerFrame::Attached {
                session_id: inner.session_id.clone(),
                pid: inner.pid,
                state: cur_state,
                latest_seq: batch.latest_seq,
                truncated_before_seq: batch.truncated_before_seq,
                pending_hitl,
            },
        )
        .await?;

        for entry in batch.entries {
            write_ndjson_frame(
                writer,
                &ShimServerFrame::Line {
                    seq: entry.seq,
                    stream: entry.stream,
                    line: entry.line,
                    ts_ms: entry.ts_ms,
                },
            )
            .await?;
        }

        write_ndjson_frame(
            writer,
            &ShimServerFrame::ReplayEnd {
                latest_seq: batch.latest_seq,
            },
        )
        .await?;

        Ok(batch.latest_seq)
    }

    async fn handle_non_attach_frame(
        frame: ShimClientFrame,
        writer: &mut OwnedWriteHalf,
        inner: &ShimHostInner,
    ) -> EdgeResult<()> {
        match frame {
            ShimClientFrame::Ack { seq } => {
                let res = inner
                    .journal
                    .lock()
                    .map_err(|_| EdgeError::Ipc("shim journal mutex poisoned".to_string()))
                    .and_then(|mut j| j.ack(seq).map(|_| ()));
                if let Err(err) = res {
                    write_ndjson_frame(
                        writer,
                        &ShimServerFrame::Error {
                            code: "ACK_FAILED".to_string(),
                            message: err.to_string(),
                        },
                    )
                    .await?;
                }
            }
            ShimClientFrame::Stdin { data } => {
                let sent = match inner.clone_stdin_tx() {
                    Some(tx) => tx.send(data).await.is_ok(),
                    None => false,
                };
                if !sent {
                    write_ndjson_frame(
                        writer,
                        &ShimServerFrame::Error {
                            code: "STDIN_CLOSED".to_string(),
                            message: "child stdin pipe is closed".to_string(),
                        },
                    )
                    .await?;
                }
            }
            ShimClientFrame::ResolveHitl {
                request_id,
                decision,
            } => {
                if let Err(err) = inner.resolve_hitl(&request_id, &decision) {
                    write_ndjson_frame(
                        writer,
                        &ShimServerFrame::Error {
                            code: "HITL_RESOLVE_FAILED".to_string(),
                            message: err.to_string(),
                        },
                    )
                    .await?;
                }
            }
            ShimClientFrame::Signal { kind } => {
                if let Err(err) = send_process_group_signal(inner.pid, kind) {
                    write_ndjson_frame(
                        writer,
                        &ShimServerFrame::Error {
                            code: "SIGNAL_FAILED".to_string(),
                            message: err.to_string(),
                        },
                    )
                    .await?;
                }
            }
            ShimClientFrame::Ping => {
                write_ndjson_frame(writer, &ShimServerFrame::Pong).await?;
            }
            ShimClientFrame::Attach { .. } => {}
        }
        Ok(())
    }

    /// Async UDS client for attaching to and controlling a running `AgentShimHost`.
    pub struct AgentShimClient {
        reader: AsyncBufReader<OwnedReadHalf>,
        writer: OwnedWriteHalf,
    }

    impl AgentShimClient {
        /// Connects to a running `AgentShimHost` Unix Domain Socket.
        pub async fn connect(socket_path: impl AsRef<Path>) -> EdgeResult<Self> {
            let stream = UnixStream::connect(socket_path.as_ref()).await?;
            let (read_half, write_half) = stream.into_split();
            Ok(Self {
                reader: AsyncBufReader::new(read_half),
                writer: write_half,
            })
        }

        pub async fn attach(&mut self, since_seq: u64) -> EdgeResult<()> {
            write_ndjson_frame(&mut self.writer, &ShimClientFrame::Attach { since_seq }).await
        }

        pub async fn next_frame(&mut self) -> EdgeResult<Option<ShimServerFrame>> {
            loop {
                let Some(raw) =
                    read_bounded_ndjson_line(&mut self.reader, MAX_SHIM_FRAME_BYTES).await?
                else {
                    return Ok(None);
                };
                if raw.trim().is_empty() {
                    continue;
                }
                let frame: ShimServerFrame = serde_json::from_str(&raw)?;
                return Ok(Some(frame));
            }
        }

        pub async fn send_ack(&mut self, seq: u64) -> EdgeResult<()> {
            write_ndjson_frame(&mut self.writer, &ShimClientFrame::Ack { seq }).await
        }

        pub async fn send_stdin(&mut self, line: impl Into<String>) -> EdgeResult<()> {
            write_ndjson_frame(
                &mut self.writer,
                &ShimClientFrame::Stdin { data: line.into() },
            )
            .await
        }

        pub async fn send_signal(&mut self, kind: ShimSignalKind) -> EdgeResult<()> {
            write_ndjson_frame(&mut self.writer, &ShimClientFrame::Signal { kind }).await
        }

        pub async fn resolve_hitl(
            &mut self,
            request_id: impl Into<String>,
            decision: impl Into<String>,
        ) -> EdgeResult<()> {
            write_ndjson_frame(
                &mut self.writer,
                &ShimClientFrame::ResolveHitl {
                    request_id: request_id.into(),
                    decision: decision.into(),
                },
            )
            .await
        }

        pub async fn ping(&mut self) -> EdgeResult<()> {
            write_ndjson_frame(&mut self.writer, &ShimClientFrame::Ping).await
        }
    }
}

#[cfg(not(unix))]
mod non_unix_stub {
    use super::*;

    fn unsupported_err<T>() -> EdgeResult<T> {
        Err(EdgeError::Ipc(
            "agent-shim detached UDS transport is only supported on Unix platforms".to_string(),
        ))
    }

    /// Non-Unix stub for `AgentShimHost` returning a clean error on spawn.
    pub struct AgentShimHost {
        session_id: String,
        socket_path: PathBuf,
    }

    impl AgentShimHost {
        pub async fn spawn(_config: ShimSpawnConfig) -> EdgeResult<Self> {
            unsupported_err()
        }

        pub fn session_id(&self) -> &str {
            &self.session_id
        }

        pub fn pid(&self) -> u32 {
            0
        }

        pub fn socket_path(&self) -> &Path {
            &self.socket_path
        }

        pub fn info(&self) -> ShimSessionInfo {
            ShimSessionInfo {
                session_id: self.session_id.clone(),
                pid: 0,
                socket_path: self.socket_path.clone(),
                spool_path: None,
                state: ShimSessionState::Failed,
                exit_code: None,
                latest_seq: 0,
                last_acked_seq: 0,
                pending_hitl_count: 0,
            }
        }

        pub fn state(&self) -> (ShimSessionState, Option<i32>) {
            (ShimSessionState::Failed, None)
        }

        pub fn register_hitl(&self, _card: PendingHitlCard) -> EdgeResult<()> {
            unsupported_err()
        }

        pub fn resolve_hitl(&self, _request_id: &str, _decision: &str) -> EdgeResult<bool> {
            unsupported_err()
        }

        pub fn pending_hitl_cards(&self) -> Vec<PendingHitlCard> {
            Vec::new()
        }

        pub fn push_system_line(&self, _line: impl Into<String>) -> EdgeResult<JournalEntry> {
            unsupported_err()
        }

        pub fn send_signal(&self, _kind: ShimSignalKind) -> EdgeResult<()> {
            unsupported_err()
        }

        pub fn close_stdin(&self) {}

        pub async fn graceful_stop(
            &self,
            _stdin_grace: Duration,
            _term_grace: Duration,
        ) -> EdgeResult<bool> {
            unsupported_err()
        }

        pub async fn terminate(&self, _grace: Duration) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn kill(&self) -> EdgeResult<()> {
            unsupported_err()
        }

        pub fn shutdown_listener(&self) {}
    }

    /// Non-Unix stub for `AgentShimClient` returning a clean error on connect.
    pub struct AgentShimClient;

    impl AgentShimClient {
        pub async fn connect(_socket_path: impl AsRef<Path>) -> EdgeResult<Self> {
            unsupported_err()
        }

        pub async fn attach(&mut self, _since_seq: u64) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn next_frame(&mut self) -> EdgeResult<Option<ShimServerFrame>> {
            unsupported_err()
        }

        pub async fn send_ack(&mut self, _seq: u64) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn send_stdin(&mut self, _line: impl Into<String>) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn send_signal(&mut self, _kind: ShimSignalKind) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn resolve_hitl(
            &mut self,
            _request_id: impl Into<String>,
            _decision: impl Into<String>,
        ) -> EdgeResult<()> {
            unsupported_err()
        }

        pub async fn ping(&mut self) -> EdgeResult<()> {
            unsupported_err()
        }
    }
}

#[cfg(not(unix))]
pub use non_unix_stub::{AgentShimClient, AgentShimHost};
#[cfg(unix)]
pub use unix_impl::{AgentShimClient, AgentShimHost};

/// Process-wide singleton `ShimRegistry` shared across default external CLI harness sessions
/// so IPC host restarts can discover and re-attach to running `agent-shim` instances.
pub fn global_shim_registry() -> &'static ShimRegistry {
    static GLOBAL_REGISTRY: OnceLock<ShimRegistry> = OnceLock::new();
    GLOBAL_REGISTRY.get_or_init(ShimRegistry::new)
}

/// Thread-safe in-memory registry tracking active `agent-shim` sessions.
#[derive(Default)]
pub struct ShimRegistry {
    sessions: RwLock<HashMap<String, Arc<AgentShimHost>>>,
}

impl ShimRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a running `AgentShimHost` under its `session_id`.
    pub fn register(&self, host: Arc<AgentShimHost>) -> EdgeResult<()> {
        let mut guard = self
            .sessions
            .write()
            .map_err(|_| EdgeError::Ipc("shim registry write lock poisoned".to_string()))?;
        let sid = host.session_id().to_string();
        if guard.contains_key(&sid) {
            return Err(EdgeError::Ipc(format!(
                "shim session '{sid}' is already registered"
            )));
        }
        guard.insert(sid, host);
        Ok(())
    }

    /// Returns a snapshot of all registered shim sessions sorted by `session_id`.
    pub fn list_sessions(&self) -> Vec<ShimSessionInfo> {
        let Ok(guard) = self.sessions.read() else {
            return Vec::new();
        };
        let mut items: Vec<ShimSessionInfo> = guard.values().map(|h| h.info()).collect();
        items.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        items
    }

    /// Retrieves an active `AgentShimHost` handle by `session_id`.
    pub fn get_session(&self, session_id: &str) -> Option<Arc<AgentShimHost>> {
        self.sessions
            .read()
            .ok()
            .and_then(|guard| guard.get(session_id).cloned())
    }

    /// Removes and returns an `AgentShimHost` from the registry.
    pub fn remove_session(&self, session_id: &str) -> Option<Arc<AgentShimHost>> {
        self.sessions
            .write()
            .ok()
            .and_then(|mut guard| guard.remove(session_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_hitl(id: &str) -> PendingHitlCard {
        PendingHitlCard {
            request_id: id.to_string(),
            tool_name: "shell_exec".to_string(),
            title: "Run migration".to_string(),
            description: "Execute database schema migration".to_string(),
            risk_level: "high".to_string(),
            created_at_ms: 1_700_000_000_000,
            payload: serde_json::json!({ "cmd": "migrate up" }),
        }
    }

    #[test]
    fn journal_monotonic_seq_eviction_replay_and_ack() {
        let mut journal = ShimJournal::with_limits(3, 1024);
        let e1 = journal.append(ShimOutputStream::Stdout, "alpha").unwrap();
        let e2 = journal.append(ShimOutputStream::Stderr, "beta").unwrap();
        let e3 = journal.append(ShimOutputStream::System, "gamma").unwrap();
        assert_eq!((e1.seq, e2.seq, e3.seq), (1, 2, 3));
        assert_eq!(journal.truncated_before_seq(), 0);

        // Fourth entry evicts seq=1 due to max_lines=3.
        let e4 = journal.append(ShimOutputStream::Stdout, "delta").unwrap();
        assert_eq!(e4.seq, 4);
        assert_eq!(journal.buffered_lines(), 3);
        assert_eq!(journal.truncated_before_seq(), 1);

        let batch = journal.replay_since(1);
        assert_eq!(batch.latest_seq, 4);
        assert_eq!(batch.truncated_before_seq, 1);
        let seqs: Vec<u64> = batch.entries.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![2, 3, 4]);

        // Ack advances monotonically and clamps to latest_seq.
        assert_eq!(journal.ack(2).unwrap(), 2);
        assert_eq!(journal.ack(1).unwrap(), 2);
        assert_eq!(journal.ack(999).unwrap(), 4);
        assert_eq!(journal.last_acked_seq(), 4);

        // Byte-limit eviction.
        let mut byte_journal = ShimJournal::with_limits(100, 12);
        byte_journal
            .append(ShimOutputStream::Stdout, "123456")
            .unwrap();
        byte_journal
            .append(ShimOutputStream::Stdout, "abcdef")
            .unwrap();
        assert_eq!(byte_journal.buffered_bytes(), 12);
        assert_eq!(byte_journal.truncated_before_seq(), 0);

        byte_journal
            .append(ShimOutputStream::Stdout, "xyz123")
            .unwrap();
        assert_eq!(byte_journal.buffered_bytes(), 12);
        assert_eq!(byte_journal.truncated_before_seq(), 1);
        let b2 = byte_journal.replay_since(0);
        assert_eq!(b2.entries.len(), 2);
        assert_eq!(b2.entries[0].seq, 2);
        assert_eq!(b2.entries[1].seq, 3);
    }

    #[test]
    fn journal_hitl_and_disk_spool_persistence_and_reload() {
        let dir = tempdir().unwrap();
        let spool = dir.path().join("shim.jsonl");

        {
            let mut j = ShimJournal::with_spool(&spool, 16, 4096).unwrap();
            j.append(ShimOutputStream::Stdout, "boot").unwrap();
            j.append(ShimOutputStream::Stdout, "ready").unwrap();
            j.ack(1).unwrap();
            j.register_hitl(sample_hitl("hitl-1")).unwrap();
            j.register_hitl(sample_hitl("hitl-2")).unwrap();
            let resolved = j.resolve_hitl("hitl-1", "allow").unwrap();
            assert!(resolved.is_some());
            assert_eq!(j.pending_hitl_cards().len(), 1);
            assert_eq!(j.pending_hitl_cards()[0].request_id, "hitl-2");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&spool).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "disk spool must have strict 0600 permissions");
        }

        // Simulate full host restart by reloading from disk spool.
        let reloaded = ShimJournal::load_from_spool(&spool).unwrap();
        assert_eq!(reloaded.latest_seq(), 2);
        assert_eq!(reloaded.last_acked_seq(), 1);
        let replay = reloaded.replay_since(1);
        assert_eq!(replay.entries.len(), 1);
        assert_eq!(replay.entries[0].line, "ready");

        let pending = reloaded.pending_hitl_cards();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].request_id, "hitl-2");
    }

    #[tokio::test]
    async fn bounded_ndjson_reader_rejects_oversized_frame() {
        let huge = format!("{}\n", "x".repeat(MAX_SHIM_FRAME_BYTES + 64));
        let mut cursor = tokio::io::BufReader::new(huge.as_bytes());
        let err = read_bounded_ndjson_line(&mut cursor, MAX_SHIM_FRAME_BYTES)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("byte ceiling"),
            "unexpected error: {err}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uds_lossless_detach_reattach_hitl_and_clean_exit() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let sock_path = dir.path().join("agent-shim.sock");
        let spool_path = dir.path().join("agent-shim.jsonl");

        let mut cfg = ShimSpawnConfig::new(
            "sh",
            vec![
                "-c".to_string(),
                "echo line1; echo line2; read x; echo got:$x; echo line3".to_string(),
            ],
            sock_path.clone(),
        );
        cfg.session_id = "sess-reconnect-test".to_string();
        cfg.spool_path = Some(spool_path.clone());

        let host = Arc::new(AgentShimHost::spawn(cfg).await.unwrap());
        let registry = ShimRegistry::new();
        registry.register(Arc::clone(&host)).unwrap();
        assert_eq!(registry.list_sessions().len(), 1);
        assert!(registry.get_session("sess-reconnect-test").is_some());

        // Verify UDS socket permissions are strictly 0600.
        let sock_mode = fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(sock_mode, 0o600);

        // Client 1 attaches, receives line1 and line2, ACKs seq=1, observes HITL card, then drops.
        {
            let mut c1 = AgentShimClient::connect(&sock_path).await.unwrap();
            c1.ping().await.unwrap();
            assert_eq!(c1.next_frame().await.unwrap(), Some(ShimServerFrame::Pong));

            c1.attach(0).await.unwrap();
            let attached = tokio::time::timeout(Duration::from_secs(5), c1.next_frame())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(matches!(
                attached,
                ShimServerFrame::Attached {
                    ref session_id,
                    ..
                } if session_id == "sess-reconnect-test"
            ));

            let mut lines = Vec::new();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while lines.len() < 2 {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                let frame = tokio::time::timeout(remaining, c1.next_frame())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                if let ShimServerFrame::Line { seq, line, .. } = frame {
                    lines.push((seq, line));
                }
            }
            assert_eq!(lines[0], (1, "line1".to_string()));
            assert_eq!(lines[1], (2, "line2".to_string()));

            // ACK only seq=1 so seq=2 must be replayed to client 2.
            c1.send_ack(1).await.unwrap();

            // Register pending HITL card while client 1 is connected.
            host.register_hitl(sample_hitl("hitl-persist-1")).unwrap();
            let hitl_frame = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(f) = c1.next_frame().await.unwrap()
                        && matches!(f, ShimServerFrame::HitlAdded { .. })
                    {
                        return f;
                    }
                }
            })
            .await
            .unwrap();
            assert!(matches!(
                hitl_frame,
                ShimServerFrame::HitlAdded { ref card } if card.request_id == "hitl-persist-1"
            ));
            // Drop client 1 abruptly while child is still blocked on `read x`.
        }

        // Client 2 attaches with since_seq=1: must receive pending HITL card + line2 (zero loss!).
        let mut c2 = AgentShimClient::connect(&sock_path).await.unwrap();
        c2.attach(1).await.unwrap();

        let attached2 = tokio::time::timeout(Duration::from_secs(5), c2.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        match attached2 {
            ShimServerFrame::Attached {
                session_id,
                pending_hitl,
                ..
            } => {
                assert_eq!(session_id, "sess-reconnect-test");
                assert_eq!(pending_hitl.len(), 1);
                assert_eq!(pending_hitl[0].request_id, "hitl-persist-1");
            }
            other => panic!("expected Attached frame, got {other:?}"),
        }

        let mut replayed = Vec::new();
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(5), c2.next_frame())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            match frame {
                ShimServerFrame::Line { seq, line, .. } => replayed.push((seq, line)),
                ShimServerFrame::ReplayEnd { .. } => break,
                _ => {}
            }
        }
        assert_eq!(replayed, vec![(2, "line2".to_string())]);

        // Resolve HITL card from client 2 and verify broadcast.
        c2.resolve_hitl("hitl-persist-1", "approve").await.unwrap();
        let resolved_ev = tokio::time::timeout(Duration::from_secs(5), c2.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            resolved_ev,
            ShimServerFrame::HitlResolved {
                request_id: "hitl-persist-1".to_string(),
                decision: "approve".to_string(),
            }
        );
        assert!(host.pending_hitl_cards().is_empty());

        // Send stdin to unblock child and collect remaining output + clean exit.
        c2.send_stdin("hello\n").await.unwrap();

        let mut tail_lines = Vec::new();
        let mut exit_state = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while exit_state.is_none() {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let frame = tokio::time::timeout(remaining, c2.next_frame())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            match frame {
                ShimServerFrame::Line { line, .. } => tail_lines.push(line),
                ShimServerFrame::StateChanged { state, exit_code } => {
                    exit_state = Some((state, exit_code));
                }
                _ => {}
            }
        }

        assert_eq!(
            tail_lines,
            vec!["got:hello".to_string(), "line3".to_string()]
        );
        assert_eq!(exit_state, Some((ShimSessionState::Exited, Some(0))));

        // Verify zero orphan process group remains.
        let pid = host.pid() as libc::pid_t;
        // SAFETY: `killpg(pid, 0)` only checks existence of the session's process group.
        let rc = unsafe { libc::killpg(pid, 0) };
        if rc != 0 {
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }

        host.shutdown_listener();
        assert!(registry.remove_session("sess-reconnect-test").is_some());
        assert!(registry.list_sessions().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_reaps_entire_detached_process_group_with_zero_orphans() {
        let dir = tempdir().unwrap();
        let sock_path = dir.path().join("orphan-check.sock");

        // Spawn a shell that forks a background descendant `sleep 30`.
        let cfg = ShimSpawnConfig::new(
            "sh",
            vec!["-c".to_string(), "sleep 30 & echo ready; wait".to_string()],
            sock_path.clone(),
        );
        let host = AgentShimHost::spawn(cfg).await.unwrap();

        let mut client = AgentShimClient::connect(&sock_path).await.unwrap();
        client.attach(0).await.unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if let Some(ShimServerFrame::Line { line, .. }) =
                tokio::time::timeout(remaining, client.next_frame())
                    .await
                    .unwrap()
                    .unwrap()
                && line == "ready"
            {
                break;
            }
        }

        let pgid = host.pid() as libc::pid_t;
        host.terminate(Duration::from_millis(200)).await.unwrap();

        // Give the kernel a brief moment to reap the process group.
        let mut reaped = false;
        for _ in 0..25 {
            // SAFETY: `killpg(pgid, 0)` checks whether any process remains in the group.
            let rc = unsafe { libc::killpg(pgid, 0) };
            if rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                reaped = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            reaped,
            "entire detached process group (including background sleep) must be reaped"
        );
    }

    #[test]
    fn proxy_sanitization_strips_socks_and_injects_loopback_no_proxy() {
        let mut map = HashMap::new();
        map.insert(
            "HTTPS_PROXY".to_string(),
            format!("{}://proxy.corp.local:8080", "http"),
        );
        map.insert(
            "ALL_PROXY".to_string(),
            format!("{}://127.0.0.1:1080", "socks5h"),
        );
        map.insert(
            "http_proxy".to_string(),
            format!("{}://127.0.0.1:1081", "SOCKS5"),
        );
        map.insert(
            "no_proxy".to_string(),
            "internal.local,localhost".to_string(),
        );

        sanitize_proxy_env_hashmap(&mut map);

        assert_eq!(
            map.get("HTTPS_PROXY").map(String::as_str),
            Some("http://proxy.corp.local:8080")
        );
        assert!(!map.contains_key("ALL_PROXY"));
        assert!(!map.contains_key("http_proxy"));
        let np = map.get("no_proxy").unwrap();
        assert!(np.contains("internal.local"));
        assert!(np.contains("127.0.0.1"));
        assert!(np.contains("localhost"));
        assert!(np.contains("::1"));
        assert_eq!(map.get("NO_PROXY"), map.get("no_proxy"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prewarm_and_graceful_stop_closes_stdin_cleanly_before_signals() {
        let dir = tempdir().unwrap();
        let ok = prewarm_cli_binary(
            Path::new("/usr/bin/env"),
            &BTreeMap::new(),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        // `/usr/bin/env --version` may succeed on GNU or exit non-zero on BSD; call must complete cleanly.
        let _ = ok;

        let sock = dir.path().join("graceful.sock");
        let pid_dir = dir.path().join(".pids");
        let mut cfg = ShimSpawnConfig::new(
            "/bin/sh",
            vec![
                "-c".to_string(),
                "echo ready; cat > /dev/null; echo flushed_oauth".to_string(),
            ],
            sock.clone(),
        );
        cfg.session_id = "graceful-eof-test".to_string();
        cfg.pid_dir = Some(pid_dir.clone());

        let host = AgentShimHost::spawn(cfg).await.unwrap();
        let store = ShimPidStore::new(&pid_dir);
        assert_eq!(store.list().unwrap().len(), 1);

        let mut client = AgentShimClient::connect(&sock).await.unwrap();
        client.attach(0).await.unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            if let Some(ShimServerFrame::Line { line, .. }) =
                tokio::time::timeout(rem, client.next_frame())
                    .await
                    .unwrap()
                    .unwrap()
                && line == "ready"
            {
                break;
            }
        }

        // `cat` exits immediately upon stdin EOF, so graceful_stop must return Ok(true).
        let clean = host
            .graceful_stop(Duration::from_secs(5), Duration::from_millis(200))
            .await
            .unwrap();
        assert!(clean, "child should exit cleanly on stdin EOF");
        assert!(store.list().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn pid_store_reaps_cross_boot_stale_records_without_killing_and_keeps_active() {
        let dir = tempdir().unwrap();
        let store = ShimPidStore::new(dir.path().join(".pids"));
        let my_pid = std::process::id();

        // Cross-boot record using current process PID must ONLY delete metadata, never kill self!
        store
            .record(&PidRecord {
                session_id: "old-boot-sess".to_string(),
                pid: my_pid,
                boot_id: "previous-boot-id-000".to_string(),
                recorded_at_ms: 1,
                proc_start_time: None,
                socket_path: dir.path().join("old.sock"),
            })
            .unwrap();

        // Active session on current boot must be untouched.
        let boot = current_boot_id();
        store
            .record(&PidRecord {
                session_id: "active-sess".to_string(),
                pid: my_pid,
                boot_id: boot.clone(),
                recorded_at_ms: 2,
                proc_start_time: query_process_start_time(my_pid),
                socket_path: dir.path().join("active.sock"),
            })
            .unwrap();

        let mut active = HashSet::new();
        active.insert("active-sess".to_string());

        let reaped = store.reap_stale_orphans(&boot, &active).unwrap();
        assert_eq!(reaped, vec!["old-boot-sess".to_string()]);
        let remaining = store.list().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].session_id, "active-sess");
    }
}
