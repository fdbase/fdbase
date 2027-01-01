//! Capability-hardened workspace filesystem handles backed by `cap-std`.
//!
//! Every handle opens a real OS directory descriptor (`cap_std::fs::Dir`) ONLY after
//! `FolderTrustStore` verifies explicit trust on the target directory. Subsequent reads,
//! writes, stats, and directory listings operate strictly relative to that open directory
//! descriptor (preventing symlink escapes and `..` TOCTOU races at the kernel boundary)
//! AND enforce `edge-core`'s hardcoded sensitive-credential path segment denylist.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};
use edge_core::task_executor::{
    DEFAULT_MAX_FILE_BYTES, assert_not_sensitive_path, is_sensitive_path_segment,
};

/// Hard ceiling on single-file reads/writes through a workspace capability handle (4 MiB).
pub const MAX_WORKSPACE_IO_BYTES: usize = 4 * 1024 * 1024;

/// Error returned by `WorkspaceCapabilityPool`.
#[derive(Debug, Clone)]
pub struct WorkspaceCapError {
    pub code: &'static str,
    pub message: String,
}

impl WorkspaceCapError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for WorkspaceCapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for WorkspaceCapError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHandleInfo {
    pub handle_id: String,
    pub root_path: String,
    pub trust_level: FolderTrustLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileReadResult {
    pub rel_path: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub encoding: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirEntry {
    pub name: String,
    pub path: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub is_file: bool,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<String>,
}

struct WorkspaceSlot {
    root_path: PathBuf,
    trust_level: FolderTrustLevel,
    dir: Dir,
}

/// Thread-safe registry of active `cap-std` workspace directory handles.
#[derive(Default)]
pub struct WorkspaceCapabilityPool {
    slots: RwLock<HashMap<String, WorkspaceSlot>>,
}

impl WorkspaceCapabilityPool {
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens a capability handle for `root_path` iff `trust_store` grants at least `ReadOnly`.
    pub fn open(
        &self,
        trust_store: &FolderTrustStore,
        root_path: impl AsRef<Path>,
    ) -> Result<WorkspaceHandleInfo, WorkspaceCapError> {
        let entry = trust_store
            .check_access(root_path.as_ref(), FolderTrustLevel::ReadOnly)
            .map_err(|e| WorkspaceCapError::new("FOLDER_NOT_TRUSTED", e.to_string()))?;
        let canonical = std::fs::canonicalize(root_path.as_ref()).map_err(|e| {
            WorkspaceCapError::new(
                "WORKSPACE_OPEN_FAILED",
                format!("failed to canonicalize root: {e}"),
            )
        })?;
        let level = entry.trust_level;
        let dir = Dir::open_ambient_dir(&canonical, ambient_authority()).map_err(|e| {
            WorkspaceCapError::new(
                "WORKSPACE_OPEN_FAILED",
                format!("failed to open capability handle: {e}"),
            )
        })?;
        let handle_id = format!("ws-{}", Uuid::new_v4().simple());
        let info = WorkspaceHandleInfo {
            handle_id: handle_id.clone(),
            root_path: canonical.to_string_lossy().to_string(),
            trust_level: level,
        };
        let mut guard = self.slots.write().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        guard.insert(
            handle_id,
            WorkspaceSlot {
                root_path: canonical,
                trust_level: level,
                dir,
            },
        );
        Ok(info)
    }

    /// Resolves either an existing `ws-*` handle ID or opens/reuses a `cap-std` handle
    /// for a trusted `root_path` (verifying `FolderTrustStore` every time).
    pub fn resolve_handle(
        &self,
        trust_store: &FolderTrustStore,
        handle_or_root: &str,
    ) -> Result<String, WorkspaceCapError> {
        let trimmed = handle_or_root.trim();
        if trimmed.starts_with("ws-") {
            let root_for_handle = {
                let guard = self.slots.read().map_err(|_| {
                    WorkspaceCapError::new(
                        "INTERNAL_LOCK",
                        "workspace capability pool lock poisoned",
                    )
                })?;
                guard
                    .get(trimmed)
                    .map(|s| (s.root_path.clone(), s.trust_level))
            };
            if let Some((root_path, cached_level)) = root_for_handle {
                match trust_store.check_access(&root_path, FolderTrustLevel::ReadOnly) {
                    Ok(entry) if entry.trust_level >= cached_level => {
                        return Ok(trimmed.to_string());
                    }
                    Ok(_) => {
                        let _ = self.close(trimmed);
                        return Ok(self.open(trust_store, &root_path)?.handle_id);
                    }
                    Err(err) => {
                        let _ = self.close(trimmed);
                        return Err(WorkspaceCapError::new(
                            "FOLDER_NOT_TRUSTED",
                            err.to_string(),
                        ));
                    }
                }
            }
        }
        let entry = trust_store
            .check_access(Path::new(trimmed), FolderTrustLevel::ReadOnly)
            .map_err(|e| WorkspaceCapError::new("FOLDER_NOT_TRUSTED", e.to_string()))?;
        let canonical = std::fs::canonicalize(trimmed).map_err(|e| {
            WorkspaceCapError::new(
                "WORKSPACE_OPEN_FAILED",
                format!("failed to canonicalize root: {e}"),
            )
        })?;
        let level = entry.trust_level;
        {
            let guard = self.slots.read().map_err(|_| {
                WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
            })?;
            if let Some((id, _)) = guard
                .iter()
                .find(|(_, s)| s.root_path == canonical && s.trust_level == level)
            {
                return Ok(id.clone());
            }
        }
        Ok(self.open(trust_store, &canonical)?.handle_id)
    }

    /// Evicts any open `ws-*` handle whose root is no longer trusted or whose cached trust level
    /// exceeds the current live level in `trust_store` (e.g. after `trust_revoke` or `trust_grant`
    /// downgrade).
    pub fn sync_with_trust_store(&self, trust_store: &FolderTrustStore) -> usize {
        let Ok(mut guard) = self.slots.write() else {
            return 0;
        };
        let before = guard.len();
        guard.retain(|_, slot| {
            matches!(
                trust_store.check_access(&slot.root_path, FolderTrustLevel::ReadOnly),
                Ok(entry) if entry.trust_level >= slot.trust_level
            )
        });
        before.saturating_sub(guard.len())
    }

    /// Closes an open capability handle, immediately dropping its OS directory FD.
    pub fn close(&self, handle_id: &str) -> Result<bool, WorkspaceCapError> {
        let mut guard = self.slots.write().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        Ok(guard.remove(handle_id).is_some())
    }

    /// Closes all active capability handles (called during shutdown).
    pub fn close_all(&self) {
        if let Ok(mut guard) = self.slots.write() {
            guard.clear();
        }
    }

    /// Lists all open capability handles.
    pub fn list_handles(&self) -> Result<Vec<WorkspaceHandleInfo>, WorkspaceCapError> {
        let guard = self.slots.read().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        Ok(guard
            .iter()
            .map(|(id, slot)| WorkspaceHandleInfo {
                handle_id: id.clone(),
                root_path: slot.root_path.to_string_lossy().to_string(),
                trust_level: slot.trust_level,
            })
            .collect())
    }

    /// Re-verifies live trust for `handle_id`, immediately evicting stale handles on revoke or downgrade.
    fn verify_handle_trust(
        &self,
        trust_store: &FolderTrustStore,
        handle_id: &str,
        required_level: FolderTrustLevel,
    ) -> Result<(), WorkspaceCapError> {
        let (root_path, cached_level) = {
            let guard = self.slots.read().map_err(|_| {
                WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
            })?;
            let slot = guard.get(handle_id).ok_or_else(|| {
                WorkspaceCapError::new(
                    "HANDLE_NOT_FOUND",
                    format!("unknown workspace handle '{handle_id}'"),
                )
            })?;
            (slot.root_path.clone(), slot.trust_level)
        };
        let live_entry = match trust_store.check_access(&root_path, FolderTrustLevel::ReadOnly) {
            Ok(entry) => entry,
            Err(err) => {
                let _ = self.close(handle_id);
                return Err(WorkspaceCapError::new(
                    "FOLDER_NOT_TRUSTED",
                    err.to_string(),
                ));
            }
        };
        if live_entry.trust_level < cached_level {
            let _ = self.close(handle_id);
        }
        if cached_level < required_level || live_entry.trust_level < required_level {
            return Err(WorkspaceCapError::new(
                "PERMISSION_DENIED",
                "workspace handle is read_only; grant standard or full_agent trust to write",
            ));
        }
        Ok(())
    }

    /// Reads a file strictly inside the capability handle with sensitive-segment enforcement.
    pub fn read_file(
        &self,
        trust_store: &FolderTrustStore,
        handle_id: &str,
        rel_path: &str,
        max_bytes: Option<usize>,
    ) -> Result<WorkspaceFileReadResult, WorkspaceCapError> {
        let clean = validate_relative_path(rel_path, false)?;
        self.verify_handle_trust(trust_store, handle_id, FolderTrustLevel::ReadOnly)?;
        let cap = max_bytes
            .unwrap_or(DEFAULT_MAX_FILE_BYTES)
            .clamp(1, MAX_WORKSPACE_IO_BYTES);
        let guard = self.slots.read().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        let slot = guard.get(handle_id).ok_or_else(|| {
            WorkspaceCapError::new(
                "HANDLE_NOT_FOUND",
                format!("unknown workspace handle '{handle_id}'"),
            )
        })?;
        check_symlink_safety(&slot.dir, &clean)?;
        let mut file = slot.dir.open(&clean).map_err(|e| {
            WorkspaceCapError::new(
                "WORKSPACE_READ_FAILED",
                format!("failed to open '{}': {e}", clean.display()),
            )
        })?;
        let meta = file.metadata().map_err(|e| {
            WorkspaceCapError::new("WORKSPACE_STAT_FAILED", format!("stat failed: {e}"))
        })?;
        if !meta.is_file() {
            return Err(WorkspaceCapError::new(
                "NOT_A_FILE",
                format!("'{}' is not a regular file", clean.display()),
            ));
        }

        let mut buf = Vec::with_capacity((meta.len() as usize).min(cap));
        let mut limited = (&mut file).take((cap as u64).saturating_add(1));
        limited.read_to_end(&mut buf).map_err(|e| {
            WorkspaceCapError::new("WORKSPACE_READ_FAILED", format!("read failed: {e}"))
        })?;
        let truncated = buf.len() > cap;
        if truncated {
            buf.truncate(cap);
        }
        let sha256 = hex::encode(Sha256::digest(&buf));
        let (encoding, content) = match String::from_utf8(buf) {
            Ok(utf8) => ("utf8".to_string(), utf8),
            Err(err) => ("base64".to_string(), BASE64.encode(err.into_bytes())),
        };
        Ok(WorkspaceFileReadResult {
            rel_path: clean.to_string_lossy().to_string(),
            size_bytes: meta.len(),
            sha256,
            encoding,
            content,
            truncated,
        })
    }

    /// Writes a file strictly inside the capability handle (requires `Standard` or `FullAgent` trust).
    pub fn write_file(
        &self,
        trust_store: &FolderTrustStore,
        handle_id: &str,
        rel_path: &str,
        content: &str,
        is_base64: bool,
    ) -> Result<u64, WorkspaceCapError> {
        let clean = validate_relative_path(rel_path, false)?;
        let bytes = if is_base64 {
            BASE64.decode(content).map_err(|e| {
                WorkspaceCapError::new("INVALID_BASE64", format!("invalid base64 payload: {e}"))
            })?
        } else {
            content.as_bytes().to_vec()
        };
        if bytes.len() > MAX_WORKSPACE_IO_BYTES {
            return Err(WorkspaceCapError::new(
                "PAYLOAD_TOO_LARGE",
                format!("write exceeds {MAX_WORKSPACE_IO_BYTES} byte limit"),
            ));
        }
        self.verify_handle_trust(trust_store, handle_id, FolderTrustLevel::Standard)?;

        let guard = self.slots.read().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        let slot = guard.get(handle_id).ok_or_else(|| {
            WorkspaceCapError::new(
                "HANDLE_NOT_FOUND",
                format!("unknown workspace handle '{handle_id}'"),
            )
        })?;
        check_symlink_safety(&slot.dir, &clean)?;
        if let Some(parent) = clean.parent()
            && !parent.as_os_str().is_empty()
        {
            slot.dir.create_dir_all(parent).map_err(|e| {
                WorkspaceCapError::new(
                    "WORKSPACE_WRITE_FAILED",
                    format!("failed to create parent dirs: {e}"),
                )
            })?;
            check_symlink_safety(&slot.dir, &clean)?;
        }
        let mut file = slot.dir.create(&clean).map_err(|e| {
            WorkspaceCapError::new(
                "WORKSPACE_WRITE_FAILED",
                format!("failed to create '{}': {e}", clean.display()),
            )
        })?;
        file.write_all(&bytes).map_err(|e| {
            WorkspaceCapError::new("WORKSPACE_WRITE_FAILED", format!("write failed: {e}"))
        })?;
        file.sync_all().map_err(|e| {
            WorkspaceCapError::new("WORKSPACE_WRITE_FAILED", format!("fsync failed: {e}"))
        })?;
        Ok(bytes.len() as u64)
    }

    /// Lists entries inside a directory strictly confined to the capability handle.
    pub fn list_dir(
        &self,
        trust_store: &FolderTrustStore,
        handle_id: &str,
        rel_path: Option<&str>,
    ) -> Result<Vec<WorkspaceDirEntry>, WorkspaceCapError> {
        let clean = match rel_path
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != ".")
        {
            Some(p) => Some(validate_relative_path(p, true)?),
            None => None,
        };
        self.verify_handle_trust(trust_store, handle_id, FolderTrustLevel::ReadOnly)?;
        let guard = self.slots.read().map_err(|_| {
            WorkspaceCapError::new("INTERNAL_LOCK", "workspace capability pool lock poisoned")
        })?;
        let slot = guard.get(handle_id).ok_or_else(|| {
            WorkspaceCapError::new(
                "HANDLE_NOT_FOUND",
                format!("unknown workspace handle '{handle_id}'"),
            )
        })?;
        if let Some(sub) = &clean {
            check_symlink_safety(&slot.dir, sub)?;
        }
        let entries = match &clean {
            Some(sub) => slot.dir.read_dir(sub),
            None => slot.dir.entries(),
        }
        .map_err(|e| {
            WorkspaceCapError::new("WORKSPACE_LIST_FAILED", format!("list_dir failed: {e}"))
        })?;

        let mut out = Vec::new();
        for item in entries {
            let Ok(entry) = item else { continue };
            let name = entry.file_name().to_string_lossy().to_string();
            if is_sensitive_path_segment(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let rel_pb = match &clean {
                Some(sub) => sub.join(&name),
                None => PathBuf::from(&name),
            };
            if assert_not_sensitive_path(&rel_pb).is_err() {
                continue;
            }
            let meta = entry.metadata().ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let rel = rel_pb.to_string_lossy().to_string();
            out.push(WorkspaceDirEntry {
                name,
                path: rel.clone(),
                rel_path: rel,
                is_dir: ft.is_dir(),
                is_file: ft.is_file(),
                size_bytes,
                modified_at: None,
            });
        }
        out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Ok(out)
    }
}

fn check_symlink_safety(dir: &Dir, rel: &Path) -> Result<(), WorkspaceCapError> {
    let comps: Vec<Component<'_>> = rel.components().collect();
    let mut prefix = PathBuf::new();
    for (idx, comp) in comps.iter().enumerate() {
        if let Component::Normal(seg) = comp {
            prefix.push(seg);
            if let Ok(meta) = dir.symlink_metadata(&prefix)
                && meta.file_type().is_symlink()
            {
                let target = dir.read_link_contents(&prefix).map_err(|e| {
                    WorkspaceCapError::new(
                        "SYMLINK_ESCAPE",
                        format!(
                            "blocked symlink '{}' inside workspace: {e}",
                            prefix.display()
                        ),
                    )
                })?;
                if target.is_absolute()
                    || target
                        .components()
                        .any(|c| matches!(c, Component::ParentDir))
                {
                    return Err(WorkspaceCapError::new(
                        "SYMLINK_ESCAPE",
                        format!(
                            "symlink '{}' points outside sandboxed workspace",
                            prefix.display()
                        ),
                    ));
                }
                assert_not_sensitive_path(&target)
                    .map_err(|e| WorkspaceCapError::new("SENSITIVE_PATH_BLOCKED", e.to_string()))?;
                let mut combined = target;
                for rem in &comps[idx + 1..] {
                    combined.push(rem.as_os_str());
                }
                assert_not_sensitive_path(&combined)
                    .map_err(|e| WorkspaceCapError::new("SENSITIVE_PATH_BLOCKED", e.to_string()))?;
            }
        }
    }
    Ok(())
}

fn validate_relative_path(raw: &str, allow_empty: bool) -> Result<PathBuf, WorkspaceCapError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if allow_empty {
            return Ok(PathBuf::new());
        }
        return Err(WorkspaceCapError::new(
            "INVALID_PATH",
            "relative path must not be empty",
        ));
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(WorkspaceCapError::new(
            "INVALID_PATH",
            "path contains disallowed control characters",
        ));
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(WorkspaceCapError::new(
            "PATH_TRAVERSAL",
            "absolute paths are forbidden inside workspace capability handles",
        ));
    }
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if is_sensitive_path_segment(&s) {
                    return Err(WorkspaceCapError::new(
                        "SENSITIVE_PATH_BLOCKED",
                        format!("access to sensitive path segment '{s}' is forbidden"),
                    ));
                }
                clean.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(WorkspaceCapError::new(
                    "PATH_TRAVERSAL",
                    "path traversal is forbidden inside workspace capability handles",
                ));
            }
        }
    }
    if !clean.as_os_str().is_empty() {
        assert_not_sensitive_path(&clean)
            .map_err(|e| WorkspaceCapError::new("SENSITIVE_PATH_BLOCKED", e.to_string()))?;
    } else if !allow_empty {
        return Err(WorkspaceCapError::new(
            "INVALID_PATH",
            "relative path resolved to empty",
        ));
    }
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn cap_std_pool_enforces_trust_sensitive_denylist_and_symlink_escape() {
        let state_dir = tempdir().expect("state tempdir");
        let ws_dir = tempdir().expect("workspace tempdir");
        let outside_dir = tempdir().expect("outside tempdir");

        let outside_secret = outside_dir.path().join("secret.txt");
        std::fs::write(&outside_secret, "top-secret").expect("write outside");
        std::fs::write(ws_dir.path().join("notes.md"), "hello cap-std").expect("write notes");
        std::fs::write(ws_dir.path().join(".env"), "API_KEY=nope").expect("write .env");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_secret, ws_dir.path().join("escape.txt"))
            .expect("create symlink");

        let trust = FolderTrustStore::open_with_context(
            state_dir.path(),
            None,
            state_dir.path().to_path_buf(),
        )
        .expect("open trust store");
        let pool = WorkspaceCapabilityPool::new();

        // Untrusted directory MUST fail closed.
        assert_eq!(
            pool.open(&trust, ws_dir.path()).unwrap_err().code,
            "FOLDER_NOT_TRUSTED"
        );

        // Grant ReadOnly trust.
        trust
            .grant(ws_dir.path(), FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant read_only");
        let handle = pool.open(&trust, ws_dir.path()).expect("open handle");

        let read = pool
            .read_file(&trust, &handle.handle_id, "notes.md", None)
            .expect("read notes");
        assert_eq!(read.content, "hello cap-std");

        // Sensitive `.env` is blocked both on read and in dir listing.
        assert_eq!(
            pool.read_file(&trust, &handle.handle_id, ".env", None)
                .unwrap_err()
                .code,
            "SENSITIVE_PATH_BLOCKED"
        );
        let listing = pool
            .list_dir(&trust, &handle.handle_id, None)
            .expect("list dir");
        assert!(listing.iter().any(|e| e.name == "notes.md"));
        assert!(!listing.iter().any(|e| e.name == ".env"));

        // Traversal and symlink escape MUST fail at the cap-std kernel boundary.
        assert_eq!(
            pool.read_file(&trust, &handle.handle_id, "../secret.txt", None)
                .unwrap_err()
                .code,
            "PATH_TRAVERSAL"
        );
        #[cfg(unix)]
        assert!(
            pool.read_file(&trust, &handle.handle_id, "escape.txt", None)
                .is_err()
        );

        // ReadOnly handle MUST reject writes.
        assert_eq!(
            pool.write_file(&trust, &handle.handle_id, "out.txt", "blocked", false)
                .unwrap_err()
                .code,
            "PERMISSION_DENIED"
        );

        // Upgrade to Standard trust and re-open to verify write succeeds.
        trust
            .grant(ws_dir.path(), FolderTrustLevel::Standard, None, "test")
            .expect("grant standard");
        let rw_handle = pool.open(&trust, ws_dir.path()).expect("open rw handle");
        let n = pool
            .write_file(&trust, &rw_handle.handle_id, "sub/new.md", "written", false)
            .expect("write file");
        assert_eq!(n, 7);
        assert_eq!(
            pool.read_file(&trust, &rw_handle.handle_id, "sub/new.md", None)
                .expect("read back")
                .content,
            "written"
        );
        assert!(pool.close(&handle.handle_id).expect("close"));
        assert!(pool.close(&rw_handle.handle_id).expect("close"));
    }
}
