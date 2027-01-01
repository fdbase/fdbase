//! Turn-level file pre-snapshot & hash-conflict-checked rollback (ZC-18).
//!
//! Before an agent turn mutates workspace files, callers can capture pre-turn SHA-256 hashes
//! and original bytes for target paths. Before rolling back, `preflight_rollback` compares
//! current on-disk SHA-256 hashes against expected post-turn hashes to cleanly separate
//! `safeFiles` (unmodified since the turn), `unsafeFiles` (externally edited / conflicted),
//! and `ignoredFiles` (explicitly excluded by the caller).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};

use crate::git_ops::GitOpError as GitOpsError;

/// Maximum per-file size captured in a turn pre-snapshot (16 MiB).
pub const MAX_SNAPSHOT_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum number of retained turn snapshots in memory.
pub const MAX_RETAINED_CHECKPOINTS: usize = 64;

#[derive(Debug, Clone)]
struct CapturedFile {
    rel_path: String,
    existed_before: bool,
    pre_sha256: Option<String>,
    pre_bytes: Option<Vec<u8>>,
    post_sha256: Option<String>,
    post_existed: Option<bool>,
}

#[derive(Debug, Clone)]
struct TurnSnapshot {
    repo_root: PathBuf,
    #[allow(dead_code)]
    turn_id: String,
    files: Vec<CapturedFile>,
}

/// Summary returned after capturing a turn pre-snapshot or post-snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSnapshotSummary {
    pub turn_id: String,
    pub repo_root: String,
    pub captured_files: Vec<String>,
    pub skipped_files: Vec<String>,
}

/// Conflict classification entry for a single file during rollback preflight.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackFileStatus {
    pub path: String,
    pub existed_before: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Preflight result distinguishing safe, externally-conflicted, and ignored files.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackPreflightResult {
    pub turn_id: String,
    pub repo_root: String,
    pub safe_files: Vec<RollbackFileStatus>,
    pub unsafe_files: Vec<RollbackFileStatus>,
    pub ignored_files: Vec<String>,
}

/// Result returned after executing a turn rollback.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackApplyResult {
    pub turn_id: String,
    pub restored_files: Vec<String>,
    pub removed_files: Vec<String>,
    pub skipped_unsafe_files: Vec<String>,
    pub ignored_files: Vec<String>,
}

/// In-memory turn checkpoint manager stored on `LiveEdgeContext`.
#[derive(Default)]
pub struct TurnCheckpointManager {
    snapshots: RwLock<HashMap<String, TurnSnapshot>>,
}

