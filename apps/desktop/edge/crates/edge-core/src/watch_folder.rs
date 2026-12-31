//! Hot-folder incremental sync engine powered by `notify` + `notify-debouncer-full`,
//! `ignore` (`.gitignore`-aware walking with a **hardcoded non-overridable sensitive blacklist**),
//! `blake3` content hashing, and `fastcdc` content-defined chunking with atomic `0600` manifests.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use fastcdc::v2020::FastCDC;
use ignore::WalkBuilder;
use ignore::gitignore::GitignoreBuilder;
use notify::event::{AccessKind, AccessMode, CreateKind, ModifyKind, RemoveKind};
use notify::{EventKind, RecursiveMode};
use notify_debouncer_full::{
    DebounceEventResult, DebouncedEvent, Debouncer, RecommendedCache, new_debouncer,
    new_debouncer_opt,
};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, RwLock, mpsc};
use tracing::{info, warn};
use uuid::Uuid;

use crate::credentials::{
    atomic_write_private_file, ensure_private_dir, read_regular_file_nofollow,
};
use crate::desktop_ops::{
    build_kb_multipart_bytes, build_kb_multipart_file_stream, resolve_space_id_for_origin,
};
use crate::error::{EdgeError, EdgeResult};
use crate::task_executor::{
    assert_no_traversal_or_control_chars, is_path_within_root, is_sensitive_path_segment,
};

pub const DEFAULT_WATCH_DEBOUNCE_MS: u64 = 800;
/// Default file-size stability debounce window (3 seconds) so partially written or
/// transcoding `.mp4` recordings (e.g. Tencent Meeting local recordings) are never
/// uploaded mid-write.
pub const DEFAULT_MEDIA_STABILITY_WINDOW_MS: u64 = 3_000;
pub const MAX_CONFIGURED_STABILITY_WINDOW_MS: u64 = 60_000;
pub const TENCENT_MEETING_DEFAULT_REMOTE_PREFIX: &str = "meetings/tencent-recordings";
pub const DEFAULT_MAX_WATCH_FILE_BYTES: u64 = 50 * 1024 * 1024; // 50 MiB (general docs)
/// Relaxed single-file ceiling for dedicated USB recorder / audio import watch folders,
/// backed by O(1)-RAM streaming BLAKE3/FastCDC and 5 MiB resumable multipart uploads.
pub const DEFAULT_MAX_AUDIO_WATCH_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB
pub const MAX_CONFIGURED_WATCH_FILE_BYTES: u64 = 4 * 1024 * 1024 * 1024; // 4 GiB hard ceiling
pub const DEFAULT_UPLOAD_PART_BYTES: usize = 5 * 1024 * 1024; // 5 MiB
pub const DEFAULT_UPLOAD_CONCURRENCY: usize = 4;
/// Maximum number of deduplicated changed paths handled on the incremental fast path
/// before falling back to a full `WalkBuilder` rescan.
pub const MAX_INCREMENTAL_SYNC_PATHS: usize = 64;

/// Audio/recording file extensions accepted when a watch folder is configured in `audio_import` mode.
pub const AUDIO_IMPORT_EXTENSIONS: &[&str] = &[
    "wav", "flac", "ogg", "opus", "mp3", "m4a", "aac", "webm", "mp4",
];

// FastCDC chunking parameters (16 KiB min / 64 KiB avg / 256 KiB max)
const CDC_MIN_SIZE: u32 = 16 * 1024;
const CDC_AVG_SIZE: u32 = 64 * 1024;
const CDC_MAX_SIZE: u32 = 256 * 1024;

const HARD_IGNORED_NON_DOT_DIRS: &[&str] = &["node_modules", "__pycache__", "target"];

const HARD_IGNORED_EXACT_FILES: &[&str] = &[
    ".ds_store",
    "thumbs.db",
    "desktop.ini",
    ".gitignore",
    ".env",
    ".envrc",
    ".master.key",
    "master.key",
    "secret.key",
    "auth.json",
    "tokens.json",
    "oauth_creds.json",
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

const HARD_IGNORED_PREFIXES: &[&str] = &[
    ".env",
    "~$",
    ".#",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "terraform.tfstate.",
];

const HARD_IGNORED_SUFFIXES: &[&str] = &[
    ".tmp",
    ".swp",
    ".swo",
    ".swn",
    ".part",
    ".crdownload",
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

#[inline]
fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

#[inline]
fn ends_with_ignore_ascii_case(s: &str, suffix: &str) -> bool {
    s.len() >= suffix.len()
        && s.as_bytes()[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

/// Hardcoded non-overridable security & noise filter (zero-allocation on valid UTF-8 paths).
/// Even if a user's `.gitignore` explicitly un-ignores `.env`, `.ssh`, `.master.key`, or
/// `.git/config`, this predicate ALWAYS rejects them.
pub fn should_hard_ignore_rel_path(rel_path: &Path) -> bool {
    let mut prev_seg: Option<&std::ffi::OsStr> = None;
    let mut prev_was_gh = false;

    for comp in rel_path.components() {
        match comp {
            Component::Normal(os_seg) => {
                let Some(seg) = os_seg.to_str() else {
                    return true;
                };
                let sb = seg.as_bytes();
                if sb.is_empty() {
                    return true;
                }
                let mut i = 0;
                while i < sb.len() {
                    if sb[i] < 0x20 || sb[i] == 0x7f {
                        return true;
                    }
                    i += 1;
                }
                if prev_was_gh && seg.eq_ignore_ascii_case("hosts.yml") {
                    return true;
                }
                // Previous segment was a directory segment -> check directory blacklist immediately.
                if let Some(prev_os) = prev_seg.replace(os_seg) {
                    let Some(dir_seg) = prev_os.to_str() else {
                        return true;
                    };
                    if dir_seg.as_bytes()[0] == b'.' {
                        return true;
                    }
                    let mut d = 0;
                    while d < HARD_IGNORED_NON_DOT_DIRS.len() {
                        if dir_seg.eq_ignore_ascii_case(HARD_IGNORED_NON_DOT_DIRS[d]) {
                            return true;
                        }
                        d += 1;
                    }
                    prev_was_gh = dir_seg.eq_ignore_ascii_case("gh");
                }
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return true,
            Component::CurDir => {}
        }
    }

    let Some(last_os) = prev_seg else {
        return true;
    };
    let Some(last_seg) = last_os.to_str() else {
        return true;
    };
    let lb = last_seg.as_bytes();
    if lb[lb.len() - 1] == b'~' {
        return true;
    }

    let mut idx = 0;
    while idx < HARD_IGNORED_EXACT_FILES.len() {
        if last_seg.eq_ignore_ascii_case(HARD_IGNORED_EXACT_FILES[idx]) {
            return true;
        }
        idx += 1;
    }

    if matches!(lb[0], b'.' | b'~' | b'i' | b'I' | b't' | b'T') {
        let mut p = 0;
        while p < HARD_IGNORED_PREFIXES.len() {
            if starts_with_ignore_ascii_case(last_seg, HARD_IGNORED_PREFIXES[p]) {
                return true;
            }
            p += 1;
        }
    }

    let mut s = 0;
    while s < HARD_IGNORED_SUFFIXES.len() {
        if ends_with_ignore_ascii_case(last_seg, HARD_IGNORED_SUFFIXES[s]) {
            return true;
        }
        s += 1;
    }
    false
}

/// Computes whole-file BLAKE3 hex hash + FastCDC content-defined chunk hashes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileContentFingerprint {
    pub blake3_hex: String,
    pub size_bytes: u64,
    pub chunk_hashes: Vec<String>,
}

pub fn fingerprint_bytes_blake3_fastcdc(bytes: &[u8]) -> FileContentFingerprint {
    let whole_hash = blake3::hash(bytes).to_hex().to_string();
    let chunk_hashes = if bytes.is_empty() {
        Vec::new()
    } else if bytes.len() <= CDC_MIN_SIZE as usize {
        vec![whole_hash.clone()]
    } else {
        let chunker = FastCDC::new(bytes, CDC_MIN_SIZE, CDC_AVG_SIZE, CDC_MAX_SIZE);
        chunker
            .map(|chunk| {
                let slice = &bytes[chunk.offset..chunk.offset + chunk.length];
                blake3::hash(slice).to_hex().to_string()
            })
            .collect()
    };
    FileContentFingerprint {
        blake3_hex: whole_hash,
        size_bytes: bytes.len() as u64,
        chunk_hashes,
    }
}

/// Opens a regular file without following symlinks (`O_NOFOLLOW` on Unix) and verifies
/// via `fstat` that the opened descriptor is a regular file (closes symlink-swap TOCTOU).
fn open_regular_file_nofollow(path: &Path) -> EdgeResult<std::fs::File> {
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
        return Err(EdgeError::WatchFolder(format!(
            "refusing to read non-regular file '{}'",
            path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return Err(EdgeError::WatchFolder(format!(
                "refusing to sync multi-linked hardlink file (nlink={}): '{}'",
                meta.nlink(),
                path.display()
            )));
        }
    }
    Ok(file)
}

/// Validates server-returned `upload_id` or `space_slug` URL path segments to prevent path traversal
/// or query/fragment injection in multipart upload requests.
fn validate_upload_path_segment<'a>(label: &str, value: &'a str) -> EdgeResult<&'a str> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(EdgeError::WatchFolder(format!(
            "invalid {label} '{value}' in upload request"
        )));
    }
    Ok(trimmed)
}

/// Streams a file via `tokio::fs::File` with `O_NOFOLLOW` and a bounded 512 KiB sliding buffer
/// to compute whole-file BLAKE3 + FastCDC chunk hashes identically to `fingerprint_bytes_blake3_fastcdc`
/// without loading the entire file into memory.
pub async fn fingerprint_file_streaming(path: &Path) -> EdgeResult<FileContentFingerprint> {
    fingerprint_file_streaming_bounded(path, u64::MAX).await
}

/// Bounded variant of `fingerprint_file_streaming` that aborts immediately if the file grows
/// past `max_bytes` while being read (closing file-growth TOCTOU).
pub async fn fingerprint_file_streaming_bounded(
    path: &Path,
    max_bytes: u64,
) -> EdgeResult<FileContentFingerprint> {
    let open_path = path.to_path_buf();
    let std_file = tokio::task::spawn_blocking(move || open_regular_file_nofollow(&open_path))
        .await
        .map_err(|e| EdgeError::WatchFolder(format!("file open task failed: {e}")))??;
    let mut file = tokio::fs::File::from_std(std_file);
    let max_size = CDC_MAX_SIZE as usize;
    let mut buf = vec![0u8; max_size * 2];
    let mut filled = 0usize;
    let mut eof = false;
    let mut bytes_read_total: u64 = 0;

    let mut whole_hasher = blake3::Hasher::new();
    let mut total_bytes: u64 = 0;
    let mut chunk_hashes: Vec<String> = Vec::new();
    let mut single_small_chunk = false;

    loop {
        while !eof && filled < max_size {
            let n = file.read(&mut buf[filled..]).await?;
            if n == 0 {
                eof = true;
            } else {
                bytes_read_total = bytes_read_total.saturating_add(n as u64);
                if bytes_read_total > max_bytes {
                    return Err(EdgeError::WatchFolder(format!(
                        "file '{}' exceeded maximum allowed size of {max_bytes} bytes while streaming",
                        path.display()
                    )));
                }
                filled += n;
            }
        }

        if filled == 0 {
            break;
        }

        let mut start = 0usize;
        while (filled - start) >= max_size || (eof && start < filled) {
            let avail = filled - start;
            let (_, cut_len) = FastCDC::new(
                &buf[start..filled],
                CDC_MIN_SIZE,
                CDC_AVG_SIZE,
                CDC_MAX_SIZE,
            )
            .cut(0, avail);
            let len = if cut_len == 0 { avail } else { cut_len };
            let slice = &buf[start..start + len];
            whole_hasher.update(slice);
            total_bytes += len as u64;
            if eof && start == 0 && len == filled && total_bytes <= CDC_MIN_SIZE as u64 {
                single_small_chunk = true;
            } else {
                chunk_hashes.push(blake3::hash(slice).to_hex().to_string());
            }
            start += len;
        }

        if start > 0 {
            if start < filled {
                buf.copy_within(start..filled, 0);
            }
            filled -= start;
        }

        if eof && filled == 0 {
            break;
        }
    }

    let whole_hash = whole_hasher.finalize().to_hex().to_string();
    if single_small_chunk {
        chunk_hashes.push(whole_hash.clone());
    }

    Ok(FileContentFingerprint {
        blake3_hex: whole_hash,
        size_bytes: total_bytes,
        chunk_hashes,
    })
}

