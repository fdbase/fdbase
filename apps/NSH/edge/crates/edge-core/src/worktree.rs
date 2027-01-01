//! Git Worktree Threads manager for concurrent isolated agent execution (ADR-0001).
//!
//! Provides a pure-Rust, fail-closed `WorktreeManager` that creates, lists, diffs,
//! and cleans up isolated `git worktree` checkouts under `<repo_root>/.fdbase-worktrees/<thread_id>`
//! without polluting `git status` in the main repository.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::error::{EdgeError, EdgeResult};
use crate::task_executor::validate_path_in_allowed_roots;

/// Hidden directory inside a repository holding isolated worktree checkouts.
pub const WORKTREES_DIR_NAME: &str = ".fdbase-worktrees";

/// Git branch prefix assigned to managed worktree threads.
pub const THREAD_BRANCH_PREFIX: &str = "fdbase/thread/";

/// Maximum UTF-8 bytes retained per file diff before truncation (256 KiB).
pub const MAX_FILE_DIFF_BYTES: usize = 256 * 1024;

/// Maximum UTF-8 bytes retained across all file diffs in a single summary (2 MiB).
pub const MAX_TOTAL_DIFF_BYTES: usize = 2 * 1024 * 1024;

/// Bounded execution timeout for each git subprocess invocation.
pub const DEFAULT_GIT_TIMEOUT: Duration = Duration::from_secs(30);

const MAX_THREAD_ID_LEN: usize = 64;
const MAX_GIT_REF_LEN: usize = 256;

/// Metadata describing a git worktree entry associated with a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeThreadInfo {
    pub thread_id: String,
    pub repo_root: PathBuf,
    pub worktree_path: PathBuf,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub base_ref: Option<String>,
    pub created_at: Option<String>,
    pub locked: bool,
    pub prunable: bool,
    pub is_main: bool,
}

/// Classification of a file modification within a worktree thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
}

/// Per-file diff metadata and optional bounded unified diff content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFileChange {
    pub path: String,
    pub status: FileChangeStatus,
    pub insertions: u64,
    pub deletions: u64,
    pub diff: Option<String>,
    pub truncated: bool,
}

/// Aggregated diff summary for a managed worktree thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffSummary {
    pub thread_id: String,
    pub worktree_path: PathBuf,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub files: Vec<WorktreeFileChange>,
    pub total_insertions: u64,
    pub total_deletions: u64,
    pub total_files: usize,
    pub truncated: bool,
}

/// Outcome of cleaning up a managed worktree thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCleanupResult {
    pub thread_id: String,
    pub worktree_path: PathBuf,
    pub removed: bool,
    pub branch_deleted: bool,
    pub pruned: bool,
}

/// Validates a worktree thread identifier against `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`.
///
/// Explicitly rejects empty strings, `.`, `..`, embedded `..`, `/`, `\`, leading `-`,
/// control characters, whitespace, and identifiers longer than 64 bytes.
pub fn validate_thread_id(id: &str) -> EdgeResult<()> {
    if id.is_empty() || id.len() > MAX_THREAD_ID_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "thread_id must be 1..={MAX_THREAD_ID_LEN} ASCII characters"
        )));
    }
    if id == "." || id == ".." || id.contains("..") || id.contains('/') || id.contains('\\') {
        return Err(EdgeError::InvalidConfig(format!(
            "thread_id contains forbidden path or ref sequence: '{id}'"
        )));
    }
    let bytes = id.as_bytes();
    if bytes[0] == b'-' || !bytes[0].is_ascii_alphanumeric() {
        return Err(EdgeError::InvalidConfig(format!(
            "thread_id must start with an ASCII alphanumeric character: '{id}'"
        )));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(EdgeError::InvalidConfig(format!(
            "thread_id contains disallowed characters: '{id}'"
        )));
    }
    if id.ends_with('.') || id.ends_with(".lock") {
        return Err(EdgeError::InvalidConfig(format!(
            "thread_id must not end with '.' or '.lock': '{id}'"
        )));
    }
    Ok(())
}

/// Validates a git ref name against option injection and invalid git ref syntax.
///
/// Rejects empty strings, leading `-`, `..`, control characters, whitespace,
/// `~`, `^`, `:`, `?`, `*`, `[`, `\`, and `@{`.
pub fn validate_git_ref(ref_name: &str) -> EdgeResult<()> {
    if ref_name.is_empty() || ref_name.len() > MAX_GIT_REF_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "git ref must be 1..={MAX_GIT_REF_LEN} bytes"
        )));
    }
    if ref_name.starts_with('-') {
        return Err(EdgeError::InvalidConfig(format!(
            "git ref must not start with '-': '{ref_name}'"
        )));
    }
    if ref_name.contains("..") || ref_name.contains("@{") {
        return Err(EdgeError::InvalidConfig(format!(
            "git ref contains forbidden sequence ('..' or '@{{'): '{ref_name}'"
        )));
    }
    if ref_name.starts_with('/')
        || ref_name.ends_with('/')
        || ref_name.contains("//")
        || ref_name.ends_with('.')
        || ref_name.ends_with(".lock")
    {
        return Err(EdgeError::InvalidConfig(format!(
            "git ref has invalid slash or dot placement: '{ref_name}'"
        )));
    }
    for ch in ref_name.chars() {
        let code = ch as u32;
        if code < 0x20 || code == 0x7f || ch.is_whitespace() {
            return Err(EdgeError::InvalidConfig(format!(
                "git ref contains disallowed control or whitespace character: '{ref_name}'"
            )));
        }
        if matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\') {
            return Err(EdgeError::InvalidConfig(format!(
                "git ref contains disallowed character '{ch}': '{ref_name}'"
            )));
        }
    }
    Ok(())
}

