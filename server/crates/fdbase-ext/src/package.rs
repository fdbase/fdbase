//! Hardened `.fdbpkg` POSIX PAX archive validator and safe extractor.
//!
//! Defends against `tar-slip` path traversal, absolute/Windows paths, symlink/hardlink/device
//! escapes, duplicate archive entries, decompression bombs, and unverified/tampered packages.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};

use fdbase_proto::AppError;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::{Archive, Builder, EntryType, Header};

use crate::manifest::ManifestV2;
use crate::registry::{is_valid_sha256_hex, verify_ed25519_signature};

/// Required root manifest filename inside every `.fdbpkg` archive.
pub const FDBPKG_MANIFEST_FILENAME: &str = "fdbase-extension.json";

const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];
const READ_CHUNK_BYTES: usize = 8 * 1024;

/// Hard resource ceilings enforced during `.fdbpkg` validation and extraction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FdbpkgLimits {
    pub max_archive_bytes: u64,
    pub max_total_uncompressed_bytes: u64,
    pub max_single_file_bytes: u64,
    pub max_entries: usize,
    pub max_path_depth: usize,
}

impl Default for FdbpkgLimits {
    fn default() -> Self {
        Self {
            max_archive_bytes: 50 * 1024 * 1024,
            max_total_uncompressed_bytes: 128 * 1024 * 1024,
            max_single_file_bytes: 50 * 1024 * 1024,
            max_entries: 2048,
            max_path_depth: 16,
        }
    }
}

/// Validated metadata summary returned after inspecting or extracting a `.fdbpkg` archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedFdbpkg {
    pub manifest: ManifestV2,
    pub archive_sha256: String,
    pub entry_count: usize,
    pub total_uncompressed_bytes: u64,
    pub files: Vec<String>,
}

/// Performs pre-parse cryptographic verification (SHA-256 and optional detached Ed25519 signature)
/// BEFORE opening or decompressing the archive, then runs full structural & manifest validation.
pub fn verify_and_validate_fdbpkg(
    archive_bytes: &[u8],
    expected_sha256: Option<&str>,
    public_key_raw_or_pem: Option<&str>,
    detached_sig_b64: Option<&str>,
    limits: &FdbpkgLimits,
) -> Result<VerifiedFdbpkg, AppError> {
    if archive_bytes.len() as u64 > limits.max_archive_bytes {
        return Err(AppError::BadRequest(
            "fdbpkg exceeds size or entry ceiling".into(),
        ));
    }

    let archive_sha256 = sha256_hex(archive_bytes);

    if let Some(expected) = expected_sha256 {
        let normalized_expected = expected.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&normalized_expected) {
            return Err(AppError::BadRequest(
                "expected_sha256 must be a 64-character hex digest".into(),
            ));
        }
        if archive_sha256 != normalized_expected {
            return Err(AppError::Forbidden(
                "fdbpkg archive sha256 checksum mismatch".into(),
            ));
        }
    }

    match (public_key_raw_or_pem, detached_sig_b64) {
        (Some(pub_key), Some(sig_b64)) => {
            verify_ed25519_signature(archive_bytes, sig_b64, pub_key)?;
        }
        (Some(_), None) | (None, Some(_)) => {
            return Err(AppError::BadRequest(
                "both public key and detached signature are required for fdbpkg signature verification"
                    .into(),
            ));
        }
        (None, None) => {}
    }

    validate_fdbpkg_bytes(archive_bytes, limits)
}

/// Validates a `.fdbpkg` (`.tar` or `.tar.gz`, auto-detected via gzip magic `0x1f 0x8b`) in memory
/// without writing any files to disk.
pub fn validate_fdbpkg_bytes(
    archive_bytes: &[u8],
    limits: &FdbpkgLimits,
) -> Result<VerifiedFdbpkg, AppError> {
    if archive_bytes.len() as u64 > limits.max_archive_bytes {
        return Err(AppError::BadRequest(
            "fdbpkg exceeds size or entry ceiling".into(),
        ));
    }
    let archive_sha256 = sha256_hex(archive_bytes);
    process_archive(archive_bytes, limits, archive_sha256, None)
}