pub fn detect_mime_type(path: &Path) -> &'static str {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return "application/octet-stream";
    };
    if ext.len() > 12 || !ext.is_ascii() {
        return "application/octet-stream";
    }
    let mut lower = [0u8; 12];
    for (dst, &src) in lower.iter_mut().zip(ext.as_bytes()) {
        *dst = src.to_ascii_lowercase();
    }
    match &lower[..ext.len()] {
        b"md" | b"markdown" => "text/markdown; charset=utf-8",
        b"txt" => "text/plain; charset=utf-8",
        b"csv" => "text/csv; charset=utf-8",
        b"json" => "application/json; charset=utf-8",
        b"yaml" | b"yml" => "application/yaml; charset=utf-8",
        b"xml" => "application/xml; charset=utf-8",
        b"html" | b"htm" => "text/html; charset=utf-8",
        b"rs" => "text/x-rust; charset=utf-8",
        b"go" => "text/x-go; charset=utf-8",
        b"ts" | b"tsx" => "text/typescript; charset=utf-8",
        b"js" | b"mjs" => "text/javascript; charset=utf-8",
        b"py" => "text/x-python; charset=utf-8",
        b"pdf" => "application/pdf",
        b"docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        b"srt" => "application/x-subrip; charset=utf-8",
        b"vtt" => "text/vtt; charset=utf-8",
        b"png" => "image/png",
        b"jpg" | b"jpeg" => "image/jpeg",
        b"webp" => "image/webp",
        b"wav" => "audio/wav",
        b"flac" => "audio/flac",
        b"ogg" => "audio/ogg",
        b"opus" => "audio/opus",
        b"mp3" => "audio/mpeg",
        b"m4a" => "audio/mp4",
        b"mp4" => "video/mp4",
        b"aac" => "audio/aac",
        b"webm" => "audio/webm",
        b"zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Returns true iff `path` has a supported recording extension for audio/meeting import folders.
pub fn is_supported_audio_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    AUDIO_IMPORT_EXTENSIONS
        .iter()
        .any(|allowed| ext.eq_ignore_ascii_case(allowed))
}

/// Returns true iff `path` is a media container commonly written/transcoded incrementally
/// (such as Tencent Meeting local `.mp4` recordings) that requires a size-stability window.
pub fn is_transcoding_media_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
}

/// Resolves the default Tencent Meeting local recordings folder relative to a user home directory
/// (`~/Documents/TencentMeeting/Recordings` on macOS/Linux, `%USERPROFILE%\Documents\TencentMeeting\Recordings` on Windows).
pub fn tencent_meeting_recordings_dir_for_home(home: &Path) -> PathBuf {
    home.join("Documents")
        .join("TencentMeeting")
        .join("Recordings")
}

/// Resolves the current user's default Tencent Meeting local recordings directory.
pub fn default_tencent_meeting_recordings_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)?;
    Some(tencent_meeting_recordings_dir_for_home(&home))
}

/// One-click preset descriptor for well-known local recording directories.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchFolderPreset {
    pub id: String,
    pub label: String,
    pub local_dir: String,
    pub exists: bool,
    pub default_remote_prefix: String,
    pub sync_mode: WatchFolderSyncMode,
    pub stability_window_ms: u64,
}

pub fn tencent_meeting_watch_preset_for_home(home: &Path) -> WatchFolderPreset {
    let dir = tencent_meeting_recordings_dir_for_home(home);
    let exists =
        fs::symlink_metadata(&dir).is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir());
    WatchFolderPreset {
        id: "tencent_meeting_recordings".to_string(),
        label: "Tencent Meeting Recordings".to_string(),
        local_dir: dir.to_string_lossy().to_string(),
        exists,
        default_remote_prefix: TENCENT_MEETING_DEFAULT_REMOTE_PREFIX.to_string(),
        sync_mode: WatchFolderSyncMode::AudioImport,
        stability_window_ms: DEFAULT_MEDIA_STABILITY_WINDOW_MS,
    }
}

pub fn tencent_meeting_watch_preset() -> Option<WatchFolderPreset> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)?;
    Some(tencent_meeting_watch_preset_for_home(&home))
}

/// Synchronization mode for a watched local folder.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchFolderSyncMode {
    /// Sync all non-ignored, non-sensitive files up to `DEFAULT_MAX_WATCH_FILE_BYTES` (50 MiB).
    #[default]
    AllFiles,
    /// Dedicated recording / USB voice-recorder import source: syncs audio files only and
    /// relaxes the single-file ceiling to `DEFAULT_MAX_AUDIO_WATCH_FILE_BYTES` (2 GiB) via
    /// streaming 5 MiB multipart uploads while preserving the hardcoded secret blacklist.
    AudioImport,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchFolderConfig {
    pub id: String,
    pub server_id: String,
    pub local_dir: String,
    pub space_slug: String,
    #[serde(default)]
    pub remote_prefix: String,
    #[serde(default)]
    pub sync_mode: WatchFolderSyncMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_file_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stability_window_ms: Option<u64>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub synced_count: u64,
    #[serde(default)]
    pub conflict_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub watching: bool,
}

fn default_true() -> bool {
    true
}

impl WatchFolderConfig {
    /// Returns the effective per-file byte limit for this watch folder.
    pub fn effective_max_file_bytes(&self, default_general_limit: u64) -> u64 {
        if let Some(custom) = self.max_file_bytes {
            return custom.clamp(1024, MAX_CONFIGURED_WATCH_FILE_BYTES);
        }
        match self.sync_mode {
            WatchFolderSyncMode::AllFiles => default_general_limit,
            WatchFolderSyncMode::AudioImport => DEFAULT_MAX_AUDIO_WATCH_FILE_BYTES,
        }
    }