/// Truncates a UTF-8 string to at most `max_bytes` bytes on a valid char boundary.
///
/// Returns `(slice, was_truncated)`.
pub fn truncate_utf8_char_boundary(input: &str, max_bytes: usize) -> (&str, bool) {
    if input.len() <= max_bytes {
        return (input, false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (&input[..end], true)
}

/// Parses `git worktree list --porcelain` output into structured `WorktreeThreadInfo` records.
pub fn parse_worktree_porcelain(output: &str, repo_root: &Path) -> Vec<WorktreeThreadInfo> {
    let mut entries = Vec::new();
    let mut current_path: Option<PathBuf> = None;
    let mut head_commit: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut locked = false;
    let mut prunable = false;

    let flush = |entries: &mut Vec<WorktreeThreadInfo>,
                 current_path: &mut Option<PathBuf>,
                 head_commit: &mut Option<String>,
                 branch: &mut Option<String>,
                 locked: &mut bool,
                 prunable: &mut bool| {
        if let Some(worktree_path) = current_path.take() {
            let is_main = entries.is_empty();
            let thread_id = derive_thread_id(&worktree_path, branch.as_deref(), repo_root, is_main);
            let created_at = read_dir_timestamp(&worktree_path);
            entries.push(WorktreeThreadInfo {
                thread_id,
                repo_root: repo_root.to_path_buf(),
                worktree_path,
                branch: branch.take(),
                head_commit: head_commit.take(),
                base_ref: None,
                created_at,
                locked: *locked,
                prunable: *prunable,
                is_main,
            });
            *locked = false;
            *prunable = false;
        }
    };

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            flush(
                &mut entries,
                &mut current_path,
                &mut head_commit,
                &mut branch,
                &mut locked,
                &mut prunable,
            );
            continue;
        }

        if let Some(path_str) = line.strip_prefix("worktree ") {
            if current_path.is_some() {
                flush(
                    &mut entries,
                    &mut current_path,
                    &mut head_commit,
                    &mut branch,
                    &mut locked,
                    &mut prunable,
                );
            }
            current_path = Some(PathBuf::from(path_str));
        } else if let Some(sha) = line.strip_prefix("HEAD ") {
            let trimmed = sha.trim();
            if !trimmed.is_empty() {
                head_commit = Some(trimmed.to_string());
            }
        } else if let Some(raw_branch) = line.strip_prefix("branch ") {
            let normalized = raw_branch
                .strip_prefix("refs/heads/")
                .unwrap_or(raw_branch)
                .to_string();
            branch = Some(normalized);
        } else if line == "detached" || line == "bare" {
            branch = None;
        } else if line == "locked" || line.starts_with("locked ") {
            locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            prunable = true;
        }
    }

    flush(
        &mut entries,
        &mut current_path,
        &mut head_commit,
        &mut branch,
        &mut locked,
        &mut prunable,
    );

    entries
}

fn derive_thread_id(
    worktree_path: &Path,
    branch: Option<&str>,
    repo_root: &Path,
    is_main: bool,
) -> String {
    if let Some(b) = branch
        && let Some(stripped) = b.strip_prefix(THREAD_BRANCH_PREFIX)
        && !stripped.is_empty()
    {
        return stripped.to_string();
    }
    let worktrees_dir = repo_root.join(WORKTREES_DIR_NAME);
    if let Ok(rel) = worktree_path.strip_prefix(&worktrees_dir)
        && let Some(name) = rel.file_name().and_then(|n| n.to_str())
        && !name.is_empty()
    {
        return name.to_string();
    }
    if is_main {
        return "main".to_string();
    }
    worktree_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("worktree")
        .to_string()
}

fn read_dir_timestamp(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let sys_time = meta.created().or_else(|_| meta.modified()).ok()?;
    let dt: DateTime<Utc> = sys_time.into();
    Some(dt.to_rfc3339())
}

struct GitOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    success: bool,
    exit_code: Option<i32>,
}

async fn run_git(cwd: &Path, args: &[&str], timeout: Duration) -> EdgeResult<GitOutput> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = cmd.spawn().map_err(|e| {
        EdgeError::InvalidConfig(format!("failed to spawn git in '{}': {e}", cwd.display()))
    })?;

    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| {
            EdgeError::Timeout(format!(
                "git command timed out after {}s: git {}",
                timeout.as_secs(),
                args.join(" ")
            ))
        })?
        .map_err(EdgeError::Io)?;

    Ok(GitOutput {
        stdout: output.stdout,
        stderr: output.stderr,
        success: output.status.success(),
        exit_code: output.status.code(),
    })
}

async fn run_git_checked(cwd: &Path, args: &[&str]) -> EdgeResult<Vec<u8>> {
    let out = run_git(cwd, args, DEFAULT_GIT_TIMEOUT).await?;
    if !out.success {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let code = out
            .exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".to_string());
        return Err(EdgeError::InvalidConfig(format!(
            "git {} failed (exit {code}): {stderr}",
            args.join(" ")
        )));
    }
    Ok(out.stdout)
}

async fn resolve_validated_repo_root(
    repo_root: &Path,
    allowed_roots: &[PathBuf],
) -> EdgeResult<PathBuf> {
    let raw_str = repo_root
        .to_str()
        .ok_or_else(|| EdgeError::InvalidConfig("repo_root path is not valid UTF-8".to_string()))?;
    let canonical_input = validate_path_in_allowed_roots(raw_str, allowed_roots, true)?;

    let toplevel_bytes =
        run_git_checked(&canonical_input, &["rev-parse", "--show-toplevel"]).await?;
    let toplevel_str = String::from_utf8_lossy(&toplevel_bytes).trim().to_string();
    if toplevel_str.is_empty() {
        return Err(EdgeError::InvalidConfig(format!(
            "directory is not inside a git repository: '{}'",
            canonical_input.display()
        )));
    }

    validate_path_in_allowed_roots(&toplevel_str, allowed_roots, true)
}

async fn ensure_worktrees_excluded(repo_root: &Path) -> EdgeResult<()> {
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

    let already_ignored = existing.lines().any(|line| {
        let trimmed = line.trim();
        matches!(
            trimmed,
            ".fdbase-worktrees"
                | ".fdbase-worktrees/"
                | "/.fdbase-worktrees"
                | "/.fdbase-worktrees/"
        )
    });

    if !already_ignored {
        let mut updated = existing;
        if !updated.is_empty() && !updated.ends_with('\n') {
            updated.push('\n');
        }
        updated.push_str(WORKTREES_DIR_NAME);
        updated.push_str("/\n");
        tokio::fs::write(&exclude_path, updated).await?;
    }

    Ok(())
}

fn parse_name_status_z(raw: &[u8]) -> Vec<(FileChangeStatus, String)> {
    let mut results = Vec::new();
    let tokens: Vec<&[u8]> = raw.split(|&b| b == 0).filter(|t| !t.is_empty()).collect();
    let mut idx = 0;

    while idx < tokens.len() {
        let status_tok = String::from_utf8_lossy(tokens[idx]);
        idx += 1;
        let first_char = status_tok.chars().next().unwrap_or('M');
        match first_char {
            'R' | 'C' => {
                // Rename / copy emits two paths: <old_path>\0<new_path>\0
                if idx + 1 < tokens.len() {
                    let new_path = String::from_utf8_lossy(tokens[idx + 1]).to_string();
                    let status = if first_char == 'R' {
                        FileChangeStatus::Renamed
                    } else {
                        FileChangeStatus::Added
                    };
                    results.push((status, new_path));
                    idx += 2;
                } else {
                    break;
                }
            }
            'A' => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    results.push((FileChangeStatus::Added, path));
                    idx += 1;
                }
            }
            'D' => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    results.push((FileChangeStatus::Deleted, path));
                    idx += 1;
                }
            }
            _ => {
                if idx < tokens.len() {
                    let path = String::from_utf8_lossy(tokens[idx]).to_string();
                    results.push((FileChangeStatus::Modified, path));
                    idx += 1;
                }
            }
        }
    }

    results
}

