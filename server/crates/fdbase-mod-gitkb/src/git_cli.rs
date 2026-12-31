//! Hardened `tokio::process::Command` Git CLI runner with zero shell interpolation,
//! strict protocol allowlisting, ephemeral RAII credential injection, and fast-forward-only
//! push semantics.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use fdbase_proto::{AppError, GitKbFileSnapshot};
use tokio::process::Command;

use crate::domain::{GitKbConfig, compute_sha256_hex, scrub_secret, validate_rel_markdown_path};
use crate::worktree_fs::{
    clean_worktree_non_git_entries, create_private_temp_dir, ensure_not_symlink,
    read_markdown_files, shell_single_quote, write_file_mode,
};

/// Decrypted authentication material passed to a single Git command invocation.
#[derive(Clone)]
pub(crate) enum GitAuth {
    None,
    Pat(String),
    SshKey(String),
}

impl fmt::Debug for GitAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::None => write!(f, "GitAuth::None"),
            Self::Pat(_) => write!(f, "GitAuth::Pat([REDACTED])"),
            Self::SshKey(_) => write!(f, "GitAuth::SshKey([REDACTED])"),
        }
    }
}

impl GitAuth {
    fn secret_str(&self) -> Option<&str> {
        match self {
            Self::None => None,
            Self::Pat(s) | Self::SshKey(s) => Some(s.as_str()),
        }
    }
}

/// RAII guard that creates temporary `0700`/`0600` credential files and deletes them on drop.
struct EphemeralAuthGuard {
    temp_dir: Option<PathBuf>,
    env_vars: Vec<(String, String)>,
}

impl EphemeralAuthGuard {
    fn create(auth: &GitAuth) -> Result<Self, AppError> {
        match auth {
            GitAuth::None => Ok(Self {
                temp_dir: None,
                env_vars: Vec::new(),
            }),
            GitAuth::Pat(token) => {
                let dir = create_private_temp_dir("pat")?;
                let token_path = dir.join("token");
                write_file_mode(&token_path, token.as_bytes(), 0o600)?;

                let askpass_path = dir.join("askpass.sh");
                let escaped_token_path = shell_single_quote(&token_path.to_string_lossy());
                let script = format!(
                    "#!/bin/sh\ncase \"$1\" in\n  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;\n  *) cat {escaped_token_path} ;;\nesac\n"
                );
                write_file_mode(&askpass_path, script.as_bytes(), 0o700)?;

                Ok(Self {
                    temp_dir: Some(dir),
                    env_vars: vec![
                        (
                            "GIT_ASKPASS".to_string(),
                            askpass_path.to_string_lossy().to_string(),
                        ),
                        ("SSH_ASKPASS_REQUIRE".to_string(), "never".to_string()),
                    ],
                })
            }
            GitAuth::SshKey(private_key) => {
                let dir = create_private_temp_dir("ssh")?;
                let key_path = dir.join("id_key");
                let mut key_bytes = private_key.as_bytes().to_vec();
                if !key_bytes.ends_with(b"\n") {
                    key_bytes.push(b'\n');
                }
                write_file_mode(&key_path, &key_bytes, 0o600)?;

                let escaped_key_path = shell_single_quote(&key_path.to_string_lossy());
                let ssh_cmd = format!(
                    "ssh -i {escaped_key_path} -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes"
                );
                Ok(Self {
                    temp_dir: Some(dir),
                    env_vars: vec![("GIT_SSH_COMMAND".to_string(), ssh_cmd)],
                })
            }
        }
    }
}

impl Drop for EphemeralAuthGuard {
    fn drop(&mut self) {
        if let Some(dir) = self.temp_dir.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

/// Outcome of a fast-forward-only GitKB push attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GitPushOutcome {
    NoChanges {
        commit_sha: Option<String>,
    },
    DryRun {
        commit_before: Option<String>,
        added: i32,
        updated: i32,
        deleted: i32,
    },
    Pushed {
        commit_before: Option<String>,
        commit_after: String,
        added: i32,
        updated: i32,
        deleted: i32,
    },
    Conflict {
        local_base: Option<String>,
        remote_head: Option<String>,
        conflict_paths: Vec<String>,
        message: String,
    },
}

/// Parameters for [`write_commit_and_push_ff`].
pub(crate) struct PushRequestParams<'a> {
    pub(crate) work_dir: &'a Path,
    pub(crate) remote_url: &'a str,
    pub(crate) branch: &'a str,
    pub(crate) path_prefix: &'a str,
    pub(crate) allow_ssh: bool,
    pub(crate) expected_remote_commit: Option<&'a str>,
    pub(crate) files: &'a [GitKbFileSnapshot],
    pub(crate) commit_message: &'a str,
    pub(crate) author_name: &'a str,
    pub(crate) author_email: &'a str,
    pub(crate) dry_run: bool,
    pub(crate) auth: &'a GitAuth,
    pub(crate) config: GitKbConfig,
}