    /// Returns the file-size stability debounce window required before uploading `path`.
    pub fn effective_stability_window(&self, path: &Path) -> Duration {
        if let Some(ms) = self.stability_window_ms {
            return Duration::from_millis(ms.min(MAX_CONFIGURED_STABILITY_WINDOW_MS));
        }
        if is_transcoding_media_file(path) {
            Duration::from_millis(DEFAULT_MEDIA_STABILITY_WINDOW_MS)
        } else {
            Duration::ZERO
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddWatchFolderInput {
    pub server_id: String,
    pub local_dir: String,
    pub space_slug: String,
    #[serde(default)]
    pub remote_prefix: String,
    pub enabled: Option<bool>,
    #[serde(default)]
    pub sync_mode: WatchFolderSyncMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_file_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stability_window_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchFolderSyncResult {
    pub folder_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub ok: bool,
    pub uploaded: usize,
    #[serde(default)]
    pub deleted: usize,
    pub skipped: usize,
    pub failed: usize,
    #[serde(default)]
    pub deferred_unstable: usize,
    #[serde(default)]
    pub conflicts: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StabilityDecision {
    Stable,
    Pending { remaining: Duration },
}

#[derive(Debug, Clone, Copy)]
struct FileStabilityObservation {
    size_bytes: u64,
    mtime_secs: Option<i64>,
    mtime_nanos: Option<u32>,
    first_seen_at: Instant,
}

/// Tracks file `(size, mtime)` stability across sync passes so partially written or
/// actively transcoding `.mp4` recordings are deferred until unchanged for `window`.
#[derive(Debug, Default)]
struct FileStabilityTracker {
    observations: HashMap<PathBuf, FileStabilityObservation>,
}

impl FileStabilityTracker {
    fn observe(
        &mut self,
        path: &Path,
        stat: &FileStatKey,
        now: Instant,
        now_system: SystemTime,
        window: Duration,
    ) -> StabilityDecision {
        if window.is_zero() {
            return StabilityDecision::Stable;
        }
        if stat.size_bytes == 0 {
            self.observations.insert(
                path.to_path_buf(),
                FileStabilityObservation {
                    size_bytes: 0,
                    mtime_secs: stat.mtime_secs,
                    mtime_nanos: stat.mtime_nanos,
                    first_seen_at: now,
                },
            );
            return StabilityDecision::Pending { remaining: window };
        }
        if let Some(prev) = self.observations.get(path) {
            if prev.size_bytes == stat.size_bytes
                && prev.mtime_secs == stat.mtime_secs
                && prev.mtime_nanos == stat.mtime_nanos
            {
                let elapsed = now.saturating_duration_since(prev.first_seen_at);
                if elapsed >= window {
                    return StabilityDecision::Stable;
                }
                return StabilityDecision::Pending {
                    remaining: window.saturating_sub(elapsed),
                };
            }
            // Size or mtime changed -> reset stability window from now.
            self.observations.insert(
                path.to_path_buf(),
                FileStabilityObservation {
                    size_bytes: stat.size_bytes,
                    mtime_secs: stat.mtime_secs,
                    mtime_nanos: stat.mtime_nanos,
                    first_seen_at: now,
                },
            );
            return StabilityDecision::Pending { remaining: window };
        }

        // First time observing this file: if its OS mtime is already strictly older than
        // `window` (e.g. a pre-existing historical recording), treat it as settled immediately.
        if let (Some(secs), Some(nanos)) = (stat.mtime_secs, stat.mtime_nanos)
            && secs >= 0
            && let Some(mtime_sys) = UNIX_EPOCH.checked_add(Duration::new(secs as u64, nanos))
            && let Ok(age) = now_system.duration_since(mtime_sys)
            && age >= window
        {
            return StabilityDecision::Stable;
        }

        self.observations.insert(
            path.to_path_buf(),
            FileStabilityObservation {
                size_bytes: stat.size_bytes,
                mtime_secs: stat.mtime_secs,
                mtime_nanos: stat.mtime_nanos,
                first_seen_at: now,
            },
        );
        StabilityDecision::Pending { remaining: window }
    }

    fn clear_path(&mut self, path: &Path) {
        self.observations.remove(path);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStatKey {
    size_bytes: u64,
    mtime_secs: Option<i64>,
    mtime_nanos: Option<u32>,
    file_id: Option<u64>,
}

fn extract_file_stat_key(meta: &fs::Metadata) -> FileStatKey {
    let (mtime_secs, mtime_nanos) = match meta.modified() {
        Ok(ts) => match ts.duration_since(UNIX_EPOCH) {
            Ok(d) => (Some(d.as_secs() as i64), Some(d.subsec_nanos())),
            Err(e) => {
                let d = e.duration();
                (Some(-(d.as_secs() as i64)), Some(d.subsec_nanos()))
            }
        },
        Err(_) => (None, None),
    };
    #[cfg(unix)]
    let file_id = {
        use std::os::unix::fs::MetadataExt;
        Some(meta.ino())
    };
    #[cfg(not(unix))]
    let file_id = None;

    FileStatKey {
        size_bytes: meta.len(),
        mtime_secs,
        mtime_nanos,
        file_id,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub blake3_hex: String,
    pub size_bytes: u64,
    pub chunk_hashes: Vec<String>,
    pub synced_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime_secs: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime_nanos: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<u64>,
}

impl ManifestEntry {
    fn matches_stat(&self, stat: &FileStatKey) -> bool {
        self.size_bytes == stat.size_bytes
            && stat.mtime_secs.is_some()
            && self.mtime_secs == stat.mtime_secs
            && self.mtime_nanos == stat.mtime_nanos
            && (stat.file_id.is_none() || self.file_id == stat.file_id)
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SyncManifestFile {
    version: u32,
    files: BTreeMap<String, ManifestEntry>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct WatchFoldersFile {
    version: u32,
    folders: Vec<WatchFolderConfig>,
}

#[derive(Debug, Clone)]
pub struct UploadPayload {
    pub server_id: String,
    pub space_slug: String,
    pub rel_path: String,
    pub mime_type: String,
    pub fingerprint: FileContentFingerprint,
    pub previous_blake3_hex: Option<String>,
    pub bytes: Vec<u8>,
}

/// Metadata descriptor for streaming chunked file upload directly from disk
/// without buffering the entire file in memory.
#[derive(Debug, Clone)]
pub struct StreamingUploadMeta {
    pub server_id: String,
    pub space_slug: String,
    pub rel_path: String,
    pub mime_type: String,
    pub fingerprint: FileContentFingerprint,
    pub previous_blake3_hex: Option<String>,
    pub local_path: PathBuf,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Pluggable async uploader abstraction (3-step Space VFS chunked upload or test sink).
pub trait WatchUploader: Send + Sync {
    fn upload<'a>(&'a self, payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>>;

    /// Streaming upload reading directly from `meta.local_path` without holding the entire file in RAM.
    /// Defaults to reading bytes and calling `upload()` for simple in-memory test uploaders.
    fn upload_file<'a>(&'a self, meta: StreamingUploadMeta) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let bytes = tokio::fs::read(&meta.local_path).await?;
            self.upload(UploadPayload {
                server_id: meta.server_id,
                space_slug: meta.space_slug,
                rel_path: meta.rel_path,
                mime_type: meta.mime_type,
                fingerprint: meta.fingerprint,
                previous_blake3_hex: meta.previous_blake3_hex,
                bytes,
            })
            .await
        })
    }

    /// Best-effort tombstone propagation when a previously synced local file is removed.
    fn delete_remote<'a>(
        &'a self,
        _server_id: &'a str,
        _space_slug: &'a str,
        _rel_path: &'a str,
        _previous_blake3_hex: Option<&'a str>,
    ) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async { Ok(()) })
    }
}

/// Native `fdbase` Knowledge Base uploader targeting `POST /api/v1/kb/upload`
/// (streaming RFC 7578 `multipart/form-data`) and `GET/DELETE /api/v1/kb/documents`.
pub struct SpaceVfsUploader {
    client: reqwest::Client,
    server_origin: String,
    bearer_token: Option<String>,
    concurrency: usize,
    space_ids: RwLock<HashMap<String, String>>,
    doc_ids: Mutex<HashMap<String, String>>,
}

impl SpaceVfsUploader {
    pub fn new(
        client: reqwest::Client,
        server_origin: String,
        bearer_token: Option<String>,
    ) -> Self {
        Self {
            client,
            server_origin: server_origin.trim_end_matches('/').to_string(),
            bearer_token,
            concurrency: DEFAULT_UPLOAD_CONCURRENCY,
            space_ids: RwLock::new(HashMap::new()),
            doc_ids: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_concurrency(mut self, concurrency: usize) -> Self {
        self.concurrency = concurrency.max(1);
        self
    }

    async fn resolve_space_id(&self, space_slug: &str) -> EdgeResult<String> {
        let safe_space = validate_upload_path_segment("space_slug", space_slug)?;
        if let Some(cached) = self.space_ids.read().await.get(safe_space).cloned() {
            return Ok(cached);
        }
        let resolved = resolve_space_id_for_origin(
            &self.client,
            &self.server_origin,
            self.bearer_token.as_deref(),
            None,
            safe_space,
        )
        .await;
        self.space_ids
            .write()
            .await
            .insert(safe_space.to_string(), resolved.clone());
        Ok(resolved)
    }

    fn doc_cache_key(space_slug: &str, rel_path: &str) -> String {
        format!("{space_slug}:{rel_path}")
    }

    async fn record_uploaded_doc_id(
        &self,
        space_slug: &str,
        rel_path: &str,
        resp: reqwest::Response,
    ) -> EdgeResult<()> {
        let status = resp.status();
        let sc = status.as_u16();
        if sc == 409 || sc == 412 {
            return Err(EdgeError::WatchFolder(format!(
                "CONFLICT: remote version diverged (HTTP {sc})"
            )));
        }
        if !status.is_success() {
            return Err(EdgeError::WatchFolder(format!("kb upload HTTP {status}")));
        }
        let raw = crate::compute_node::read_reqwest_body_bounded(resp, 256 * 1024)
            .await
            .unwrap_or_default();
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&raw)
            && let Some(id) = val
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            self.doc_ids
                .lock()
                .await
                .insert(Self::doc_cache_key(space_slug, rel_path), id.to_string());
        }
        Ok(())
    }

    async fn lookup_remote_doc_id(&self, space_slug: &str, rel_path: &str) -> Option<String> {
        let key = Self::doc_cache_key(space_slug, rel_path);
        if let Some(id) = self.doc_ids.lock().await.get(&key).cloned() {
            return Some(id);
        }
        let space_id = self.resolve_space_id(space_slug).await.ok()?;
        let mut list_url =
            url::Url::parse(&format!("{}/api/v1/kb/documents", self.server_origin)).ok()?;
        list_url
            .query_pairs_mut()
            .append_pair("space_id", &space_id);
        let mut req = self
            .client
            .get(list_url)
            .header("Accept", "application/json");
        if let Some(ref tok) = self.bearer_token {
            req = req.bearer_auth(tok);
        }
        let resp = req.send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let raw = crate::compute_node::read_reqwest_body_bounded(resp, 1024 * 1024)
            .await
            .ok()?;
        let val: serde_json::Value = serde_json::from_slice(&raw).ok()?;
        let list = val
            .as_array()
            .or_else(|| val.get("documents").and_then(|v| v.as_array()))?;
        let base_name = Path::new(rel_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(rel_path);
        for doc in list {
            let title = doc.get("title").and_then(|v| v.as_str()).unwrap_or("");
            if (title == rel_path || title == base_name)
                && let Some(id) = doc
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                return Some(id.to_string());
            }
        }
        None
    }
}

impl WatchUploader for SpaceVfsUploader {
    fn upload<'a>(&'a self, payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let space_id = self.resolve_space_id(&payload.space_slug).await?;
            let (body, content_type) = build_kb_multipart_bytes(
                &space_id,
                &payload.rel_path,
                &payload.mime_type,
                &payload.bytes,
            );
            let upload_url = format!("{}/api/v1/kb/upload", self.server_origin);
            let mut req = self
                .client
                .post(&upload_url)
                .header("Accept", "application/json")
                .header("Content-Type", content_type)
                .header("X-FDBase-Blake3", &payload.fingerprint.blake3_hex)
                .body(body);
            if let Some(ref prev) = payload.previous_blake3_hex {
                req = req
                    .header("X-FDBase-Previous-Blake3", prev)
                    .header("If-Match", format!("\"{prev}\""));
            }
            if let Some(ref tok) = self.bearer_token {
                req = req.bearer_auth(tok);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| EdgeError::WatchFolder(format!("kb upload failed: {e}")))?;
            self.record_uploaded_doc_id(&payload.space_slug, &payload.rel_path, resp)
                .await
        })
    }

    fn upload_file<'a>(&'a self, meta: StreamingUploadMeta) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let space_id = self.resolve_space_id(&meta.space_slug).await?;
            let open_path = meta.local_path.clone();
            let std_file =
                tokio::task::spawn_blocking(move || open_regular_file_nofollow(&open_path))
                    .await
                    .map_err(|e| EdgeError::WatchFolder(format!("file open task failed: {e}")))??;
            let (body, content_type, content_len) = build_kb_multipart_file_stream(
                &space_id,
                &meta.rel_path,
                &meta.mime_type,
                std_file,
                meta.fingerprint.size_bytes,
                None,
            );
            let upload_url = format!("{}/api/v1/kb/upload", self.server_origin);
            let mut req = self
                .client
                .post(&upload_url)
                .header("Accept", "application/json")
                .header("Content-Type", content_type)
                .header("Content-Length", content_len)
                .header("X-FDBase-Blake3", &meta.fingerprint.blake3_hex)
                .body(body);
            if let Some(ref prev) = meta.previous_blake3_hex {
                req = req
                    .header("X-FDBase-Previous-Blake3", prev)
                    .header("If-Match", format!("\"{prev}\""));
            }
            if let Some(ref tok) = self.bearer_token {
                req = req.bearer_auth(tok);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| EdgeError::WatchFolder(format!("kb upload failed: {e}")))?;
            self.record_uploaded_doc_id(&meta.space_slug, &meta.rel_path, resp)
                .await
        })
    }

    fn delete_remote<'a>(
        &'a self,
        _server_id: &'a str,
        space_slug: &'a str,
        rel_path: &'a str,
        previous_blake3_hex: Option<&'a str>,
    ) -> BoxFuture<'a, EdgeResult<()>> {
        Box::pin(async move {
            let _ = validate_upload_path_segment("space_slug", space_slug)?;
            let Some(doc_id) = self.lookup_remote_doc_id(space_slug, rel_path).await else {
                // Document is already absent remotely -> cleanly retire local manifest entry.
                return Ok(());
            };
            let safe_doc = validate_upload_path_segment("doc_id", &doc_id)?;
            let del_url = format!("{}/api/v1/kb/documents/{safe_doc}", self.server_origin);
            let mut req = self.client.delete(&del_url);
            if let Some(prev) = previous_blake3_hex {
                req = req
                    .header("X-FDBase-Previous-Blake3", prev)
                    .header("If-Match", format!("\"{prev}\""));
            }
            if let Some(ref tok) = self.bearer_token {
                req = req.bearer_auth(tok);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| EdgeError::WatchFolder(format!("remote delete failed: {e}")))?;
            let status = resp.status().as_u16();
            if status == 409 || status == 412 {
                return Err(EdgeError::WatchFolder(format!(
                    "CONFLICT: remote file modified before local delete (HTTP {status})"
                )));
            }
            // 2xx, 404 (already gone), 405/501 (server additive-only policy) cleanly retire local manifest entry.
            if (200..300).contains(&status) || matches!(status, 404 | 405 | 501) {
                self.doc_ids
                    .lock()
                    .await
                    .remove(&Self::doc_cache_key(space_slug, rel_path));
                return Ok(());
            }
            Err(EdgeError::WatchFolder(format!(
                "remote delete HTTP {status}"
            )))
        })
    }
}

enum ActiveDebouncer {
    Recommended {
        _debouncer: Debouncer<notify::RecommendedWatcher, RecommendedCache>,
    },
    Poll {
        _debouncer: Debouncer<notify::PollWatcher, RecommendedCache>,
    },
}