fn parse_numstat_z(raw: &[u8]) -> HashMap<String, (u64, u64)> {
    let mut stats = HashMap::new();
    let mut cursor = 0;

    while cursor < raw.len() {
        let Some(nul_rel) = raw[cursor..].iter().position(|&b| b == 0) else {
            break;
        };
        let record = &raw[cursor..cursor + nul_rel];
        cursor += nul_rel + 1;

        if record.is_empty() {
            continue;
        }

        let record_str = String::from_utf8_lossy(record);
        let mut parts = record_str.splitn(3, '\t');
        let ins_str = parts.next().unwrap_or("0");
        let del_str = parts.next().unwrap_or("0");
        let path_part = parts.next().unwrap_or("");

        let insertions = ins_str.parse::<u64>().unwrap_or(0);
        let deletions = del_str.parse::<u64>().unwrap_or(0);

        let path = if path_part.is_empty() {
            // Rename format in `git diff --numstat -z`:
            // `<ins>\t<del>\t\0<old_path>\0<new_path>\0`
            let Some(old_end) = raw[cursor..].iter().position(|&b| b == 0) else {
                break;
            };
            cursor += old_end + 1;
            let Some(new_end) = raw[cursor..].iter().position(|&b| b == 0) else {
                break;
            };
            let new_path = String::from_utf8_lossy(&raw[cursor..cursor + new_end]).to_string();
            cursor += new_end + 1;
            new_path
        } else {
            path_part.to_string()
        };

        stats.insert(path, (insertions, deletions));
    }

    stats
}

async fn build_untracked_file_diff(
    worktree_path: &Path,
    rel_path: &str,
    max_diff_bytes: usize,
) -> EdgeResult<(u64, Option<String>, bool)> {
    let abs_path = worktree_path.join(rel_path);
    let mut file = match tokio::fs::File::open(&abs_path).await {
        Ok(f) => f,
        Err(_) => return Ok((0, None, false)),
    };

    // Read up to `MAX_FILE_DIFF_BYTES + 1` bytes to avoid unbounded memory allocation.
    let read_cap = MAX_FILE_DIFF_BYTES + 1;
    let mut buf = Vec::new();
    let mut limited = (&mut file).take(read_cap as u64);
    limited.read_to_end(&mut buf).await?;

    let read_truncated = buf.len() > MAX_FILE_DIFF_BYTES;
    if read_truncated {
        buf.truncate(MAX_FILE_DIFF_BYTES);
    }

    if buf.contains(&0) {
        let msg = format!("Binary files /dev/null and b/{rel_path} differ\n");
        if max_diff_bytes == 0 {
            return Ok((0, None, true));
        }
        let (sliced, cap_truncated) = truncate_utf8_char_boundary(&msg, max_diff_bytes);
        return Ok((0, Some(sliced.to_string()), read_truncated || cap_truncated));
    }

    let text = String::from_utf8_lossy(&buf);
    let line_count = text.lines().count() as u64;

    if max_diff_bytes == 0 {
        return Ok((line_count, None, true));
    }

    let mut diff = String::with_capacity(text.len().min(max_diff_bytes) + 128);
    diff.push_str(&format!("--- /dev/null\n+++ b/{rel_path}\n"));
    if line_count > 0 {
        diff.push_str(&format!("@@ -0,0 +1,{line_count} @@\n"));
        for line in text.lines() {
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
            if diff.len() > max_diff_bytes {
                break;
            }
        }
    }

    let (sliced, cap_truncated) = truncate_utf8_char_boundary(&diff, max_diff_bytes);
    Ok((
        line_count,
        Some(sliced.to_string()),
        read_truncated || cap_truncated,
    ))
}

/// Concurrent Git Worktree Threads manager.
#[derive(Debug, Clone, Default)]
pub struct WorktreeManager;

impl WorktreeManager {
    /// Creates an isolated git worktree checkout under `<repo_root>/.fdbase-worktrees/<thread_id>`
    /// on branch `fdbase/thread/<thread_id>` starting from `base_ref` (defaults to `HEAD`).
    pub async fn create_thread(
        repo_root: &Path,
        thread_id: &str,
        base_ref: Option<&str>,
        allowed_roots: &[PathBuf],
    ) -> EdgeResult<WorktreeThreadInfo> {
        validate_thread_id(thread_id)?;
        let effective_base = base_ref.unwrap_or("HEAD");
        validate_git_ref(effective_base)?;

        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;
        ensure_worktrees_excluded(&toplevel).await?;

        let worktrees_dir = toplevel.join(WORKTREES_DIR_NAME);
        tokio::fs::create_dir_all(&worktrees_dir).await?;

        let worktree_path = worktrees_dir.join(thread_id);
        if tokio::fs::try_exists(&worktree_path).await? {
            return Err(EdgeError::InvalidConfig(format!(
                "worktree thread '{thread_id}' already exists at '{}'",
                worktree_path.display()
            )));
        }

        let worktree_path_str = worktree_path.to_str().ok_or_else(|| {
            EdgeError::InvalidConfig("worktree path is not valid UTF-8".to_string())
        })?;
        let branch_name = format!("{THREAD_BRANCH_PREFIX}{thread_id}");

        run_git_checked(
            &toplevel,
            &[
                "worktree",
                "add",
                "-b",
                &branch_name,
                "--",
                worktree_path_str,
                effective_base,
            ],
        )
        .await?;

        let canonical_wt = tokio::fs::canonicalize(&worktree_path).await?;
        let head_bytes = run_git_checked(&canonical_wt, &["rev-parse", "--verify", "HEAD"]).await?;
        let head_commit = String::from_utf8_lossy(&head_bytes).trim().to_string();

        Ok(WorktreeThreadInfo {
            thread_id: thread_id.to_string(),
            repo_root: toplevel,
            worktree_path: canonical_wt,
            branch: Some(branch_name),
            head_commit: if head_commit.is_empty() {
                None
            } else {
                Some(head_commit)
            },
            base_ref: Some(effective_base.to_string()),
            created_at: Some(Utc::now().to_rfc3339()),
            locked: false,
            prunable: false,
            is_main: false,
        })
    }