struct GitOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Runs `git ls-remote --heads` against `remote_url` and returns the remote commit SHA for
/// `branch`, or `None` if the branch does not yet exist on an empty repository.
pub(crate) async fn check_remote(
    remote_url: &str,
    branch: &str,
    allow_ssh: bool,
    auth: &GitAuth,
    config: GitKbConfig,
) -> Result<Option<String>, AppError> {
    let ref_name = format!("refs/heads/{branch}");
    let out = run_git(
        None,
        &["ls-remote", "--heads", "--", remote_url, &ref_name],
        allow_ssh,
        auth,
        config,
    )
    .await?;

    if !out.success {
        return Err(AppError::BadRequest(format!(
            "git remote check failed: {}",
            out.stderr.trim()
        )));
    }

    let head = out
        .stdout
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().next())
        .map(str::trim)
        .filter(|sha| !sha.is_empty())
        .map(ToString::to_string);
    Ok(head)
}

/// Prepares a clean local working tree at `work_dir` and fetches `branch` from `remote_url`.
pub(crate) async fn prepare_and_fetch_worktree(
    work_dir: &Path,
    remote_url: &str,
    branch: &str,
    allow_ssh: bool,
    auth: &GitAuth,
    config: GitKbConfig,
) -> Result<Option<String>, AppError> {
    fs::create_dir_all(work_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to create gitkb workdir '{}': {err}",
            work_dir.display()
        ))
    })?;

    if !work_dir.join(".git").exists() {
        let init = run_git(
            Some(work_dir),
            &["init", "-b", branch],
            allow_ssh,
            &GitAuth::None,
            config,
        )
        .await?;
        if !init.success {
            return Err(AppError::Internal(format!(
                "git init failed: {}",
                init.stderr.trim()
            )));
        }
    }

    let _ = run_git(
        Some(work_dir),
        &["remote", "remove", "origin"],
        allow_ssh,
        &GitAuth::None,
        config,
    )
    .await;
    let add_remote = run_git(
        Some(work_dir),
        &["remote", "add", "origin", "--", remote_url],
        allow_ssh,
        &GitAuth::None,
        config,
    )
    .await?;
    if !add_remote.success {
        return Err(AppError::Internal(format!(
            "git remote add origin failed: {}",
            add_remote.stderr.trim()
        )));
    }

    let remote_head = check_remote(remote_url, branch, allow_ssh, auth, config).await?;
    if let Some(ref head_sha) = remote_head {
        let refspec = format!("refs/heads/{branch}:refs/remotes/origin/{branch}");
        let fetch = run_git(
            Some(work_dir),
            &["fetch", "origin", &refspec],
            allow_ssh,
            auth,
            config,
        )
        .await?;
        if !fetch.success {
            return Err(AppError::BadRequest(format!(
                "git fetch failed: {}",
                fetch.stderr.trim()
            )));
        }

        let tracking_ref = format!("refs/remotes/origin/{branch}");
        for args in [
            vec!["checkout", "-B", branch, &tracking_ref],
            vec!["reset", "--hard", &tracking_ref],
        ] {
            let out = run_git(Some(work_dir), &args, allow_ssh, &GitAuth::None, config).await?;
            if !out.success {
                return Err(AppError::Internal(format!(
                    "git {} failed: {}",
                    args[0],
                    out.stderr.trim()
                )));
            }
        }
        let _ = run_git(
            Some(work_dir),
            &["clean", "-fd"],
            allow_ssh,
            &GitAuth::None,
            config,
        )
        .await;
        return Ok(Some(head_sha.clone()));
    }

    let target_ref = format!("refs/heads/{branch}");
    let _ = run_git(
        Some(work_dir),
        &["symbolic-ref", "HEAD", &target_ref],
        allow_ssh,
        &GitAuth::None,
        config,
    )
    .await;
    clean_worktree_non_git_entries(work_dir)?;
    Ok(None)
}

