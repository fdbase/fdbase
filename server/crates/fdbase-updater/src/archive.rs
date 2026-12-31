//! Safe `.tar.gz` artifact detection and extraction for `fdbase-updater`.
//!
//! Guards against path traversal (`..`), absolute paths, symlinks/hardlinks, special device/FIFO
//! entries, excessive entry counts, and gzip/tar decompression bombs before any binary is staged.

use std::io::{Cursor, Read};
use std::path::{Component, Path};

use fdbase_proto::AppError;
use flate2::read::GzDecoder;
use tar::{Archive, EntryType};

/// Maximum number of entries allowed inside a release `.tar.gz` archive.
pub const MAX_ARCHIVE_ENTRIES: usize = 1024;
/// Maximum decompressed size of a single archive entry (256 MiB).
pub const MAX_ARCHIVE_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum total decompressed size across all entries in an archive (512 MiB).
pub const MAX_ARCHIVE_TOTAL_BYTES: u64 = 512 * 1024 * 1024;

/// Returns `true` when `bytes` starts with the gzip magic header (`0x1f 0x8b`) or `artifact_path`
/// has a `.tar.gz` / `.tgz` extension.
#[must_use]
pub fn is_gzip_tar_artifact(artifact_path: &Path, bytes: &[u8]) -> bool {
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        return true;
    }
    artifact_path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            lower.ends_with(".tar.gz") || lower.ends_with(".tgz")
        })
}

/// Safely unpacks a `.tar.gz` archive in memory and returns the regular file whose basename
/// matches `target_basename` (e.g. `fdbased`, `fdbase-cli`, `fdbase-updater-bin`).
///
/// Inspects every entry in the archive fail-closed before returning so malicious entries
/// anywhere in the stream are always rejected.
pub fn extract_target_binary_from_tar_gz(
    archive_bytes: &[u8],
    target_basename: &str,
) -> Result<Vec<u8>, AppError> {
    extract_target_binary_from_tar_gz_with_limits(
        archive_bytes,
        target_basename,
        MAX_ARCHIVE_ENTRIES,
        MAX_ARCHIVE_ENTRY_BYTES,
        MAX_ARCHIVE_TOTAL_BYTES,
    )
}

/// Configurable-limit variant of [`extract_target_binary_from_tar_gz`].
pub fn extract_target_binary_from_tar_gz_with_limits(
    archive_bytes: &[u8],
    target_basename: &str,
    max_entries: usize,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<Vec<u8>, AppError> {
    let target_name = target_basename.trim();
    if target_name.is_empty()
        || target_name == "."
        || target_name == ".."
        || target_name.contains('/')
        || target_name.contains('\\')
        || target_name.contains('\0')
    {
        return Err(AppError::BadRequest(format!(
            "invalid target binary basename '{target_basename}'"
        )));
    }

    let decoder = GzDecoder::new(Cursor::new(archive_bytes));
    let mut archive = Archive::new(decoder);
    let entries = archive.entries().map_err(|err| {
        AppError::BadRequest(format!("failed to read tar.gz archive entries: {err}"))
    })?;

    let mut entry_count: usize = 0;
    let mut total_bytes: u64 = 0;
    let mut matched: Option<Vec<u8>> = None;

    for entry_res in entries {
        entry_count = entry_count.saturating_add(1);
        if entry_count > max_entries {
            return Err(AppError::Forbidden(format!(
                "tar.gz archive exceeds maximum entry count ({max_entries})"
            )));
        }

        let entry = entry_res.map_err(|err| {
            AppError::BadRequest(format!("failed to read tar.gz entry header: {err}"))
        })?;

        let entry_path = entry
            .path()
            .map_err(|err| AppError::Forbidden(format!("tar.gz entry has invalid path: {err}")))?
            .into_owned();
        validate_archive_entry_path(&entry_path)?;

        let entry_type = entry.header().entry_type();
        match entry_type {
            EntryType::Directory => continue,
            EntryType::Symlink | EntryType::Link => {
                return Err(AppError::Forbidden(format!(
                    "tar.gz archive contains forbidden link entry '{}'",
                    entry_path.display()
                )));
            }
            EntryType::Regular => {}
            other => {
                return Err(AppError::Forbidden(format!(
                    "tar.gz archive contains unsupported entry type {other:?} at '{}'",
                    entry_path.display()
                )));
            }
        }

        // Read bounded by `max_entry_bytes + 1` so decompression bombs cannot OOM or bypass
        // declared tar header sizes.
        let mut buf = Vec::new();
        entry
            .take(max_entry_bytes.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|err| {
                AppError::BadRequest(format!(
                    "failed to decompress tar.gz entry '{}': {err}",
                    entry_path.display()
                ))
            })?;

        let entry_len = buf.len() as u64;
        if entry_len > max_entry_bytes {
            return Err(AppError::Forbidden(format!(
                "tar.gz entry '{}' exceeds maximum allowed size ({max_entry_bytes} bytes)",
                entry_path.display()
            )));
        }

        total_bytes = total_bytes.saturating_add(entry_len);
        if total_bytes > max_total_bytes {
            return Err(AppError::Forbidden(format!(
                "tar.gz archive exceeds maximum total decompressed size ({max_total_bytes} bytes)"
            )));
        }

        if entry_path.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            if matched.is_some() {
                return Err(AppError::BadRequest(format!(
                    "tar.gz archive contains multiple regular files named '{target_name}'"
                )));
            }
            matched = Some(buf);
        }
    }

    matched.ok_or_else(|| {
        AppError::NotFound(format!(
            "target binary '{target_name}' not found inside tar.gz archive"
        ))
    })
}

