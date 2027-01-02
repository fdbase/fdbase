//! Safe backup archive packing/unpacking (`.tar.gz` and `.tar.zst`), bidirectional `SHA256SUMS`
//! verification, and atomic blob directory restore.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use fdbase_proto::AppError;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use tar::{Archive, Builder, EntryType};
use uuid::Uuid;

use super::ArchiveFormat;
use super::pg::find_binary_on_path;
use crate::vault::MASTER_KEY_FILENAME;

/// Default maximum total decompressed bytes allowed when extracting an archive (2 GiB).
pub const DEFAULT_MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Filename of the bidirectional SHA-256 checksum manifest inside every backup archive.
pub const SHA256SUMS_FILENAME: &str = "SHA256SUMS";

/// Resolves the concrete archive format from user preference and output path extension.
#[must_use]
pub fn resolve_archive_format(requested: ArchiveFormat, path: &Path) -> ArchiveFormat {
    match requested {
        ArchiveFormat::TarZst => ArchiveFormat::TarZst,
        ArchiveFormat::TarGz => ArchiveFormat::TarGz,
        ArchiveFormat::Auto => detect_format_from_path(path).unwrap_or(ArchiveFormat::TarGz),
    }
}

/// Detects archive format from filename suffix (`.tar.zst`/`.zst` vs `.tar.gz`/`.tgz`).
#[must_use]
pub fn detect_format_from_path(path: &Path) -> Option<ArchiveFormat> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.ends_with(".tar.zst") || name.ends_with(".zst") {
        Some(ArchiveFormat::TarZst)
    } else if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        Some(ArchiveFormat::TarGz)
    } else {
        None
    }
}

/// Recursively copies `<data_dir>/blobs/**` into `<staging_blobs_dir>/**`, skipping symlinks and
/// explicitly refusing/skipping any `.master.key` file. Returns `(blob_count, blob_bytes)`.
pub fn stage_blobs(data_dir: &Path, staging_blobs_dir: &Path) -> Result<(usize, u64), AppError> {
    let src_root = data_dir.join("blobs");
    if !src_root.exists() {
        return Ok((0, 0));
    }
    fs::create_dir_all(staging_blobs_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed creating blob staging dir '{}': {err}",
            staging_blobs_dir.display()
        ))
    })?;

    let mut count = 0usize;
    let mut bytes = 0u64;
    copy_blobs_recursive(
        &src_root,
        &src_root,
        staging_blobs_dir,
        &mut count,
        &mut bytes,
    )?;
    Ok((count, bytes))
}

fn copy_blobs_recursive(
    root: &Path,
    dir: &Path,
    dst_root: &Path,
    count: &mut usize,
    bytes: &mut u64,
) -> Result<(), AppError> {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|err| {
            AppError::Internal(format!(
                "failed reading blob dir '{}': {err}",
                dir.display()
            ))
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| {
            AppError::Internal(format!(
                "failed reading blob entry in '{}': {err}",
                dir.display()
            ))
        })?
        .into_iter()
        .map(|e| e.path())
        .collect();
    entries.sort();

    for path in entries {
        if matches!(
            path.file_name().and_then(|n| n.to_str()),
            Some(MASTER_KEY_FILENAME) | Some(crate::IDENTITY_FILENAME)
        ) {
            continue;
        }
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            AppError::Internal(format!(
                "failed reading metadata for '{}': {err}",
                path.display()
            ))
        })?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            copy_blobs_recursive(root, &path, dst_root, count, bytes)?;
        } else if meta.is_file() {
            let rel = path.strip_prefix(root).map_err(|err| {
                AppError::Internal(format!("failed computing relative blob path: {err}"))
            })?;
            let dst = dst_root.join(rel);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    AppError::Internal(format!(
                        "failed creating blob subdir '{}': {err}",
                        parent.display()
                    ))
                })?;
            }
            let copied = fs::copy(&path, &dst).map_err(|err| {
                AppError::Internal(format!(
                    "failed staging blob '{}' -> '{}': {err}",
                    path.display(),
                    dst.display()
                ))
            })?;
            *count += 1;
            *bytes = bytes.saturating_add(copied);
        }
    }
    Ok(())
}