    /// Creates a new isolated thread worktree with optional `carry_changes` and `.worktreeinclude` copy.
    pub async fn create_thread_with_options(
        repo_root: &Path,
        thread_id: &str,
        base_ref: Option<&str>,
        opts: WorktreeCreateOptions,
        allowed_roots: &[PathBuf],
    ) -> EdgeResult<WorktreeThreadInfo> {
        let info = Self::create_thread(repo_root, thread_id, base_ref, allowed_roots).await?;
        let toplevel = info.repo_root.clone();
        let wt_path = info.worktree_path.clone();
        // Apply `.worktreeinclude` safely (blocking traversal, symlinks, and sensitive files).
        let _ = apply_worktree_include(&toplevel, &wt_path).await;
        if opts.carry_changes {
            carry_dirty_changes(&toplevel, &wt_path).await?;
        }
        Ok(info)
    }

    /// Lists all git worktrees registered in `repo_root` by parsing `git worktree list --porcelain`.
    pub async fn list_threads(
        repo_root: &Path,
        allowed_roots: &[PathBuf],
    ) -> EdgeResult<Vec<WorktreeThreadInfo>> {
        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;
        let out = run_git_checked(&toplevel, &["worktree", "list", "--porcelain"]).await?;
        let text = String::from_utf8_lossy(&out);
        Ok(parse_worktree_porcelain(&text, &toplevel))
    }

    /// Computes staged, unstaged, committed-on-thread, and untracked changes for a worktree thread
    /// with strict per-file (`256 KiB`) and total (`2 MiB`) UTF-8 char-boundary-safe diff caps.
    pub async fn diff_thread(
        repo_root: &Path,
        thread_id: &str,
        allowed_roots: &[PathBuf],
    ) -> EdgeResult<WorktreeDiffSummary> {
        validate_thread_id(thread_id)?;
        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;

        let worktrees_dir = toplevel.join(WORKTREES_DIR_NAME);
        let canonical_worktrees_dir =
            tokio::fs::canonicalize(&worktrees_dir).await.map_err(|_| {
                EdgeError::InvalidConfig(format!(
                    "worktree thread '{thread_id}' does not exist in '{}'",
                    toplevel.display()
                ))
            })?;
        let target_path = worktrees_dir.join(thread_id);
        let canonical_target = tokio::fs::canonicalize(&target_path).await.map_err(|_| {
            EdgeError::InvalidConfig(format!(
                "worktree thread '{thread_id}' does not exist at '{}'",
                target_path.display()
            ))
        })?;

        if !canonical_target.starts_with(&canonical_worktrees_dir)
            || canonical_target == canonical_worktrees_dir
            || canonical_target == toplevel
        {
            return Err(EdgeError::Sandbox {
                code: "WORKTREE_PATH_VIOLATION",
                message: format!(
                    "refusing to diff path outside '{WORKTREES_DIR_NAME}': '{}'",
                    canonical_target.display()
                ),
            });
        }

        let branch_out = run_git(
            &canonical_target,
            &["rev-parse", "--abbrev-ref", "HEAD"],
            DEFAULT_GIT_TIMEOUT,
        )
        .await?;
        let branch = if branch_out.success {
            let b = String::from_utf8_lossy(&branch_out.stdout)
                .trim()
                .to_string();
            if b.is_empty() || b == "HEAD" {
                None
            } else {
                Some(b)
            }
        } else {
            None
        };

        // Resolve merge-base with the main repo HEAD so both committed branch changes and
        // staged/unstaged working-tree edits are captured; fall back to HEAD.
        let base_ref = resolve_diff_base(&toplevel, &canonical_target).await;

        let name_status_bytes = run_git_checked(
            &canonical_target,
            &[
                "diff",
                "--name-status",
                "-z",
                "--find-renames",
                &base_ref,
                "--",
            ],
        )
        .await?;
        let numstat_bytes = run_git_checked(
            &canonical_target,
            &["diff", "--numstat", "-z", "--find-renames", &base_ref, "--"],
        )
        .await?;

        let tracked_entries = parse_name_status_z(&name_status_bytes);
        let numstat_map = parse_numstat_z(&numstat_bytes);

        let untracked_bytes = run_git_checked(
            &canonical_target,
            &["ls-files", "--others", "--exclude-standard", "-z"],
        )
        .await?;
        let untracked_paths: Vec<String> = untracked_bytes
            .split(|&b| b == 0)
            .filter(|t| !t.is_empty())
            .map(|t| String::from_utf8_lossy(t).to_string())
            .collect();

        let mut files = Vec::with_capacity(tracked_entries.len() + untracked_paths.len());
        let mut remaining_total = MAX_TOTAL_DIFF_BYTES;
        let mut total_insertions: u64 = 0;
        let mut total_deletions: u64 = 0;
        let mut summary_truncated = false;

        for (status, path) in tracked_entries {
            let (insertions, deletions) = numstat_map.get(&path).copied().unwrap_or((0, 0));
            total_insertions = total_insertions.saturating_add(insertions);
            total_deletions = total_deletions.saturating_add(deletions);

            let file_cap = MAX_FILE_DIFF_BYTES.min(remaining_total);
            let (diff, file_truncated) = if file_cap == 0 {
                summary_truncated = true;
                (None, true)
            } else {
                let raw_diff = run_git_checked(
                    &canonical_target,
                    &[
                        "diff",
                        "--no-color",
                        "--find-renames",
                        &base_ref,
                        "--",
                        &path,
                    ],
                )
                .await?;
                let diff_text = String::from_utf8_lossy(&raw_diff);
                let (sliced, was_trunc) = truncate_utf8_char_boundary(&diff_text, file_cap);
                remaining_total = remaining_total.saturating_sub(sliced.len());
                if was_trunc {
                    summary_truncated = true;
                }
                (Some(sliced.to_string()), was_trunc)
            };

            files.push(WorktreeFileChange {
                path,
                status,
                insertions,
                deletions,
                diff,
                truncated: file_truncated,
            });
        }

        for rel_path in untracked_paths {
            let file_cap = MAX_FILE_DIFF_BYTES.min(remaining_total);
            let (insertions, diff, file_truncated) =
                build_untracked_file_diff(&canonical_target, &rel_path, file_cap).await?;
            total_insertions = total_insertions.saturating_add(insertions);
            if let Some(ref d) = diff {
                remaining_total = remaining_total.saturating_sub(d.len());
            }
            if file_truncated {
                summary_truncated = true;
            }

            files.push(WorktreeFileChange {
                path: rel_path,
                status: FileChangeStatus::Untracked,
                insertions,
                deletions: 0,
                diff,
                truncated: file_truncated,
            });
        }

        let total_files = files.len();

        Ok(WorktreeDiffSummary {
            thread_id: thread_id.to_string(),
            worktree_path: canonical_target,
            branch,
            base_ref: Some(base_ref),
            files,
            total_insertions,
            total_deletions,
            total_files,
            truncated: summary_truncated,
        })
    }

