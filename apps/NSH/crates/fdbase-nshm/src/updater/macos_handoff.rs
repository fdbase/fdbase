//! macOS `.app` bundle detection, safe archive extraction (`.tar.gz` / `.zip` / staged `.app`),
//! and detached atomic swap + rollback + relaunch script generation (`apply-update.sh`, `0700`).

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use flate2::read::GzDecoder;
use tar::{Archive, EntryType};

use edge_core::credentials::ensure_private_dir;

use super::crypto::sanitize_version_segment;

const MAX_ARCHIVE_ENTRIES: usize = 25_000;
const MAX_EXTRACTED_BUNDLE_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB extracted ceiling

#[derive(Debug, Clone)]
pub(crate) struct PreparedMacOsHandoff {
    pub script_path: PathBuf,
    pub target_app_bundle: PathBuf,
}

/// Detects the enclosing `*.app` bundle path when `exe_path` resides inside `<Bundle>.app/Contents/MacOS/...`.
pub(crate) fn detect_enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let mut saw_macos_dir = false;
    let mut saw_contents_dir = false;
    for ancestor in exe_path.ancestors().skip(1) {
        let Some(name) = ancestor.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !saw_macos_dir {
            if name == "MacOS" {
                saw_macos_dir = true;
            }
            continue;
        }
        if !saw_contents_dir {
            if name == "Contents" {
                saw_contents_dir = true;
                continue;
            }
            return None;
        }
        if name.ends_with(".app") {
            return Some(ancestor.to_path_buf());
        }
        return None;
    }
    None
}

/// Validates that `app_bundle` is a writable macOS `.app` installation (not AppTranslocation or read-only volume).
pub(crate) fn validate_writable_app_bundle(
    app_bundle: &Path,
) -> Result<(), (&'static str, String)> {
    let display = app_bundle.to_string_lossy();
    if display.contains("/AppTranslocation/") {
        return Err((
            "UPDATER_READ_ONLY_BUNDLE",
            "Cannot self-update a translocated macOS app bundle. Move FDBase.app to /Applications and retry.".to_string(),
        ));
    }
    let Some(parent_dir) = app_bundle.parent() else {
        return Err((
            "UPDATER_READ_ONLY_BUNDLE",
            "Cannot determine installation directory for FDBase.app".to_string(),
        ));
    };
    let probe_path = parent_dir.join(format!(".fdbase-update-write-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe_path);
            Ok(())
        }
        Err(err) => Err((
            "UPDATER_READ_ONLY_BUNDLE",
            format!(
                "Cannot replace {} because {} is not writable ({err}). Move FDBase.app to a writable /Applications folder and retry.",
                app_bundle.display(),
                parent_dir.display()
            ),
        )),
    }
}

/// Safely quotes an arbitrary string as a single POSIX shell word (`'...'`, escaping embedded `'`).
pub(crate) fn posix_shell_quote(raw: &str) -> Result<String, (&'static str, String)> {
    if raw.contains('\0') {
        return Err((
            "UPDATER_HANDOFF_FAILED",
            "path contains NUL byte and cannot be passed to update script".to_string(),
        ));
    }
    let escaped = raw.replace('\'', "'\\''");
    Ok(format!("'{escaped}'"))
}