/// Computes SHA-256 hex digest of a single file using streaming reads.
pub fn sha256_file(path: &Path) -> Result<String, AppError> {
    let mut file = File::open(path).map_err(|err| {
        AppError::Internal(format!(
            "failed opening '{}' for sha256: {err}",
            path.display()
        ))
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|err| {
            AppError::Internal(format!(
                "failed reading '{}' for sha256: {err}",
                path.display()
            ))
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Walks `root` and returns sorted `(posix_rel_path, abs_path)` for all regular files.
pub fn collect_regular_files(root: &Path) -> Result<Vec<(String, PathBuf)>, AppError> {
    let mut out = Vec::new();
    collect_files_rec(root, root, &mut out)?;
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn collect_files_rec(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), AppError> {
    let entries = fs::read_dir(dir).map_err(|err| {
        AppError::Internal(format!("failed reading dir '{}': {err}", dir.display()))
    })?;
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            AppError::Internal(format!(
                "failed reading dir entry in '{}': {err}",
                dir.display()
            ))
        })?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            AppError::Internal(format!("failed inspecting '{}': {err}", path.display()))
        })?;
        if meta.file_type().is_symlink() {
            return Err(AppError::Config(format!(
                "refusing symlink inside backup staging dir: '{}'",
                path.display()
            )));
        }
        if meta.is_dir() {
            collect_files_rec(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path.strip_prefix(root).map_err(|err| {
                AppError::Internal(format!("failed stripping staging root: {err}"))
            })?;
            let posix = path_to_posix(rel)?;
            out.push((posix, path));
        }
    }
    Ok(())
}

fn path_to_posix(rel: &Path) -> Result<String, AppError> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_str().ok_or_else(|| {
                    AppError::Config(format!("non-UTF-8 path component in '{}'", rel.display()))
                })?;
                parts.push(s);
            }
            _ => {
                return Err(AppError::Config(format!(
                    "disallowed path component in '{}'",
                    rel.display()
                )));
            }
        }
    }
    Ok(parts.join("/"))
}

/// Writes `SHA256SUMS` inside `staging_dir` covering every regular file except `SHA256SUMS` itself.
pub fn write_sha256sums(staging_dir: &Path) -> Result<(), AppError> {
    let files = collect_regular_files(staging_dir)?;
    let mut content = String::new();
    for (rel, abs) in files {
        if rel == SHA256SUMS_FILENAME {
            continue;
        }
        let digest = sha256_file(&abs)?;
        content.push_str(&format!("{digest}  {rel}\n"));
    }
    fs::write(staging_dir.join(SHA256SUMS_FILENAME), content).map_err(|err| {
        AppError::Internal(format!("failed writing {SHA256SUMS_FILENAME}: {err}"))
    })?;
    Ok(())
}

/// Strictly verifies `SHA256SUMS` in both directions:
/// 1. Every entry listed in `SHA256SUMS` must exist and match its SHA-256 digest.
/// 2. Every non-`SHA256SUMS` file in `staging_dir` must be listed in `SHA256SUMS`.
pub fn verify_sha256sums(staging_dir: &Path) -> Result<(), AppError> {
    let sums_path = staging_dir.join(SHA256SUMS_FILENAME);
    let raw = fs::read_to_string(&sums_path).map_err(|err| {
        AppError::Config(format!(
            "missing or unreadable {SHA256SUMS_FILENAME} in backup archive: {err}"
        ))
    })?;

    let mut expected: BTreeMap<String, String> = BTreeMap::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (digest, rel) = line.split_once("  ").ok_or_else(|| {
            AppError::Config(format!("malformed {SHA256SUMS_FILENAME} line {}", idx + 1))
        })?;
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(AppError::Config(format!(
                "invalid SHA-256 hex digest on {SHA256SUMS_FILENAME} line {}",
                idx + 1
            )));
        }
        validate_archive_rel_path(rel)?;
        if rel == SHA256SUMS_FILENAME {
            return Err(AppError::Config(format!(
                "{SHA256SUMS_FILENAME} must not reference itself"
            )));
        }
        if expected
            .insert(rel.to_string(), digest.to_ascii_lowercase())
            .is_some()
        {
            return Err(AppError::Config(format!(
                "duplicate entry '{rel}' in {SHA256SUMS_FILENAME}"
            )));
        }
    }

    if expected.is_empty() {
        return Err(AppError::Config(format!("{SHA256SUMS_FILENAME} is empty")));
    }

    let actual_files = collect_regular_files(staging_dir)?;
    let mut actual_map: BTreeMap<String, PathBuf> = BTreeMap::new();
    for (rel, abs) in actual_files {
        if rel == SHA256SUMS_FILENAME {
            continue;
        }
        actual_map.insert(rel, abs);
    }

    for (rel, expected_digest) in &expected {
        let abs = actual_map.get(rel).ok_or_else(|| {
            AppError::Config(format!(
                "file '{rel}' listed in {SHA256SUMS_FILENAME} is missing from archive"
            ))
        })?;
        let actual_digest = sha256_file(abs)?;
        if actual_digest != *expected_digest {
            return Err(AppError::Config(format!(
                "SHA-256 mismatch for '{rel}': expected {expected_digest}, got {actual_digest}"
            )));
        }
    }

    for rel in actual_map.keys() {
        if !expected.contains_key(rel) {
            return Err(AppError::Config(format!(
                "unverified extra file '{rel}' present in backup archive"
            )));
        }
    }

    Ok(())
}

