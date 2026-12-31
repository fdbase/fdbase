//! Persisted Folder Trust security boundary for local harnesses and PTY sessions (ADR-0001).
//!
//! Enforces canonicalized path checks, a hard-coded denylist covering OS roots and sensitive
//! credential directories, deepest-ancestor trust-level precedence, and `0600` atomic JSON
//! persistence under `<data_dir>/folder-trust.json`.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::discovery::{default_edge_data_dir, home_dir_fallback};
use crate::error::{EdgeError, EdgeResult};
use crate::harness::sandbox::{SENSITIVE_HOME_RELATIVE_PATHS, expand_path_variants};

/// Persisted filename inside the edge data directory.
pub const FOLDER_TRUST_FILENAME: &str = "folder-trust.json";

const FOLDER_TRUST_SCHEMA_VERSION: u32 = 1;

/// OS system roots where granting trust on the root itself OR any descendant is always denied.
const DENIED_SYSTEM_SUBTREE_ROOTS: &[&str] =
    &["/etc", "/private/etc", "/System", "/usr", "/bin", "/sbin"];

/// OS roots where granting trust on the root directory itself is denied (while specific
/// user-scoped subdirectories such as macOS `/private/var/folders/...` temp dirs remain usable).
const DENIED_EXACT_SYSTEM_ROOTS: &[&str] = &["/var", "/private/var"];

/// Ordered trust levels for local workspaces (`ReadOnly < Standard < FullAgent`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderTrustLevel {
    ReadOnly = 0,
    Standard = 1,
    FullAgent = 2,
}

impl fmt::Display for FolderTrustLevel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ReadOnly => f.write_str("read_only"),
            Self::Standard => f.write_str("standard"),
            Self::FullAgent => f.write_str("full_agent"),
        }
    }
}

/// Persisted trust grant bound to a canonicalized directory path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedFolderEntry {
    pub canonical_path: PathBuf,
    pub trust_level: FolderTrustLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub granted_at: String,
    pub granted_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedFolderTrust {
    version: u32,
    entries: Vec<TrustedFolderEntry>,
}

/// Thread-safe, atomically persisted store of trusted workspace directories.
pub struct FolderTrustStore {
    file_path: PathBuf,
    home_dir: Option<PathBuf>,
    edge_data_dir: PathBuf,
    entries: RwLock<BTreeMap<PathBuf, TrustedFolderEntry>>,
}

impl FolderTrustStore {
    /// Opens (or initializes) `<data_dir>/folder-trust.json` using the process home directory
    /// and default `fdbase-edge` data directory for denylist enforcement.
    pub fn open(data_dir: impl AsRef<Path>) -> EdgeResult<Self> {
        Self::open_with_context(data_dir, home_dir_fallback(), default_edge_data_dir())
    }

    /// Opens the default `<default_edge_data_dir()>/folder-trust.json` store.
    pub fn open_default() -> EdgeResult<Self> {
        let data_dir = default_edge_data_dir();
        Self::open_with_context(&data_dir, home_dir_fallback(), data_dir.clone())
    }

    /// Opens a store with explicit `home_dir` and `edge_data_dir` anchors (useful for deterministic
    /// testing without mutating process environment variables).
    pub fn open_with_context(
        data_dir: impl AsRef<Path>,
        home_dir: Option<PathBuf>,
        edge_data_dir: PathBuf,
    ) -> EdgeResult<Self> {
        let dir = data_dir.as_ref();
        ensure_private_dir(dir)?;
        let file_path = dir.join(FOLDER_TRUST_FILENAME);
        let store = Self {
            file_path,
            home_dir,
            edge_data_dir,
            entries: RwLock::new(BTreeMap::new()),
        };
        store.reload_from_disk()?;
        Ok(store)
    }

    /// Returns the backing JSON file path (`<data_dir>/folder-trust.json`).
    pub fn store_path(&self) -> &Path {
        &self.file_path
    }