struct ActiveWatcherHandle {
    _debouncer: ActiveDebouncer,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Debug, Clone)]
enum WatchTrigger {
    Incremental(Vec<PathBuf>),
    FullRescan,
}

fn classify_debounced_events(events: Vec<DebouncedEvent>) -> Option<WatchTrigger> {
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    for ev in events {
        if matches!(
            ev.event.kind,
            EventKind::Access(kind) if !matches!(kind, AccessKind::Close(AccessMode::Write))
        ) {
            continue;
        }
        if ev.event.need_rescan()
            || matches!(
                ev.event.kind,
                EventKind::Create(CreateKind::Folder)
                    | EventKind::Remove(RemoveKind::Folder)
                    | EventKind::Other
            )
        {
            return Some(WatchTrigger::FullRescan);
        }
        let may_introduce_dir = matches!(
            ev.event.kind,
            EventKind::Create(CreateKind::Any) | EventKind::Modify(ModifyKind::Name(_))
        );
        for path in ev.event.paths {
            if may_introduce_dir
                && fs::symlink_metadata(&path)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir())
            {
                return Some(WatchTrigger::FullRescan);
            }
            if seen.insert(path.clone()) {
                paths.push(path);
                if paths.len() > MAX_INCREMENTAL_SYNC_PATHS {
                    return Some(WatchTrigger::FullRescan);
                }
            }
        }
    }
    if paths.is_empty() {
        None
    } else {
        Some(WatchTrigger::Incremental(paths))
    }
}

pub type WatchSyncEventCallback = Arc<dyn Fn(WatchFolderSyncResult) + Send + Sync>;

/// Manages configured hot folders, live `notify-debouncer-full` watchers, and incremental
/// BLAKE3 + FastCDC manifest sync.
pub struct WatchFolderManager {
    data_dir: PathBuf,
    config_path: PathBuf,
    uploader: Arc<dyn WatchUploader>,
    debounce: Duration,
    max_file_bytes: u64,
    configs: RwLock<Vec<WatchFolderConfig>>,
    watchers: Mutex<HashMap<String, ActiveWatcherHandle>>,
    sync_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    stability_tracker: Mutex<FileStabilityTracker>,
    event_callback: RwLock<Option<WatchSyncEventCallback>>,
    last_sync_bytes_hashed: AtomicU64,
    last_sync_fast_path_skips: AtomicU64,
    incremental_sync_runs: AtomicU64,
    full_scan_runs: AtomicU64,
}

impl WatchFolderManager {
    pub fn open(
        data_dir: impl AsRef<Path>,
        uploader: Arc<dyn WatchUploader>,
    ) -> EdgeResult<Arc<Self>> {
        Self::open_with_debounce(
            data_dir,
            uploader,
            Duration::from_millis(DEFAULT_WATCH_DEBOUNCE_MS),
        )
    }

    pub fn open_with_debounce(
        data_dir: impl AsRef<Path>,
        uploader: Arc<dyn WatchUploader>,
        debounce: Duration,
    ) -> EdgeResult<Arc<Self>> {
        Self::open_with_options(data_dir, uploader, debounce, DEFAULT_MAX_WATCH_FILE_BYTES)
    }

    pub fn open_with_options(
        data_dir: impl AsRef<Path>,
        uploader: Arc<dyn WatchUploader>,
        debounce: Duration,
        max_file_bytes: u64,
    ) -> EdgeResult<Arc<Self>> {
        let data_dir = data_dir.as_ref().to_path_buf();
        ensure_private_dir(&data_dir)?;
        let config_path = data_dir.join("watch-folders.json");
        let loaded = match read_regular_file_nofollow(&config_path) {
            Ok(raw) => serde_json::from_str::<WatchFoldersFile>(&raw)
                .map(|f| f.folders)
                .unwrap_or_default(),
            Err(EdgeError::Io(ref e)) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(err),
        };
        Ok(Arc::new(Self {
            data_dir,
            config_path,
            uploader,
            debounce: debounce.max(Duration::from_millis(20)),
            max_file_bytes: max_file_bytes.clamp(1024, MAX_CONFIGURED_WATCH_FILE_BYTES),
            configs: RwLock::new(loaded),
            watchers: Mutex::new(HashMap::new()),
            sync_locks: Mutex::new(HashMap::new()),
            stability_tracker: Mutex::new(FileStabilityTracker::default()),
            event_callback: RwLock::new(None),
            last_sync_bytes_hashed: AtomicU64::new(0),
            last_sync_fast_path_skips: AtomicU64::new(0),
            incremental_sync_runs: AtomicU64::new(0),
            full_scan_runs: AtomicU64::new(0),
        }))
    }

    /// Registers a listener invoked after every `sync_folder` completion so `fdbase-edge`
    /// can emit server-scoped `watch_folder_sync` SSE events.
    pub async fn set_event_callback(&self, cb: WatchSyncEventCallback) {
        *self.event_callback.write().await = Some(cb);
    }

    /// Bytes read from disk for BLAKE3/FastCDC hashing during the most recent sync call.
    pub fn last_sync_bytes_hashed(&self) -> u64 {
        self.last_sync_bytes_hashed.load(Ordering::Relaxed)
    }

    /// Files skipped via `(mtime, size, file_id)` zero-read fast path during the most recent sync.
    pub fn last_sync_fast_path_skips(&self) -> u64 {
        self.last_sync_fast_path_skips.load(Ordering::Relaxed)
    }

    /// Number of incremental changed-path sync passes executed without a full directory walk.
    pub fn incremental_sync_runs(&self) -> u64 {
        self.incremental_sync_runs.load(Ordering::Relaxed)
    }

    /// Number of full `WalkBuilder` directory scans executed (startup, manual sync, or fallback).
    pub fn full_scan_runs(&self) -> u64 {
        self.full_scan_runs.load(Ordering::Relaxed)
    }

    pub async fn list(&self) -> Vec<WatchFolderConfig> {
        let active_ids: HashMap<String, bool> = {
            let w = self.watchers.lock().await;
            w.keys().map(|k| (k.clone(), true)).collect()
        };
        let guard = self.configs.read().await;
        guard
            .iter()
            .cloned()
            .map(|mut c| {
                c.watching = active_ids.contains_key(&c.id);
                c
            })
            .collect()
    }

    pub async fn add(
        self: &Arc<Self>,
        input: AddWatchFolderInput,
    ) -> EdgeResult<WatchFolderConfig> {
        let server_id = input.server_id.trim().to_string();
        if server_id.is_empty() {
            return Err(EdgeError::WatchFolder("serverId is required".to_string()));
        }
        let space_slug = validate_space_slug(&input.space_slug)?;
        let remote_prefix = normalize_remote_prefix(&input.remote_prefix)?;
        let raw_dir = input.local_dir.clone();
        let canonical_dir = tokio::task::spawn_blocking(move || validate_watch_local_dir(&raw_dir))
            .await
            .map_err(|e| EdgeError::WatchFolder(format!("watch dir validation failed: {e}")))??;

        let cfg = WatchFolderConfig {
            id: Uuid::new_v4().to_string(),
            server_id,
            local_dir: canonical_dir.to_string_lossy().to_string(),
            space_slug,
            remote_prefix,
            sync_mode: input.sync_mode,
            max_file_bytes: input
                .max_file_bytes
                .map(|b| b.clamp(1024, MAX_CONFIGURED_WATCH_FILE_BYTES)),
            stability_window_ms: input
                .stability_window_ms
                .map(|ms| ms.min(MAX_CONFIGURED_STABILITY_WINDOW_MS)),
            enabled: input.enabled.unwrap_or(true),
            created_at: Utc::now().to_rfc3339(),
            last_synced_at: None,
            synced_count: 0,
            conflict_count: 0,
            last_error: None,
            watching: false,
        };

        let snapshot = {
            let mut guard = self.configs.write().await;
            if guard.iter().any(|c| {
                c.server_id == cfg.server_id
                    && c.local_dir == cfg.local_dir
                    && c.space_slug == cfg.space_slug
                    && c.remote_prefix == cfg.remote_prefix
            }) {
                return Err(EdgeError::WatchFolder(format!(
                    "watch folder already configured for '{}' -> '{}'",
                    cfg.local_dir, cfg.space_slug
                )));
            }
            guard.push(cfg.clone());
            guard.clone()
        };
        if let Err(err) = self.persist_configs_async(snapshot).await {
            let mut guard = self.configs.write().await;
            guard.retain(|c| c.id != cfg.id);
            return Err(err);
        }

        if cfg.enabled {
            let _ = self.start_watching(&cfg.id).await;
        }
        let mut out = cfg;
        out.watching = self.watchers.lock().await.contains_key(&out.id);
        Ok(out)
    }

    pub async fn remove(&self, id: &str) -> EdgeResult<bool> {
        self.stop_watching(id).await;
        let snapshot = {
            let mut guard = self.configs.write().await;
            let before = guard.len();
            guard.retain(|c| c.id != id);
            (guard.len() != before).then(|| guard.clone())
        };
        if let Some(snap) = snapshot {
            self.persist_configs_async(snap).await?;
            let _ = tokio::fs::remove_file(self.manifest_path(id)).await;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn toggle(
        self: &Arc<Self>,
        id: &str,
        enabled: bool,
    ) -> EdgeResult<Option<WatchFolderConfig>> {
        let (updated, snapshot) = {
            let mut guard = self.configs.write().await;
            let Some(item) = guard.iter_mut().find(|c| c.id == id) else {
                return Ok(None);
            };
            item.enabled = enabled;
            (item.clone(), guard.clone())
        };
        self.persist_configs_async(snapshot).await?;
        if enabled {
            let _ = self.start_watching(id).await;
        } else {
            self.stop_watching(id).await;
        }
        let mut out = updated;
        out.watching = self.watchers.lock().await.contains_key(&out.id);
        Ok(Some(out))
    }

    pub async fn start_all_enabled(self: &Arc<Self>) {
        let enabled_ids: Vec<String> = {
            let guard = self.configs.read().await;
            guard
                .iter()
                .filter(|c| c.enabled)
                .map(|c| c.id.clone())
                .collect()
        };
        for id in enabled_ids {
            if let Err(err) = self.start_watching(&id).await {
                warn!(%id, %err, "failed to start persisted watch folder");
            }
        }
    }

    pub async fn start_watching(self: &Arc<Self>, id: &str) -> EdgeResult<()> {
        let cfg =
            {
                let guard = self.configs.read().await;
                guard.iter().find(|c| c.id == id).cloned().ok_or_else(|| {
                    EdgeError::WatchFolder(format!("watch folder '{id}' not found"))
                })?
            };
        let root = PathBuf::from(&cfg.local_dir);
        let (tx, mut rx) = mpsc::channel::<WatchTrigger>(64);
        let tx_poll = tx.clone();
        let tx_recheck = tx.clone();

        let make_handler = |sender: mpsc::Sender<WatchTrigger>| {
            move |result: DebounceEventResult| match result {
                Ok(events) => {
                    if let Some(trigger) = classify_debounced_events(events) {
                        let _ = sender.blocking_send(trigger);
                    }
                }
                Err(_) => {
                    let _ = sender.blocking_send(WatchTrigger::FullRescan);
                }
            }
        };

        let active_debouncer = match new_debouncer(self.debounce, None, make_handler(tx))
            .and_then(|mut deb| deb.watch(&root, RecursiveMode::Recursive).map(|()| deb))
        {
            Ok(deb) => ActiveDebouncer::Recommended { _debouncer: deb },
            Err(_) => {
                let poll_cfg = notify::Config::default().with_poll_interval(self.debounce);
                let mut poll_deb = new_debouncer_opt::<_, notify::PollWatcher, RecommendedCache>(
                    self.debounce,
                    None,
                    make_handler(tx_poll),
                    RecommendedCache::new(),
                    poll_cfg,
                )
                .map_err(|e| {
                    EdgeError::WatchFolder(format!("failed to create fallback poll watcher: {e}"))
                })?;
                poll_deb
                    .watch(&root, RecursiveMode::Recursive)
                    .map_err(|e| {
                        EdgeError::WatchFolder(format!("failed to watch '{}': {e}", root.display()))
                    })?;
                ActiveDebouncer::Poll {
                    _debouncer: poll_deb,
                }
            }
        };

        let mgr = Arc::clone(self);
        let folder_id = cfg.id.clone();
        let recheck_delay = Duration::from_millis(
            cfg.stability_window_ms
                .unwrap_or(DEFAULT_MEDIA_STABILITY_WINDOW_MS)
                .clamp(50, MAX_CONFIGURED_STABILITY_WINDOW_MS),
        );
        let task = tokio::spawn(async move {
            while let Some(trigger) = rx.recv().await {
                let recheck_trigger = trigger.clone();
                let sync_res = match trigger {
                    WatchTrigger::Incremental(paths) => {
                        mgr.sync_folder_incremental(&folder_id, &paths).await
                    }
                    WatchTrigger::FullRescan => mgr.sync_folder(&folder_id).await,
                };
                match sync_res {
                    Ok(res) if res.deferred_unstable > 0 => {
                        let tx_delayed = tx_recheck.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(recheck_delay).await;
                            let _ = tx_delayed.send(recheck_trigger).await;
                        });
                    }
                    Ok(_) => {}
                    Err(err) => {
                        warn!(%folder_id, %err, "watch folder incremental sync failed");
                    }
                }
            }
        });

        let mut watchers = self.watchers.lock().await;
        if let Some(old) = watchers.insert(
            cfg.id.clone(),
            ActiveWatcherHandle {
                _debouncer: active_debouncer,
                task,
            },
        ) {
            old.task.abort();
        }
        info!(folder_id = %cfg.id, dir = %cfg.local_dir, "started hot-folder watcher");
        Ok(())
    }