/// Validates a relative POSIX archive entry path against traversal and OS-specific tricks.
pub fn validate_archive_rel_path(rel: &str) -> Result<PathBuf, AppError> {
    if rel.is_empty() {
        return Err(AppError::Config("empty archive entry path".into()));
    }
    if rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return Err(AppError::Config(format!(
            "unsafe archive entry path '{rel}'"
        )));
    }
    let mut out = PathBuf::new();
    for segment in rel.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(AppError::Config(format!(
                "unsafe archive entry path '{rel}'"
            )));
        }
        out.push(segment);
    }
    Ok(out)
}

/// Packs `staging_dir` into `output_path` atomically (temp sibling + `0600` + `fs::rename`).
/// Returns the final archive size in bytes.
pub fn pack_archive_atomically(
    staging_dir: &Path,
    output_path: &Path,
    format: ArchiveFormat,
    zstd_bin: Option<&Path>,
) -> Result<u64, AppError> {
    if let Some(parent) = output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            AppError::Config(format!(
                "failed creating output directory '{}': {err}",
                parent.display()
            ))
        })?;
    }

    let tmp_name = format!(
        ".{}.tmp.{}",
        output_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("backup"),
        Uuid::new_v4().simple()
    );
    let tmp_path = match output_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    };

    let files = collect_regular_files(staging_dir)?;
    let write_res = match format {
        ArchiveFormat::TarGz | ArchiveFormat::Auto => write_tar_gz(&files, &tmp_path),
        ArchiveFormat::TarZst => write_tar_zst(&files, &tmp_path, zstd_bin),
    };
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(AppError::Internal(format!(
                "failed setting 0600 permissions on '{}': {err}",
                tmp_path.display()
            )));
        }
    }

    fs::rename(&tmp_path, output_path).map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        AppError::Internal(format!(
            "failed atomically moving archive '{}' -> '{}': {err}",
            tmp_path.display(),
            output_path.display()
        ))
    })?;

    let bytes = fs::metadata(output_path)
        .map_err(|err| {
            AppError::Internal(format!(
                "failed stat on output archive '{}': {err}",
                output_path.display()
            ))
        })?
        .len();
    Ok(bytes)
}

fn write_tar_gz(files: &[(String, PathBuf)], dst: &Path) -> Result<(), AppError> {
    let file = create_restricted_file(dst)?;
    let encoder = GzEncoder::new(file, Compression::default());
    let mut builder = Builder::new(encoder);
    append_files_to_tar(&mut builder, files)?;
    let encoder = builder
        .into_inner()
        .map_err(|err| AppError::Internal(format!("failed finalizing tar archive: {err}")))?;
    let file = encoder
        .finish()
        .map_err(|err| AppError::Internal(format!("failed finalizing gzip stream: {err}")))?;
    file.sync_all()
        .map_err(|err| AppError::Internal(format!("failed fsyncing archive: {err}")))?;
    Ok(())
}

