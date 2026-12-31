//! Safe workspace-scoped Git status, unified diff, commit log, and branch queries.
//!
//! Every operation enforces [`FolderTrustStore::check_access`] (`ReadOnly` minimum) before
//! running `git -C <canonical_root>` with `GIT_TERMINAL_PROMPT=0` and bounded stdout limits
//! so Agent Workbench renders real repo status and real unified diffs in `<DiffView>`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::process::Command;

use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};

const DEFAULT_MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_DIFF_BYTES_CEILING: usize = 2 * 1024 * 1024;
const GIT_CMD_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub struct GitOpError {
    pub code: &'static str,
    pub message: String,
}

impl GitOpError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    pub path: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub is_git_repo: bool,
    pub repo_root: String,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub dirty: bool,
    pub staged: Vec<GitFileStatus>,
    pub unstaged: Vec<GitFileStatus>,
    pub untracked: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffOptions {
    pub path: Option<String>,
    #[serde(default)]
    pub staged: bool,
    pub base_ref: Option<String>,
    pub max_bytes: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffStats {
    pub files_changed: usize,
    pub added: usize,
    pub deleted: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResult {
    pub repo_root: String,
    pub patch: String,
    pub stats: GitDiffStats,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitEntry {
    pub sha: String,
    pub short_sha: String,
    pub author: String,
    pub date: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchesResult {
    pub current: String,
    pub branches: Vec<String>,
}

fn verify_trusted_root(
    trust_store: &FolderTrustStore,
    raw_root: &str,
) -> Result<PathBuf, GitOpError> {
    let trimmed = raw_root.trim();
    if trimmed.is_empty() {
        return Err(GitOpError::new(
            "INVALID_PATH",
            "repoRoot must not be empty",
        ));
    }
    trust_store
        .check_access(Path::new(trimmed), FolderTrustLevel::ReadOnly)
        .map_err(|e| GitOpError::new("FOLDER_NOT_TRUSTED", e.to_string()))?;
    std::fs::canonicalize(trimmed)
        .map_err(|e| GitOpError::new("INVALID_PATH", format!("failed to canonicalize repo: {e}")))
}

fn validate_git_ref_or_path(raw: &str, label: &str) -> Result<String, GitOpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.starts_with('-')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(GitOpError::new(
            "INVALID_INPUT",
            format!("invalid {label}: must not start with '-' or contain control chars"),
        ));
    }
    Ok(trimmed.to_string())
}

async fn run_git(repo_root: &Path, args: &[&str]) -> Result<String, GitOpError> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_root)
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = tokio::time::timeout(GIT_CMD_TIMEOUT, cmd.output())
        .await
        .map_err(|_| GitOpError::new("GIT_TIMEOUT", "git command timed out"))?
        .map_err(|e| GitOpError::new("GIT_FAILED", format!("failed to run git: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(GitOpError::new(
            "GIT_FAILED",
            if stderr.is_empty() {
                format!("git exited with status {:?}", output.status.code())
            } else {
                stderr
            },
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Returns real working-tree Git status (branch, ahead/behind, staged/unstaged/untracked).
pub async fn git_status(
    trust_store: &FolderTrustStore,
    repo_root: &str,
) -> Result<GitStatusSummary, GitOpError> {
    let canonical = verify_trusted_root(trust_store, repo_root)?;
    let root_str = canonical.to_string_lossy().to_string();

    let Ok(out) = run_git(&canonical, &["status", "--porcelain=v2", "--branch"]).await else {
        return Ok(GitStatusSummary {
            is_git_repo: false,
            repo_root: root_str,
            branch: String::new(),
            head_sha: None,
            ahead: 0,
            behind: 0,
            dirty: false,
            staged: Vec::new(),
            unstaged: Vec::new(),
            untracked: Vec::new(),
        });
    };

    let mut branch = String::new();
    let mut head_sha: Option<String> = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();

    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            branch = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("# branch.oid ") {
            let sha = rest.trim();
            if sha != "(initial)" && !sha.is_empty() {
                head_sha = Some(sha.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    ahead = a.parse().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    behind = b.parse().unwrap_or(0);
                }
            }
        } else if let Some(path) = line.strip_prefix("? ") {
            untracked.push(path.to_string());
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            // Porcelain v2 ordinary/renamed entry:
            // `1 XY sub mH mI mW hH hI path`
            // `2 XY sub mH mI mW hH hI Xscore path\torigPath`
            let mut parts = line.splitn(9, ' ');
            let kind = parts.next().unwrap_or("");
            let xy = parts.next().unwrap_or("..");
            let path_field = if kind == "2" {
                let mut p2 = line.splitn(10, ' ');
                let raw = p2.nth(9).unwrap_or("");
                raw.split('\t').next().unwrap_or(raw)
            } else {
                parts.nth(6).unwrap_or("")
            };
            let bytes = xy.as_bytes();
            let x = bytes.first().copied().unwrap_or(b'.') as char;
            let y = bytes.get(1).copied().unwrap_or(b'.') as char;
            if x != '.' {
                staged.push(GitFileStatus {
                    path: path_field.to_string(),
                    status: x.to_string(),
                });
            }
            if y != '.' {
                unstaged.push(GitFileStatus {
                    path: path_field.to_string(),
                    status: y.to_string(),
                });
            }
        } else if line.starts_with("u ") {
            let path_field = line.splitn(11, ' ').nth(10).unwrap_or("");
            unstaged.push(GitFileStatus {
                path: path_field.to_string(),
                status: "U".to_string(),
            });
        }
    }

    let dirty = !staged.is_empty() || !unstaged.is_empty() || !untracked.is_empty();
    Ok(GitStatusSummary {
        is_git_repo: true,
        repo_root: root_str,
        branch,
        head_sha,
        ahead,
        behind,
        dirty,
        staged,
        unstaged,
        untracked,
    })
}

/// Computes a bounded unified diff patch + line stats for the trusted repository.
pub async fn git_diff(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    opts: GitDiffOptions,
) -> Result<GitDiffResult, GitOpError> {
    let canonical = verify_trusted_root(trust_store, repo_root)?;
    let max_bytes = opts
        .max_bytes
        .unwrap_or(DEFAULT_MAX_DIFF_BYTES)
        .clamp(1024, MAX_DIFF_BYTES_CEILING);

    let mut owned_args: Vec<String> = vec!["diff".to_string(), "--no-color".to_string()];
    if opts.staged {
        owned_args.push("--cached".to_string());
    }
    if let Some(ref base) = opts.base_ref
        && !base.trim().is_empty()
    {
        owned_args.push(validate_git_ref_or_path(base, "baseRef")?);
    }
    if let Some(ref p) = opts.path
        && !p.trim().is_empty()
    {
        owned_args.push("--".to_string());
        owned_args.push(validate_git_ref_or_path(p, "path")?);
    }
    let arg_refs: Vec<&str> = owned_args.iter().map(String::as_str).collect();
    let raw = run_git(&canonical, &arg_refs).await?;

    let mut files_changed = 0usize;
    let mut added = 0usize;
    let mut deleted = 0usize;
    for line in raw.lines() {
        if line.starts_with("diff --git ") {
            files_changed += 1;
        } else if line.starts_with('+') && !line.starts_with("+++ ") {
            added += 1;
        } else if line.starts_with('-') && !line.starts_with("--- ") {
            deleted += 1;
        }
    }

    let (patch, truncated) = if raw.len() > max_bytes {
        let mut end = max_bytes;
        while end > 0 && !raw.is_char_boundary(end) {
            end -= 1;
        }
        (raw[..end].to_string(), true)
    } else {
        (raw, false)
    };

    Ok(GitDiffResult {
        repo_root: canonical.to_string_lossy().to_string(),
        patch,
        stats: GitDiffStats {
            files_changed,
            added,
            deleted,
        },
        truncated,
    })
}

/// Returns recent commit entries for a trusted Git repository.
pub async fn git_log(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    limit: Option<u32>,
) -> Result<Vec<GitCommitEntry>, GitOpError> {
    let canonical = verify_trusted_root(trust_store, repo_root)?;
    let n = limit.unwrap_or(20).clamp(1, 100);
    let n_flag = format!("-n{n}");
    let out = run_git(
        &canonical,
        &["log", &n_flag, "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s"],
    )
    .await?;

    let mut entries = Vec::new();
    for line in out.lines() {
        let mut fields = line.split('\x1f');
        let (Some(sha), Some(short_sha), Some(author), Some(date), Some(subject)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        entries.push(GitCommitEntry {
            sha: sha.to_string(),
            short_sha: short_sha.to_string(),
            author: author.to_string(),
            date: date.to_string(),
            subject: subject.to_string(),
        });
    }
    Ok(entries)
}

/// Lists local branches and the active branch for a trusted Git repository.
pub async fn git_branches(
    trust_store: &FolderTrustStore,
    repo_root: &str,
) -> Result<GitBranchesResult, GitOpError> {
    let canonical = verify_trusted_root(trust_store, repo_root)?;
    let out = run_git(
        &canonical,
        &["branch", "--format=%(HEAD)%09%(refname:short)"],
    )
    .await?;
    let mut current = String::new();
    let mut branches = Vec::new();
    for line in out.lines() {
        if let Some((head, name)) = line.split_once('\t') {
            let clean = name.trim().to_string();
            if clean.is_empty() {
                continue;
            }
            if head.trim() == "*" {
                current = clean.clone();
            }
            branches.push(clean);
        }
    }
    Ok(GitBranchesResult { current, branches })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

    #[tokio::test]
    async fn git_status_diff_and_log_work_on_trusted_repo() {
        let state_dir = tempdir().expect("state");
        let repo = tempdir().expect("repo");

        let run = |args: &[&str]| {
            let st = StdCommand::new("git")
                .arg("-C")
                .arg(repo.path())
                .args(args)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "test@fdbase.local")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "test@fdbase.local")
                .status()
                .expect("run git");
            assert!(st.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        std::fs::write(repo.path().join("hello.txt"), "line1\n").expect("write");
        run(&["add", "hello.txt"]);
        run(&["commit", "-q", "-m", "initial commit"]);

        let trust = FolderTrustStore::open_with_context(
            state_dir.path(),
            None,
            state_dir.path().to_path_buf(),
        )
        .expect("trust");

        // Must fail closed before granting trust.
        assert_eq!(
            git_status(&trust, &repo.path().to_string_lossy())
                .await
                .unwrap_err()
                .code,
            "FOLDER_NOT_TRUSTED"
        );

        trust
            .grant(repo.path(), FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant");

        // Clean repo state.
        let clean_status = git_status(&trust, &repo.path().to_string_lossy())
            .await
            .expect("clean status");
        assert!(clean_status.is_git_repo);
        assert!(!clean_status.dirty);

        // Staged, unstaged, and untracked CJK filename (must NOT be octal-escaped).
        std::fs::write(repo.path().join("hello.txt"), "line1\nline2\n").expect("modify");
        std::fs::write(repo.path().join("staged.txt"), "staged\n").expect("staged");
        run(&["add", "staged.txt"]);
        std::fs::write(repo.path().join("中文说明.md"), "# 标题\n").expect("cjk");

        let status = git_status(&trust, &repo.path().to_string_lossy())
            .await
            .expect("status");
        assert!(status.is_git_repo);
        assert!(status.dirty);
        assert!(status.staged.iter().any(|f| f.path == "staged.txt"));
        assert!(status.unstaged.iter().any(|f| f.path == "hello.txt"));
        assert!(status.untracked.iter().any(|p| p == "中文说明.md"));

        let diff = git_diff(
            &trust,
            &repo.path().to_string_lossy(),
            GitDiffOptions::default(),
        )
        .await
        .expect("diff");
        assert!(diff.patch.contains("+line2"));
        assert_eq!(diff.stats.files_changed, 1);
        assert_eq!(diff.stats.added, 1);

        let log = git_log(&trust, &repo.path().to_string_lossy(), Some(5))
            .await
            .expect("log");
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].subject, "initial commit");

        // Non-git trusted directory returns clean `{ isGitRepo: false }` without error.
        let non_git = tempdir().expect("non_git");
        trust
            .grant(non_git.path(), FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant non_git");
        let ng_status = git_status(&trust, &non_git.path().to_string_lossy())
            .await
            .expect("non-git status");
        assert!(!ng_status.is_git_repo);
        assert!(!ng_status.dirty);
    }
}
