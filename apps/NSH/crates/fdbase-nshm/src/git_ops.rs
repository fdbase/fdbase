//! Safe workspace-scoped Git status, unified diff, commit log, and branch queries.
//!
//! Every operation enforces [`FolderTrustStore::check_access`] (`ReadOnly` minimum) before
//! running `git -C <canonical_root>` with `GIT_TERMINAL_PROMPT=0` and bounded stdout limits
//! so Agent Workbench renders real repo status and real unified diffs in `<DiffView>`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::process::Command;
use uuid::Uuid;

use edge_core::folder_trust::{FolderTrustLevel, FolderTrustStore};
use edge_core::task_executor::{assert_not_sensitive_path, is_sensitive_path_segment};

const DEFAULT_MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_DIFF_BYTES_CEILING: usize = 2 * 1024 * 1024;
const GIT_CMD_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CHECKPOINT_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHECKPOINT_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_STORED_CHECKPOINTS: usize = 64;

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

/// Summary returned by `git_stage`, `git_unstage`, and `git_discard` (`ZC-19`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMutationResult {
    pub ok: bool,
    pub repo_root: String,
    pub affected_paths: Vec<String>,
    pub all: bool,
}

/// Options for `git_discard` (`ZC-19`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiscardOptions {
    #[serde(default)]
    pub paths: Option<Vec<String>>,
    #[serde(default, alias = "include_untracked")]
    pub include_untracked: bool,
}

/// Result of `git_commit` (`ZC-19`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub repo_root: String,
    pub sha: String,
    pub short_sha: String,
    pub message: String,
}

/// Options for creating a turn-level non-destructive workspace checkpoint (`ZC-18`/`ZC-19`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointCreateOptions {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub paths: Option<Vec<String>>,
}

/// Metadata for a single file captured in a turn-level checkpoint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointFileMeta {
    pub path: String,
    pub existed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub size_bytes: usize,
}

/// Summary returned when creating a turn-level workspace checkpoint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointSummary {
    pub checkpoint_id: String,
    pub repo_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub created_at: String,
    pub files: Vec<GitCheckpointFileMeta>,
}

/// Request payload for previewing or applying a safe turn-level checkpoint rollback.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointRollbackRequest {
    #[serde(alias = "checkpoint_id")]
    pub checkpoint_id: String,
    #[serde(default, alias = "dry_run")]
    pub dry_run: bool,
    #[serde(default)]
    pub force: bool,
    #[serde(default, alias = "expected_hashes")]
    pub expected_hashes: HashMap<String, String>,
    #[serde(default)]
    pub paths: Option<Vec<String>>,
}

/// Conflict entry flagged when a file was modified externally since the checkpoint turn.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointConflict {
    pub path: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_sha256: Option<String>,
}

/// Outcome of previewing or applying a turn-level checkpoint rollback.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpointRollbackResult {
    pub checkpoint_id: String,
    pub dry_run: bool,
    pub applied: bool,
    pub head_matched: bool,
    pub restored_files: Vec<String>,
    pub removed_files: Vec<String>,
    pub conflicts: Vec<GitCheckpointConflict>,
}

#[derive(Debug, Clone)]
struct StoredCheckpointFile {
    path: String,
    existed: bool,
    sha256: Option<String>,
    bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
struct StoredCheckpoint {
    checkpoint_id: String,
    repo_root: PathBuf,
    head_sha: Option<String>,
    files: Vec<StoredCheckpointFile>,
}

#[derive(Default)]
struct CheckpointRegistry {
    order: VecDeque<String>,
    entries: HashMap<String, StoredCheckpoint>,
}

static CHECKPOINT_REGISTRY: OnceLock<Mutex<CheckpointRegistry>> = OnceLock::new();

fn checkpoint_registry() -> &'static Mutex<CheckpointRegistry> {
    CHECKPOINT_REGISTRY.get_or_init(|| Mutex::new(CheckpointRegistry::default()))
}