fn write_tar_zst(
    files: &[(String, PathBuf)],
    dst: &Path,
    zstd_bin: Option<&Path>,
) -> Result<(), AppError> {
    let zstd = resolve_zstd_bin(zstd_bin)?;
    let tmp_tar = dst.with_extension(format!("tar.{}", Uuid::new_v4().simple()));
    let tar_res = (|| -> Result<(), AppError> {
        let file = create_restricted_file(&tmp_tar)?;
        let mut builder = Builder::new(file);
        append_files_to_tar(&mut builder, files)?;
        let file = builder
            .into_inner()
            .map_err(|err| AppError::Internal(format!("failed finalizing tar file: {err}")))?;
        file.sync_all()
            .map_err(|err| AppError::Internal(format!("failed fsyncing tar file: {err}")))?;
        Ok(())
    })();
    if let Err(err) = tar_res {
        let _ = fs::remove_file(&tmp_tar);
        return Err(err);
    }

    let output = Command::new(&zstd)
        .arg("-q")
        .arg("-T0")
        .arg("-f")
        .arg(&tmp_tar)
        .arg("-o")
        .arg(dst)
        .output();
    let _ = fs::remove_file(&tmp_tar);

    let output = output.map_err(|err| {
        AppError::Config(format!(
            "failed executing zstd binary '{}': {err}",
            zstd.display()
        ))
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Internal(format!(
            "zstd compression failed (status {}): {}",
            output.status,
            stderr.trim()
        )));
    }
    Ok(())
}

fn append_files_to_tar<W: Write>(
    builder: &mut Builder<W>,
    files: &[(String, PathBuf)],
) -> Result<(), AppError> {
    for (rel, abs) in files {
        let mut f = File::open(abs).map_err(|err| {
            AppError::Internal(format!("failed opening '{}' for tar: {err}", abs.display()))
        })?;
        builder
            .append_file(rel, &mut f)
            .map_err(|err| AppError::Internal(format!("failed appending '{rel}' to tar: {err}")))?;
    }
    Ok(())
}

fn create_restricted_file(path: &Path) -> Result<File, AppError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
        .map_err(|err| AppError::Internal(format!("failed creating '{}': {err}", path.display())))
}

fn resolve_zstd_bin(zstd_bin: Option<&Path>) -> Result<PathBuf, AppError> {
    if let Some(bin) = zstd_bin {
        return Ok(bin.to_path_buf());
    }
    find_binary_on_path("zstd").ok_or_else(|| {
        AppError::Config(
            "zstd binary not found on PATH; install zstd or use .tar.gz archive format".into(),
        )
    })
}

/// Safely extracts a `.tar.gz` or `.tar.zst` archive into `dest_dir`, rejecting path traversal,
/// symlinks, hardlinks, special device entries, duplicate entries, and decompressed payloads
/// exceeding `max_archive_bytes`.
pub fn extract_archive_safely(
    input_path: &Path,
    dest_dir: &Path,
    zstd_bin: Option<&Path>,
    max_archive_bytes: u64,
) -> Result<(), AppError> {
    if !input_path.is_file() {
        return Err(AppError::Config(format!(
            "backup archive not found: '{}'",
            input_path.display()
        )));
    }
    let format = detect_format_by_magic_or_ext(input_path)?;
    match format {
        ArchiveFormat::TarGz | ArchiveFormat::Auto => {
            let file = File::open(input_path).map_err(|err| {
                AppError::Config(format!(
                    "failed opening archive '{}': {err}",
                    input_path.display()
                ))
            })?;
            let decoder = GzDecoder::new(file);
            extract_tar_stream_safely(decoder, dest_dir, max_archive_bytes)
        }
        ArchiveFormat::TarZst => {
            let zstd = resolve_zstd_bin(zstd_bin)?;
            let mut child = Command::new(&zstd)
                .args(["-q", "-d", "-c", "--"])
                .arg(input_path)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| {
                    AppError::Config(format!("failed spawning zstd '{}': {e}", zstd.display()))
                })?;
            let stdout = child.stdout.take().ok_or_else(|| {
                let _ = child.kill();
                let _ = child.wait();
                AppError::Internal("zstd missing stdout pipe".into())
            })?;
            let stderr = child.stderr.take();
            let err_thr = std::thread::spawn(move || {
                let mut b = Vec::new();
                if let Some(p) = stderr {
                    let _ = p.take(64 * 1024).read_to_end(&mut b);
                }
                String::from_utf8_lossy(&b).into_owned()
            });
            let res = extract_tar_stream_safely(stdout, dest_dir, max_archive_bytes);
            if res.is_err() {
                let _ = child.kill();
                let _ = child.wait();
                let _ = err_thr.join();
                return res;
            }
            let st = child
                .wait()
                .map_err(|e| AppError::Config(format!("zstd wait failed: {e}")))?;
            let err_txt = err_thr.join().unwrap_or_default();
            if !st.success() {
                return Err(AppError::Config(format!(
                    "zstd failed ({st}): {}",
                    err_txt.trim()
                )));
            }
            Ok(())
        }
    }
}

