//! Safe local Git worktree environment filling (ADR-0008 Slice 4):
//! - `.worktreeinclude` allowlist copies via `cap-std` (rejecting `..`, symlinks, and private credentials)
//! - `sharedFolders` symlinks from `repo_root` into `worktree_path` (rejecting symlinks on path, `..`, and credential dirs)
//! - `.git/info/exclude` protection so shared symlinks are never staged by `git add -A`

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{EdgeError, EdgeResult};
use crate::worktree::{
    WORKTREES_DIR_NAME, WorktreeIncludeReport, copy_worktree_includes,
    is_sensitive_credential_path, run_git_checked, validate_safe_relative_path,
};

/// Combined report returned by [`fill_worktree_environment`] after applying `.worktreeinclude`
/// copies and `sharedFolders` symlinks with `.git/info/exclude` protection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFillReport {
    pub include_report: WorktreeIncludeReport,
    pub linked_shared_folders: Vec<String>,
    pub exclude_entries: Vec<String>,
}

/// Idempotently registers `entries` into `<git_common_dir>/info/exclude` so generated worktree
/// directories and shared-folder symlinks never pollute `git status` or `git add -A`.
pub(crate) async fn ensure_info_exclude_entries(
    repo_root: &Path,
    entries: &[String],
) -> EdgeResult<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let git_common_bytes = run_git_checked(repo_root, &["rev-parse", "--git-common-dir"]).await?;
    let git_common_raw = String::from_utf8_lossy(&git_common_bytes)
        .trim()
        .to_string();
    let git_common_dir = {
        let candidate = PathBuf::from(&git_common_raw);
        if candidate.is_absolute() {
            candidate
        } else {
            repo_root.join(candidate)
        }
    };

    let info_dir = git_common_dir.join("info");
    tokio::fs::create_dir_all(&info_dir).await?;
    let exclude_path = info_dir.join("exclude");

    let existing = match tokio::fs::read_to_string(&exclude_path).await {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(EdgeError::Io(err)),
    };

    let mut updated = existing.clone();
    let mut changed = false;
    for entry in entries {
        let trimmed_entry = entry.trim().trim_start_matches("./").trim_end_matches('/');
        if trimmed_entry.is_empty() {
            continue;
        }
        let variants = [
            trimmed_entry.to_string(),
            format!("{trimmed_entry}/"),
            format!("/{trimmed_entry}"),
            format!("/{trimmed_entry}/"),
        ];
        let already = updated
            .lines()
            .any(|line| variants.iter().any(|v| line.trim() == v));
        if !already {
            if !updated.is_empty() && !updated.ends_with('\n') {
                updated.push('\n');
            }
            updated.push_str(trimmed_entry);
            updated.push('\n');
            changed = true;
        }
    }

    if changed {
        tokio::fs::write(&exclude_path, updated).await?;
    }

    Ok(())
}

/// Checks that no component along `rel` under `base` is a symbolic link.
async fn reject_symlink_on_relative_path(
    base: &Path,
    rel: &Path,
    check_leaf: bool,
) -> EdgeResult<()> {
    let mut cursor = base.to_path_buf();
    let comps: Vec<_> = rel.components().collect();
    let limit = if check_leaf {
        comps.len()
    } else {
        comps.len().saturating_sub(1)
    };
    for comp in comps.into_iter().take(limit) {
        cursor.push(comp);
        match tokio::fs::symlink_metadata(&cursor).await {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(EdgeError::Sandbox {
                    code: "SHARED_FOLDER_SYMLINK_PATH",
                    message: format!(
                        "symlink component rejected on worktree path '{}'",
                        rel.display()
                    ),
                });
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
            Err(err) => return Err(EdgeError::Io(err)),
        }
    }
    Ok(())
}