fn verify_trusted_root_with_level(
    trust_store: &FolderTrustStore,
    raw_root: &str,
    level: FolderTrustLevel,
) -> Result<PathBuf, GitOpError> {
    let trimmed = raw_root.trim();
    if trimmed.is_empty() {
        return Err(GitOpError::new(
            "INVALID_PATH",
            "repoRoot must not be empty",
        ));
    }
    trust_store
        .check_access(Path::new(trimmed), level)
        .map_err(|e| GitOpError::new("FOLDER_NOT_TRUSTED", e.to_string()))?;
    std::fs::canonicalize(trimmed)
        .map_err(|e| GitOpError::new("INVALID_PATH", format!("failed to canonicalize repo: {e}")))
}

fn verify_trusted_root(
    trust_store: &FolderTrustStore,
    raw_root: &str,
) -> Result<PathBuf, GitOpError> {
    verify_trusted_root_with_level(trust_store, raw_root, FolderTrustLevel::ReadOnly)
}

/// Validates a repository-relative file path strictly blocking `..` traversal, leading `-`,
/// absolute paths, `.git` internals, control characters, and sensitive credential paths.
pub fn validate_repo_rel_path(raw: &str) -> Result<String, GitOpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed.starts_with('-')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(GitOpError::new(
            "INVALID_PATH",
            format!("invalid repository relative path '{raw}'"),
        ));
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(GitOpError::new(
            "PATH_TRAVERSAL",
            format!("absolute path is forbidden in git operation: '{trimmed}'"),
        ));
    }
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s == ".git" || is_sensitive_path_segment(&s) {
                    return Err(GitOpError::new(
                        "SENSITIVE_PATH",
                        format!("protected or sensitive path segment '{s}' is forbidden"),
                    ));
                }
                clean.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitOpError::new(
                    "PATH_TRAVERSAL",
                    format!("path traversal is strictly forbidden: '{trimmed}'"),
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(GitOpError::new(
            "INVALID_PATH",
            "relative path resolved to empty",
        ));
    }
    assert_not_sensitive_path(&clean)
        .map_err(|e| GitOpError::new("SENSITIVE_PATH", e.to_string()))?;
    Ok(clean.to_string_lossy().replace('\\', "/"))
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

async fn resolve_head_sha(repo_root: &Path) -> Option<String> {
    run_git(repo_root, &["rev-parse", "--verify", "HEAD"])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn validate_paths_list(paths: Option<Vec<String>>) -> Result<Vec<String>, GitOpError> {
    let Some(list) = paths else {
        return Ok(Vec::new());
    };
    let mut clean = Vec::with_capacity(list.len());
    for raw in list {
        clean.push(validate_repo_rel_path(&raw)?);
    }
    Ok(clean)
}

/// Stages specific relative paths or all working-tree changes (`git add`) in a trusted repo (`ZC-19`).
pub async fn git_stage(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    paths: Option<Vec<String>>,
) -> Result<GitMutationResult, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let clean_paths = validate_paths_list(paths)?;
    let all = clean_paths.is_empty();
    if all {
        run_git(&canonical, &["add", "-A"]).await?;
    } else {
        let mut owned = vec!["add".to_string(), "--".to_string()];
        owned.extend(clean_paths.clone());
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        run_git(&canonical, &refs).await?;
    }
    Ok(GitMutationResult {
        ok: true,
        repo_root: canonical.to_string_lossy().to_string(),
        affected_paths: clean_paths,
        all,
    })
}

/// Unstages specific relative paths or all staged changes (`git reset HEAD`) in a trusted repo (`ZC-19`).
pub async fn git_unstage(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    paths: Option<Vec<String>>,
) -> Result<GitMutationResult, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let clean_paths = validate_paths_list(paths)?;
    let all = clean_paths.is_empty();
    let has_head = resolve_head_sha(&canonical).await.is_some();

    if has_head {
        if all {
            run_git(&canonical, &["reset", "HEAD", "--"]).await?;
        } else {
            let mut owned = vec!["reset".to_string(), "HEAD".to_string(), "--".to_string()];
            owned.extend(clean_paths.clone());
            let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
            run_git(&canonical, &refs).await?;
        }
    } else if all {
        let _ = run_git(
            &canonical,
            &["rm", "--cached", "-r", "--ignore-unmatch", "."],
        )
        .await?;
    } else {
        let mut owned = vec![
            "rm".to_string(),
            "--cached".to_string(),
            "-r".to_string(),
            "--ignore-unmatch".to_string(),
            "--".to_string(),
        ];
        owned.extend(clean_paths.clone());
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        run_git(&canonical, &refs).await?;
    }

    Ok(GitMutationResult {
        ok: true,
        repo_root: canonical.to_string_lossy().to_string(),
        affected_paths: clean_paths,
        all,
    })
}