    /// Safely removes a managed worktree thread strictly under `<repo_root>/.fdbase-worktrees/`,
    /// prunes stale git worktree metadata, and optionally deletes `fdbase/thread/<thread_id>`.
    pub async fn cleanup_thread(
        repo_root: &Path,
        thread_id: &str,
        force: bool,
        delete_branch: bool,
        allowed_roots: &[PathBuf],
    ) -> EdgeResult<WorktreeCleanupResult> {
        validate_thread_id(thread_id)?;
        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;

        let worktrees_dir = toplevel.join(WORKTREES_DIR_NAME);
        let expected_target = worktrees_dir.join(thread_id);

        if expected_target == toplevel || expected_target.parent() != Some(worktrees_dir.as_path())
        {
            return Err(EdgeError::Sandbox {
                code: "WORKTREE_PATH_VIOLATION",
                message: format!(
                    "refusing to remove path outside '{WORKTREES_DIR_NAME}': '{}'",
                    expected_target.display()
                ),
            });
        }

        let target_exists = tokio::fs::try_exists(&expected_target).await?;
        let final_target = if target_exists {
            let canonical_worktrees_dir = tokio::fs::canonicalize(&worktrees_dir).await?;
            let canonical_target = tokio::fs::canonicalize(&expected_target).await?;
            if !canonical_target.starts_with(&canonical_worktrees_dir)
                || canonical_target == canonical_worktrees_dir
                || canonical_target == toplevel
            {
                return Err(EdgeError::Sandbox {
                    code: "WORKTREE_PATH_VIOLATION",
                    message: format!(
                        "refusing to remove symlinked or main worktree path '{}'",
                        canonical_target.display()
                    ),
                });
            }
            canonical_target
        } else {
            expected_target
        };

        let mut removed = false;
        if target_exists {
            let target_str = final_target.to_str().ok_or_else(|| {
                EdgeError::InvalidConfig("worktree path is not valid UTF-8".to_string())
            })?;
            let args: Vec<&str> = if force {
                vec!["worktree", "remove", "--force", "--", target_str]
            } else {
                vec!["worktree", "remove", "--", target_str]
            };
            run_git_checked(&toplevel, &args).await?;
            removed = true;
        }

        run_git_checked(&toplevel, &["worktree", "prune"]).await?;
        let pruned = true;

        let mut branch_deleted = false;
        if delete_branch {
            let branch_name = format!("{THREAD_BRANCH_PREFIX}{thread_id}");
            let full_ref = format!("refs/heads/{branch_name}");
            let exists = run_git(
                &toplevel,
                &["show-ref", "--verify", "--quiet", &full_ref],
                DEFAULT_GIT_TIMEOUT,
            )
            .await?;
            if exists.success {
                let delete_flag = if force { "-D" } else { "-d" };
                run_git_checked(&toplevel, &["branch", delete_flag, "--", &branch_name]).await?;
                branch_deleted = true;
            }
        }

        Ok(WorktreeCleanupResult {
            thread_id: thread_id.to_string(),
            worktree_path: final_target,
            removed,
            branch_deleted,
            pruned,
        })
    }

    /// Removes an isolated thread worktree only after verifying no active run or PTY session
    /// currently occupies the worktree directory.
    pub async fn cleanup_thread_with_gate(
        repo_root: &Path,
        thread_id: &str,
        force: bool,
        delete_branch: bool,
        allowed_roots: &[PathBuf],
        gate: Option<&WorktreeRemovalGate>,
    ) -> EdgeResult<WorktreeCleanupResult> {
        validate_thread_id(thread_id)?;
        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;
        let target = toplevel.join(WORKTREES_DIR_NAME).join(thread_id);
        if let Some(g) = gate
            && let Some(reason) = g.check_occupied(&target)
        {
            return Err(EdgeError::Sandbox {
                code: "WORKTREE_IN_USE",
                message: format!("cannot remove worktree '{thread_id}': {reason}"),
            });
        }
        Self::cleanup_thread(repo_root, thread_id, force, delete_branch, allowed_roots).await
    }

    /// Scans git worktrees and `<repo>/.fdbase-worktrees/*` for `ok`/`prunable`/`orphan_leftover`
    /// status, disk usage, and active run/PTY occupancy.
    pub async fn scan_worktrees_health(
        repo_root: &Path,
        allowed_roots: &[PathBuf],
        gate: Option<&WorktreeRemovalGate>,
    ) -> EdgeResult<WorktreeScanReport> {
        let toplevel = resolve_validated_repo_root(repo_root, allowed_roots).await?;
        let registered = Self::list_threads(&toplevel, allowed_roots).await?;
        let worktrees_dir = toplevel.join(WORKTREES_DIR_NAME);
        let mut entries = Vec::new();
        let mut seen_paths = std::collections::HashSet::new();

        for wt in registered {
            if wt.is_main {
                continue;
            }
            let canonical = tokio::fs::canonicalize(&wt.worktree_path)
                .await
                .unwrap_or_else(|_| wt.worktree_path.clone());
            seen_paths.insert(canonical.clone());
            let status = if wt.prunable || !wt.worktree_path.exists() {
                WorktreeHealthStatus::Prunable
            } else {
                WorktreeHealthStatus::Ok
            };
            let disk_bytes = if wt.worktree_path.exists() {
                let p = wt.worktree_path.clone();
                tokio::task::spawn_blocking(move || compute_dir_disk_bytes(&p))
                    .await
                    .unwrap_or(0)
            } else {
                0
            };
            let occupied_by = gate.and_then(|g| g.check_occupied(&canonical));
            entries.push(WorktreeHealthEntry {
                thread_id: wt.thread_id,
                path: canonical,
                branch: wt.branch,
                status,
                disk_bytes,
                occupied_by,
            });
        }

        if tokio::fs::try_exists(&worktrees_dir).await.unwrap_or(false)
            && let Ok(mut rd) = tokio::fs::read_dir(&worktrees_dir).await
        {
            while let Ok(Some(entry)) = rd.next_entry().await {
                let p = entry.path();
                let canonical = tokio::fs::canonicalize(&p)
                    .await
                    .unwrap_or_else(|_| p.clone());
                if seen_paths.contains(&canonical) {
                    continue;
                }
                let tid = entry.file_name().to_string_lossy().to_string();
                let p_clone = canonical.clone();
                let disk_bytes =
                    tokio::task::spawn_blocking(move || compute_dir_disk_bytes(&p_clone))
                        .await
                        .unwrap_or(0);
                let occupied_by = gate.and_then(|g| g.check_occupied(&canonical));
                entries.push(WorktreeHealthEntry {
                    thread_id: tid,
                    path: canonical,
                    branch: None,
                    status: WorktreeHealthStatus::OrphanLeftover,
                    disk_bytes,
                    occupied_by,
                });
            }
        }

        let total_disk_bytes = entries.iter().map(|e| e.disk_bytes).sum();
        Ok(WorktreeScanReport {
            repo_root: toplevel,
            total_disk_bytes,
            entries,
        })
    }