fn validate_archive_entry_path(path: &Path) -> Result<(), AppError> {
    if path.as_os_str().is_empty() {
        return Err(AppError::Forbidden("tar.gz entry path is empty".into()));
    }
    if let Some(raw) = path.to_str()
        && raw.contains('\0')
    {
        return Err(AppError::Forbidden(
            "tar.gz entry path contains NUL byte".into(),
        ));
    }

    let mut has_normal = false;
    for component in path.components() {
        match component {
            Component::Normal(_) => has_normal = true,
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(AppError::Forbidden(format!(
                    "tar.gz entry '{}' contains forbidden path traversal ('..')",
                    path.display()
                )));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::Forbidden(format!(
                    "tar.gz entry '{}' contains forbidden absolute path",
                    path.display()
                )));
            }
        }
    }

    if !has_normal {
        return Err(AppError::Forbidden(format!(
            "tar.gz entry '{}' has no normal path component",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use flate2::Compression;
    use flate2::write::GzEncoder;
    use tar::{Builder, Header};

    use super::*;

    fn build_tar_gz_bytes(
        entries: &[(&str, EntryType, Option<&str>, &[u8])],
    ) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = Builder::new(&mut encoder);
            for (raw_path, kind, link_target, data) in entries {
                let mut header = Header::new_gnu();
                header.set_entry_type(*kind);
                header.set_mode(0o755);
                header.set_size(if *kind == EntryType::Regular {
                    data.len() as u64
                } else {
                    0
                });
                if let Some(target) = link_target {
                    header.set_link_name(target)?;
                }
                // Write raw path bytes into header directly so we can test malicious paths
                // (`../evil`, `/etc/evil`) that `tar::Builder::append_path` would otherwise reject.
                let path_bytes = raw_path.as_bytes();
                let name_field = &mut header.as_gnu_mut().ok_or("missing gnu header")?.name;
                let copy_len = path_bytes.len().min(name_field.len() - 1);
                name_field[..copy_len].copy_from_slice(&path_bytes[..copy_len]);
                header.set_cksum();

                if *kind == EntryType::Regular {
                    builder.append(&header, *data)?;
                } else {
                    builder.append(&header, std::io::empty())?;
                }
            }
            builder.finish()?;
        }
        encoder.flush()?;
        Ok(encoder.finish()?)
    }

    #[test]
    fn detects_gzip_magic_and_extension() {
        assert!(is_gzip_tar_artifact(
            Path::new("artifact.bin"),
            &[0x1f, 0x8b, 0x08]
        ));
        assert!(is_gzip_tar_artifact(
            Path::new("fdbased-v2.tar.gz"),
            b"not-gzip"
        ));
        assert!(is_gzip_tar_artifact(
            Path::new("fdbased-v2.TGZ"),
            b"not-gzip"
        ));
        assert!(!is_gzip_tar_artifact(Path::new("fdbased"), b"\x7fELFraw"));
    }

    #[test]
    fn extracts_matching_target_binary_from_valid_tar_gz() -> Result<(), Box<dyn std::error::Error>>
    {
        let payload = b"#!/bin/sh\necho fdbased-v2\n";
        let archive = build_tar_gz_bytes(&[
            ("release/README.txt", EntryType::Regular, None, b"notes"),
            ("release/bin/fdbased", EntryType::Regular, None, payload),
        ])?;

        let extracted = extract_target_binary_from_tar_gz(&archive, "fdbased")?;
        assert_eq!(extracted, payload);
        Ok(())
    }

    #[test]
    fn rejects_path_traversal_absolute_path_symlink_hardlink_and_tar_bomb()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1. Path traversal `../evil` even when valid `fdbased` is also present
        let traversal = build_tar_gz_bytes(&[
            ("fdbased", EntryType::Regular, None, b"good"),
            ("../evil", EntryType::Regular, None, b"bad"),
        ])?;
        assert!(matches!(
            extract_target_binary_from_tar_gz(&traversal, "fdbased"),
            Err(AppError::Forbidden(_))
        ));

        // 2. Absolute path `/tmp/evil`
        let absolute = build_tar_gz_bytes(&[("/tmp/fdbased", EntryType::Regular, None, b"bad")])?;
        assert!(matches!(
            extract_target_binary_from_tar_gz(&absolute, "fdbased"),
            Err(AppError::Forbidden(_))
        ));

        // 3. Symlink entry
        let symlink = build_tar_gz_bytes(&[
            ("fdbased", EntryType::Regular, None, b"good"),
            ("evil-link", EntryType::Symlink, Some("/etc/passwd"), b""),
        ])?;
        assert!(matches!(
            extract_target_binary_from_tar_gz(&symlink, "fdbased"),
            Err(AppError::Forbidden(_))
        ));

        // 4. Hardlink entry
        let hardlink = build_tar_gz_bytes(&[
            ("fdbased", EntryType::Regular, None, b"good"),
            ("evil-hardlink", EntryType::Link, Some("fdbased"), b""),
        ])?;
        assert!(matches!(
            extract_target_binary_from_tar_gz(&hardlink, "fdbased"),
            Err(AppError::Forbidden(_))
        ));

        // 5. Tar bomb (exceeds max_entry_bytes / max_total_bytes)
        let big = vec![b'A'; 4096];
        let bomb = build_tar_gz_bytes(&[("fdbased", EntryType::Regular, None, &big)])?;
        assert!(matches!(
            extract_target_binary_from_tar_gz_with_limits(&bomb, "fdbased", 16, 1024, 2048),
            Err(AppError::Forbidden(_))
        ));

        Ok(())
    }
}