impl TurnCheckpointManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn key(repo_root: &Path, turn_id: &str) -> String {
        format!("{}::{}", repo_root.to_string_lossy(), turn_id.trim())
    }

    /// Captures pre-turn SHA-256 hashes and raw bytes for `rel_paths` inside a trusted workspace.
    pub fn capture_pre_snapshot(
        &self,
        trust: &FolderTrustStore,
        repo_root: &str,
        turn_id: &str,
        rel_paths: &[String],
    ) -> Result<TurnSnapshotSummary, GitOpsError> {
        let root = validate_trusted_root(trust, repo_root)?;
        let clean_turn = validate_turn_id(turn_id)?;

        let mut files = Vec::new();
        let mut captured_files = Vec::new();
        let mut skipped_files = Vec::new();
        let mut seen = HashSet::new();

        for raw in rel_paths {
            let rel = match validate_safe_rel_path(raw) {
                Ok(r) => r,
                Err(_) => {
                    skipped_files.push(raw.clone());
                    continue;
                }
            };
            if !seen.insert(rel.clone()) {
                continue;
            }
            let abs = root.join(&rel);
            match fs::symlink_metadata(&abs) {
                Ok(meta) => {
                    if meta.file_type().is_symlink()
                        || !meta.is_file()
                        || meta.len() > MAX_SNAPSHOT_FILE_BYTES
                    {
                        skipped_files.push(rel);
                        continue;
                    }
                    let bytes = fs::read(&abs).map_err(|e| {
                        GitOpsError::new("IO_ERROR", format!("failed reading '{rel}': {e}"))
                    })?;
                    let digest = sha256_hex(&bytes);
                    files.push(CapturedFile {
                        rel_path: rel.clone(),
                        existed_before: true,
                        pre_sha256: Some(digest),
                        pre_bytes: Some(bytes),
                        post_sha256: None,
                        post_existed: None,
                    });
                    captured_files.push(rel);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    files.push(CapturedFile {
                        rel_path: rel.clone(),
                        existed_before: false,
                        pre_sha256: None,
                        pre_bytes: None,
                        post_sha256: None,
                        post_existed: None,
                    });
                    captured_files.push(rel);
                }
                Err(e) => {
                    return Err(GitOpsError::new(
                        "IO_ERROR",
                        format!("failed stat '{rel}': {e}"),
                    ));
                }
            }
        }

        let k = Self::key(&root, &clean_turn);
        let mut guard = self
            .snapshots
            .write()
            .map_err(|_| GitOpsError::new("INTERNAL_ERROR", "checkpoint lock poisoned"))?;
        if guard.len() >= MAX_RETAINED_CHECKPOINTS
            && !guard.contains_key(&k)
            && let Some(first_key) = guard.keys().next().cloned()
        {
            guard.remove(&first_key);
        }
        guard.insert(
            k,
            TurnSnapshot {
                repo_root: root.clone(),
                turn_id: clean_turn.clone(),
                files,
            },
        );

        Ok(TurnSnapshotSummary {
            turn_id: clean_turn,
            repo_root: root.to_string_lossy().to_string(),
            captured_files,
            skipped_files,
        })
    }

    /// Records the post-turn SHA-256 hashes of every file tracked in the turn snapshot so
    /// subsequent rollback preflight can detect out-of-band external edits accurately.
    pub fn seal_post_snapshot(
        &self,
        trust: &FolderTrustStore,
        repo_root: &str,
        turn_id: &str,
    ) -> Result<TurnSnapshotSummary, GitOpsError> {
        let root = validate_trusted_root(trust, repo_root)?;
        let clean_turn = validate_turn_id(turn_id)?;
        let k = Self::key(&root, &clean_turn);

        let mut guard = self
            .snapshots
            .write()
            .map_err(|_| GitOpsError::new("INTERNAL_ERROR", "checkpoint lock poisoned"))?;
        let snap = guard.get_mut(&k).ok_or_else(|| {
            GitOpsError::new(
                "CHECKPOINT_NOT_FOUND",
                format!("no checkpoint found for turn '{clean_turn}'"),
            )
        })?;

        let mut captured_files = Vec::new();
        for f in &mut snap.files {
            let abs = snap.repo_root.join(&f.rel_path);
            match fs::symlink_metadata(&abs) {
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                    if let Ok(bytes) = fs::read(&abs) {
                        f.post_sha256 = Some(sha256_hex(&bytes));
                        f.post_existed = Some(true);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    f.post_sha256 = None;
                    f.post_existed = Some(false);
                }
                _ => {}
            }
            captured_files.push(f.rel_path.clone());
        }

        Ok(TurnSnapshotSummary {
            turn_id: clean_turn,
            repo_root: root.to_string_lossy().to_string(),
            captured_files,
            skipped_files: Vec::new(),
        })
    }

    /// Runs hash-conflict preflight classification into `safeFiles`, `unsafeFiles`, and
    /// `ignoredFiles` without mutating any files on disk.
    pub fn preflight_rollback(
        &self,
        trust: &FolderTrustStore,
        repo_root: &str,
        turn_id: &str,
        ignore_paths: &[String],
        expected_hashes: Option<&HashMap<String, String>>,
    ) -> Result<RollbackPreflightResult, GitOpsError> {
        let root = validate_trusted_root(trust, repo_root)?;
        let clean_turn = validate_turn_id(turn_id)?;
        let k = Self::key(&root, &clean_turn);

        let guard = self
            .snapshots
            .read()
            .map_err(|_| GitOpsError::new("INTERNAL_ERROR", "checkpoint lock poisoned"))?;
        let snap = guard.get(&k).ok_or_else(|| {
            GitOpsError::new(
                "CHECKPOINT_NOT_FOUND",
                format!("no checkpoint found for turn '{clean_turn}'"),
            )
        })?;

        let ignore_set: HashSet<String> = ignore_paths
            .iter()
            .filter_map(|p| validate_safe_rel_path(p).ok())
            .collect();

        let mut safe_files = Vec::new();
        let mut unsafe_files = Vec::new();
        let mut ignored_files = Vec::new();

        for f in &snap.files {
            if ignore_set.contains(&f.rel_path) {
                ignored_files.push(f.rel_path.clone());
                continue;
            }
            let abs = snap.repo_root.join(&f.rel_path);
            let (cur_exists, cur_hash, cur_err) = match fs::symlink_metadata(&abs) {
                Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => (
                    true,
                    None,
                    Some("path replaced by symlink or directory".to_string()),
                ),
                Ok(_) => match fs::read(&abs) {
                    Ok(bytes) => (true, Some(sha256_hex(&bytes)), None),
                    Err(e) => (true, None, Some(format!("unreadable: {e}"))),
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (false, None, None),
                Err(e) => (false, None, Some(format!("stat error: {e}"))),
            };

            if let Some(reason) = cur_err {
                unsafe_files.push(RollbackFileStatus {
                    path: f.rel_path.clone(),
                    existed_before: f.existed_before,
                    pre_sha256: f.pre_sha256.clone(),
                    expected_sha256: f.post_sha256.clone().or_else(|| f.pre_sha256.clone()),
                    current_sha256: cur_hash,
                    reason: Some(reason),
                });
                continue;
            }

            let expected_hash = expected_hashes
                .and_then(|m| m.get(&f.rel_path).cloned())
                .or_else(|| f.post_sha256.clone());

            let is_conflict = if let Some(ref exp) = expected_hash {
                cur_hash.as_deref() != Some(exp.as_str())
            } else if let Some(post_existed) = f.post_existed {
                cur_exists != post_existed
            } else {
                // No post-snapshot sealed: safe if unchanged from pre-snapshot, conflict if modified externally.
                cur_exists != f.existed_before || cur_hash != f.pre_sha256
            };

            let status = RollbackFileStatus {
                path: f.rel_path.clone(),
                existed_before: f.existed_before,
                pre_sha256: f.pre_sha256.clone(),
                expected_sha256: expected_hash,
                current_sha256: cur_hash,
                reason: if is_conflict {
                    Some("file hash diverged from expected turn state (external edit)".to_string())
                } else {
                    None
                },
            };
            if is_conflict {
                unsafe_files.push(status);
            } else {
                safe_files.push(status);
            }
        }

        Ok(RollbackPreflightResult {
            turn_id: clean_turn,
            repo_root: root.to_string_lossy().to_string(),
            safe_files,
            unsafe_files,
            ignored_files,
        })
    }

    /// Executes rollback for `safeFiles` (plus any explicitly confirmed `force_paths`), skipping
    /// unconfirmed `unsafeFiles` and `ignore_paths`.
    pub fn apply_rollback(
        &self,
        trust: &FolderTrustStore,
        repo_root: &str,
        turn_id: &str,
        ignore_paths: &[String],
        force_paths: &[String],
        expected_hashes: Option<&HashMap<String, String>>,
    ) -> Result<RollbackApplyResult, GitOpsError> {
        let preflight =
            self.preflight_rollback(trust, repo_root, turn_id, ignore_paths, expected_hashes)?;
        let root = validate_trusted_root(trust, repo_root)?;
        let clean_turn = validate_turn_id(turn_id)?;
        let k = Self::key(&root, &clean_turn);

        let safe_set: HashSet<String> = preflight
            .safe_files
            .iter()
            .map(|f| f.path.clone())
            .collect();
        let force_set: HashSet<String> = force_paths
            .iter()
            .filter_map(|p| validate_safe_rel_path(p).ok())
            .collect();
        let ignore_set: HashSet<String> = preflight.ignored_files.iter().cloned().collect();

        let guard = self
            .snapshots
            .read()
            .map_err(|_| GitOpsError::new("INTERNAL_ERROR", "checkpoint lock poisoned"))?;
        let snap = guard.get(&k).ok_or_else(|| {
            GitOpsError::new(
                "CHECKPOINT_NOT_FOUND",
                format!("no checkpoint found for turn '{clean_turn}'"),
            )
        })?;

        let mut restored_files = Vec::new();
        let mut removed_files = Vec::new();
        let mut skipped_unsafe_files = Vec::new();

        for f in &snap.files {
            if ignore_set.contains(&f.rel_path) {
                continue;
            }
            if !safe_set.contains(&f.rel_path) && !force_set.contains(&f.rel_path) {
                skipped_unsafe_files.push(f.rel_path.clone());
                continue;
            }
            let abs = snap.repo_root.join(&f.rel_path);
            if f.existed_before {
                if let Some(parent) = abs.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        GitOpsError::new(
                            "IO_ERROR",
                            format!("failed creating parent dir for '{}': {e}", f.rel_path),
                        )
                    })?;
                }
                let bytes = f.pre_bytes.as_deref().unwrap_or(&[]);
                fs::write(&abs, bytes).map_err(|e| {
                    GitOpsError::new(
                        "IO_ERROR",
                        format!("failed restoring '{}': {e}", f.rel_path),
                    )
                })?;
                restored_files.push(f.rel_path.clone());
            } else if abs.exists() {
                fs::remove_file(&abs).map_err(|e| {
                    GitOpsError::new("IO_ERROR", format!("failed removing '{}': {e}", f.rel_path))
                })?;
                removed_files.push(f.rel_path.clone());
            }
        }

        Ok(RollbackApplyResult {
            turn_id: clean_turn,
            restored_files,
            removed_files,
            skipped_unsafe_files,
            ignored_files: preflight.ignored_files,
        })
    }
}