    pub async fn stop_watching(&self, id: &str) {
        let mut watchers = self.watchers.lock().await;
        if let Some(handle) = watchers.remove(id) {
            handle.task.abort();
        }
    }

    pub async fn stop_all(&self) {
        let mut watchers = self.watchers.lock().await;
        for (_, handle) in watchers.drain() {
            handle.task.abort();
        }
    }

    async fn lock_and_get_config(
        &self,
        id: &str,
    ) -> EdgeResult<(Arc<Mutex<()>>, WatchFolderConfig)> {
        let folder_lock = {
            let mut locks = self.sync_locks.lock().await;
            locks
                .entry(id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let cfg =
            {
                let guard = self.configs.read().await;
                guard.iter().find(|c| c.id == id).cloned().ok_or_else(|| {
                    EdgeError::WatchFolder(format!("watch folder '{id}' not found"))
                })?
            };
        Ok((folder_lock, cfg))
    }

    /// Scans `local_dir` using `ignore::WalkBuilder` (honoring `.gitignore`) + hardcoded
    /// security blacklist, hashes files with BLAKE3 + FastCDC, uploads changed files, and
    /// persists the updated `0600` manifest.
    pub async fn sync_folder(&self, id: &str) -> EdgeResult<WatchFolderSyncResult> {
        let (folder_lock, cfg) = self.lock_and_get_config(id).await?;
        let _sync_guard = folder_lock.lock().await;
        self.sync_folder_full_locked(cfg).await
    }

    /// Incremental fast path for `notify` events: evaluates only `changed_paths` without
    /// traversing unrelated subdirectories, enforcing all security/symlink/hardlink/ignore/
    /// size/stability guards. Automatically falls back to a full `WalkBuilder` scan when
    /// `changed_paths` is empty, exceeds `MAX_INCREMENTAL_SYNC_PATHS`, or involves directories,
    /// `.gitignore` edits, or ambiguous events.
    pub async fn sync_folder_incremental(
        &self,
        id: &str,
        changed_paths: &[PathBuf],
    ) -> EdgeResult<WatchFolderSyncResult> {
        let (folder_lock, cfg) = self.lock_and_get_config(id).await?;
        let _sync_guard = folder_lock.lock().await;

        if changed_paths.is_empty() || changed_paths.len() > MAX_INCREMENTAL_SYNC_PATHS {
            return self.sync_folder_full_locked(cfg).await;
        }

        enum IncrementalPlan {
            Ready {
                manifest: SyncManifestFile,
                candidates: Vec<(String, PathBuf, FileStatKey)>,
                deleted_candidates: Vec<(String, String)>,
                skipped: usize,
                fast_path_skips: u64,
            },
            FallbackToFull,
        }

        let local_dir_for_inc = cfg.local_dir.clone();
        let manifest_path = self.manifest_path(&cfg.id);
        let sync_mode = cfg.sync_mode;
        let max_file_bytes = cfg.effective_max_file_bytes(self.max_file_bytes);
        let paths_owned = changed_paths.to_vec();

        let plan = tokio::task::spawn_blocking(move || -> EdgeResult<IncrementalPlan> {
            let real_root = fs::canonicalize(&local_dir_for_inc)?;
            let manifest = load_manifest_from_path(&manifest_path)?;

            let mut candidates: Vec<(String, PathBuf, FileStatKey)> = Vec::new();
            let mut deleted_candidates: Vec<(String, String)> = Vec::new();
            let mut seen_rel_paths: HashSet<String> = HashSet::new();
            let mut skipped = 0usize;
            let mut fast_path_skips = 0u64;

            for raw_path in paths_owned {
                match fs::symlink_metadata(&raw_path) {
                    Ok(lmeta) => {
                        if lmeta.file_type().is_symlink() {
                            skipped += 1;
                            continue;
                        }
                        if lmeta.is_dir() {
                            // Parent directory mtime bumps (e.g. macOS FSEvents on single-file
                            // delete) are benign; new/renamed directories are already routed to
                            // FullRescan by `classify_debounced_events`.
                            continue;
                        }
                        if !lmeta.is_file() {
                            skipped += 1;
                            continue;
                        }
                        let Ok(real_file) = fs::canonicalize(&raw_path) else {
                            skipped += 1;
                            continue;
                        };
                        if !is_path_within_root(&real_file, &real_root, false) {
                            skipped += 1;
                            continue;
                        }
                        let Ok(rel) = real_file.strip_prefix(&real_root) else {
                            skipped += 1;
                            continue;
                        };
                        if rel.file_name().is_some_and(|n| n == ".gitignore") {
                            return Ok(IncrementalPlan::FallbackToFull);
                        }
                        if should_hard_ignore_rel_path(rel) {
                            skipped += 1;
                            continue;
                        }
                        if is_gitignored_rel_path(&real_root, rel) {
                            skipped += 1;
                            continue;
                        }
                        if sync_mode == WatchFolderSyncMode::AudioImport
                            && !is_supported_audio_file(&real_file)
                        {
                            skipped += 1;
                            continue;
                        }
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::MetadataExt;
                            if lmeta.nlink() > 1 {
                                skipped += 1;
                                continue;
                            }
                        }
                        if lmeta.len() > max_file_bytes {
                            skipped += 1;
                            continue;
                        }

                        let rel_posix = path_to_posix_cow(rel).into_owned();
                        if !seen_rel_paths.insert(rel_posix.clone()) {
                            continue;
                        }

                        let stat_key = extract_file_stat_key(&lmeta);
                        if let Some(prev) = manifest.files.get(&rel_posix)
                            && prev.matches_stat(&stat_key)
                        {
                            skipped += 1;
                            fast_path_skips += 1;
                            continue;
                        }

                        candidates.push((rel_posix, real_file, stat_key));
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        let Some(rel) = resolve_nonexistent_path_rel_to_root(&raw_path, &real_root)
                        else {
                            continue;
                        };
                        if rel.as_os_str().is_empty() {
                            return Ok(IncrementalPlan::FallbackToFull);
                        }
                        if rel.file_name().is_some_and(|n| n == ".gitignore") {
                            return Ok(IncrementalPlan::FallbackToFull);
                        }
                        let rel_posix = path_to_posix_cow(&rel).into_owned();
                        let dir_prefix = format!("{rel_posix}/");
                        if manifest.files.keys().any(|k| k.starts_with(&dir_prefix)) {
                            return Ok(IncrementalPlan::FallbackToFull);
                        }
                        if let Some(entry) = manifest.files.get(&rel_posix)
                            && seen_rel_paths.insert(rel_posix.clone())
                        {
                            deleted_candidates.push((rel_posix, entry.blake3_hex.clone()));
                        }
                    }
                    Err(_) => {
                        return Ok(IncrementalPlan::FallbackToFull);
                    }
                }
            }

            Ok(IncrementalPlan::Ready {
                manifest,
                candidates,
                deleted_candidates,
                skipped,
                fast_path_skips,
            })
        })
        .await
        .map_err(|e| EdgeError::WatchFolder(format!("incremental watch task failed: {e}")))??;

        match plan {
            IncrementalPlan::FallbackToFull => self.sync_folder_full_locked(cfg).await,
            IncrementalPlan::Ready {
                manifest,
                candidates,
                deleted_candidates,
                skipped,
                fast_path_skips,
            } => {
                self.incremental_sync_runs.fetch_add(1, Ordering::Relaxed);
                self.apply_sync_plan(
                    cfg,
                    manifest,
                    candidates,
                    deleted_candidates,
                    skipped,
                    fast_path_skips,
                )
                .await
            }
        }
    }

    async fn sync_folder_full_locked(
        &self,
        cfg: WatchFolderConfig,
    ) -> EdgeResult<WatchFolderSyncResult> {
        self.full_scan_runs.fetch_add(1, Ordering::Relaxed);

        // Offload synchronous directory traversal, symlink checks, canonicalization, and manifest
        // load to Tokio's blocking pool so async worker threads are never starved.
        let local_dir_for_walk = cfg.local_dir.clone();
        let manifest_path = self.manifest_path(&cfg.id);
        let sync_mode = cfg.sync_mode;
        let max_file_bytes = cfg.effective_max_file_bytes(self.max_file_bytes);
        let (manifest, candidates, deleted_candidates, skipped, fast_path_skips) =
            tokio::task::spawn_blocking(move || -> EdgeResult<_> {
                let real_root = fs::canonicalize(&local_dir_for_walk)?;
                let manifest = load_manifest_from_path(&manifest_path)?;

                let mut candidates: Vec<(String, PathBuf, FileStatKey)> = Vec::new();
                let mut seen_rel_paths: HashSet<String> = HashSet::new();
                let mut skipped = 0usize;
                let mut fast_path_skips = 0u64;

                let walker = WalkBuilder::new(&real_root)
                    .hidden(false) // Let our hardcoded security filter decide on dotfiles deterministically
                    .require_git(false)
                    .git_ignore(true)
                    .git_global(false)
                    .git_exclude(true)
                    .parents(true)
                    .follow_links(false)
                    .build();

                for entry_res in walker {
                    let entry = match entry_res {
                        Ok(e) => e,
                        Err(_) => continue,
                    };
                    if entry.path() == real_root {
                        continue;
                    }
                    let Ok(rel) = entry.path().strip_prefix(&real_root) else {
                        continue;
                    };
                    if should_hard_ignore_rel_path(rel) {
                        skipped += 1;
                        continue;
                    }
                    if sync_mode == WatchFolderSyncMode::AudioImport
                        && !is_supported_audio_file(entry.path())
                    {
                        skipped += 1;
                        continue;
                    }
                    let Ok(lmeta) = fs::symlink_metadata(entry.path()) else {
                        continue;
                    };
                    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
                        skipped += 1;
                        continue;
                    }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if lmeta.nlink() > 1 {
                            skipped += 1;
                            continue;
                        }
                    }
                    let Ok(real_file) = fs::canonicalize(entry.path()) else {
                        skipped += 1;
                        continue;
                    };
                    if !is_path_within_root(&real_file, &real_root, false) {
                        skipped += 1;
                        continue;
                    }
                    if lmeta.len() > max_file_bytes {
                        skipped += 1;
                        continue;
                    }

                    // Zero-allocation POSIX relative path on standard UTF-8 Unix paths for warm fast-path lookups.
                    let rel_posix = path_to_posix_cow(rel);
                    seen_rel_paths.insert(rel_posix.as_ref().to_string());

                    // Zero-byte-read fast path: skip unchanged files by (size, mtime, inode/file_id).
                    let stat_key = extract_file_stat_key(&lmeta);
                    if let Some(prev) = manifest.files.get(rel_posix.as_ref())
                        && prev.matches_stat(&stat_key)
                    {
                        skipped += 1;
                        fast_path_skips += 1;
                        continue;
                    }

                    candidates.push((rel_posix.into_owned(), real_file, stat_key));
                }

                let deleted_candidates: Vec<(String, String)> = manifest
                    .files
                    .iter()
                    .filter(|(rel_key, _)| !seen_rel_paths.contains(*rel_key))
                    .map(|(rel_key, entry)| (rel_key.clone(), entry.blake3_hex.clone()))
                    .collect();

                Ok((
                    manifest,
                    candidates,
                    deleted_candidates,
                    skipped,
                    fast_path_skips,
                ))
            })
            .await
            .map_err(|e| EdgeError::WatchFolder(format!("watch folder walk task failed: {e}")))??;