/// Extracts a verified macOS update archive (`.tar.gz`, `.zip`, or staged `.app`), validates the
/// resulting `FDBase.app` bundle, and generates `<cache_dir>/updates/apply-update.sh` (`0700`).
pub(crate) fn prepare_macos_app_update_handoff(
    current_exe: &Path,
    parent_pid: u32,
    artifact_path: &Path,
    target_version: &str,
    cache_dir: &Path,
) -> Result<PreparedMacOsHandoff, (&'static str, String)> {
    let target_app_bundle = detect_enclosing_app_bundle(current_exe).ok_or_else(|| {
        (
            "UPDATER_UNSUPPORTED_RUNTIME",
            "In-place update requires running from a packaged FDBase.app bundle (development or CLI builds cannot self-replace).".to_string(),
        )
    })?;
    validate_writable_app_bundle(&target_app_bundle)?;

    let updates_dir = cache_dir.join("updates");
    ensure_private_dir(&updates_dir)
        .map_err(|e| ("UPDATER_HANDOFF_FAILED", format!("create updates dir: {e}")))?;

    let safe_ver = sanitize_version_segment(target_version);
    let extract_dir = updates_dir.join(format!("extract-{safe_ver}-{parent_pid}"));
    if extract_dir.exists() {
        let _ = std::fs::remove_dir_all(&extract_dir);
    }
    ensure_private_dir(&extract_dir)
        .map_err(|e| ("UPDATER_HANDOFF_FAILED", format!("create extract dir: {e}")))?;

    let staged_app_bundle = match extract_and_locate_app_bundle(artifact_path, &extract_dir) {
        Ok(path) => path,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&extract_dir);
            return Err(err);
        }
    };

    let log_file = updates_dir.join("apply-update.log");
    let script_path = updates_dir.join("apply-update.sh");
    let script_body = build_macos_apply_script(
        parent_pid,
        &target_app_bundle,
        &staged_app_bundle,
        &extract_dir,
        &log_file,
    )?;

    std::fs::write(&script_path, script_body.as_bytes()).map_err(|e| {
        (
            "UPDATER_HANDOFF_FAILED",
            format!("write apply-update.sh: {e}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700)).map_err(
            |e| {
                (
                    "UPDATER_HANDOFF_FAILED",
                    format!("chmod apply-update.sh: {e}"),
                )
            },
        )?;
    }

    Ok(PreparedMacOsHandoff {
        script_path,
        target_app_bundle,
    })
}

fn build_macos_apply_script(
    parent_pid: u32,
    target_app: &Path,
    staged_app: &Path,
    extract_dir: &Path,
    log_file: &Path,
) -> Result<String, (&'static str, String)> {
    let q_target = posix_shell_quote(&target_app.to_string_lossy())?;
    let q_staged = posix_shell_quote(&staged_app.to_string_lossy())?;
    let q_extract = posix_shell_quote(&extract_dir.to_string_lossy())?;
    let q_log = posix_shell_quote(&log_file.to_string_lossy())?;

    Ok(format!(
        r#"#!/bin/sh
set -eu

PARENT_PID={parent_pid}
TARGET_APP={q_target}
STAGED_APP={q_staged}
BACKUP_APP="${{TARGET_APP}}.bak"
EXTRACT_DIR={q_extract}
LOG_FILE={q_log}

exec >>"$LOG_FILE" 2>&1
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] starting FDBase update handoff (parent_pid=${{PARENT_PID}})"

# Wait up to 30 seconds (150 x 0.2s) for parent PID to exit cleanly
WAIT_COUNT=0
while kill -0 "$PARENT_PID" 2>/dev/null; do
  if [ "$WAIT_COUNT" -ge 150 ]; then
    echo "error: timed out waiting for parent PID ${{PARENT_PID}} to exit"
    exit 1
  fi
  sleep 0.2
  WAIT_COUNT=$((WAIT_COUNT + 1))
done

if [ ! -d "$STAGED_APP" ]; then
  echo "error: staged app bundle missing at ${{STAGED_APP}}"
  exit 1
fi

rm -rf "$BACKUP_APP"

rollback() {{
  echo "rolling back to ${{BACKUP_APP}}"
  rm -rf "$TARGET_APP" 2>/dev/null || true
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
}}

if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  if ! ditto "$STAGED_APP" "$TARGET_APP"; then
    rollback
    exit 1
  fi
  rm -rf "$STAGED_APP" 2>/dev/null || true
fi

xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
touch "$TARGET_APP" 2>/dev/null || true

if ! open -n "$TARGET_APP"; then
  echo "error: failed to relaunch ${{TARGET_APP}}; rolling back"
  rollback
  open -n "$TARGET_APP" 2>/dev/null || true
  exit 1
fi

rm -rf "$BACKUP_APP" "$EXTRACT_DIR" 2>/dev/null || true
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] FDBase update applied and relaunched successfully"
"#
    ))
}