/// Validates a `.fdbpkg` archive completely in memory first, then safely extracts all regular
/// files and directories strictly inside `dest_dir`.
pub fn extract_fdbpkg_safely(
    archive_bytes: &[u8],
    dest_dir: &Path,
    limits: &FdbpkgLimits,
) -> Result<VerifiedFdbpkg, AppError> {
    // Pass 1: fail-closed full validation before creating or modifying anything on disk.
    let validated = validate_fdbpkg_bytes(archive_bytes, limits)?;

    // Pass 2: create destination root, canonicalize it, and extract with strict confinement.
    fs::create_dir_all(dest_dir).map_err(|err| {
        AppError::Internal(format!("failed to create fdbpkg destination dir: {err}"))
    })?;
    let canonical_dest = fs::canonicalize(dest_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to canonicalize fdbpkg destination dir: {err}"
        ))
    })?;

    process_archive(
        archive_bytes,
        limits,
        validated.archive_sha256,
        Some(&canonical_dest),
    )
}

/// Builds a valid `.fdbpkg` gzipped tar archive from `(relative_path, content)` pairs.
/// Intended for deterministic unit tests and supply-chain verification suites.
pub fn build_test_fdbpkg_tar_gz(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, AppError> {
    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut builder = Builder::new(encoder);

    for (path, data) in entries {
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();

        builder
            .append_data(&mut header, path, *data)
            .map_err(|err| {
                AppError::BadRequest(format!(
                    "failed to append test fdbpkg entry '{path}': {err}"
                ))
            })?;
    }

    let encoder = builder.into_inner().map_err(|err| {
        AppError::Internal(format!("failed to finalize test fdbpkg tar builder: {err}"))
    })?;
    encoder.finish().map_err(|err| {
        AppError::Internal(format!("failed to finalize test fdbpkg gzip stream: {err}"))
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_gzip(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == GZIP_MAGIC[0] && bytes[1] == GZIP_MAGIC[1]
}

/// Reader wrapper that enforces a hard ceiling on decompressed stream bytes and flags when the
/// ceiling is breached so callers return an explicit size-ceiling error rather than a generic EOF.
struct BoundedStreamReader<R> {
    inner: io::Take<R>,
    breached: bool,
}

impl<R: Read> BoundedStreamReader<R> {
    fn new(reader: R, max_bytes: u64) -> Self {
        Self {
            inner: reader.take(max_bytes.saturating_add(1)),
            breached: false,
        }
    }
}

impl<R: Read> Read for BoundedStreamReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if self.inner.limit() == 0 {
            self.breached = true;
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "decompressed stream exceeded size ceiling",
            ));
        }
        Ok(n)
    }
}

fn process_archive(
    archive_bytes: &[u8],
    limits: &FdbpkgLimits,
    archive_sha256: String,
    extract_root: Option<&Path>,
) -> Result<VerifiedFdbpkg, AppError> {
    if is_gzip(archive_bytes) {
        let decoder = GzDecoder::new(Cursor::new(archive_bytes));
        // Wrap GzDecoder with Read::take(max_total_uncompressed_bytes + 1) to stop gzip bombs
        // before excessive decompression can occur.
        let bounded = BoundedStreamReader::new(decoder, limits.max_total_uncompressed_bytes);
        process_tar_stream(bounded, limits, archive_sha256, extract_root)
    } else {
        let bounded = BoundedStreamReader::new(
            Cursor::new(archive_bytes),
            limits.max_total_uncompressed_bytes,
        );
        process_tar_stream(bounded, limits, archive_sha256, extract_root)
    }
}