/// Discards unstaged working-tree edits (and optionally confirmed untracked files) in a trusted
/// repo while rejecting path traversal (`..`) and never touching git commits (`ZC-19`).
pub async fn git_discard(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    opts: GitDiscardOptions,
) -> Result<GitMutationResult, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let clean_paths = validate_paths_list(opts.paths)?;
    let all = clean_paths.is_empty();

    let untracked_raw = run_git(
        &canonical,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )
    .await
    .unwrap_or_default();
    let untracked_set: HashSet<String> = untracked_raw
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();

    let mut affected = Vec::new();
    if all {
        if resolve_head_sha(&canonical).await.is_some() {
            let _ = run_git(&canonical, &["checkout", "--", "."]).await?;
        }
        if opts.include_untracked {
            for rel in &untracked_set {
                if let Ok(valid_rel) = validate_repo_rel_path(rel)
                    && remove_untracked_checked(&canonical, &valid_rel)?
                {
                    affected.push(valid_rel);
                }
            }
        }
    } else {
        let mut tracked_targets = Vec::new();
        let mut untracked_targets = Vec::new();
        for p in &clean_paths {
            if untracked_set.contains(p) {
                untracked_targets.push(p.clone());
            } else {
                tracked_targets.push(p.clone());
            }
        }
        if !tracked_targets.is_empty() {
            let mut owned = vec!["checkout".to_string(), "--".to_string()];
            owned.extend(tracked_targets.clone());
            let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
            run_git(&canonical, &refs).await?;
            affected.extend(tracked_targets);
        }
        for u in untracked_targets {
            if remove_untracked_checked(&canonical, &u)? {
                affected.push(u);
            }
        }
    }

    Ok(GitMutationResult {
        ok: true,
        repo_root: canonical.to_string_lossy().to_string(),
        affected_paths: affected,
        all,
    })
}

fn remove_untracked_checked(repo_root: &Path, rel: &str) -> Result<bool, GitOpError> {
    let target = repo_root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&target) else {
        return Ok(false);
    };
    if meta.file_type().is_symlink() {
        return Err(GitOpError::new(
            "PATH_TRAVERSAL",
            format!("refusing to remove symlink '{rel}'"),
        ));
    }
    let canon = std::fs::canonicalize(&target).map_err(|e| {
        GitOpError::new(
            "INVALID_PATH",
            format!("failed canonicalizing '{rel}': {e}"),
        )
    })?;
    if !canon.starts_with(repo_root) || canon == repo_root {
        return Err(GitOpError::new(
            "PATH_TRAVERSAL",
            format!("untracked target '{rel}' escaped repository root"),
        ));
    }
    if meta.is_dir() {
        std::fs::remove_dir_all(&canon).map_err(|e| {
            GitOpError::new("GIT_FAILED", format!("failed removing dir '{rel}': {e}"))
        })?;
    } else {
        std::fs::remove_file(&canon).map_err(|e| {
            GitOpError::new("GIT_FAILED", format!("failed removing file '{rel}': {e}"))
        })?;
    }
    Ok(true)
}

