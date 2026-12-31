//! Safe filesystem helpers for GitKB worktrees: symlink refusal, deterministic Markdown
//! tree walking, heading extraction, and `0700`/`0600` ephemeral auth files.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use fdbase_proto::{AppError, GitKbFileSnapshot};
use uuid::Uuid;

use crate::domain::{compute_sha256_hex, validate_rel_markdown_path};

/// Walks `work_dir/path_prefix`, strictly refuses symlinks, ignores `.git/`, and returns
/// deterministic [`GitKbFileSnapshot`] entries for all `.md` files.
pub(crate) fn read_markdown_files(
    work_dir: &Path,
    path_prefix: &str,
    max_files: usize,
    max_file_bytes: usize,
) -> Result<Vec<GitKbFileSnapshot>, AppError> {
    let base_dir = if path_prefix.is_empty() {
        work_dir.to_path_buf()
    } else {
        work_dir.join(path_prefix)
    };
    if !base_dir.exists() {
        return Ok(Vec::new());
    }
    ensure_not_symlink(&base_dir)?;

    let mut out = Vec::new();
    walk_markdown_dir(&base_dir, &base_dir, max_files, max_file_bytes, &mut out)?;
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

fn walk_markdown_dir(
    base_dir: &Path,
    current_dir: &Path,
    max_files: usize,
    max_file_bytes: usize,
    out: &mut Vec<GitKbFileSnapshot>,
) -> Result<(), AppError> {
    let entries = fs::read_dir(current_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to read directory '{}': {err}",
            current_dir.display()
        ))
    })?;

    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            AppError::Internal(format!(
                "failed reading entry in '{}': {err}",
                current_dir.display()
            ))
        })?;
        if entry.file_name() == ".git" {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            AppError::Internal(format!(
                "failed inspecting metadata for '{}': {err}",
                path.display()
            ))
        })?;
        if meta.file_type().is_symlink() {
            return Err(AppError::BadRequest(format!(
                "symlinks are forbidden in GitKB repositories: '{}'",
                path.display()
            )));
        }
        if meta.is_dir() {
            walk_markdown_dir(base_dir, &path, max_files, max_file_bytes, out)?;
        } else if meta.is_file() {
            let is_md = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("md"));
            if !is_md {
                continue;
            }
            if out.len() >= max_files {
                return Err(AppError::BadRequest(format!(
                    "repository exceeds maximum of {max_files} Markdown files"
                )));
            }
            if meta.len() as usize > max_file_bytes {
                return Err(AppError::BadRequest(format!(
                    "Markdown file '{}' exceeds maximum size of {max_file_bytes} bytes",
                    path.display()
                )));
            }
            let rel = path.strip_prefix(base_dir).map_err(|err| {
                AppError::Internal(format!("failed computing relative path: {err}"))
            })?;
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            let rel_path = validate_rel_markdown_path(&rel_str)?;
            let content_md = fs::read_to_string(&path).map_err(|err| {
                AppError::BadRequest(format!(
                    "failed reading UTF-8 Markdown file '{rel_path}': {err}"
                ))
            })?;
            let title = extract_markdown_title(&content_md, &rel_path);
            let content_sha256 = compute_sha256_hex(&content_md);
            out.push(GitKbFileSnapshot {
                rel_path,
                title,
                content_md,
                kb_doc_id: None,
                content_sha256,
            });
        }
    }
    Ok(())
}

fn extract_markdown_title(content_md: &str, rel_path: &str) -> String {
    for line in content_md.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('#') {
            let heading = rest.trim_start_matches('#').trim();
            if !heading.is_empty() {
                return heading.to_string();
            }
        }
    }
    Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string()
}

pub(crate) fn ensure_not_symlink(path: &Path) -> Result<(), AppError> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        AppError::Internal(format!(
            "failed inspecting metadata for '{}': {err}",
            path.display()
        ))
    })?;
    if meta.file_type().is_symlink() {
        return Err(AppError::BadRequest(format!(
            "symlinks are forbidden in GitKB repositories: '{}'",
            path.display()
        )));
    }
    Ok(())
}

pub(crate) fn clean_worktree_non_git_entries(work_dir: &Path) -> Result<(), AppError> {
    let entries = fs::read_dir(work_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed listing workdir '{}': {err}",
            work_dir.display()
        ))
    })?;
    for entry_res in entries {
        let entry = entry_res
            .map_err(|err| AppError::Internal(format!("failed reading workdir entry: {err}")))?;
        if entry.file_name() == ".git" {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

pub(crate) fn create_private_temp_dir(kind: &str) -> Result<PathBuf, AppError> {
    let dir = std::env::temp_dir().join(format!("fdbase-gitkb-{kind}-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).map_err(|err| {
        AppError::Internal(format!(
            "failed creating ephemeral git auth dir '{}': {err}",
            dir.display()
        ))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
            AppError::Internal(format!("failed setting 0700 on ephemeral auth dir: {err}"))
        })?;
    }
    Ok(dir)
}

pub(crate) fn write_file_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<(), AppError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut file = opts.open(path).map_err(|err| {
        AppError::Internal(format!(
            "failed creating ephemeral auth file '{}': {err}",
            path.display()
        ))
    })?;
    file.write_all(bytes).map_err(|err| {
        AppError::Internal(format!(
            "failed writing ephemeral auth file '{}': {err}",
            path.display()
        ))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|err| {
            AppError::Internal(format!("failed setting permissions on auth file: {err}"))
        })?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}

pub(crate) fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