fn process_tar_stream<R: Read>(
    reader: BoundedStreamReader<R>,
    limits: &FdbpkgLimits,
    archive_sha256: String,
    extract_root: Option<&Path>,
) -> Result<VerifiedFdbpkg, AppError> {
    let mut archive = Archive::new(reader);
    let mut entry_count: usize = 0;
    let mut total_uncompressed_bytes: u64 = 0;
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut files: Vec<String> = Vec::new();
    let mut manifest_bytes: Option<Vec<u8>> = None;

    let entries = archive.entries().map_err(map_tar_io_err)?;

    for entry_result in entries {
        let mut entry = entry_result.map_err(map_tar_io_err)?;
        entry_count = entry_count.saturating_add(1);
        if entry_count > limits.max_entries {
            return Err(AppError::BadRequest(
                "fdbpkg exceeds size or entry ceiling".into(),
            ));
        }

        let entry_type = entry.header().entry_type();
        match entry_type {
            EntryType::Regular | EntryType::Directory => {}
            forbidden => {
                return Err(AppError::Forbidden(format!(
                    "fdbpkg archive contains forbidden entry type {forbidden:?}"
                )));
            }
        }

        let raw_path_bytes = entry.path_bytes();
        let raw_path_str = std::str::from_utf8(&raw_path_bytes)
            .map_err(|_| AppError::BadRequest("fdbpkg entry path is not valid UTF-8".into()))?;

        let Some(normalized_path) =
            normalize_and_validate_entry_path(raw_path_str, entry_type, limits.max_path_depth)?
        else {
            // Bare root directory entry `.` or `./` is benign and skipped.
            continue;
        };

        if !seen_paths.insert(normalized_path.clone()) {
            return Err(AppError::BadRequest(format!(
                "fdbpkg archive contains duplicate path '{normalized_path}'"
            )));
        }

        if entry_type == EntryType::Directory {
            if let Some(root) = extract_root {
                ensure_safe_dir_inside_root(root, &normalized_path)?;
            }
            continue;
        }

        // Regular file: enforce declared header size + streaming byte count ceilings.
        let declared_size = entry.header().size().map_err(map_tar_io_err)?;
        if declared_size > limits.max_single_file_bytes
            || total_uncompressed_bytes.saturating_add(declared_size)
                > limits.max_total_uncompressed_bytes
        {
            return Err(AppError::BadRequest(
                "fdbpkg exceeds size or entry ceiling".into(),
            ));
        }

        let is_manifest = normalized_path == FDBPKG_MANIFEST_FILENAME;
        let mut manifest_buf = if is_manifest {
            Some(Vec::with_capacity(
                usize::try_from(declared_size).unwrap_or(0).min(64 * 1024),
            ))
        } else {
            None
        };

        let mut out_file = if let Some(root) = extract_root {
            Some(create_safe_file_inside_root(root, &normalized_path)?)
        } else {
            None
        };

        let mut file_bytes: u64 = 0;
        let mut chunk = [0u8; READ_CHUNK_BYTES];
        loop {
            let n = entry.read(&mut chunk).map_err(map_tar_io_err)?;
            if n == 0 {
                break;
            }
            file_bytes = file_bytes.saturating_add(n as u64);
            total_uncompressed_bytes = total_uncompressed_bytes.saturating_add(n as u64);
            if file_bytes > limits.max_single_file_bytes
                || total_uncompressed_bytes > limits.max_total_uncompressed_bytes
            {
                return Err(AppError::BadRequest(
                    "fdbpkg exceeds size or entry ceiling".into(),
                ));
            }
            if let Some(buf) = manifest_buf.as_mut() {
                buf.extend_from_slice(&chunk[..n]);
            }
            if let Some(file) = out_file.as_mut() {
                file.write_all(&chunk[..n]).map_err(|err| {
                    AppError::Internal(format!(
                        "failed to write extracted fdbpkg file '{normalized_path}': {err}"
                    ))
                })?;
            }
        }

        if let Some(buf) = manifest_buf {
            manifest_bytes = Some(buf);
        }
        files.push(normalized_path);
    }

    if archive.into_inner().breached {
        return Err(AppError::BadRequest(
            "fdbpkg exceeds size or entry ceiling".into(),
        ));
    }

    let raw_manifest = manifest_bytes.ok_or_else(|| {
        AppError::BadRequest(format!(
            "fdbpkg archive missing required root '{FDBPKG_MANIFEST_FILENAME}'"
        ))
    })?;

    let manifest: ManifestV2 = serde_json::from_slice(&raw_manifest).map_err(|err| {
        AppError::BadRequest(format!(
            "invalid '{FDBPKG_MANIFEST_FILENAME}' JSON in fdbpkg: {err}"
        ))
    })?;
    manifest.validate()?;

    Ok(VerifiedFdbpkg {
        manifest,
        archive_sha256,
        entry_count,
        total_uncompressed_bytes,
        files,
    })
}