fn detect_format_by_magic_or_ext(path: &Path) -> Result<ArchiveFormat, AppError> {
    let mut file = File::open(path).map_err(|err| {
        AppError::Config(format!(
            "failed opening archive '{}': {err}",
            path.display()
        ))
    })?;
    let mut magic = [0u8; 4];
    let n = file.read(&mut magic).map_err(|err| {
        AppError::Config(format!(
            "failed reading archive header '{}': {err}",
            path.display()
        ))
    })?;
    if n >= 4 && magic == [0x28, 0xB5, 0x2F, 0xFD] {
        return Ok(ArchiveFormat::TarZst);
    }
    if n >= 2 && magic[0] == 0x1F && magic[1] == 0x8B {
        return Ok(ArchiveFormat::TarGz);
    }
    detect_format_from_path(path).ok_or_else(|| {
        AppError::Config(format!(
            "unrecognized backup archive format for '{}'",
            path.display()
        ))
    })
}

fn extract_tar_stream_safely<R: Read>(
    reader: R,
    dest_dir: &Path,
    max_archive_bytes: u64,
) -> Result<(), AppError> {
    let mut archive = Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|err| AppError::Config(format!("failed reading tar archive entries: {err}")))?;

    let mut seen_paths: BTreeSet<String> = BTreeSet::new();
    let mut total_bytes = 0u64;

    for entry_res in entries {
        let mut entry = entry_res
            .map_err(|err| AppError::Config(format!("corrupt tar archive entry: {err}")))?;
        let entry_type = entry.header().entry_type();
        let raw_path_bytes = entry.path_bytes();
        let raw_path = std::str::from_utf8(&raw_path_bytes)
            .map_err(|_| AppError::Config("non-UTF-8 path in backup archive".into()))?;

        match entry_type {
            EntryType::Regular | EntryType::Continuous => {
                let rel_path = validate_archive_rel_path(raw_path)?;
                if !seen_paths.insert(raw_path.to_string()) {
                    return Err(AppError::Config(format!(
                        "duplicate archive entry '{raw_path}'"
                    )));
                }
                let out_path = dest_dir.join(&rel_path);
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent).map_err(|err| {
                        AppError::Internal(format!(
                            "failed creating extract dir '{}': {err}",
                            parent.display()
                        ))
                    })?;
                }
                let mut out_file = File::create(&out_path).map_err(|err| {
                    AppError::Internal(format!(
                        "failed creating extracted file '{}': {err}",
                        out_path.display()
                    ))
                })?;
                let copied = copy_bounded(
                    &mut entry,
                    &mut out_file,
                    max_archive_bytes,
                    &mut total_bytes,
                )?;
                let _ = copied;
            }
            EntryType::Directory => {
                let trimmed = raw_path.trim_end_matches('/');
                if !trimmed.is_empty() {
                    let rel_path = validate_archive_rel_path(trimmed)?;
                    fs::create_dir_all(dest_dir.join(rel_path)).map_err(|err| {
                        AppError::Internal(format!("failed creating extracted dir: {err}"))
                    })?;
                }
            }
            other => {
                return Err(AppError::Config(format!(
                    "disallowed tar entry type '{other:?}' for '{raw_path}'"
                )));
            }
        }
    }

    Ok(())
}

fn copy_bounded<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    max_total_bytes: u64,
    total_bytes: &mut u64,
) -> Result<u64, AppError> {
    let mut buf = [0u8; 64 * 1024];
    let mut file_bytes = 0u64;
    loop {
        let n = reader.read(&mut buf).map_err(|err| {
            AppError::Config(format!("failed reading archive entry payload: {err}"))
        })?;
        if n == 0 {
            break;
        }
        *total_bytes = total_bytes.saturating_add(n as u64);
        if *total_bytes > max_total_bytes {
            return Err(AppError::Config(format!(
                "backup archive exceeds maximum allowed decompressed size ({max_archive_bytes} bytes)",
                max_archive_bytes = max_total_bytes
            )));
        }
        writer
            .write_all(&buf[..n])
            .map_err(|err| AppError::Internal(format!("failed writing extracted entry: {err}")))?;
        file_bytes = file_bytes.saturating_add(n as u64);
    }
    Ok(file_bytes)
}