    /// Grants (or updates) trust for `path` after canonicalization and denylist validation.
    pub fn grant(
        &self,
        path: impl AsRef<Path>,
        level: FolderTrustLevel,
        label: Option<String>,
        granted_by: impl Into<String>,
    ) -> EdgeResult<TrustedFolderEntry> {
        let canonical = canonicalize_existing_dir(path.as_ref())?;
        self.assert_grant_allowed(&canonical)?;

        let clean_label = label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let granter = granted_by.into();
        let granter = if granter.trim().is_empty() {
            "user".to_string()
        } else {
            granter.trim().to_string()
        };

        let entry = TrustedFolderEntry {
            canonical_path: canonical.clone(),
            trust_level: level,
            label: clean_label,
            granted_at: Utc::now().to_rfc3339(),
            granted_by: granter,
        };

        let mut guard = self.write_lock()?;
        let previous = guard.insert(canonical.clone(), entry.clone());
        if let Err(err) = self.persist_locked(&guard) {
            match previous {
                Some(old) => {
                    guard.insert(canonical, old);
                }
                None => {
                    guard.remove(&canonical);
                }
            }
            return Err(err);
        }
        Ok(entry)
    }

    /// Revokes trust for `path`. Returns `Ok(true)` if an entry was removed, `Ok(false)` otherwise.
    pub fn revoke(&self, path: impl AsRef<Path>) -> EdgeResult<bool> {
        let raw = path.as_ref();
        let key = std::fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());