    /// Prunes git worktree metadata and removes unoccupied `orphan_leftover` directories.
    pub async fn prune_orphan_worktrees(
        repo_root: &Path,
        allowed_roots: &[PathBuf],
        gate: Option<&WorktreeRemovalGate>,
    ) -> EdgeResult<WorktreePruneResult> {
        let report = Self::scan_worktrees_health(repo_root, allowed_roots, gate).await?;
        let worktrees_dir = report.repo_root.join(WORKTREES_DIR_NAME);
        let mut removed_orphans = Vec::new();
        let mut skipped_occupied = Vec::new();
        let mut reclaimed_bytes = 0u64;

        for entry in &report.entries {
            if entry.status != WorktreeHealthStatus::OrphanLeftover {
                continue;
            }
            if entry.occupied_by.is_some() {
                skipped_occupied.push(entry.thread_id.clone());
                continue;
            }
            if entry.path.starts_with(&worktrees_dir)
                && entry.path != worktrees_dir
                && tokio::fs::remove_dir_all(&entry.path).await.is_ok()
            {
                reclaimed_bytes = reclaimed_bytes.saturating_add(entry.disk_bytes);
                removed_orphans.push(entry.thread_id.clone());
            }
        }

        let _ = run_git_checked(&report.repo_root, &["worktree", "prune"]).await;
        Ok(WorktreePruneResult {
            removed_orphans,
            skipped_occupied,
            reclaimed_bytes,
            pruned_git_metadata: true,
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateOptions {
    #[serde(default)]
    pub carry_changes: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WorktreeRemovalGate {
    pub active_run_cwds: Vec<PathBuf>,
    pub active_pty_cwds: Vec<PathBuf>,
}

impl WorktreeRemovalGate {
    pub fn check_occupied(&self, target: &Path) -> Option<String> {
        let canon_target = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        for cwd in &self.active_run_cwds {
            let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.clone());
            if canon_cwd == canon_target || canon_cwd.starts_with(&canon_target) {
                return Some("active harness run is using this worktree".to_string());
            }
        }
        for cwd in &self.active_pty_cwds {
            let canon_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.clone());
            if canon_cwd == canon_target || canon_cwd.starts_with(&canon_target) {
                return Some("active PTY terminal session is using this worktree".to_string());
            }
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeHealthStatus {
    Ok,
    Prunable,
    OrphanLeftover,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeHealthEntry {
    pub thread_id: String,
    pub path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub status: WorktreeHealthStatus,
    pub disk_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupied_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeScanReport {
    pub repo_root: PathBuf,
    pub total_disk_bytes: u64,
    pub entries: Vec<WorktreeHealthEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePruneResult {
    pub removed_orphans: Vec<String>,
    pub skipped_occupied: Vec<String>,
    pub reclaimed_bytes: u64,
    pub pruned_git_metadata: bool,
}

fn is_sensitive_worktree_rel_path(rel: &str) -> bool {
    let lower = rel.replace('\\', "/").to_ascii_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);
    lower == ".git"
        || lower.starts_with(".git/")
        || lower.contains("/.git/")
        || file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name.ends_with(".p12")
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
        || file_name.starts_with("credentials")
}

fn validate_safe_copy_rel_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.starts_with('/') || is_sensitive_worktree_rel_path(&trimmed) {
        return None;
    }
    let p = Path::new(&trimmed);
    if p.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            std::path::Component::Normal(seg) => out.push(seg),
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

async fn apply_worktree_include(repo_root: &Path, wt_root: &Path) -> EdgeResult<usize> {
    let include_file = repo_root.join(".worktreeinclude");
    let Ok(raw) = tokio::fs::read_to_string(&include_file).await else {
        return Ok(0);
    };
    let mut copied = 0usize;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(rel) = validate_safe_copy_rel_path(trimmed) else {
            continue;
        };
        let src = repo_root.join(&rel);
        let Ok(meta) = tokio::fs::symlink_metadata(&src).await else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let dst = wt_root.join(&rel);
        if let Some(parent) = dst.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        if tokio::fs::copy(&src, &dst).await.is_ok() {
            copied += 1;
        }
    }
    Ok(copied)
}

async fn carry_dirty_changes(repo_root: &Path, wt_root: &Path) -> EdgeResult<()> {
    // 1. Apply tracked diff (staged + unstaged relative to HEAD) cleanly if non-empty.
    let diff = run_git(
        repo_root,
        &["diff", "--binary", "HEAD"],
        DEFAULT_GIT_TIMEOUT,
    )
    .await?;
    if diff.success && !diff.stdout.is_empty() {
        let mut cmd = tokio::process::Command::new("git");
        cmd.arg("-C")
            .arg(wt_root)
            .args(["apply", "--whitespace=nowarn"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Ok(mut child) = cmd.spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                use tokio::io::AsyncWriteExt;
                let _ = stdin.write_all(&diff.stdout).await;
                drop(stdin);
            }
            let _ = child.wait().await;
        }
    }
    // 2. Copy untracked non-ignored files safely (blocking traversal & sensitive files).
    let untracked = run_git(
        repo_root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        DEFAULT_GIT_TIMEOUT,
    )
    .await?;
    if untracked.success {
        for raw in untracked.stdout.split(|b| *b == 0) {
            if raw.is_empty() {
                continue;
            }
            let rel_str = String::from_utf8_lossy(raw);
            let Some(rel) = validate_safe_copy_rel_path(&rel_str) else {
                continue;
            };
            let src = repo_root.join(&rel);
            let Ok(meta) = tokio::fs::symlink_metadata(&src).await else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let dst = wt_root.join(&rel);
            if let Some(parent) = dst.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            let _ = tokio::fs::copy(&src, &dst).await;
        }
    }
    Ok(())
}

fn compute_dir_disk_bytes(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    let mut visited = 0usize;
    while let Some(dir) = stack.pop() {
        if visited >= 20_000 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            visited += 1;
            if visited >= 20_000 {
                break;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() && !meta.file_type().is_symlink() {
                stack.push(entry.path());
            }
        }
    }
    total
}

async fn resolve_diff_base(repo_root: &Path, worktree_path: &Path) -> String {
    let main_head = run_git(
        repo_root,
        &["rev-parse", "--verify", "HEAD"],
        DEFAULT_GIT_TIMEOUT,
    )
    .await;
    if let Ok(main_out) = main_head
        && main_out.success
    {
        let main_sha = String::from_utf8_lossy(&main_out.stdout).trim().to_string();
        if !main_sha.is_empty()
            && let Ok(mb_out) = run_git(
                worktree_path,
                &["merge-base", &main_sha, "HEAD"],
                DEFAULT_GIT_TIMEOUT,
            )
            .await
            && mb_out.success
        {
            let mb_sha = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
            if !mb_sha.is_empty() {
                return mb_sha;
            }
        }
    }
    "HEAD".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn validate_thread_id_accepts_safe_and_rejects_malicious() {
        for valid in [
            "a",
            "thread-1",
            "task_01.alpha",
            "A9-z_0.9",
            &"a".repeat(64),
        ] {
            assert!(
                validate_thread_id(valid).is_ok(),
                "expected valid thread_id: {valid}"
            );
        }

        for invalid in [
            "",
            ".",
            "..",
            "../escape",
            "foo/bar",
            "foo\\bar",
            "-flag",
            "--force",
            "_leading",
            ".hidden",
            "foo..bar",
            "foo bar",
            "foo\nbar",
            "foo\0bar",
            "foo.",
            "foo.lock",
            &"a".repeat(65),
        ] {
            assert!(
                validate_thread_id(invalid).is_err(),
                "expected invalid thread_id: {invalid:?}"
            );
        }
    }

    #[test]
    fn validate_git_ref_accepts_safe_and_rejects_injection() {
        for valid in ["HEAD", "main", "feature/my-branch_1.0", "v0.3.0", "@"] {
            assert!(
                validate_git_ref(valid).is_ok(),
                "expected valid git ref: {valid}"
            );
        }

        for invalid in [
            "",
            "-b",
            "--upload-pack=evil",
            "main..dev",
            "HEAD~1",
            "HEAD^2",
            "refs:heads/main",
            "feat?1",
            "feat*",
            "feat[0]",
            "feat\\bar",
            "HEAD@{0}",
            "has space",
            "has\ttab",
            "has\nnewline",
            "ctrl\x07bell",
            "/leading",
            "trailing/",
            "double//slash",
            "trailing.",
            "ref.lock",
        ] {
            assert!(
                validate_git_ref(invalid).is_err(),
                "expected invalid git ref: {invalid:?}"
            );
        }
    }

    #[test]
    fn parse_worktree_porcelain_handles_spaces_locked_prunable_and_detached() {
        let repo = PathBuf::from("/tmp/my repo/project");
        let porcelain = "\
worktree /tmp/my repo/project
HEAD 1111111111111111111111111111111111111111
branch refs/heads/main

worktree /tmp/my repo/project/.fdbase-worktrees/thread-alpha
HEAD 2222222222222222222222222222222222222222
branch refs/heads/fdbase/thread/thread-alpha
locked in use by agent

worktree /tmp/my repo/project/.fdbase-worktrees/thread-detached
HEAD 3333333333333333333333333333333333333333
detached
prunable gitdir file points to non-existent location

worktree /tmp/bare repo
bare
";

        let parsed = parse_worktree_porcelain(porcelain, &repo);
        assert_eq!(parsed.len(), 4);

        assert_eq!(parsed[0].thread_id, "main");
        assert_eq!(
            parsed[0].worktree_path,
            PathBuf::from("/tmp/my repo/project")
        );
        assert_eq!(parsed[0].branch.as_deref(), Some("main"));
        assert_eq!(
            parsed[0].head_commit.as_deref(),
            Some("1111111111111111111111111111111111111111")
        );
        assert!(parsed[0].is_main);
        assert!(!parsed[0].locked);
        assert!(!parsed[0].prunable);

        assert_eq!(parsed[1].thread_id, "thread-alpha");
        assert_eq!(
            parsed[1].worktree_path,
            PathBuf::from("/tmp/my repo/project/.fdbase-worktrees/thread-alpha")
        );
        assert_eq!(
            parsed[1].branch.as_deref(),
            Some("fdbase/thread/thread-alpha")
        );
        assert!(parsed[1].locked);
        assert!(!parsed[1].prunable);
        assert!(!parsed[1].is_main);

        assert_eq!(parsed[2].thread_id, "thread-detached");
        assert_eq!(parsed[2].branch, None);
        assert!(!parsed[2].locked);
        assert!(parsed[2].prunable);
        assert!(!parsed[2].is_main);

        assert_eq!(parsed[3].worktree_path, PathBuf::from("/tmp/bare repo"));
        assert_eq!(parsed[3].branch, None);
        assert_eq!(parsed[3].head_commit, None);
        assert!(!parsed[3].is_main);
    }

    #[test]
    fn truncate_utf8_char_boundary_respects_multibyte_chars() {
        let s = "abc你好世界";
        // 'a'(1) + 'b'(1) + 'c'(1) + '你'(3) = 6 bytes; cap at 5 must land on 3 ("abc").
        let (sliced, truncated) = truncate_utf8_char_boundary(s, 5);
        assert!(truncated);
        assert_eq!(sliced, "abc");

        let (sliced2, truncated2) = truncate_utf8_char_boundary(s, 6);
        assert!(truncated2);
        assert_eq!(sliced2, "abc你");

        let (sliced3, truncated3) = truncate_utf8_char_boundary(s, 64);
        assert!(!truncated3);
        assert_eq!(sliced3, s);
    }

    async fn init_test_repo(dir: &Path) {
        run_git_checked(dir, &["init"]).await.unwrap();
        run_git_checked(dir, &["config", "user.email", "test@fdbase.local"])
            .await
            .unwrap();
        run_git_checked(dir, &["config", "user.name", "FDBase Test"])
            .await
            .unwrap();
        fs::write(dir.join("README.md"), "# Test Repo\nline 2\n").unwrap();
        fs::write(dir.join("shared.txt"), "initial\n").unwrap();
        run_git_checked(dir, &["add", "."]).await.unwrap();
        run_git_checked(dir, &["commit", "-m", "initial commit"])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn end_to_end_concurrent_worktree_threads_diff_and_cleanup() {
        let tmp = tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        init_test_repo(&repo_dir).await;

        let allowed_roots = vec![tmp.path().to_path_buf()];

        // Fail-closed check: empty allowed_roots must reject.
        let empty_err = WorktreeManager::list_threads(&repo_dir, &[])
            .await
            .unwrap_err();
        assert!(matches!(
            empty_err,
            EdgeError::Sandbox {
                code: "ALLOWED_ROOTS_EMPTY",
                ..
            }
        ));

        // Create two concurrent isolated worktree threads.
        let (t1, t2) = tokio::try_join!(
            WorktreeManager::create_thread(&repo_dir, "agent-1", None, &allowed_roots),
            WorktreeManager::create_thread(&repo_dir, "agent-2", None, &allowed_roots),
        )
        .unwrap();

        assert_eq!(t1.thread_id, "agent-1");
        assert_eq!(t1.branch.as_deref(), Some("fdbase/thread/agent-1"));
        assert!(!t1.is_main);
        assert!(t1.head_commit.is_some());

        assert_eq!(t2.thread_id, "agent-2");
        assert_eq!(t2.branch.as_deref(), Some("fdbase/thread/agent-2"));
        assert!(!t2.is_main);
        assert_ne!(t1.worktree_path, t2.worktree_path);

        // Verify `.git/info/exclude` keeps the main repository `git status` completely clean.
        let status_bytes = run_git_checked(&repo_dir, &["status", "--porcelain"])
            .await
            .unwrap();
        assert!(
            String::from_utf8_lossy(&status_bytes).trim().is_empty(),
            "main repo git status should remain clean, got: {}",
            String::from_utf8_lossy(&status_bytes)
        );

        // Verify list_threads sees main + both threads.
        let listed = WorktreeManager::list_threads(&repo_dir, &allowed_roots)
            .await
            .unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.iter().any(|w| w.is_main));
        assert!(listed.iter().any(|w| w.thread_id == "agent-1"));
        assert!(listed.iter().any(|w| w.thread_id == "agent-2"));

        // Edit the same file in both worktrees concurrently without conflict, plus add/untracked/large files.
        fs::write(t1.worktree_path.join("shared.txt"), "edited by agent 1\n").unwrap();
        fs::write(t1.worktree_path.join("staged_new.txt"), "staged line\n").unwrap();
        run_git_checked(&t1.worktree_path, &["add", "staged_new.txt"])
            .await
            .unwrap();
        fs::write(
            t1.worktree_path.join("untracked.txt"),
            "hello untracked\nsecond line\n",
        )
        .unwrap();
        // Large untracked file (> 256 KiB) to verify char-boundary-safe truncation.
        let big_line = "数据行-0123456789abcdef\n";
        let big_content = big_line.repeat((MAX_FILE_DIFF_BYTES / big_line.len()) + 64);
        fs::write(t1.worktree_path.join("huge_untracked.txt"), &big_content).unwrap();

        fs::write(t2.worktree_path.join("shared.txt"), "edited by agent 2\n").unwrap();

        // Main repo file must remain untouched.
        assert_eq!(
            fs::read_to_string(repo_dir.join("shared.txt")).unwrap(),
            "initial\n"
        );

        // Verify diff_thread on agent-1.
        let diff1 = WorktreeManager::diff_thread(&repo_dir, "agent-1", &allowed_roots)
            .await
            .unwrap();
        assert_eq!(diff1.thread_id, "agent-1");
        assert_eq!(diff1.total_files, 4);
        assert!(diff1.truncated);
        assert!(diff1.total_insertions > 0);
        assert!(diff1.total_deletions >= 1);

        let shared_change = diff1.files.iter().find(|f| f.path == "shared.txt").unwrap();
        assert_eq!(shared_change.status, FileChangeStatus::Modified);
        assert!(
            shared_change
                .diff
                .as_deref()
                .unwrap()
                .contains("+edited by agent 1")
        );

        let staged_change = diff1
            .files
            .iter()
            .find(|f| f.path == "staged_new.txt")
            .unwrap();
        assert_eq!(staged_change.status, FileChangeStatus::Added);

        let untracked_change = diff1
            .files
            .iter()
            .find(|f| f.path == "untracked.txt")
            .unwrap();
        assert_eq!(untracked_change.status, FileChangeStatus::Untracked);
        assert_eq!(untracked_change.insertions, 2);
        assert!(
            untracked_change
                .diff
                .as_deref()
                .unwrap()
                .contains("+hello untracked")
        );

        let huge_change = diff1
            .files
            .iter()
            .find(|f| f.path == "huge_untracked.txt")
            .unwrap();
        assert_eq!(huge_change.status, FileChangeStatus::Untracked);
        assert!(huge_change.truncated);
        assert!(huge_change.diff.as_ref().unwrap().len() <= MAX_FILE_DIFF_BYTES);

        // Verify diff_thread on agent-2 sees only its isolated edit.
        let diff2 = WorktreeManager::diff_thread(&repo_dir, "agent-2", &allowed_roots)
            .await
            .unwrap();
        assert_eq!(diff2.total_files, 1);
        assert_eq!(diff2.files[0].path, "shared.txt");
        assert!(
            diff2.files[0]
                .diff
                .as_deref()
                .unwrap()
                .contains("+edited by agent 2")
        );

        // Cleanup both worktrees + branches.
        let clean1 =
            WorktreeManager::cleanup_thread(&repo_dir, "agent-1", true, true, &allowed_roots)
                .await
                .unwrap();
        assert!(clean1.removed);
        assert!(clean1.branch_deleted);
        assert!(clean1.pruned);
        assert!(!t1.worktree_path.exists());

        let clean2 =
            WorktreeManager::cleanup_thread(&repo_dir, "agent-2", true, true, &allowed_roots)
                .await
                .unwrap();
        assert!(clean2.removed);
        assert!(clean2.branch_deleted);
        assert!(clean2.pruned);
        assert!(!t2.worktree_path.exists());

        // Only the main worktree should remain, and main repo status stays clean.
        let remaining = WorktreeManager::list_threads(&repo_dir, &allowed_roots)
            .await
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert!(remaining[0].is_main);

        let final_status = run_git_checked(&repo_dir, &["status", "--porcelain"])
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&final_status).trim().is_empty());

        // Verify branches were deleted.
        let branches = run_git_checked(&repo_dir, &["branch", "--list", "fdbase/thread/*"])
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&branches).trim().is_empty());
    }
}