/// Atomically replaces `<data_dir>/blobs` with the staged blobs directory, verifying every written
/// file's SHA-256 against the staged copy before swapping and rolling back on rename failure.
/// Returns `(blobs_restored, blob_bytes_restored)`.
pub fn restore_blobs_atomically(
    staged_blobs_dir: &Path,
    data_dir: &Path,
) -> Result<(usize, u64), AppError> {
    fs::create_dir_all(data_dir).map_err(|err| {
        AppError::Config(format!(
            "failed creating data_dir '{}': {err}",
            data_dir.display()
        ))
    })?;

    let token = Uuid::new_v4().simple().to_string();
    let restore_stage = data_dir.join(format!(".blobs.restore-{token}"));
    let prev_backup = data_dir.join(format!(".blobs.prev-{token}"));
    let live_blobs = data_dir.join("blobs");

    fs::create_dir_all(&restore_stage).map_err(|err| {
        AppError::Internal(format!(
            "failed creating blob restore staging dir '{}': {err}",
            restore_stage.display()
        ))
    })?;

    let mut count = 0usize;
    let mut bytes = 0u64;

    if staged_blobs_dir.exists() {
        let files = collect_regular_files(staged_blobs_dir)?;
        for (rel, src) in files {
            let rel_path = validate_archive_rel_path(&rel)?;
            let dst = restore_stage.join(&rel_path);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    let _ = fs::remove_dir_all(&restore_stage);
                    AppError::Internal(format!(
                        "failed creating blob subdir '{}': {err}",
                        parent.display()
                    ))
                })?;
            }
            let copied = fs::copy(&src, &dst).map_err(|err| {
                let _ = fs::remove_dir_all(&restore_stage);
                AppError::Internal(format!("failed copying blob '{rel}': {err}"))
            })?;
            let src_hash = sha256_file(&src).inspect_err(|_| {
                let _ = fs::remove_dir_all(&restore_stage);
            })?;
            let dst_hash = sha256_file(&dst).inspect_err(|_| {
                let _ = fs::remove_dir_all(&restore_stage);
            })?;
            if src_hash != dst_hash {
                let _ = fs::remove_dir_all(&restore_stage);
                return Err(AppError::Internal(format!(
                    "blob integrity check failed after write for '{rel}'"
                )));
            }
            count += 1;
            bytes = bytes.saturating_add(copied);
        }
    }

    let had_live = live_blobs.exists();
    if had_live && let Err(err) = fs::rename(&live_blobs, &prev_backup) {
        let _ = fs::remove_dir_all(&restore_stage);
        return Err(AppError::Internal(format!(
            "failed moving existing blobs dir aside: {err}"
        )));
    }

    swap_blobs_dir_with_rollback(&restore_stage, &prev_backup, &live_blobs, had_live)?;

    if had_live {
        let _ = fs::remove_dir_all(&prev_backup);
    }

    Ok((count, bytes))
}

fn swap_blobs_dir_with_rollback(
    restore_stage: &Path,
    prev_backup: &Path,
    live_blobs: &Path,
    had_live: bool,
) -> Result<(), AppError> {
    if let Err(err) = fs::rename(restore_stage, live_blobs) {
        let _ = fs::remove_dir_all(restore_stage);
        if had_live && let Err(rb_err) = fs::rename(prev_backup, live_blobs) {
            tracing::error!(
                live_blobs = %live_blobs.display(),
                prev_backup = %prev_backup.display(),
                swap_error = %err,
                rollback_error = %rb_err,
                "CRITICAL: blob swap and rollback both failed; recover from prev_backup"
            );
            return Err(AppError::Internal(format!(
                "blob swap failed ({err}); CRITICAL: rollback from '{}' to '{}' failed ({rb_err})",
                prev_backup.display(),
                live_blobs.display()
            )));
        }
        return Err(AppError::Internal(format!(
            "failed swapping restored blobs into place (rolled back): {err}"
        )));
    }
    Ok(())
}