fn map_tar_io_err(err: io::Error) -> AppError {
    if err.kind() == io::ErrorKind::FileTooLarge
        || err
            .to_string()
            .contains("decompressed stream exceeded size ceiling")
    {
        AppError::BadRequest("fdbpkg exceeds size or entry ceiling".into())
    } else {
        AppError::BadRequest(format!("invalid fdbpkg tar archive: {err}"))
    }
}

fn normalize_and_validate_entry_path(
    raw_path: &str,
    entry_type: EntryType,
    max_path_depth: usize,
) -> Result<Option<String>, AppError> {
    if raw_path.is_empty() {
        return Err(AppError::Forbidden(
            "fdbpkg archive contains empty entry path".into(),
        ));
    }

    // Reject NUL bytes, ASCII control chars, and backslashes (Windows path separators).
    if raw_path
        .bytes()
        .any(|b| b == 0 || b < 0x20 || b == 0x7f || b == b'\\')
    {
        return Err(AppError::Forbidden(format!(
            "fdbpkg archive path '{raw_path}' contains forbidden control or backslash characters"
        )));
    }

    // Reject absolute POSIX paths and Windows drive prefixes (e.g. `C:/...` or `C:...`).
    let raw_bytes = raw_path.as_bytes();
    if raw_path.starts_with('/')
        || (raw_bytes.len() >= 2 && raw_bytes[0].is_ascii_alphabetic() && raw_bytes[1] == b':')
    {
        return Err(AppError::Forbidden(format!(
            "fdbpkg archive path '{raw_path}' must be relative"
        )));
    }

    // Strip a single trailing slash on directory entries.
    let trimmed = if entry_type == EntryType::Directory {
        raw_path.strip_suffix('/').unwrap_or(raw_path)
    } else {
        raw_path
    };

    if trimmed == "." && entry_type == EntryType::Directory {
        return Ok(None);
    }

    // Strip optional leading `./` prefix once.
    let without_dot_prefix = trimmed.strip_prefix("./").unwrap_or(trimmed);
    if without_dot_prefix.is_empty() {
        if entry_type == EntryType::Directory {
            return Ok(None);
        }
        return Err(AppError::Forbidden(
            "fdbpkg archive contains empty file path".into(),
        ));
    }

    let mut segments = Vec::new();
    for segment in without_dot_prefix.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(AppError::Forbidden(format!(
                "fdbpkg archive path '{raw_path}' contains forbidden traversal or empty segment"
            )));
        }
        if segment.contains(':') {
            return Err(AppError::Forbidden(format!(
                "fdbpkg archive path '{raw_path}' contains forbidden ':' character"
            )));
        }
        segments.push(segment);
    }

    if segments.len() > max_path_depth {
        return Err(AppError::BadRequest(format!(
            "fdbpkg archive path '{raw_path}' exceeds max_path_depth ({max_path_depth})"
        )));
    }

    // Double-check with std::path::Path components.
    let normalized = segments.join("/");
    for comp in Path::new(&normalized).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(AppError::Forbidden(format!(
                "fdbpkg archive path '{raw_path}' contains non-normal path component"
            )));
        }
    }

    Ok(Some(normalized))
}