        let mut guard = self.write_lock()?;
        let removed = guard.remove(&key);
        let Some(old_entry) = removed else {
            return Ok(false);
        };
        if let Err(err) = self.persist_locked(&guard) {
            guard.insert(old_entry.canonical_path.clone(), old_entry);
            return Err(err);
        }
        Ok(true)
    }

    /// Lists all currently trusted folders sorted deterministically by canonical path.
    pub fn list(&self) -> Vec<TrustedFolderEntry> {
        match self.entries.read() {
            Ok(guard) => guard.values().cloned().collect(),
            Err(poisoned) => poisoned.into_inner().values().cloned().collect(),
        }
    }

    /// Verifies that `target_path` resolves (after `std::fs::canonicalize`) inside a trusted
    /// directory whose deepest (most specific) grant satisfies `entry.trust_level >= required_level`.
    pub fn check_access(
        &self,
        target_path: impl AsRef<Path>,
        required_level: FolderTrustLevel,
    ) -> EdgeResult<TrustedFolderEntry> {
        let target = target_path.as_ref();
        let canonical = std::fs::canonicalize(target).map_err(|e| EdgeError::Harness {
            code: "FOLDER_UNTRUSTED",
            message: format!(
                "failed to canonicalize target path {}: {e}",
                target.display()
            ),
        })?;

        if let Some(reason) = self.sensitive_subtree_reason(&canonical) {
            return Err(EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                message: format!(
                    "access denied for sensitive path {}: {reason}",
                    canonical.display()
                ),
            });
        }

        let guard = self.read_lock()?;
        for ancestor in canonical.ancestors() {
            if let Some(entry) = guard.get(ancestor) {
                if entry.trust_level >= required_level {
                    return Ok(entry.clone());
                }
                return Err(EdgeError::Harness {
                    code: "FOLDER_UNTRUSTED",
                    message: format!(
                        "folder {} is trusted as {}, which is below required level {}",
                        entry.canonical_path.display(),
                        entry.trust_level,
                        required_level
                    ),
                });
            }
        }

        Err(EdgeError::Harness {
            code: "FOLDER_UNTRUSTED",
            message: format!(
                "path {} is not within any trusted folder",
                canonical.display()
            ),
        })
    }

    fn reload_from_disk(&self) -> EdgeResult<()> {
        if !self.file_path.exists() {
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.file_path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        let persisted: PersistedFolderTrust = serde_json::from_str(&raw)?;
        let mut guard = self.write_lock()?;
        guard.clear();
        for mut entry in persisted.entries {
            // Re-canonicalize existing paths when present and drop any denylisted entry
            // as defense-in-depth against externally tampered files.
            if let Ok(canon) = std::fs::canonicalize(&entry.canonical_path) {
                entry.canonical_path = canon;
            }
            if self.assert_grant_allowed(&entry.canonical_path).is_ok() {
                guard.insert(entry.canonical_path.clone(), entry);
            }
        }
        Ok(())
    }

    fn persist_locked(&self, map: &BTreeMap<PathBuf, TrustedFolderEntry>) -> EdgeResult<()> {
        let payload = PersistedFolderTrust {
            version: FOLDER_TRUST_SCHEMA_VERSION,
            entries: map.values().cloned().collect(),
        };
        let json = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.file_path, &json)
    }

    fn read_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockReadGuard<'_, BTreeMap<PathBuf, TrustedFolderEntry>>> {
        self.entries.read().map_err(|_| EdgeError::Harness {
            code: "FOLDER_TRUST_LOCK_POISONED",
            message: "folder trust store lock poisoned".to_string(),
        })
    }

    fn write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, BTreeMap<PathBuf, TrustedFolderEntry>>> {
        self.entries.write().map_err(|_| EdgeError::Harness {
            code: "FOLDER_TRUST_LOCK_POISONED",
            message: "folder trust store lock poisoned".to_string(),
        })
    }

    fn assert_grant_allowed(&self, canonical: &Path) -> EdgeResult<()> {
        if canonical.parent().is_none() {
            return Err(EdgeError::Harness {
                code: "FOLDER_TRUST_DENIED",
                message: format!(
                    "refusing to grant folder trust on filesystem root {}",
                    canonical.display()
                ),
            });
        }

        if let Some(ref home) = self.home_dir {
            for variant in expand_path_variants(home) {
                if canonical == variant {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on home directory root {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        for root in DENIED_SYSTEM_SUBTREE_ROOTS {
            for variant in expand_path_variants(Path::new(root)) {
                if canonical == variant || canonical.starts_with(&variant) {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on OS system path {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        for exact_root in DENIED_EXACT_SYSTEM_ROOTS {
            for variant in expand_path_variants(Path::new(exact_root)) {
                if canonical == variant {
                    return Err(EdgeError::Harness {
                        code: "FOLDER_TRUST_DENIED",
                        message: format!(
                            "refusing to grant folder trust on OS system root {}",
                            canonical.display()
                        ),
                    });
                }
            }
        }

        if let Some(reason) = self.sensitive_subtree_reason(canonical) {
            return Err(EdgeError::Harness {
                code: "FOLDER_TRUST_DENIED",
                message: format!(
                    "refusing to grant folder trust on sensitive path {}: {reason}",
                    canonical.display()
                ),
            });
        }

        Ok(())
    }

    fn sensitive_subtree_reason(&self, canonical: &Path) -> Option<String> {
        if let Some(ref home) = self.home_dir {
            for rel in SENSITIVE_HOME_RELATIVE_PATHS {
                for variant in expand_path_variants(&home.join(rel)) {
                    if canonical == variant || canonical.starts_with(&variant) {
                        return Some(format!("matches denied credential path ~/{rel}"));
                    }
                }
            }
        }

        for variant in expand_path_variants(&self.edge_data_dir) {
            if canonical == variant || canonical.starts_with(&variant) {
                return Some("matches fdbase-edge data directory".to_string());
            }
        }

        None
    }
}

fn canonicalize_existing_dir(path: &Path) -> EdgeResult<PathBuf> {
    let canonical = std::fs::canonicalize(path).map_err(|e| EdgeError::Harness {
        code: "INVALID_TRUST_PATH",
        message: format!("failed to canonicalize {}: {e}", path.display()),
    })?;
    if !canonical.is_dir() {
        return Err(EdgeError::Harness {
            code: "INVALID_TRUST_PATH",
            message: format!("trust target is not a directory: {}", canonical.display()),
        });
    }
    Ok(canonical)
}

fn ensure_private_dir(dir: &Path) -> EdgeResult<()> {
    let existed = dir.exists();
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    if !existed {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = existed;
    Ok(())
}

fn atomic_write_private_file(target: &Path, bytes: &[u8]) -> EdgeResult<()> {
    let parent = target.parent().ok_or_else(|| EdgeError::Harness {
        code: "INVALID_TRUST_PATH",
        message: format!("trust store path has no parent: {}", target.display()),
    })?;
    ensure_private_dir(parent)?;

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(FOLDER_TRUST_FILENAME);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", Uuid::new_v4().simple()));

    let write_result = (|| -> EdgeResult<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        file.write_all(bytes)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        std::fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn trust_levels_are_strictly_ordered_and_snake_case_serialized() {
        assert!(FolderTrustLevel::ReadOnly < FolderTrustLevel::Standard);
        assert!(FolderTrustLevel::Standard < FolderTrustLevel::FullAgent);
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::ReadOnly).unwrap(),
            "\"read_only\""
        );
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::Standard).unwrap(),
            "\"standard\""
        );
        assert_eq!(
            serde_json::to_string(&FolderTrustLevel::FullAgent).unwrap(),
            "\"full_agent\""
        );
    }

    #[test]
    fn rejects_filesystem_root_home_root_system_roots_and_sensitive_dirs() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let fake_edge_dir = fake_home.path().join("custom-fdbase-edge");
        std::fs::create_dir_all(&fake_edge_dir).unwrap();

        let ssh_dir = fake_home.path().join(".ssh");
        let aws_dir = fake_home.path().join(".aws");
        let gnupg_dir = fake_home.path().join(".gnupg");
        let gh_dir = fake_home.path().join(".config/gh");
        let kube_dir = fake_home.path().join(".kube");
        let docker_dir = fake_home.path().join(".docker");
        let keychains_dir = fake_home.path().join("Library/Keychains");
        for dir in [
            &ssh_dir,
            &aws_dir,
            &gnupg_dir,
            &gh_dir,
            &kube_dir,
            &docker_dir,
            &keychains_dir,
        ] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            fake_edge_dir.clone(),
        )
        .unwrap();

        for denied in [
            PathBuf::from("/"),
            fake_home.path().to_path_buf(),
            PathBuf::from("/etc"),
            PathBuf::from("/usr"),
            PathBuf::from("/bin"),
            PathBuf::from("/var"),
            ssh_dir,
            aws_dir,
            gnupg_dir,
            gh_dir,
            kube_dir,
            docker_dir,
            keychains_dir,
            fake_edge_dir,
        ] {
            if denied.exists() {
                let err = store
                    .grant(&denied, FolderTrustLevel::Standard, None, "test")
                    .unwrap_err();
                assert!(
                    matches!(
                        err,
                        EdgeError::Harness {
                            code: "FOLDER_TRUST_DENIED",
                            ..
                        }
                    ),
                    "expected FOLDER_TRUST_DENIED for {}, got {err:?}",
                    denied.display()
                );
            }
        }
    }

    #[test]
    fn canonicalizes_paths_and_rejects_symlink_escape() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let trusted_root = fake_home.path().join("workspace");
        let outside_dir = fake_home.path().join("outside-secret");
        std::fs::create_dir_all(trusted_root.join("nested")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("secret.txt");
        std::fs::write(&outside_file, "top-secret").unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        // Grant using a non-canonical path containing `..`
        let dotdot_path = trusted_root.join("nested").join("..");
        let entry = store
            .grant(
                &dotdot_path,
                FolderTrustLevel::Standard,
                Some("Workspace".to_string()),
                "tester",
            )
            .unwrap();
        let expected_canon = std::fs::canonicalize(&trusted_root).unwrap();
        assert_eq!(entry.canonical_path, expected_canon);

        // Legitimate nested path succeeds
        let checked = store
            .check_access(trusted_root.join("nested"), FolderTrustLevel::Standard)
            .unwrap();
        assert_eq!(checked.canonical_path, expected_canon);

        // Traversal via `..` outside trusted root is rejected
        let escaped = trusted_root.join("..").join("outside-secret");
        assert!(
            store
                .check_access(&escaped, FolderTrustLevel::ReadOnly)
                .is_err()
        );

        // Symlink inside trusted root pointing outside is rejected after canonicalization
        #[cfg(unix)]
        {
            let escape_link = trusted_root.join("escape-link");
            std::os::unix::fs::symlink(&outside_dir, &escape_link).unwrap();
            let err = store
                .check_access(escape_link.join("secret.txt"), FolderTrustLevel::ReadOnly)
                .unwrap_err();
            assert!(matches!(
                err,
                EdgeError::Harness {
                    code: "FOLDER_UNTRUSTED",
                    ..
                }
            ));
        }
    }

    #[test]
    fn enforces_deepest_ancestor_precedence_and_trust_level_hierarchy() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let repo = fake_home.path().join("repo");
        let restricted_sub = repo.join("infra");
        let deep_full = restricted_sub.join("sandbox");
        std::fs::create_dir_all(&deep_full).unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        store
            .grant(&repo, FolderTrustLevel::FullAgent, None, "user")
            .unwrap();
        store
            .grant(&restricted_sub, FolderTrustLevel::ReadOnly, None, "user")
            .unwrap();
        store
            .grant(&deep_full, FolderTrustLevel::Standard, None, "user")
            .unwrap();

        // `repo` itself allows FullAgent
        assert_eq!(
            store
                .check_access(&repo, FolderTrustLevel::FullAgent)
                .unwrap()
                .trust_level,
            FolderTrustLevel::FullAgent
        );

        // `repo/infra` is overridden by deepest ancestor `ReadOnly`, so Standard must fail
        assert!(
            store
                .check_access(&restricted_sub, FolderTrustLevel::ReadOnly)
                .is_ok()
        );
        let err = store
            .check_access(&restricted_sub, FolderTrustLevel::Standard)
            .unwrap_err();
        assert!(matches!(
            err,
            EdgeError::Harness {
                code: "FOLDER_UNTRUSTED",
                ..
            }
        ));

        // `repo/infra/sandbox` is overridden back up to Standard (allows ReadOnly & Standard, denies FullAgent)
        assert!(
            store
                .check_access(&deep_full, FolderTrustLevel::Standard)
                .is_ok()
        );
        assert!(
            store
                .check_access(&deep_full, FolderTrustLevel::FullAgent)
                .is_err()
        );
    }

    #[test]
    fn persists_atomically_with_0600_mode_and_reloads_and_revokes() {
        let store_dir = tempdir().unwrap();
        let fake_home = tempdir().unwrap();
        let project = fake_home.path().join("proj-a");
        std::fs::create_dir_all(&project).unwrap();

        let store = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();

        let granted = store
            .grant(
                &project,
                FolderTrustLevel::Standard,
                Some("Project A".to_string()),
                "alice",
            )
            .unwrap();
        assert_eq!(store.list().len(), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.store_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "folder-trust.json must have 0600 permissions");
        }

        // Reload fresh instance from disk
        let reloaded = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();
        let entries = reloaded.list();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].canonical_path, granted.canonical_path);
        assert_eq!(entries[0].trust_level, FolderTrustLevel::Standard);
        assert_eq!(entries[0].label.as_deref(), Some("Project A"));
        assert_eq!(entries[0].granted_by, "alice");

        // Revoke removes entry and persists
        assert!(reloaded.revoke(&project).unwrap());
        assert!(!reloaded.revoke(&project).unwrap());
        assert!(reloaded.list().is_empty());

        let reloaded_after = FolderTrustStore::open_with_context(
            store_dir.path(),
            Some(fake_home.path().to_path_buf()),
            store_dir.path().join("edge-data"),
        )
        .unwrap();
        assert!(reloaded_after.list().is_empty());
    }
}