        self.apply_sync_plan(
            cfg,
            manifest,
            candidates,
            deleted_candidates,
            skipped,
            fast_path_skips,
        )
        .await
    }

    async fn apply_sync_plan(
        &self,
        cfg: WatchFolderConfig,
        mut manifest: SyncManifestFile,
        candidates: Vec<(String, PathBuf, FileStatKey)>,
        deleted_candidates: Vec<(String, String)>,
        mut skipped: usize,
        fast_path_skips: u64,
    ) -> EdgeResult<WatchFolderSyncResult> {
        let max_file_bytes = cfg.effective_max_file_bytes(self.max_file_bytes);
        let mut uploaded = 0usize;
        let mut deleted = 0usize;
        let mut failed = 0usize;
        let mut deferred_unstable = 0usize;
        let mut conflicts = Vec::new();
        let mut errors = Vec::new();
        let mut bytes_hashed: u64 = 0;
        let mut manifest_dirty = false;

        for (rel_posix, real_file, stat_key) in candidates {
            let stability_window = cfg.effective_stability_window(&real_file);
            if !stability_window.is_zero() {
                let decision = {
                    let mut tracker = self.stability_tracker.lock().await;
                    tracker.observe(
                        &real_file,
                        &stat_key,
                        Instant::now(),
                        SystemTime::now(),
                        stability_window,
                    )
                };
                if let StabilityDecision::Pending { .. } = decision {
                    deferred_unstable += 1;
                    skipped += 1;
                    continue;
                }
            }

            // Streaming BLAKE3 + FastCDC via O_NOFOLLOW bounded reader (512 KiB buffer + effective max_file_bytes cap).
            let fp = match fingerprint_file_streaming_bounded(&real_file, max_file_bytes).await {
                Ok(fp) => {
                    bytes_hashed += fp.size_bytes;
                    fp
                }
                Err(err) => {
                    failed += 1;
                    errors.push(format!("{rel_posix}: {err}"));
                    continue;
                }
            };

            // Content dedup against persisted BLAKE3 manifest (handles touch / legacy manifest without stat key).
            if let Some(prev) = manifest.files.get_mut(rel_posix.as_str())
                && prev.blake3_hex == fp.blake3_hex
                && prev.size_bytes == fp.size_bytes
            {
                prev.mtime_secs = stat_key.mtime_secs;
                prev.mtime_nanos = stat_key.mtime_nanos;
                prev.file_id = stat_key.file_id;
                manifest_dirty = true;
                skipped += 1;
                continue;
            }

            let remote_rel = if cfg.remote_prefix.is_empty() {
                rel_posix.clone()
            } else {
                format!("{}/{rel_posix}", cfg.remote_prefix)
            };

            let previous_blake3_hex = manifest
                .files
                .get(rel_posix.as_str())
                .map(|e| e.blake3_hex.clone());
            let local_for_clear = real_file.clone();
            let meta = StreamingUploadMeta {
                server_id: cfg.server_id.clone(),
                space_slug: cfg.space_slug.clone(),
                rel_path: remote_rel,
                mime_type: detect_mime_type(&real_file).to_string(),
                fingerprint: fp.clone(),
                previous_blake3_hex,
                local_path: real_file,
            };

            match self.uploader.upload_file(meta).await {
                Ok(()) => {
                    uploaded += 1;
                    manifest_dirty = true;
                    self.stability_tracker
                        .lock()
                        .await
                        .clear_path(&local_for_clear);
                    manifest.files.insert(
                        rel_posix,
                        ManifestEntry {
                            blake3_hex: fp.blake3_hex,
                            size_bytes: fp.size_bytes,
                            chunk_hashes: fp.chunk_hashes,
                            synced_at: Utc::now().to_rfc3339(),
                            mtime_secs: stat_key.mtime_secs,
                            mtime_nanos: stat_key.mtime_nanos,
                            file_id: stat_key.file_id,
                        },
                    );
                }
                Err(err) => {
                    failed += 1;
                    let err_str = err.to_string();
                    if err_str.contains("CONFLICT:") {
                        conflicts.push(format!("{rel_posix}: {err_str}"));
                    }
                    errors.push(format!("{rel_posix}: {err_str}"));
                }
            }
        }

        for (rel_posix, prev_hash) in deleted_candidates {
            let remote_rel = if cfg.remote_prefix.is_empty() {
                rel_posix.clone()
            } else {
                format!("{}/{rel_posix}", cfg.remote_prefix)
            };
            match self
                .uploader
                .delete_remote(
                    &cfg.server_id,
                    &cfg.space_slug,
                    &remote_rel,
                    Some(&prev_hash),
                )
                .await
            {
                Ok(()) => {
                    manifest.files.remove(&rel_posix);
                    manifest_dirty = true;
                    deleted += 1;
                }
                Err(err) => {
                    failed += 1;
                    let err_str = err.to_string();
                    if err_str.contains("CONFLICT:") {
                        conflicts.push(format!("{rel_posix}: {err_str}"));
                    }
                    errors.push(format!("{rel_posix}: {err_str}"));
                }
            }
        }

        self.last_sync_bytes_hashed
            .store(bytes_hashed, Ordering::Relaxed);
        self.last_sync_fast_path_skips
            .store(fast_path_skips, Ordering::Relaxed);

        let manifest_exists = tokio::fs::try_exists(self.manifest_path(&cfg.id))
            .await
            .unwrap_or(false);
        if manifest_dirty || !manifest_exists {
            manifest.version = 1;
            self.save_manifest_async(&cfg.id, manifest).await?;
        }

        let configs_snap = {
            let mut guard = self.configs.write().await;
            if let Some(item) = guard.iter_mut().find(|c| c.id == cfg.id) {
                item.synced_count += uploaded as u64;
                item.conflict_count += conflicts.len() as u64;
                item.last_synced_at = Some(Utc::now().to_rfc3339());
                item.last_error = errors.first().cloned();
            }
            guard.clone()
        };
        self.persist_configs_async(configs_snap).await?;

        let result = WatchFolderSyncResult {
            folder_id: cfg.id,
            server_id: Some(cfg.server_id),
            ok: failed == 0,
            uploaded,
            deleted,
            skipped,
            failed,
            deferred_unstable,
            conflicts,
            errors,
        };
        if let Some(ref cb) = *self.event_callback.read().await {
            cb(result.clone());
        }
        Ok(result)
    }

    fn manifest_path(&self, id: &str) -> PathBuf {
        self.data_dir.join(format!("watch-manifest-{id}.json"))
    }

    async fn save_manifest_async(&self, id: &str, manifest: SyncManifestFile) -> EdgeResult<()> {
        let path = self.manifest_path(id);
        tokio::task::spawn_blocking(move || {
            let mut s = serde_json::to_string_pretty(&manifest)?;
            s.push('\n');
            atomic_write_private_file(&path, s.as_bytes())
        })
        .await
        .map_err(|e| EdgeError::WatchFolder(format!("save manifest task failed: {e}")))?
    }

    async fn persist_configs_async(&self, configs: Vec<WatchFolderConfig>) -> EdgeResult<()> {
        let config_path = self.config_path.clone();
        tokio::task::spawn_blocking(move || {
            let file = WatchFoldersFile {
                version: 1,
                folders: configs,
            };
            let mut s = serde_json::to_string_pretty(&file)?;
            s.push('\n');
            atomic_write_private_file(&config_path, s.as_bytes())
        })
        .await
        .map_err(|e| EdgeError::WatchFolder(format!("persist configs task failed: {e}")))?
    }
}

fn path_to_posix_cow(rel: &Path) -> std::borrow::Cow<'_, str> {
    match rel.to_str() {
        Some(s) if !s.contains('\\') && !s.starts_with("./") => std::borrow::Cow::Borrowed(s),
        _ => {
            let mut buf = String::new();
            for c in rel.components() {
                if let Component::Normal(s) = c {
                    if !buf.is_empty() {
                        buf.push('/');
                    }
                    buf.push_str(&s.to_string_lossy());
                }
            }
            std::borrow::Cow::Owned(buf)
        }
    }
}

/// Resolves a deleted/non-existent path relative to `real_root` by canonicalizing its
/// nearest existing ancestor (handling macOS `/var` -> `/private/var` symlink prefixes).
fn resolve_nonexistent_path_rel_to_root(raw_path: &Path, real_root: &Path) -> Option<PathBuf> {
    if let Ok(rel) = raw_path.strip_prefix(real_root) {
        return Some(rel.to_path_buf());
    }
    let mut tail_segments: Vec<&std::ffi::OsStr> = Vec::new();
    let mut cursor = raw_path;
    while let Some(name) = cursor.file_name() {
        tail_segments.push(name);
        let parent = cursor.parent()?;
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            let mut rebuilt = canon_parent;
            for seg in tail_segments.into_iter().rev() {
                rebuilt.push(seg);
            }
            return rebuilt.strip_prefix(real_root).ok().map(Path::to_path_buf);
        }
        cursor = parent;
    }
    None
}