/// RAII temporary directory removed on drop.
pub struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    pub fn new(prefix: &str) -> Result<Self, AppError> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&path).map_err(|err| {
            AppError::Internal(format!(
                "failed creating temp dir '{}': {err}",
                path.display()
            ))
        })?;
        Ok(Self { path })
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Helper to build a raw tar.gz archive with custom header entries (used by security tests).
#[cfg(test)]
pub(crate) fn write_raw_tar_gz_for_test<F>(dst: &Path, build: F) -> std::io::Result<()>
where
    F: FnOnce(&mut Builder<GzEncoder<File>>) -> std::io::Result<()>,
{
    let file = File::create(dst)?;
    let encoder = GzEncoder::new(file, Compression::fast());
    let mut builder = Builder::new(encoder);
    build(&mut builder)?;
    let encoder = builder.into_inner()?;
    let _ = encoder.finish()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use tar::Header;

    use super::*;

    #[test]
    fn sha256sums_catches_tamper_missing_and_extra_files() -> Result<(), Box<dyn std::error::Error>>
    {
        let stage = TempDirGuard::new("fdbase-sums-test")?;
        fs::write(
            stage.path().join("manifest.json"),
            b"{\"format_version\":1}",
        )?;
        fs::create_dir_all(stage.path().join("blobs"))?;
        fs::write(stage.path().join("blobs/a.txt"), b"hello world")?;
        write_sha256sums(stage.path())?;

        // Clean state passes.
        verify_sha256sums(stage.path())?;

        // 1-byte flip fails.
        fs::write(stage.path().join("blobs/a.txt"), b"hello worlD")?;
        assert!(verify_sha256sums(stage.path()).is_err());
        fs::write(stage.path().join("blobs/a.txt"), b"hello world")?;
        verify_sha256sums(stage.path())?;

        // Extra unverified file fails.
        fs::write(stage.path().join("blobs/extra.txt"), b"sneaky")?;
        assert!(verify_sha256sums(stage.path()).is_err());
        fs::remove_file(stage.path().join("blobs/extra.txt"))?;
        verify_sha256sums(stage.path())?;

        // Missing listed file fails.
        fs::remove_file(stage.path().join("blobs/a.txt"))?;
        assert!(verify_sha256sums(stage.path()).is_err());
        Ok(())
    }

    #[test]
    fn extract_rejects_tar_slip_and_symlinks() -> Result<(), Box<dyn std::error::Error>> {
        let dir = TempDirGuard::new("fdbase-tarslip-test")?;

        // 1. Tar-slip (`../escape.txt`)
        let slip_archive = dir.path().join("slip.tar.gz");
        write_raw_tar_gz_for_test(&slip_archive, |b| {
            let mut header = Header::new_gnu();
            header.set_size(4);
            header.set_cksum();
            let raw_name = b"../escape.txt";
            let h_bytes = header.as_mut_bytes();
            h_bytes[..raw_name.len()].copy_from_slice(raw_name);
            header.set_cksum();
            b.append(&header, &b"evil"[..])
        })?;
        let out1 = dir.path().join("out1");
        fs::create_dir_all(&out1)?;
        assert!(
            extract_archive_safely(&slip_archive, &out1, None, DEFAULT_MAX_ARCHIVE_BYTES).is_err()
        );

        // 2. Symlink entry
        let link_archive = dir.path().join("link.tar.gz");
        write_raw_tar_gz_for_test(&link_archive, |b| {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Symlink);
            header.set_size(0);
            b.append_link(&mut header, "blobs/evil", "/etc/passwd")
        })?;
        let out2 = dir.path().join("out2");
        fs::create_dir_all(&out2)?;
        assert!(
            extract_archive_safely(&link_archive, &out2, None, DEFAULT_MAX_ARCHIVE_BYTES).is_err()
        );

        Ok(())
    }

    #[test]
    fn stage_blobs_never_includes_master_key() -> Result<(), Box<dyn std::error::Error>> {
        let dir = TempDirGuard::new("fdbase-blobs-key-test")?;
        let data_dir = dir.path().join("data");
        fs::create_dir_all(data_dir.join("blobs/nested"))?;
        fs::write(data_dir.join(MASTER_KEY_FILENAME), [0x11u8; 32])?;
        fs::write(
            data_dir.join("blobs").join(MASTER_KEY_FILENAME),
            [0x22u8; 32],
        )?;
        fs::write(data_dir.join("blobs/nested/doc.bin"), b"payload")?;

        let stage_blobs_dir = dir.path().join("stage/blobs");
        let (count, bytes) = stage_blobs(&data_dir, &stage_blobs_dir)?;
        assert_eq!(count, 1);
        assert_eq!(bytes, 7);
        assert!(!stage_blobs_dir.join(MASTER_KEY_FILENAME).exists());
        assert!(stage_blobs_dir.join("nested/doc.bin").exists());
        Ok(())
    }
}

#[cfg(test)]
#[path = "archive_test.rs"]
mod security_tests;