/// Exports `params.files` into the worktree, checks for remote divergence, commits changes,
/// and pushes fast-forward only (never `--force` or `--force-with-lease`).
pub(crate) async fn write_commit_and_push_ff(
    params: PushRequestParams<'_>,
) -> Result<GitPushOutcome, AppError> {
    let remote_head = prepare_and_fetch_worktree(
        params.work_dir,
        params.remote_url,
        params.branch,
        params.allow_ssh,
        params.auth,
        params.config,
    )
    .await?;

    if let (Some(expected), Some(actual)) = (params.expected_remote_commit, remote_head.as_deref())
        && expected != actual
    {
        let conflict_paths = collect_diverged_paths(
            params.work_dir,
            expected,
            actual,
            params.files,
            params.allow_ssh,
            params.config,
        )
        .await;
        return Ok(GitPushOutcome::Conflict {
            local_base: Some(expected.to_string()),
            remote_head: Some(actual.to_string()),
            conflict_paths,
            message: format!(
                "remote branch '{}' diverged from last synced commit {} (remote HEAD is {}); pull before pushing",
                params.branch, expected, actual
            ),
        });
    }

    let before_map: BTreeMap<String, String> = read_markdown_files(
        params.work_dir,
        params.path_prefix,
        params.config.max_files,
        params.config.max_file_bytes,
    )?
    .into_iter()
    .map(|f| (f.rel_path, f.content_sha256))
    .collect();

    let mut desired_map: BTreeMap<String, &GitKbFileSnapshot> = BTreeMap::new();
    for file in params.files {
        let norm_path = validate_rel_markdown_path(&file.rel_path)?;
        desired_map.insert(norm_path, file);
    }

    let (mut added, mut updated, mut deleted) = (0i32, 0i32, 0i32);
    for (rel_path, file) in &desired_map {
        let sha = compute_sha256_hex(&file.content_md);
        match before_map.get(rel_path) {
            None => added += 1,
            Some(old_sha) if old_sha != &sha => updated += 1,
            Some(_) => {}
        }
    }
    for rel_path in before_map.keys() {
        if !desired_map.contains_key(rel_path) {
            deleted += 1;
        }
    }

    if added == 0 && updated == 0 && deleted == 0 {
        return Ok(GitPushOutcome::NoChanges {
            commit_sha: remote_head,
        });
    }
    if params.dry_run {
        return Ok(GitPushOutcome::DryRun {
            commit_before: remote_head,
            added,
            updated,
            deleted,
        });
    }

    sync_worktree_files(
        params.work_dir,
        params.path_prefix,
        &before_map,
        &desired_map,
    )?;

    let add_target = if params.path_prefix.is_empty() {
        "."
    } else {
        params.path_prefix
    };
    let add_out = run_git(
        Some(params.work_dir),
        &["add", "-A", "--", add_target],
        params.allow_ssh,
        &GitAuth::None,
        params.config,
    )
    .await?;
    if !add_out.success {
        return Err(AppError::Internal(format!(
            "git add failed: {}",
            add_out.stderr.trim()
        )));
    }

    let status_out = run_git(
        Some(params.work_dir),
        &["status", "--porcelain"],
        params.allow_ssh,
        &GitAuth::None,
        params.config,
    )
    .await?;
    if status_out.stdout.trim().is_empty() {
        return Ok(GitPushOutcome::NoChanges {
            commit_sha: remote_head,
        });
    }

    let user_name_cfg = format!("user.name={}", params.author_name);
    let user_email_cfg = format!("user.email={}", params.author_email);
    let commit_out = run_git(
        Some(params.work_dir),
        &[
            "-c",
            &user_name_cfg,
            "-c",
            &user_email_cfg,
            "commit",
            "-m",
            params.commit_message,
        ],
        params.allow_ssh,
        &GitAuth::None,
        params.config,
    )
    .await?;
    if !commit_out.success {
        return Err(AppError::Internal(format!(
            "git commit failed: {}",
            commit_out.stderr.trim()
        )));
    }

    let rev_out = run_git(
        Some(params.work_dir),
        &["rev-parse", "HEAD"],
        params.allow_ssh,
        &GitAuth::None,
        params.config,
    )
    .await?;
    let commit_after = rev_out.stdout.trim().to_string();

    let push_refspec = format!("HEAD:refs/heads/{}", params.branch);
    let push_out = run_git(
        Some(params.work_dir),
        &["push", "origin", &push_refspec],
        params.allow_ssh,
        params.auth,
        params.config,
    )
    .await?;

    if !push_out.success {
        let lower_err = push_out.stderr.to_ascii_lowercase();
        if lower_err.contains("non-fast-forward")
            || lower_err.contains("fetch first")
            || lower_err.contains("rejected")
        {
            let live_head = check_remote(
                params.remote_url,
                params.branch,
                params.allow_ssh,
                params.auth,
                params.config,
            )
            .await
            .ok()
            .flatten();
            return Ok(GitPushOutcome::Conflict {
                local_base: remote_head,
                remote_head: live_head,
                conflict_paths: desired_map.keys().cloned().collect(),
                message: format!(
                    "fast-forward push rejected because remote '{}' changed: {}",
                    params.branch,
                    push_out.stderr.trim()
                ),
            });
        }
        return Err(AppError::BadRequest(format!(
            "git push failed: {}",
            push_out.stderr.trim()
        )));
    }

    Ok(GitPushOutcome::Pushed {
        commit_before: remote_head,
        commit_after,
        added,
        updated,
        deleted,
    })
}