/// Evaluates `.gitignore` and `.git/info/exclude` rules from `real_root` down to `rel_path`
/// so incremental sync obeys the same ignore rules as `WalkBuilder`.
fn is_gitignored_rel_path(real_root: &Path, rel_path: &Path) -> bool {
    let mut builder = GitignoreBuilder::new(real_root);
    let mut has_rules = false;

    let git_exclude = real_root.join(".git").join("info").join("exclude");
    if fs::symlink_metadata(&git_exclude).is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
    {
        let _ = builder.add(&git_exclude);
        has_rules = true;
    }

    let mut current_dir = real_root.to_path_buf();
    let root_gi = current_dir.join(".gitignore");
    if fs::symlink_metadata(&root_gi).is_ok_and(|m| !m.file_type().is_symlink() && m.is_file()) {
        let _ = builder.add(&root_gi);
        has_rules = true;
    }

    if let Some(parent) = rel_path.parent() {
        for comp in parent.components() {
            if let Component::Normal(seg) = comp {
                current_dir.push(seg);
                let gi = current_dir.join(".gitignore");
                if fs::symlink_metadata(&gi)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                {
                    let _ = builder.add(&gi);
                    has_rules = true;
                }
            }
        }
    }

    if !has_rules {
        return false;
    }
    let Ok(matcher) = builder.build() else {
        return false;
    };
    matcher
        .matched_path_or_any_parents(real_root.join(rel_path), false)
        .is_ignore()
}

fn load_manifest_from_path(p: &Path) -> EdgeResult<SyncManifestFile> {
    let raw = match read_regular_file_nofollow(p) {
        Ok(s) => s,
        Err(EdgeError::Io(ref e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SyncManifestFile {
                version: 1,
                files: BTreeMap::new(),
            });
        }
        Err(err) => return Err(err),
    };
    Ok(serde_json::from_str(&raw).unwrap_or(SyncManifestFile {
        version: 1,
        files: BTreeMap::new(),
    }))
}

fn validate_space_slug(raw: &str) -> EdgeResult<String> {
    let s = raw.trim();
    if s.is_empty()
        || s.len() > 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(EdgeError::WatchFolder(format!(
            "invalid space slug '{raw}'"
        )));
    }
    Ok(s.to_string())
}

fn normalize_remote_prefix(raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    assert_no_traversal_or_control_chars(trimmed)?;
    let normalized = trimmed
        .replace('\\', "/")
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/");
    Ok(normalized)
}