/// Commits staged changes in a trusted repository (`ZC-19`).
pub async fn git_commit(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    message: &str,
) -> Result<GitCommitResult, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let trimmed = message.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 || trimmed.bytes().any(|b| b == 0) {
        return Err(GitOpError::new(
            "INVALID_INPUT",
            "commit message must be a non-empty UTF-8 string (<= 8192 bytes, no NUL)",
        ));
    }
    run_git(&canonical, &["commit", "-m", trimmed]).await?;
    let sha = resolve_head_sha(&canonical)
        .await
        .ok_or_else(|| GitOpError::new("GIT_FAILED", "commit succeeded but HEAD sha unreadable"))?;
    let short_sha: String = sha.chars().take(7).collect();
    Ok(GitCommitResult {
        repo_root: canonical.to_string_lossy().to_string(),
        sha,
        short_sha,
        message: trimmed.to_string(),
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn read_checked_file_bytes(repo_root: &Path, rel: &str) -> Result<Option<Vec<u8>>, GitOpError> {
    let target = repo_root.join(rel);
    let meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(GitOpError::new("IO_ERROR", e.to_string())),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(GitOpError::new(
            "INVALID_PATH",
            format!("checkpoint target '{rel}' must be a regular non-symlink file"),
        ));
    }
    if meta.len() as usize > MAX_CHECKPOINT_FILE_BYTES {
        return Err(GitOpError::new(
            "FILE_TOO_LARGE",
            format!("checkpoint target '{rel}' exceeds {MAX_CHECKPOINT_FILE_BYTES} bytes"),
        ));
    }
    let canon = std::fs::canonicalize(&target)
        .map_err(|e| GitOpError::new("INVALID_PATH", e.to_string()))?;
    if !canon.starts_with(repo_root) {
        return Err(GitOpError::new(
            "PATH_TRAVERSAL",
            format!("checkpoint target '{rel}' escaped repository root"),
        ));
    }
    let bytes = std::fs::read(&canon).map_err(|e| GitOpError::new("IO_ERROR", e.to_string()))?;
    Ok(Some(bytes))
}

/// Creates a lightweight, non-destructive Turn-level workspace checkpoint over currently tracked
/// working-tree changes (or explicit workspace-relative paths) without mutating `HEAD` or commits
/// (`ZC-18`/`ZC-19`).
pub async fn git_checkpoint_create(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    opts: GitCheckpointCreateOptions,
) -> Result<GitCheckpointSummary, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let head_sha = resolve_head_sha(&canonical).await;

    let mut target_paths = validate_paths_list(opts.paths)?;
    if target_paths.is_empty() {
        let mut seen = HashSet::new();
        if head_sha.is_some() {
            let dirty = run_git(&canonical, &["diff", "--name-only", "-z", "HEAD"])
                .await
                .unwrap_or_default();
            for p in dirty.split('\0').filter(|s| !s.is_empty()) {
                if let Ok(clean) = validate_repo_rel_path(p)
                    && seen.insert(clean.clone())
                {
                    target_paths.push(clean);
                }
            }
        }
        let staged = run_git(&canonical, &["diff", "--cached", "--name-only", "-z"])
            .await
            .unwrap_or_default();
        for p in staged.split('\0').filter(|s| !s.is_empty()) {
            if let Ok(clean) = validate_repo_rel_path(p)
                && seen.insert(clean.clone())
            {
                target_paths.push(clean);
            }
        }
    }

    let mut stored_files = Vec::with_capacity(target_paths.len());
    let mut meta_files = Vec::with_capacity(target_paths.len());
    let mut total_bytes = 0usize;
    for rel in target_paths {
        let maybe_bytes = read_checked_file_bytes(&canonical, &rel)?;
        let (existed, sha256, size_bytes) = match &maybe_bytes {
            Some(b) => {
                total_bytes = total_bytes.saturating_add(b.len());
                if total_bytes > MAX_CHECKPOINT_TOTAL_BYTES {
                    return Err(GitOpError::new(
                        "CHECKPOINT_TOO_LARGE",
                        format!(
                            "checkpoint total size exceeded {MAX_CHECKPOINT_TOTAL_BYTES} bytes"
                        ),
                    ));
                }
                (true, Some(sha256_hex(b)), b.len())
            }
            None => (false, None, 0),
        };
        stored_files.push(StoredCheckpointFile {
            path: rel.clone(),
            existed,
            sha256: sha256.clone(),
            bytes: maybe_bytes,
        });
        meta_files.push(GitCheckpointFileMeta {
            path: rel,
            existed,
            sha256,
            size_bytes,
        });
    }

    let checkpoint_id = format!("chk-{}", Uuid::new_v4().simple());
    let stored = StoredCheckpoint {
        checkpoint_id: checkpoint_id.clone(),
        repo_root: canonical.clone(),
        head_sha: head_sha.clone(),
        files: stored_files,
    };
    {
        let mut reg = checkpoint_registry()
            .lock()
            .map_err(|_| GitOpError::new("LOCK_POISONED", "checkpoint registry poisoned"))?;
        while reg.order.len() >= MAX_STORED_CHECKPOINTS {
            if let Some(oldest) = reg.order.pop_front() {
                reg.entries.remove(&oldest);
            }
        }
        reg.order.push_back(checkpoint_id.clone());
        reg.entries.insert(checkpoint_id.clone(), stored);
    }

    Ok(GitCheckpointSummary {
        checkpoint_id,
        repo_root: canonical.to_string_lossy().to_string(),
        head_sha,
        label: opts.label,
        created_at: Utc::now().to_rfc3339(),
        files: meta_files,
    })
}