#[cfg(target_os = "macos")]
pub(crate) fn spawn_detached_shell_script(
    script_path: &Path,
) -> Result<(), (&'static str, String)> {
    std::process::Command::new("/usr/bin/nohup")
        .arg("/bin/sh")
        .arg(script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            (
                "UPDATER_HANDOFF_FAILED",
                format!("failed to spawn detached update script: {e}"),
            )
        })?;
    Ok(())
}

fn extract_and_locate_app_bundle(
    artifact_path: &Path,
    extract_dir: &Path,
) -> Result<PathBuf, (&'static str, String)> {
    if artifact_path.is_dir() {
        validate_app_bundle_structure(artifact_path)?;
        return Ok(artifact_path.to_path_buf());
    }

    let mut header = [0u8; 4];
    let mut file = File::open(artifact_path).map_err(|e| {
        (
            "UPDATER_STAGE_MISSING",
            format!("open staged artifact: {e}"),
        )
    })?;
    let n = file.read(&mut header).map_err(|e| {
        (
            "UPDATER_STAGE_MISSING",
            format!("read staged artifact: {e}"),
        )
    })?;
    drop(file);

    let lower_name = artifact_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_gzip = (n >= 2 && header[0] == 0x1f && header[1] == 0x8b)
        || lower_name.ends_with(".tar.gz")
        || lower_name.ends_with(".tgz");
    let is_zip = (n >= 4 && header == [0x50, 0x4b, 0x03, 0x04]) || lower_name.ends_with(".zip");

    if is_gzip {
        extract_tar_gz_safely(artifact_path, extract_dir)?;
    } else if is_zip {
        extract_zip_safely(artifact_path, extract_dir)?;
    } else {
        return Err((
            "UPDATER_INVALID_BUNDLE",
            "Staged desktop update artifact must be a .tar.gz or .zip archive containing FDBase.app"
                .to_string(),
        ));
    }

    let candidate = locate_extracted_app_bundle(extract_dir).ok_or_else(|| {
        (
            "UPDATER_INVALID_BUNDLE",
            "Update archive does not contain a valid FDBase.app bundle".to_string(),
        )
    })?;
    validate_app_bundle_structure(&candidate)?;
    Ok(candidate)
}

fn validate_app_bundle_structure(bundle: &Path) -> Result<(), (&'static str, String)> {
    let is_app_name = bundle
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".app"));
    if !is_app_name || !bundle.is_dir() {
        return Err((
            "UPDATER_INVALID_BUNDLE",
            "Staged bundle is not a valid .app directory".to_string(),
        ));
    }
    let macos_dir = bundle.join("Contents").join("MacOS");
    if !macos_dir.is_dir() {
        return Err((
            "UPDATER_INVALID_BUNDLE",
            "Staged .app bundle is missing Contents/MacOS".to_string(),
        ));
    }
    Ok(())
}

fn locate_extracted_app_bundle(extract_dir: &Path) -> Option<PathBuf> {
    let preferred = extract_dir.join("FDBase.app");
    if preferred.is_dir() && preferred.join("Contents").join("MacOS").is_dir() {
        return Some(preferred);
    }
    let entries = std::fs::read_dir(extract_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir()
            && path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".app"))
            && path.join("Contents").join("MacOS").is_dir()
        {
            return Some(path);
        }
    }
    None
}