fn validate_watch_local_dir(raw_dir: &str) -> EdgeResult<PathBuf> {
    assert_no_traversal_or_control_chars(raw_dir)?;
    let resolved = fs::canonicalize(raw_dir.trim()).map_err(|e| {
        EdgeError::WatchFolder(format!("watch directory inaccessible '{raw_dir}': {e}"))
    })?;
    if resolved.parent().is_none() {
        return Err(EdgeError::WatchFolder(
            "refusing to watch filesystem root".to_string(),
        ));
    }
    if !resolved.is_dir() {
        return Err(EdgeError::WatchFolder(format!(
            "watch path is not a directory: '{raw_dir}'"
        )));
    }
    for comp in resolved.components() {
        if let Component::Normal(s) = comp {
            let seg = s.to_string_lossy();
            if is_sensitive_path_segment(&seg)
                || seg.eq_ignore_ascii_case(".git")
                || seg.eq_ignore_ascii_case("node_modules")
            {
                return Err(EdgeError::WatchFolder(format!(
                    "refusing to watch sensitive/noisy directory segment '{seg}'"
                )));
            }
        }
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    struct RecordingUploader {
        uploads: Mutex<Vec<UploadPayload>>,
    }

    impl WatchUploader for RecordingUploader {
        fn upload<'a>(&'a self, payload: UploadPayload) -> BoxFuture<'a, EdgeResult<()>> {
            Box::pin(async move {
                self.uploads.lock().await.push(payload);
                Ok(())
            })
        }
    }

    #[test]
    fn hard_blacklist_blocks_sensitive_files_and_dirs() {
        assert!(should_hard_ignore_rel_path(Path::new(".env")));
        assert!(should_hard_ignore_rel_path(Path::new(".env.local")));
        assert!(should_hard_ignore_rel_path(Path::new(".ssh/id_ed25519")));
        assert!(should_hard_ignore_rel_path(Path::new(".master.key")));
        assert!(should_hard_ignore_rel_path(Path::new(".git/config")));
        assert!(should_hard_ignore_rel_path(Path::new(
            "sub/certs/server.pem"
        )));
        assert!(!should_hard_ignore_rel_path(Path::new(
            "docs/architecture.md"
        )));
    }

    #[tokio::test]
    async fn watch_folder_incremental_blake3_fastcdc_sync_and_non_overridable_blacklist() {
        let data_dir = tempdir().unwrap();
        let watch_dir = tempdir().unwrap();

        // Even if .gitignore explicitly negates .env and .master.key, they MUST be blocked!
        fs::write(
            watch_dir.path().join(".gitignore"),
            "!.env\n!.master.key\nignored.log\n",
        )
        .unwrap();
        fs::write(watch_dir.path().join(".env"), "SECRET_KEY=topsecret").unwrap();
        fs::write(watch_dir.path().join(".master.key"), "deadbeef").unwrap();
        fs::create_dir_all(watch_dir.path().join(".ssh")).unwrap();
        fs::write(watch_dir.path().join(".ssh/id_rsa"), "PRIVATE KEY").unwrap();
        fs::create_dir_all(watch_dir.path().join(".git")).unwrap();
        fs::write(watch_dir.path().join(".git/config"), "[core]\n").unwrap();
        fs::write(watch_dir.path().join("ignored.log"), "noise").unwrap();

        // Valid files (including a >64KiB buffer to exercise FastCDC chunking)
        fs::write(watch_dir.path().join("README.md"), "# FDBase Notes\n").unwrap();
        let big_doc = vec![b'A'; 128 * 1024];
        fs::write(watch_dir.path().join("large.txt"), &big_doc).unwrap();

        let uploader = Arc::new(RecordingUploader {
            uploads: Mutex::new(Vec::new()),
        });
        let mgr = WatchFolderManager::open(data_dir.path(), uploader.clone()).unwrap();
        let folder = mgr
            .add(AddWatchFolderInput {
                server_id: "srv-1".to_string(),
                local_dir: watch_dir.path().to_string_lossy().to_string(),
                space_slug: "team-kb".to_string(),
                remote_prefix: "synced".to_string(),
                enabled: Some(false),
                ..Default::default()
            })
            .await
            .unwrap();

        // First sync: uploads README.md and large.txt; skips all blacklisted & gitignored files.
        let r1 = mgr.sync_folder(&folder.id).await.unwrap();
        assert!(r1.ok);
        assert_eq!(r1.uploaded, 2);
        {
            let ups = uploader.uploads.lock().await;
            let paths: Vec<&str> = ups.iter().map(|u| u.rel_path.as_str()).collect();
            assert!(paths.contains(&"synced/README.md"));
            assert!(paths.contains(&"synced/large.txt"));
            assert!(!paths.iter().any(|p| p.contains(".env")
                || p.contains(".ssh")
                || p.contains(".master.key")
                || p.contains(".git")));
            let large = ups
                .iter()
                .find(|u| u.rel_path == "synced/large.txt")
                .unwrap();
            assert!(!large.fingerprint.chunk_hashes.is_empty());
        }

        // Second sync with zero changes -> 0 uploaded (deduped via persisted BLAKE3 manifest)
        let r2 = mgr.sync_folder(&folder.id).await.unwrap();
        assert_eq!(r2.uploaded, 0);

        // Modify README.md -> exactly 1 file uploaded
        fs::write(watch_dir.path().join("README.md"), "# FDBase Notes v2\n").unwrap();
        let r3 = mgr.sync_folder(&folder.id).await.unwrap();
        assert_eq!(r3.uploaded, 1);
    }

    #[tokio::test]
    async fn streaming_fingerprint_matches_in_memory_blake3_fastcdc() {
        let dir = tempdir().unwrap();
        // Test empty, small (<16KiB), medium (200KiB), and multi-chunk (1.5MiB) files
        let sizes = [0usize, 128, 16 * 1024, 200 * 1024, 1536 * 1024];
        for (idx, &len) in sizes.iter().enumerate() {
            let mut data = vec![0u8; len];
            // Deterministic pseudo-random pattern so FastCDC finds real content cutpoints
            let mut state: u64 = 0x9e37_79b9_7f4a_7c15 ^ (idx as u64);
            for b in &mut data {
                state = state
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                *b = (state >> 56) as u8;
            }
            let p = dir.path().join(format!("sample-{idx}.bin"));
            fs::write(&p, &data).unwrap();

            let expected = fingerprint_bytes_blake3_fastcdc(&data);
            let actual = fingerprint_file_streaming(&p).await.unwrap();
            assert_eq!(actual, expected, "mismatch for size={len}");
        }
    }

    #[tokio::test]
    async fn watch_folder_zero_byte_read_fast_path_on_unchanged_directory() {
        let data_dir = tempdir().unwrap();
        let watch_dir = tempdir().unwrap();

        // Populate 150 files (~1.5 MiB total) to benchmark & verify zero-byte-read fast path
        let payload = vec![b'X'; 10 * 1024];
        for i in 0..150 {
            fs::write(watch_dir.path().join(format!("doc-{i:03}.md")), &payload).unwrap();
        }

        let uploader = Arc::new(RecordingUploader {
            uploads: Mutex::new(Vec::new()),
        });
        let mgr = WatchFolderManager::open(data_dir.path(), uploader.clone()).unwrap();
        let folder = mgr
            .add(AddWatchFolderInput {
                server_id: "srv-fast".to_string(),
                local_dir: watch_dir.path().to_string_lossy().to_string(),
                space_slug: "perf-kb".to_string(),
                remote_prefix: String::new(),
                enabled: Some(false),
                ..Default::default()
            })
            .await
            .unwrap();

        // Cold sync hashes & uploads all 150 files
        let r1 = mgr.sync_folder(&folder.id).await.unwrap();
        assert!(r1.ok);
        assert_eq!(r1.uploaded, 150);
        assert_eq!(mgr.last_sync_bytes_hashed(), 150 * 10 * 1024);

        // Warm unchanged sync MUST read 0 bytes via (mtime, size, inode) fast path
        let started = std::time::Instant::now();
        let r2 = mgr.sync_folder(&folder.id).await.unwrap();
        let elapsed = started.elapsed();
        assert!(r2.ok);
        assert_eq!(r2.uploaded, 0);
        assert_eq!(
            mgr.last_sync_bytes_hashed(),
            0,
            "unchanged dir must read 0 bytes"
        );
        assert_eq!(mgr.last_sync_fast_path_skips(), 150);
        assert!(
            elapsed < Duration::from_secs(1),
            "unchanged 150-file sync should be sub-second, took {elapsed:?}"
        );

        // Mutating 1 file reads & uploads ONLY that 1 file
        fs::write(watch_dir.path().join("doc-042.md"), b"updated content").unwrap();
        let r3 = mgr.sync_folder(&folder.id).await.unwrap();
        assert_eq!(r3.uploaded, 1);
        assert_eq!(mgr.last_sync_fast_path_skips(), 149);
        assert_eq!(mgr.last_sync_bytes_hashed(), 15);
    }

    #[tokio::test]
    async fn space_vfs_uploader_streaming_multipart_concurrent_upload() {
        use axum::Router;
        use axum::extract::{Path as AxumPath, State};
        use axum::routing::{delete, get, post};

        struct MockState {
            uploads: Mutex<Vec<Vec<u8>>>,
            deleted_ids: Mutex<Vec<String>>,
        }

        let state = Arc::new(MockState {
            uploads: Mutex::new(Vec::new()),
            deleted_ids: Mutex::new(Vec::new()),
        });

        let app = Router::new()
            .route(
                "/api/v1/spaces",
                get(|| async {
                    axum::Json(serde_json::json!([
                        { "id": "sp-team-uuid", "slug": "team", "is_default": true }
                    ]))
                }),
            )
            .route(
                "/api/v1/kb/upload",
                post(
                    |State(st): State<Arc<MockState>>, body: bytes::Bytes| async move {
                        st.uploads.lock().await.push(body.to_vec());
                        (
                            axum::http::StatusCode::CREATED,
                            axum::Json(serde_json::json!({ "id": "doc-stream-1" })),
                        )
                    },
                ),
            )
            .route(
                "/api/v1/kb/documents/{id}",
                delete(
                    |State(st): State<Arc<MockState>>, AxumPath(id): AxumPath<String>| async move {
                        st.deleted_ids.lock().await.push(id);
                        axum::http::StatusCode::NO_CONTENT
                    },
                ),
            )
            .with_state(Arc::clone(&state));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 512 KiB + 123 bytes streamed via O_NOFOLLOW multipart/form-data to POST /api/v1/kb/upload
        let dir = tempdir().unwrap();
        let file_path = dir.path().join("big-stream.bin");
        let original: Vec<u8> = (0..(512 * 1024 + 123)).map(|i| (i % 251) as u8).collect();
        fs::write(&file_path, &original).unwrap();
        let fp = fingerprint_file_streaming(&file_path).await.unwrap();

        let client = crate::discovery::build_loopback_http_client(Duration::from_secs(10)).unwrap();
        let uploader = SpaceVfsUploader::new(client, format!("http://{addr}"), Some("tok".into()));
        uploader
            .upload_file(StreamingUploadMeta {
                server_id: "srv-1".into(),
                space_slug: "team".into(),
                rel_path: "big-stream.bin".into(),
                mime_type: "application/octet-stream".into(),
                fingerprint: fp,
                previous_blake3_hex: None,
                local_path: file_path,
            })
            .await
            .unwrap();

        let uploads = state.uploads.lock().await;
        assert_eq!(uploads.len(), 1);
        assert!(
            uploads[0]
                .windows(b"sp-team-uuid".len())
                .any(|w| w == b"sp-team-uuid")
        );
        assert!(
            uploads[0]
                .windows(original.len())
                .any(|w| w == original.as_slice())
        );
        drop(uploads);

        // Delete propagates to DELETE /api/v1/kb/documents/doc-stream-1
        uploader
            .delete_remote("srv-1", "team", "big-stream.bin", None)
            .await
            .unwrap();
        assert_eq!(
            state.deleted_ids.lock().await.as_slice(),
            &["doc-stream-1".to_string()]
        );

        srv_handle.abort();
    }

    #[test]
    fn detect_mime_type_case_insensitive_zero_alloc_paths() {
        assert_eq!(
            detect_mime_type(Path::new("README.MD")),
            "text/markdown; charset=utf-8"
        );
        assert_eq!(
            detect_mime_type(Path::new("App.TSX")),
            "text/typescript; charset=utf-8"
        );
        assert_eq!(detect_mime_type(Path::new("photo.JPEG")), "image/jpeg");
        assert_eq!(
            detect_mime_type(Path::new("archive.ZIP")),
            "application/zip"
        );
        assert_eq!(
            detect_mime_type(Path::new("no_extension")),
            "application/octet-stream"
        );
        assert_eq!(detect_mime_type(Path::new("clip.OGG")), "audio/ogg");
        assert_eq!(detect_mime_type(Path::new("clip.OPUS")), "audio/opus");
        assert_eq!(detect_mime_type(Path::new("memo.M4A")), "audio/mp4");
        assert_eq!(
            detect_mime_type(Path::new("weird.superlongext123")),
            "application/octet-stream"
        );
    }

    #[tokio::test]
    async fn audio_import_watch_folder_relaxes_50mib_cap_filters_audio_and_dedups() {
        let data_dir = tempdir().unwrap();
        let usb_dir = tempdir().unwrap();

        // Populate a simulated USB voice recorder volume: large audio file, ogg clip, non-audio readme, secret .env
        let large_wav = vec![0x42u8; 256 * 1024]; // 256 KiB (exceeds general 4 KiB test cap below)
        fs::write(usb_dir.path().join("REC_20261225.WAV"), &large_wav).unwrap();
        fs::write(usb_dir.path().join("standup.ogg"), b"OggSfakeopus").unwrap();
        fs::write(usb_dir.path().join("README.txt"), "vendor manual").unwrap();
        fs::write(usb_dir.path().join(".env"), "SECRET=never").unwrap();

        let uploader = Arc::new(RecordingUploader {
            uploads: Mutex::new(Vec::new()),
        });
        // Configure a tight 4 KiB general cap to verify AudioImport relaxes it to 2 GiB automatically
        let mgr = WatchFolderManager::open_with_options(
            data_dir.path(),
            uploader.clone(),
            Duration::from_millis(50),
            4 * 1024,
        )
        .unwrap();

        let audio_folder = mgr
            .add(AddWatchFolderInput {
                server_id: "srv-usb".into(),
                local_dir: usb_dir.path().to_string_lossy().into(),
                space_slug: "personal-demo".into(),
                remote_prefix: ".meetings/usb-import".into(),
                enabled: Some(false),
                sync_mode: WatchFolderSyncMode::AudioImport,
                max_file_bytes: None,
                stability_window_ms: None,
            })
            .await
            .unwrap();

        assert_eq!(audio_folder.sync_mode, WatchFolderSyncMode::AudioImport);
        assert_eq!(
            audio_folder.effective_max_file_bytes(DEFAULT_MAX_WATCH_FILE_BYTES),
            DEFAULT_MAX_AUDIO_WATCH_FILE_BYTES
        );
        assert!(
            audio_folder.effective_max_file_bytes(DEFAULT_MAX_WATCH_FILE_BYTES)
                > DEFAULT_MAX_WATCH_FILE_BYTES
        );

        let r1 = mgr.sync_folder(&audio_folder.id).await.unwrap();
        assert!(r1.ok);
        assert_eq!(
            r1.uploaded, 2,
            "must upload only audio files (.WAV and .ogg) even above general cap"
        );
        {
            let ups = uploader.uploads.lock().await;
            let paths: Vec<&str> = ups.iter().map(|u| u.rel_path.as_str()).collect();
            assert!(paths.contains(&".meetings/usb-import/REC_20261225.WAV"));
            assert!(paths.contains(&".meetings/usb-import/standup.ogg"));
            assert!(!paths.iter().any(|p| p.contains("README.txt")));
            assert!(!paths.iter().any(|p| p.contains(".env")));
            let wav_up = ups
                .iter()
                .find(|u| u.rel_path.ends_with("REC_20261225.WAV"))
                .unwrap();
            assert_eq!(wav_up.mime_type, "audio/wav");
            assert_eq!(wav_up.fingerprint.size_bytes, large_wav.len() as u64);
        }

        // Second sync on identical USB recorder files -> 0 uploads (BLAKE3 + stat fast-path dedup)
        let r2 = mgr.sync_folder(&audio_folder.id).await.unwrap();
        assert!(r2.ok);
        assert_eq!(r2.uploaded, 0);
    }

    #[test]
    fn detect_mime_and_preset_cover_tencent_meeting_recordings() {
        assert_eq!(
            detect_mime_type(Path::new("minutes.DOCX")),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(
            detect_mime_type(Path::new("captions.srt")),
            "application/x-subrip; charset=utf-8"
        );
        assert_eq!(
            detect_mime_type(Path::new("captions.VTT")),
            "text/vtt; charset=utf-8"
        );
        assert_eq!(detect_mime_type(Path::new("recording.MP4")), "video/mp4");
        assert!(is_supported_audio_file(Path::new("meeting.mp4")));
        assert!(is_transcoding_media_file(Path::new("meeting.MP4")));
        assert!(!is_transcoding_media_file(Path::new("notes.md")));
        assert_eq!(DEFAULT_MEDIA_STABILITY_WINDOW_MS, 3_000);

        let fake_home = tempdir().unwrap();
        let expected = fake_home
            .path()
            .join("Documents")
            .join("TencentMeeting")
            .join("Recordings");
        assert_eq!(
            tencent_meeting_recordings_dir_for_home(fake_home.path()),
            expected
        );
        let p_missing = tencent_meeting_watch_preset_for_home(fake_home.path());
        assert!(!p_missing.exists);
        assert_eq!(p_missing.sync_mode, WatchFolderSyncMode::AudioImport);
        assert_eq!(
            p_missing.stability_window_ms,
            DEFAULT_MEDIA_STABILITY_WINDOW_MS
        );
        assert_eq!(
            p_missing.default_remote_prefix,
            TENCENT_MEETING_DEFAULT_REMOTE_PREFIX
        );

        fs::create_dir_all(&expected).unwrap();
        let p_exists = tencent_meeting_watch_preset_for_home(fake_home.path());
        assert!(p_exists.exists);
    }

    #[tokio::test]
    async fn mp4_stability_debounce_defers_mid_write_and_uploads_after_settled() {
        let data_dir = tempdir().unwrap();
        let rec_dir = tempdir().unwrap();
        let mp4_path = rec_dir.path().join("tencent-meeting-2026.mp4");

        let uploader = Arc::new(RecordingUploader {
            uploads: Mutex::new(Vec::new()),
        });
        let mgr = WatchFolderManager::open(data_dir.path(), uploader.clone()).unwrap();
        let folder = mgr
            .add(AddWatchFolderInput {
                server_id: "srv-tm".into(),
                local_dir: rec_dir.path().to_string_lossy().into(),
                space_slug: "personal".into(),
                remote_prefix: TENCENT_MEETING_DEFAULT_REMOTE_PREFIX.into(),
                enabled: Some(false),
                sync_mode: WatchFolderSyncMode::AudioImport,
                max_file_bytes: None,
                stability_window_ms: Some(400),
            })
            .await
            .unwrap();

        // Default mp4 stability window without explicit override is 3,000ms.
        let mut default_cfg = folder.clone();
        default_cfg.stability_window_ms = None;
        assert_eq!(
            default_cfg.effective_stability_window(&mp4_path),
            Duration::from_millis(3_000)
        );

        // Pass 1: freshly created .mp4 must be deferred (not uploaded mid-write).
        fs::write(&mp4_path, b"ftypmp42-part1").unwrap();
        let r1 = mgr.sync_folder(&folder.id).await.unwrap();
        assert!(r1.ok);
        assert_eq!(r1.uploaded, 0);
        assert_eq!(r1.deferred_unstable, 1);

        // Simulate active transcoding appending more bytes before stability window expires.
        tokio::time::sleep(Duration::from_millis(50)).await;
        fs::write(&mp4_path, b"ftypmp42-part1-part2-transcoding").unwrap();
        let r2 = mgr.sync_folder(&folder.id).await.unwrap();
        assert_eq!(r2.uploaded, 0);
        assert_eq!(r2.deferred_unstable, 1);

        // Wait past the 400ms stability window without writing -> file is now stable & uploaded.
        tokio::time::sleep(Duration::from_millis(450)).await;
        let r3 = mgr.sync_folder(&folder.id).await.unwrap();
        assert!(r3.ok);
        assert_eq!(r3.uploaded, 1);
        assert_eq!(r3.deferred_unstable, 0);
        let ups = uploader.uploads.lock().await;
        assert_eq!(ups.len(), 1);
        assert_eq!(ups[0].mime_type, "video/mp4");
        assert_eq!(
            ups[0].rel_path,
            "meetings/tencent-recordings/tencent-meeting-2026.mp4"
        );
    }
}