fn sync_worktree_files(
    work_dir: &Path,
    path_prefix: &str,
    before_map: &BTreeMap<String, String>,
    desired_map: &BTreeMap<String, &GitKbFileSnapshot>,
) -> Result<(), AppError> {
    let base_dir = if path_prefix.is_empty() {
        work_dir.to_path_buf()
    } else {
        work_dir.join(path_prefix)
    };
    fs::create_dir_all(&base_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to create gitkb prefix dir '{}': {err}",
            base_dir.display()
        ))
    })?;
    ensure_not_symlink(&base_dir)?;

    for (rel_path, file) in desired_map {
        let target = base_dir.join(rel_path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                AppError::Internal(format!(
                    "failed to create parent directory '{}': {err}",
                    parent.display()
                ))
            })?;
            ensure_not_symlink(parent)?;
        }
        if target.exists() {
            ensure_not_symlink(&target)?;
        }
        fs::write(&target, file.content_md.as_bytes()).map_err(|err| {
            AppError::Internal(format!(
                "failed to write Markdown file '{}': {err}",
                target.display()
            ))
        })?;
    }

    for rel_path in before_map.keys() {
        if !desired_map.contains_key(rel_path) {
            let target = base_dir.join(rel_path);
            if target.exists() {
                ensure_not_symlink(&target)?;
                let _ = fs::remove_file(&target);
            }
        }
    }
    Ok(())
}

async fn collect_diverged_paths(
    work_dir: &Path,
    expected: &str,
    actual: &str,
    files: &[GitKbFileSnapshot],
    allow_ssh: bool,
    config: GitKbConfig,
) -> Vec<String> {
    let range = format!("{expected}..{actual}");
    if let Ok(out) = run_git(
        Some(work_dir),
        &["diff", "--name-only", &range],
        allow_ssh,
        &GitAuth::None,
        config,
    )
    .await
        && out.success
    {
        let diff_paths: Vec<String> = out
            .stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(ToString::to_string)
            .collect();
        if !diff_paths.is_empty() {
            return diff_paths;
        }
    }
    let set: BTreeSet<String> = files.iter().map(|f| f.rel_path.clone()).collect();
    set.into_iter().collect()
}

async fn run_git(
    cwd: Option<&Path>,
    args: &[&str],
    allow_ssh: bool,
    auth: &GitAuth,
    config: GitKbConfig,
) -> Result<GitOutput, AppError> {
    let auth_guard = EphemeralAuthGuard::create(auth)?;

    let mut cmd = Command::new("git");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    for (key, _) in std::env::vars_os() {
        if let Some(s) = key.to_str()
            && s.starts_with("GIT_")
        {
            cmd.env_remove(&key);
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", null_device());
    for (k, v) in &auth_guard.env_vars {
        cmd.env(k, v);
    }

    let hooks_cfg = format!("core.hooksPath={}", null_device());
    let http_cfg = if config.allow_loopback_http {
        "protocol.http.allow=always"
    } else {
        "protocol.http.allow=never"
    };
    let ssh_cfg = if allow_ssh {
        "protocol.ssh.allow=always"
    } else {
        "protocol.ssh.allow=never"
    };

    cmd.args([
        "-c",
        &hooks_cfg,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "protocol.file.allow=never",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "protocol.fd.allow=never",
        "-c",
        "protocol.allow=user",
        "-c",
        "protocol.https.allow=always",
        "-c",
        http_cfg,
        "-c",
        ssh_cfg,
    ]);
    cmd.args(args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = cmd
        .spawn()
        .map_err(|err| AppError::Internal(format!("failed to spawn git process: {err}")))?;

    let timeout_dur = Duration::from_secs(config.git_timeout_secs.max(1));
    let output = tokio::time::timeout(timeout_dur, child.wait_with_output())
        .await
        .map_err(|_| {
            AppError::Internal(format!(
                "git command timed out after {}s",
                config.git_timeout_secs
            ))
        })?
        .map_err(|err| AppError::Internal(format!("git process failed: {err}")))?;

    let secret = auth.secret_str();
    Ok(GitOutput {
        success: output.status.success(),
        stdout: scrub_secret(&String::from_utf8_lossy(&output.stdout), secret),
        stderr: scrub_secret(&String::from_utf8_lossy(&output.stderr), secret),
    })
}

const fn null_device() -> &'static str {
    #[cfg(windows)]
    {
        "NUL"
    }
    #[cfg(not(windows))]
    {
        "/dev/null"
    }
}