fn validate_trusted_root(
    trust: &FolderTrustStore,
    repo_root: &str,
) -> Result<PathBuf, GitOpsError> {
    let trimmed = repo_root.trim();
    if trimmed.is_empty() {
        return Err(GitOpsError::new("INVALID_INPUT", "repo_root is required"));
    }
    let path = PathBuf::from(trimmed);
    trust
        .check_access(&path, FolderTrustLevel::Standard)
        .map_err(|e| GitOpsError::new("TRUST_DENIED", e.to_string()))?;
    fs::canonicalize(&path).map_err(|e| {
        GitOpsError::new(
            "INVALID_INPUT",
            format!("cannot resolve repo_root '{trimmed}': {e}"),
        )
    })
}

fn validate_turn_id(raw: &str) -> Result<String, GitOpsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(GitOpsError::new(
            "INVALID_INPUT",
            "turn_id must be 1..=128 non-whitespace ASCII chars",
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_safe_rel_path(raw: &str) -> Result<String, GitOpsError> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(GitOpsError::new(
            "INVALID_PATH",
            format!("invalid relative path '{raw}'"),
        ));
    }
    let p = Path::new(&trimmed);
    let mut parts = Vec::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s == ".git" {
                    return Err(GitOpsError::new(
                        "INVALID_PATH",
                        "refusing to snapshot or roll back .git metadata",
                    ));
                }
                parts.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitOpsError::new(
                    "PATH_TRAVERSAL_BLOCKED",
                    format!("path traversal rejected: '{raw}'"),
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(GitOpsError::new("INVALID_PATH", "empty relative path"));
    }
    Ok(parts.join("/"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn turn_checkpoint_preflight_distinguishes_safe_unsafe_and_ignored_files() {
        let data_dir = tempdir().unwrap();
        let ws = tempdir().unwrap();
        let trust = FolderTrustStore::open(data_dir.path()).unwrap();
        trust
            .grant(ws.path(), FolderTrustLevel::Standard, None, "test")
            .unwrap();

        fs::write(ws.path().join("safe.txt"), "v1-safe").unwrap();
        fs::write(ws.path().join("conflict.txt"), "v1-conflict").unwrap();
        fs::write(ws.path().join("ignored.txt"), "v1-ignored").unwrap();

        let mgr = TurnCheckpointManager::new();
        let repo = ws.path().to_string_lossy().to_string();
        let cap = mgr
            .capture_pre_snapshot(
                &trust,
                &repo,
                "turn-1",
                &[
                    "safe.txt".to_string(),
                    "conflict.txt".to_string(),
                    "ignored.txt".to_string(),
                    "created.txt".to_string(),
                    "../escape.txt".to_string(),
                ],
            )
            .unwrap();
        assert_eq!(cap.captured_files.len(), 4);
        assert_eq!(cap.skipped_files, vec!["../escape.txt"]);

        // Agent mutates files during the turn.
        fs::write(ws.path().join("safe.txt"), "v2-by-agent").unwrap();
        fs::write(ws.path().join("conflict.txt"), "v2-by-agent").unwrap();
        fs::write(ws.path().join("created.txt"), "brand-new").unwrap();
        mgr.seal_post_snapshot(&trust, &repo, "turn-1").unwrap();

        // User externally edits `conflict.txt` after the turn!
        fs::write(ws.path().join("conflict.txt"), "v3-by-user-manual-edit").unwrap();

        let pre = mgr
            .preflight_rollback(&trust, &repo, "turn-1", &["ignored.txt".to_string()], None)
            .unwrap();
        let safe_names: Vec<&str> = pre.safe_files.iter().map(|f| f.path.as_str()).collect();
        let unsafe_names: Vec<&str> = pre.unsafe_files.iter().map(|f| f.path.as_str()).collect();
        assert!(safe_names.contains(&"safe.txt"));
        assert!(safe_names.contains(&"created.txt"));
        assert_eq!(unsafe_names, vec!["conflict.txt"]);
        assert_eq!(pre.ignored_files, vec!["ignored.txt"]);

        // Apply rollback without forcing `conflict.txt`: restores safe.txt, removes created.txt,
        // and leaves conflict.txt untouched!
        let applied = mgr
            .apply_rollback(
                &trust,
                &repo,
                "turn-1",
                &["ignored.txt".to_string()],
                &[],
                None,
            )
            .unwrap();
        assert_eq!(applied.restored_files, vec!["safe.txt"]);
        assert_eq!(applied.removed_files, vec!["created.txt"]);
        assert_eq!(applied.skipped_unsafe_files, vec!["conflict.txt"]);
        assert_eq!(
            fs::read_to_string(ws.path().join("safe.txt")).unwrap(),
            "v1-safe"
        );
        assert!(!ws.path().join("created.txt").exists());
        assert_eq!(
            fs::read_to_string(ws.path().join("conflict.txt")).unwrap(),
            "v3-by-user-manual-edit"
        );
    }
}