pub(crate) fn extract_tar_gz_safely(
    archive_path: &Path,
    extract_dir: &Path,
) -> Result<(), (&'static str, String)> {
    let file = File::open(archive_path)
        .map_err(|e| ("UPDATER_STAGE_MISSING", format!("open tar.gz: {e}")))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);
    archive.set_preserve_permissions(true);

    let entries = archive.entries().map_err(|e| {
        (
            "UPDATER_INVALID_BUNDLE",
            format!("read tar.gz entries: {e}"),
        )
    })?;

    let mut entry_count: usize = 0;
    let mut total_bytes: u64 = 0;

    for item in entries {
        entry_count += 1;
        if entry_count > MAX_ARCHIVE_ENTRIES {
            return Err((
                "UPDATER_INVALID_BUNDLE",
                "update archive exceeded maximum allowed entry count".to_string(),
            ));
        }
        let mut entry =
            item.map_err(|e| ("UPDATER_INVALID_BUNDLE", format!("read tar.gz entry: {e}")))?;
        let rel_path = entry
            .path()
            .map_err(|e| {
                (
                    "UPDATER_INVALID_BUNDLE",
                    format!("invalid tar entry path: {e}"),
                )
            })?
            .into_owned();

        validate_safe_relative_archive_path(&rel_path)?;

        let entry_type = entry.header().entry_type();
        if matches!(entry_type, EntryType::Symlink | EntryType::Link) {
            let link_target = entry
                .link_name()
                .map_err(|e| {
                    (
                        "UPDATER_INVALID_BUNDLE",
                        format!("invalid tar link target: {e}"),
                    )
                })?
                .ok_or_else(|| {
                    (
                        "UPDATER_INVALID_BUNDLE",
                        "tar link entry missing link target".to_string(),
                    )
                })?;
            validate_safe_archive_link_target(&rel_path, &link_target)?;
        }

        let size = entry.header().size().map_err(|e| {
            (
                "UPDATER_INVALID_BUNDLE",
                format!("invalid tar entry size: {e}"),
            )
        })?;
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > MAX_EXTRACTED_BUNDLE_BYTES {
            return Err((
                "UPDATER_INVALID_BUNDLE",
                "update archive exceeded maximum allowed uncompressed size".to_string(),
            ));
        }

        entry.unpack_in(extract_dir).map_err(|e| {
            (
                "UPDATER_INVALID_BUNDLE",
                format!("extract tar entry '{}': {e}", rel_path.display()),
            )
        })?;
    }
    Ok(())
}

fn extract_zip_safely(
    archive_path: &Path,
    extract_dir: &Path,
) -> Result<(), (&'static str, String)> {
    let status = std::process::Command::new("/usr/bin/ditto")
        .arg("-x")
        .arg("-k")
        .arg(archive_path)
        .arg(extract_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| {
            (
                "UPDATER_INVALID_BUNDLE",
                format!("failed to execute ditto for zip extraction: {e}"),
            )
        })?;
    if !status.status.success() {
        let stderr = String::from_utf8_lossy(&status.stderr);
        return Err((
            "UPDATER_INVALID_BUNDLE",
            format!("zip extraction failed: {}", stderr.trim()),
        ));
    }
    Ok(())
}

fn validate_safe_relative_archive_path(path: &Path) -> Result<(), (&'static str, String)> {
    if path.is_absolute() {
        return Err((
            "UPDATER_INVALID_BUNDLE",
            format!("archive contains absolute path '{}'", path.display()),
        ));
    }
    for comp in path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err((
                    "UPDATER_INVALID_BUNDLE",
                    format!(
                        "archive contains unsafe path traversal '{}'",
                        path.display()
                    ),
                ));
            }
        }
    }
    Ok(())
}

fn validate_safe_archive_link_target(
    entry_rel_path: &Path,
    link_target: &Path,
) -> Result<(), (&'static str, String)> {
    if link_target.is_absolute() {
        return Err((
            "UPDATER_INVALID_BUNDLE",
            format!(
                "archive symlink '{}' points to absolute path '{}'",
                entry_rel_path.display(),
                link_target.display()
            ),
        ));
    }
    let mut depth: isize = 0;
    if let Some(parent) = entry_rel_path.parent() {
        for comp in parent.components() {
            if matches!(comp, Component::Normal(_)) {
                depth += 1;
            }
        }
    }
    for comp in link_target.components() {
        match comp {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Err((
                        "UPDATER_INVALID_BUNDLE",
                        format!(
                            "archive symlink '{}' escapes extraction directory via '{}'",
                            entry_rel_path.display(),
                            link_target.display()
                        ),
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err((
                    "UPDATER_INVALID_BUNDLE",
                    format!(
                        "archive symlink '{}' has invalid root component",
                        entry_rel_path.display()
                    ),
                ));
            }
        }
    }
    Ok(())
}