/// Safely previews (`dry_run: true`) or rolls back a Turn-level workspace checkpoint, verifying
/// that `HEAD` has not moved (never destroying unrelated commits) and surfacing hash conflicts
/// if any file was manually modified outside the turn (`ZC-18`/`ZC-19`).
pub async fn git_checkpoint_rollback(
    trust_store: &FolderTrustStore,
    repo_root: &str,
    req: GitCheckpointRollbackRequest,
) -> Result<GitCheckpointRollbackResult, GitOpError> {
    let canonical =
        verify_trusted_root_with_level(trust_store, repo_root, FolderTrustLevel::Standard)?;
    let stored = {
        let reg = checkpoint_registry()
            .lock()
            .map_err(|_| GitOpError::new("LOCK_POISONED", "checkpoint registry poisoned"))?;
        reg.entries
            .get(req.checkpoint_id.trim())
            .cloned()
            .ok_or_else(|| {
                GitOpError::new(
                    "CHECKPOINT_NOT_FOUND",
                    format!("checkpoint '{}' not found", req.checkpoint_id),
                )
            })?
    };

    if stored.repo_root != canonical {
        return Err(GitOpError::new(
            "REPO_MISMATCH",
            "checkpoint belongs to a different repository",
        ));
    }

    let current_head = resolve_head_sha(&canonical).await;
    let head_matched = current_head == stored.head_sha;
    if !head_matched {
        return Err(GitOpError::new(
            "HEAD_MISMATCH",
            "repository HEAD has changed since checkpoint was created; refusing rollback to protect unrelated commits",
        ));
    }

    let filter_paths: Option<HashSet<String>> = match req.paths {
        Some(list) if !list.is_empty() => {
            Some(validate_paths_list(Some(list))?.into_iter().collect())
        }
        _ => None,
    };

    let mut conflicts = Vec::new();
    let mut restored_files = Vec::new();
    let mut removed_files = Vec::new();

    // Evaluate all snapshotted files for hash conflicts before writing anything.
    let selected: Vec<&StoredCheckpointFile> = stored
        .files
        .iter()
        .filter(|f| {
            filter_paths
                .as_ref()
                .is_none_or(|set| set.contains(&f.path))
        })
        .collect();

    for entry in &selected {
        let current_bytes = read_checked_file_bytes(&canonical, &entry.path)?;
        let current_hash = current_bytes.as_deref().map(sha256_hex);
        if let Some(expected_hash) = req.expected_hashes.get(&entry.path)
            && current_hash.as_deref() != Some(expected_hash.as_str())
        {
            conflicts.push(GitCheckpointConflict {
                path: entry.path.clone(),
                reason: "file was modified externally after the turn completed".to_string(),
                expected_sha256: Some(expected_hash.clone()),
                current_sha256: current_hash.clone(),
            });
        }
        if entry.existed {
            if current_hash != entry.sha256 {
                restored_files.push(entry.path.clone());
            }
        } else if current_bytes.is_some() {
            removed_files.push(entry.path.clone());
        }
    }

    // Also inspect tracked files modified during the turn that were clean at checkpoint creation.
    let stored_path_set: HashSet<&str> = stored.files.iter().map(|f| f.path.as_str()).collect();
    let mut tracked_restore_from_head = Vec::new();
    if stored.head_sha.is_some() {
        let dirty = run_git(&canonical, &["diff", "--name-only", "-z", "HEAD"])
            .await
            .unwrap_or_default();
        for raw in dirty.split('\0').filter(|s| !s.is_empty()) {
            let Ok(clean) = validate_repo_rel_path(raw) else {
                continue;
            };
            if stored_path_set.contains(clean.as_str()) {
                continue;
            }
            if let Some(ref set) = filter_paths
                && !set.contains(&clean)
            {
                continue;
            }
            if let Some(expected_hash) = req.expected_hashes.get(&clean) {
                let current_hash = read_checked_file_bytes(&canonical, &clean)?
                    .as_deref()
                    .map(sha256_hex);
                if current_hash.as_deref() != Some(expected_hash.as_str()) {
                    conflicts.push(GitCheckpointConflict {
                        path: clean.clone(),
                        reason: "tracked file was modified externally after the turn completed"
                            .to_string(),
                        expected_sha256: Some(expected_hash.clone()),
                        current_sha256: current_hash,
                    });
                }
            }
            tracked_restore_from_head.push(clean.clone());
            restored_files.push(clean);
        }
    }

    if req.dry_run || (!conflicts.is_empty() && !req.force) {
        return Ok(GitCheckpointRollbackResult {
            checkpoint_id: stored.checkpoint_id,
            dry_run: req.dry_run,
            applied: false,
            head_matched,
            restored_files,
            removed_files,
            conflicts,
        });
    }

    // Apply exact snapshot restoration without touching unrelated commits or files.
    for entry in &selected {
        let abs = canonical.join(&entry.path);
        if entry.existed {
            if let Some(ref bytes) = entry.bytes {
                if let Some(parent) = abs.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| GitOpError::new("IO_ERROR", e.to_string()))?;
                }
                if let Ok(meta) = std::fs::symlink_metadata(&abs)
                    && meta.file_type().is_symlink()
                {
                    return Err(GitOpError::new(
                        "PATH_TRAVERSAL",
                        format!("refusing to overwrite symlink '{}'", entry.path),
                    ));
                }
                std::fs::write(&abs, bytes)
                    .map_err(|e| GitOpError::new("IO_ERROR", e.to_string()))?;
            }
        } else if abs.exists() {
            let _ = remove_untracked_checked(&canonical, &entry.path)?;
        }
    }

    if !tracked_restore_from_head.is_empty() {
        let mut owned = vec!["checkout".to_string(), "HEAD".to_string(), "--".to_string()];
        owned.extend(tracked_restore_from_head);
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        run_git(&canonical, &refs).await?;
    }

    Ok(GitCheckpointRollbackResult {
        checkpoint_id: stored.checkpoint_id,
        dry_run: false,
        applied: true,
        head_matched,
        restored_files,
        removed_files,
        conflicts,
    })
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

    #[tokio::test]
    async fn git_stage_unstage_discard_commit_and_safe_checkpoints_work() {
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
        run(&["config", "user.name", "Tester"]);
        run(&["config", "user.email", "test@fdbase.local"]);
        std::fs::write(repo.path().join("app.rs"), "fn main() {}\n").expect("write");
        run(&["add", "app.rs"]);
        run(&["commit", "-q", "-m", "init"]);

        let trust = FolderTrustStore::open_with_context(
            state_dir.path(),
            None,
            state_dir.path().to_path_buf(),
        )
        .expect("trust");
        let repo_str = repo.path().to_string_lossy().to_string();

        // ReadOnly trust must reject mutating git ops
        trust
            .grant(repo.path(), FolderTrustLevel::ReadOnly, None, "test")
            .expect("grant ro");
        assert_eq!(
            git_stage(&trust, &repo_str, None).await.unwrap_err().code,
            "FOLDER_NOT_TRUSTED"
        );

        // Upgrade to Standard trust
        trust
            .grant(repo.path(), FolderTrustLevel::Standard, None, "test")
            .expect("grant std");

        // Reject path traversal & `.git` paths
        assert_eq!(
            git_stage(&trust, &repo_str, Some(vec!["../escape.txt".into()]))
                .await
                .unwrap_err()
                .code,
            "PATH_TRAVERSAL"
        );
        assert_eq!(
            git_discard(
                &trust,
                &repo_str,
                GitDiscardOptions {
                    paths: Some(vec![".git/config".into()]),
                    include_untracked: false,
                },
            )
            .await
            .unwrap_err()
            .code,
            "SENSITIVE_PATH"
        );

        // Stage, unstage, discard single tracked + untracked files
        std::fs::write(
            repo.path().join("app.rs"),
            "fn main() { println!(\"v2\"); }\n",
        )
        .unwrap();
        std::fs::write(repo.path().join("temp.txt"), "scratch\n").unwrap();
        git_stage(&trust, &repo_str, Some(vec!["app.rs".into()]))
            .await
            .expect("stage");
        let st1 = git_status(&trust, &repo_str).await.expect("status");
        assert!(st1.staged.iter().any(|f| f.path == "app.rs"));

        git_unstage(&trust, &repo_str, Some(vec!["app.rs".into()]))
            .await
            .expect("unstage");
        let st2 = git_status(&trust, &repo_str).await.expect("status");
        assert!(st2.staged.is_empty());
        assert!(st2.unstaged.iter().any(|f| f.path == "app.rs"));

        git_discard(
            &trust,
            &repo_str,
            GitDiscardOptions {
                paths: Some(vec!["app.rs".into(), "temp.txt".into()]),
                include_untracked: true,
            },
        )
        .await
        .expect("discard");
        assert_eq!(
            std::fs::read_to_string(repo.path().join("app.rs")).unwrap(),
            "fn main() {}\n"
        );
        assert!(!repo.path().join("temp.txt").exists());

        // Turn-level Checkpoint create -> agent edit -> external edit conflict -> rollback
        let chk = git_checkpoint_create(
            &trust,
            &repo_str,
            GitCheckpointCreateOptions {
                label: Some("before turn 1".into()),
                paths: Some(vec!["app.rs".into(), "new_by_turn.rs".into()]),
            },
        )
        .await
        .expect("checkpoint create");
        assert_eq!(chk.files.len(), 2);

        // Agent edits app.rs and creates new_by_turn.rs
        let turn_edit = b"fn main() { /* agent */ }\n";
        std::fs::write(repo.path().join("app.rs"), turn_edit).unwrap();
        std::fs::write(repo.path().join("new_by_turn.rs"), "pub fn x() {}\n").unwrap();
        let expected_turn_hash = sha256_hex(turn_edit);

        // Simulate external manual edit -> conflict preview must NOT overwrite
        std::fs::write(
            repo.path().join("app.rs"),
            "fn main() { /* human edit */ }\n",
        )
        .unwrap();
        let mut expected_hashes = HashMap::new();
        expected_hashes.insert("app.rs".to_string(), expected_turn_hash);
        let conflict_res = git_checkpoint_rollback(
            &trust,
            &repo_str,
            GitCheckpointRollbackRequest {
                checkpoint_id: chk.checkpoint_id.clone(),
                dry_run: false,
                force: false,
                expected_hashes: expected_hashes.clone(),
                paths: None,
            },
        )
        .await
        .expect("conflict check");
        assert!(!conflict_res.applied);
        assert_eq!(conflict_res.conflicts.len(), 1);
        assert_eq!(conflict_res.conflicts[0].path, "app.rs");

        // Force rollback restores app.rs and removes new_by_turn.rs cleanly
        let applied = git_checkpoint_rollback(
            &trust,
            &repo_str,
            GitCheckpointRollbackRequest {
                checkpoint_id: chk.checkpoint_id.clone(),
                dry_run: false,
                force: true,
                expected_hashes,
                paths: None,
            },
        )
        .await
        .expect("force rollback");
        assert!(applied.applied);
        assert_eq!(
            std::fs::read_to_string(repo.path().join("app.rs")).unwrap(),
            "fn main() {}\n"
        );
        assert!(!repo.path().join("new_by_turn.rs").exists());

        // Commit advances HEAD -> old checkpoint must refuse rollback (HEAD_MISMATCH)
        std::fs::write(
            repo.path().join("app.rs"),
            "fn main() { /* committed */ }\n",
        )
        .unwrap();
        git_stage(&trust, &repo_str, Some(vec!["app.rs".into()]))
            .await
            .expect("stage commit");
        let committed = git_commit(&trust, &repo_str, "feat: update app")
            .await
            .expect("commit");
        assert_eq!(committed.short_sha.len(), 7);

        let head_err = git_checkpoint_rollback(
            &trust,
            &repo_str,
            GitCheckpointRollbackRequest {
                checkpoint_id: chk.checkpoint_id,
                dry_run: false,
                force: true,
                expected_hashes: HashMap::new(),
                paths: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(head_err.code, "HEAD_MISMATCH");
    }
}