fn ensure_safe_dir_inside_root(canonical_root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let mut current = canonical_root.to_path_buf();
    for segment in rel_path.split('/') {
        current.push(segment);
        if let Ok(meta) = fs::symlink_metadata(&current) {
            if meta.file_type().is_symlink() {
                return Err(AppError::Forbidden(format!(
                    "destination path '{rel_path}' traverses a symlink"
                )));
            }
            if !meta.is_dir() {
                return Err(AppError::BadRequest(format!(
                    "destination directory '{rel_path}' conflicts with an existing file"
                )));
            }
        } else {
            fs::create_dir(&current).map_err(|err| {
                AppError::Internal(format!(
                    "failed to create directory '{rel_path}' inside destination: {err}"
                ))
            })?;
        }

        let canonical_current = fs::canonicalize(&current).map_err(|err| {
            AppError::Internal(format!(
                "failed to canonicalize extracted directory '{rel_path}': {err}"
            ))
        })?;
        if !canonical_current.starts_with(canonical_root) {
            return Err(AppError::Forbidden(format!(
                "extracted directory '{rel_path}' escapes destination root"
            )));
        }
    }
    Ok(current)
}

fn create_safe_file_inside_root(canonical_root: &Path, rel_path: &str) -> Result<File, AppError> {
    let rel = Path::new(rel_path);
    let parent_dir = match rel.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            let parent_str = parent.to_str().ok_or_else(|| {
                AppError::BadRequest("non-UTF-8 parent path during extraction".into())
            })?;
            ensure_safe_dir_inside_root(canonical_root, parent_str)?
        }
        _ => canonical_root.to_path_buf(),
    };

    let file_name = rel
        .file_name()
        .ok_or_else(|| AppError::BadRequest(format!("invalid file path '{rel_path}'")))?;
    let target_path = parent_dir.join(file_name);

    if let Ok(meta) = fs::symlink_metadata(&target_path)
        && meta.file_type().is_symlink()
    {
        return Err(AppError::Forbidden(format!(
            "destination file '{rel_path}' is a symlink"
        )));
    }

    let canonical_parent = fs::canonicalize(&parent_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to canonicalize parent directory for '{rel_path}': {err}"
        ))
    })?;
    if !canonical_parent.starts_with(canonical_root) {
        return Err(AppError::Forbidden(format!(
            "destination file '{rel_path}' escapes destination root"
        )));
    }

    File::create(&target_path).map_err(|err| {
        AppError::Internal(format!(
            "failed to create extracted file '{rel_path}': {err}"
        ))
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use ed25519_dalek::{Signer, SigningKey};
    use uuid::Uuid;

    use crate::manifest::{MANIFEST_SCHEMA_VERSION_V2, RuntimeSpec, RuntimeTier, TransportType};
    use crate::registry::encode_ed25519_spki_pem;

    use super::*;

    fn valid_manifest_json() -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let mut name = HashMap::new();
        name.insert("en".to_string(), "Sample Ext".to_string());
        let manifest = ManifestV2 {
            schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
            id: "com.fdbase.sample-ext".to_string(),
            slug: "sample-ext".to_string(),
            version: "1.0.0".to_string(),
            name,
            description: None,
            license: "Apache-2.0".to_string(),
            runtime: RuntimeSpec {
                tier: RuntimeTier::Declarative,
                transport: TransportType::None,
                endpoint: None,
                healthcheck: None,
                rpc_timeout_sec: None,
            },
            permissions: Default::default(),
            vault_secrets: Vec::new(),
            events: None,
            public_routes: Vec::new(),
            resources: None,
            capabilities: vec!["skills".to_string()],
            tools: Vec::new(),
            grade: None,
            driver: None,
            capability_slots: Vec::new(),
            ui_slots: Vec::new(),
            widgets: Vec::new(),
            depends_on: Vec::new(),
            parent_plugin: None,
        };
        Ok(serde_json::to_vec_pretty(&manifest)?)
    }

    /// Builds a raw ustar tar.gz with arbitrary unvalidated paths/entry types so tests can craft
    /// real malicious `tar-slip`, absolute-path, symlink, and hardlink archives.
    fn build_raw_tar_gz(
        entries: &[(&str, u8, &[u8], Option<&str>)],
    ) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let mut tar_bytes = Vec::new();
        for &(name, typeflag, data, linkname) in entries {
            let mut header = [0u8; 512];
            let name_bytes = name.as_bytes();
            header[..name_bytes.len()].copy_from_slice(name_bytes);
            header[100..108].copy_from_slice(b"0000644\0");
            header[108..116].copy_from_slice(b"0000000\0");
            header[116..124].copy_from_slice(b"0000000\0");
            let size_oct = format!("{:011o}\0", data.len());
            header[124..136].copy_from_slice(size_oct.as_bytes());
            header[136..148].copy_from_slice(b"00000000000\0");
            header[148..156].copy_from_slice(b"        ");
            header[156] = typeflag;
            if let Some(target) = linkname {
                let target_bytes = target.as_bytes();
                header[157..157 + target_bytes.len()].copy_from_slice(target_bytes);
            }
            header[257..263].copy_from_slice(b"ustar\0");
            header[263..265].copy_from_slice(b"00");

            let cksum: u32 = header.iter().map(|&b| u32::from(b)).sum();
            let cksum_oct = format!("{cksum:06o}\0 ");
            header[148..156].copy_from_slice(cksum_oct.as_bytes());

            tar_bytes.extend_from_slice(&header);
            tar_bytes.extend_from_slice(data);
            let rem = data.len() % 512;
            if rem != 0 {
                tar_bytes.resize(tar_bytes.len() + (512 - rem), 0);
            }
        }
        // Two 512-byte zero blocks terminate a tar archive.
        tar_bytes.resize(tar_bytes.len() + 1024, 0);

        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&tar_bytes)?;
        Ok(encoder.finish()?)
    }

    #[test]
    fn valid_fdbpkg_passes_crypto_validation_and_extracts_cleanly()
    -> Result<(), Box<dyn std::error::Error>> {
        let manifest_bytes = valid_manifest_json()?;
        let pkg = build_test_fdbpkg_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, &manifest_bytes),
            ("skills/hello.md", b"# Hello Skill\n"),
        ])?;

        let signing = SigningKey::from_bytes(&[0x11; 32]);
        let pub_pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
        let sig_b64 = BASE64_STANDARD.encode(signing.sign(&pkg).to_bytes());
        let expected_sha = sha256_hex(&pkg);

        let verified = verify_and_validate_fdbpkg(
            &pkg,
            Some(&expected_sha),
            Some(&pub_pem),
            Some(&sig_b64),
            &FdbpkgLimits::default(),
        )?;
        assert_eq!(verified.manifest.id, "com.fdbase.sample-ext");
        assert_eq!(verified.archive_sha256, expected_sha);
        assert_eq!(verified.entry_count, 2);
        assert_eq!(
            verified.files,
            vec![
                FDBPKG_MANIFEST_FILENAME.to_string(),
                "skills/hello.md".to_string()
            ]
        );

        // Extract safely to a unique temp directory and verify contents.
        let dest = std::env::temp_dir().join(format!("fdbpkg-test-{}", Uuid::new_v4()));
        let extracted = extract_fdbpkg_safely(&pkg, &dest, &FdbpkgLimits::default())?;
        assert_eq!(extracted.manifest.slug, "sample-ext");
        assert_eq!(
            fs::read_to_string(dest.join("skills/hello.md"))?,
            "# Hello Skill\n"
        );
        let _ = fs::remove_dir_all(&dest);
        Ok(())
    }

    #[test]
    fn rejects_tar_slip_absolute_path_symlinks_and_hardlinks()
    -> Result<(), Box<dyn std::error::Error>> {
        let manifest_bytes = valid_manifest_json()?;

        // 1. ../escape.txt (tar-slip)
        let slip_pkg = build_raw_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, b'0', &manifest_bytes, None),
            ("../escape.txt", b'0', b"pwned", None),
        ])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&slip_pkg, &FdbpkgLimits::default()),
            Err(AppError::Forbidden(_))
        ));

        // 2. /etc/passwd (absolute path)
        let abs_pkg = build_raw_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, b'0', &manifest_bytes, None),
            ("/etc/passwd", b'0', b"root:x:0:0", None),
        ])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&abs_pkg, &FdbpkgLimits::default()),
            Err(AppError::Forbidden(_))
        ));

        // 3. Symlink entry (typeflag '2')
        let symlink_pkg = build_raw_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, b'0', &manifest_bytes, None),
            ("evil_link", b'2', b"", Some("/etc/passwd")),
        ])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&symlink_pkg, &FdbpkgLimits::default()),
            Err(AppError::Forbidden(msg)) if msg.contains("forbidden entry type")
        ));

        // 4. Hardlink entry (typeflag '1')
        let hardlink_pkg = build_raw_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, b'0', &manifest_bytes, None),
            ("evil_hardlink", b'1', b"", Some(FDBPKG_MANIFEST_FILENAME)),
        ])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&hardlink_pkg, &FdbpkgLimits::default()),
            Err(AppError::Forbidden(msg)) if msg.contains("forbidden entry type")
        ));

        Ok(())
    }

    #[test]
    fn rejects_decompression_bomb_missing_manifest_invalid_manifest_and_tampered_archive()
    -> Result<(), Box<dyn std::error::Error>> {
        let manifest_bytes = valid_manifest_json()?;

        // 1. Decompression bomb exceeding max_total_uncompressed_bytes.
        let zero_blob = vec![0u8; 256 * 1024];
        let bomb_pkg = build_test_fdbpkg_tar_gz(&[
            (FDBPKG_MANIFEST_FILENAME, &manifest_bytes),
            ("bomb.bin", &zero_blob),
        ])?;
        let tight_limits = FdbpkgLimits {
            max_total_uncompressed_bytes: 16 * 1024,
            ..FdbpkgLimits::default()
        };
        assert!(matches!(
            validate_fdbpkg_bytes(&bomb_pkg, &tight_limits),
            Err(AppError::BadRequest(msg)) if msg.contains("ceiling")
        ));

        // 2. Missing fdbase-extension.json.
        let no_manifest_pkg = build_test_fdbpkg_tar_gz(&[("README.md", b"hello")])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&no_manifest_pkg, &FdbpkgLimits::default()),
            Err(AppError::BadRequest(msg)) if msg.contains(FDBPKG_MANIFEST_FILENAME)
        ));

        // 3. Invalid ManifestV2 (bad schema_version).
        let bad_manifest_pkg =
            build_test_fdbpkg_tar_gz(&[(FDBPKG_MANIFEST_FILENAME, br#"{"schema_version":"v0"}"#)])?;
        assert!(matches!(
            validate_fdbpkg_bytes(&bad_manifest_pkg, &FdbpkgLimits::default()),
            Err(AppError::BadRequest(_))
        ));

        // 4. 1-byte tampered archive rejected BEFORE parsing.
        let valid_pkg = build_test_fdbpkg_tar_gz(&[(FDBPKG_MANIFEST_FILENAME, &manifest_bytes)])?;
        let signing = SigningKey::from_bytes(&[0x22; 32]);
        let pub_pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
        let sig_b64 = BASE64_STANDARD.encode(signing.sign(&valid_pkg).to_bytes());
        let expected_sha = sha256_hex(&valid_pkg);

        let mut tampered = valid_pkg.clone();
        if let Some(last) = tampered.last_mut() {
            *last ^= 0x01;
        }
        assert!(matches!(
            verify_and_validate_fdbpkg(
                &tampered,
                Some(&expected_sha),
                Some(&pub_pem),
                Some(&sig_b64),
                &FdbpkgLimits::default(),
            ),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            verify_and_validate_fdbpkg(
                &tampered,
                None,
                Some(&pub_pem),
                Some(&sig_b64),
                &FdbpkgLimits::default(),
            ),
            Err(AppError::Forbidden(_))
        ));

        Ok(())
    }
}