/// Safely fills a newly created worktree with:
/// 1. `.worktreeinclude` allowlist copies (rejecting `..`, symlinks on path, and credential files),
/// 2. `sharedFolders` symlinks from `repo_root` into `worktree_path`,
/// 3. `.git/info/exclude` protection so shared symlinks are never staged by `git add -A`.
pub async fn fill_worktree_environment(
    repo_root: &Path,
    worktree_path: &Path,
    shared_folders: &[String],
    copy_worktree_include: bool,
) -> EdgeResult<WorktreeFillReport> {
    let include_report = if copy_worktree_include {
        copy_worktree_includes(repo_root, worktree_path)?
    } else {
        WorktreeIncludeReport::default()
    };
    let linked_shared_folders =
        link_shared_folders(repo_root, worktree_path, shared_folders).await?;
    let exclude_entries: Vec<String> = linked_shared_folders
        .iter()
        .map(|rel| format!("/{rel}"))
        .collect();
    Ok(WorktreeFillReport {
        include_report,
        linked_shared_folders,
        exclude_entries,
    })
}

/// Symlinks `shared_folders` from `repo_root` into `worktree_path` and registers each path in
/// `.git/info/exclude` so `git add -A` inside the worktree never stages the shared symlinks.
///
/// Rejects `..` path traversal, absolute paths, symlinks anywhere along the source or destination
/// path, `.git` / `.fdbase-worktrees`, and private credential paths (`.ssh`, `.aws`, `.env`, etc.).
pub async fn link_shared_folders(
    repo_root: &Path,
    worktree_path: &Path,
    shared_folders: &[String],
) -> EdgeResult<Vec<String>> {
    let canonical_repo = tokio::fs::canonicalize(repo_root).await?;
    let canonical_wt = tokio::fs::canonicalize(worktree_path).await?;
    let mut linked = Vec::new();
    let mut exclude_entries = Vec::new();

    for raw in shared_folders {
        let Some(rel) = validate_safe_relative_path(raw) else {
            return Err(EdgeError::InvalidConfig(format!(
                "invalid shared folder relative path: '{raw}'"
            )));
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str == ".git"
            || rel_str.starts_with(".git/")
            || rel_str == WORKTREES_DIR_NAME
            || rel_str.starts_with(&format!("{WORKTREES_DIR_NAME}/"))
            || is_sensitive_credential_path(&rel_str)
        {
            return Err(EdgeError::InvalidConfig(format!(
                "forbidden or sensitive shared folder path: '{rel_str}'"
            )));
        }

        // Reject symlinks on any intermediate or leaf component under repo_root, and any
        // intermediate component under worktree_path.
        reject_symlink_on_relative_path(&canonical_repo, &rel, true).await?;
        reject_symlink_on_relative_path(&canonical_wt, &rel, false).await?;

        let src = canonical_repo.join(&rel);
        let src_meta = match tokio::fs::symlink_metadata(&src).await {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(EdgeError::Io(err)),
        };
        if src_meta.file_type().is_symlink() || !src_meta.is_dir() {
            continue;
        }
        let canonical_src = tokio::fs::canonicalize(&src).await?;
        if !canonical_src.starts_with(&canonical_repo) {
            return Err(EdgeError::Sandbox {
                code: "SHARED_FOLDER_ESCAPE",
                message: format!(
                    "shared folder '{}' resolves outside repo root",
                    rel.display()
                ),
            });
        }

        let dst = canonical_wt.join(&rel);
        if let Some(parent) = dst.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        if tokio::fs::symlink_metadata(&dst).await.is_ok() {
            continue;
        }

        #[cfg(unix)]
        {
            tokio::fs::symlink(&canonical_src, &dst).await?;
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(&canonical_src, &dst)?;
        }

        linked.push(rel_str.clone());
        exclude_entries.push(format!("/{rel_str}"));
    }

    if !exclude_entries.is_empty() {
        ensure_info_exclude_entries(&canonical_repo, &exclude_entries).await?;
    }

    Ok(linked)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::fs;

    use super::*;
    use crate::worktree::WORKTREE_INCLUDE_FILENAME;

    #[tokio::test]
    async fn fill_worktree_environment_copies_safe_includes_links_shared_folders_and_rejects_hazards()
     {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        run_git_checked(&repo_dir, &["init", "-b", "main"])
            .await
            .unwrap();
        run_git_checked(&repo_dir, &["config", "user.email", "test@fdbase.local"])
            .await
            .unwrap();
        run_git_checked(&repo_dir, &["config", "user.name", "FDBase Test"])
            .await
            .unwrap();
        fs::write(repo_dir.join("README.md"), "# repo\n").unwrap();
        run_git_checked(&repo_dir, &["add", "."]).await.unwrap();
        run_git_checked(&repo_dir, &["commit", "-m", "init"])
            .await
            .unwrap();

        fs::create_dir_all(repo_dir.join("config")).unwrap();
        fs::write(repo_dir.join("config/local.json"), r#"{"mode":"dev"}"#).unwrap();
        fs::write(repo_dir.join(".env"), "SECRET=do-not-copy\n").unwrap();
        fs::write(repo_dir.join("config/secrets.json"), r#"{"k":"v"}"#).unwrap();
        fs::create_dir_all(repo_dir.join(".ssh")).unwrap();
        fs::write(repo_dir.join(".ssh/id_rsa"), "PRIVATE KEY\n").unwrap();
        fs::create_dir_all(repo_dir.join("shared_deps")).unwrap();
        fs::write(repo_dir.join("shared_deps/pkg.txt"), "ok\n").unwrap();
        fs::create_dir_all(repo_dir.join("real_parent/nested")).unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                repo_dir.join("real_parent"),
                repo_dir.join("symlink_parent"),
            )
            .unwrap();
        }

        fs::write(
            repo_dir.join(WORKTREE_INCLUDE_FILENAME),
            "config/local.json\n.env\nconfig/secrets.json\n.ssh/id_rsa\n../escape.txt\nsymlink_parent/nested\n",
        )
        .unwrap();

        let wt_dir = tmp.path().join("wt-fill");
        run_git_checked(
            &repo_dir,
            &[
                "worktree",
                "add",
                "-b",
                "wt/fill-test",
                wt_dir.to_str().unwrap(),
                "main",
            ],
        )
        .await
        .unwrap();

        let report =
            fill_worktree_environment(&repo_dir, &wt_dir, &["shared_deps".to_string()], true)
                .await
                .unwrap();

        assert!(
            report
                .include_report
                .copied
                .iter()
                .any(|p| p == "config/local.json")
        );
        assert!(!wt_dir.join(".env").exists());
        assert!(!wt_dir.join("config/secrets.json").exists());
        assert!(!wt_dir.join(".ssh/id_rsa").exists());
        assert!(
            report
                .include_report
                .skipped_sensitive
                .iter()
                .any(|p| p == ".env")
        );
        assert!(
            report
                .include_report
                .skipped_sensitive
                .iter()
                .any(|p| p == "config/secrets.json")
        );
        assert!(
            report
                .include_report
                .skipped_invalid
                .iter()
                .any(|p| p == "../escape.txt")
        );
        #[cfg(unix)]
        assert!(
            report
                .include_report
                .skipped_symlinks
                .iter()
                .any(|p| p.contains("symlink_parent"))
        );

        assert_eq!(report.linked_shared_folders, vec!["shared_deps"]);
        assert_eq!(report.exclude_entries, vec!["/shared_deps"]);
        let exclude_content = fs::read_to_string(repo_dir.join(".git/info/exclude")).unwrap();
        assert!(exclude_content.contains("/shared_deps"));

        // `git add -A` inside the worktree must never stage `shared_deps`.
        run_git_checked(&wt_dir, &["add", "-A"]).await.unwrap();
        let staged = String::from_utf8_lossy(
            &run_git_checked(&wt_dir, &["diff", "--cached", "--name-only"])
                .await
                .unwrap(),
        )
        .to_string();
        assert!(
            !staged.contains("shared_deps"),
            "shared_deps must be excluded via .git/info/exclude, staged: {staged}"
        );

        assert!(
            link_shared_folders(&repo_dir, &wt_dir, &["../outside".to_string()])
                .await
                .is_err()
        );
        assert!(
            link_shared_folders(&repo_dir, &wt_dir, &[".ssh".to_string()])
                .await
                .is_err()
        );
        assert!(
            link_shared_folders(&repo_dir, &wt_dir, &[".env".to_string()])
                .await
                .is_err()
        );
        #[cfg(unix)]
        {
            let sym_err =
                link_shared_folders(&repo_dir, &wt_dir, &["symlink_parent/nested".to_string()])
                    .await;
            assert!(
                sym_err.is_err(),
                "symlink on intermediate component in sharedFolders must be rejected"
            );
        }
    }
}
