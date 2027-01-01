//! Portable encrypted backup & cross-machine restore engine for FDBase (PG17 dump + blobs).
//!
//! Archive envelope binary format (v1):
//! - `magic`: 8 bytes (`b"FDBKENC\0"`)
//! - `version`: 1 byte (`1u8`)
//! - `kdf_alg`: 1 byte (`1u8` = Argon2id)
//! - `cipher_alg`: 1 byte (`1u8` = AES-256-GCM)
//! - `reserved`: 1 byte (`0u8`)
//! - `argon2_m_cost_kib`: 4 bytes big-endian `u32`
//! - `argon2_t_cost`: 4 bytes big-endian `u32`
//! - `argon2_p_cost`: 4 bytes big-endian `u32`
//! - `salt`: 16 bytes CSPRNG salt
//! - `nonce`: 12 bytes CSPRNG AES-GCM nonce
//! - `ciphertext_and_tag`: AES-256-GCM ciphertext + 16-byte authentication tag
//!
//! The fixed 52-byte header is bound as AES-GCM Additional Authenticated Data (AAD), so any
//! tampering with magic, version, KDF parameters, salt, or nonce fails authentication immediately.
//!
//! The decrypted payload is a `.tar.gz` stream containing:
//! - `manifest.json`: [`EncryptedBackupManifest`] with SHA-256 digests of `pg_dump.sql` and blobs
//! - `pg_dump.sql` (optional, when PG dump bytes are included)
//! - `blobs/<relative-key>` (zero or more portable blob files)

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use chrono::{DateTime, Utc};
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_proto::AppError;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use rand::RngCore;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::crypto::sha256_hex;

/// 8-byte file magic identifying an FDBase encrypted portable backup archive.
pub const BACKUP_MAGIC: &[u8; 8] = b"FDBKENC\0";
/// Current envelope format version.
pub const BACKUP_FORMAT_VERSION: u8 = 1;
const KDF_ALG_ARGON2ID: u8 = 1;
const CIPHER_ALG_AES_256_GCM: u8 = 1;
/// Fixed header size in bytes: 8 + 1 + 1 + 1 + 1 + 4 + 4 + 4 + 16 + 12 = 52.
pub const BACKUP_HEADER_LEN: usize = 52;
/// Minimum user passphrase length enforced for encrypted backups.
pub const MIN_PASSPHRASE_LEN: usize = 12;

/// Production Argon2id KDF defaults (64 MiB memory, 3 iterations, 1 lane).
pub const DEFAULT_ARGON2_M_COST_KIB: u32 = 65_536;
pub const DEFAULT_ARGON2_T_COST: u32 = 3;
pub const DEFAULT_ARGON2_P_COST: u32 = 1;

const MAX_ARCHIVE_UNPACK_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 50_000;

/// Tunable Argon2id parameters stored in the authenticated archive header.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupKdfParams {
    pub m_cost_kib: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

impl Default for BackupKdfParams {
    fn default() -> Self {
        Self {
            m_cost_kib: DEFAULT_ARGON2_M_COST_KIB,
            t_cost: DEFAULT_ARGON2_T_COST,
            p_cost: DEFAULT_ARGON2_P_COST,
        }
    }
}

impl BackupKdfParams {
    fn validate(self) -> Result<(), AppError> {
        if self.m_cost_kib < 1024 || self.m_cost_kib > 512 * 1024 {
            return Err(AppError::BadRequest(format!(
                "invalid Argon2id m_cost_kib {}: must be within 1024..=524288",
                self.m_cost_kib
            )));
        }
        if self.t_cost == 0 || self.t_cost > 32 {
            return Err(AppError::BadRequest(format!(
                "invalid Argon2id t_cost {}: must be within 1..=32",
                self.t_cost
            )));
        }
        if self.p_cost == 0 || self.p_cost > 16 {
            return Err(AppError::BadRequest(format!(
                "invalid Argon2id p_cost {}: must be within 1..=16",
                self.p_cost
            )));
        }
        Ok(())
    }
}

/// Metadata entry for a single portable blob stored inside an encrypted backup archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BackupBlobEntry {
    pub key: String,
    pub size_bytes: u64,
    pub sha256: String,
}

/// Integrity manifest embedded inside the encrypted tar.gz payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EncryptedBackupManifest {
    pub format_version: u8,
    pub created_at: DateTime<Utc>,
    pub source_instance: String,
    pub fdbase_version: String,
    pub pg_dump_included: bool,
    pub pg_dump_size_bytes: u64,
    pub pg_dump_sha256: Option<String>,
    pub blob_count: usize,
    pub total_blob_bytes: u64,
    pub blobs: Vec<BackupBlobEntry>,
    pub manifest_digest_sha256: String,
}

/// Output produced when encrypting a backup archive.
#[derive(Debug, Clone)]
pub struct EncryptedBackupBundle {
    pub archive_bytes: Vec<u8>,
    pub archive_sha256: String,
    pub manifest: EncryptedBackupManifest,
}

/// Verified & decrypted contents of an encrypted backup archive.
#[derive(Debug, Clone)]
pub struct DecryptedBackupBundle {
    pub manifest: EncryptedBackupManifest,
    pub pg_dump_bytes: Option<Vec<u8>>,
    pub blobs: BTreeMap<String, Vec<u8>>,
}

/// Receipt returned after writing restored blobs and/or PG dump to a target directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RestoreBackupReceipt {
    pub manifest: EncryptedBackupManifest,
    pub restored_blobs: usize,
    pub pg_dump_restored_path: Option<String>,
}

/// Receipt returned after pushing an encrypted backup to a remote self-hosted `fdbased` instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RemoteSyncReceipt {
    pub remote_url: String,
    pub status_code: u16,
    pub archive_size_bytes: u64,
    pub archive_sha256: String,
    pub synced_at: DateTime<Utc>,
}

/// Validates passphrase strength without ever logging or echoing the passphrase.
pub fn validate_backup_passphrase(passphrase: &str) -> Result<(), AppError> {
    if passphrase.chars().count() < MIN_PASSPHRASE_LEN {
        return Err(AppError::BadRequest(format!(
            "backup passphrase must be at least {MIN_PASSPHRASE_LEN} characters"
        )));
    }
    Ok(())
}

/// Derives a 256-bit AES key from `passphrase` and `salt` via Argon2id.
fn derive_key_argon2id(
    passphrase: &str,
    salt: &[u8; 16],
    kdf: BackupKdfParams,
) -> Result<[u8; 32], AppError> {
    kdf.validate()?;
    let params = Params::new(kdf.m_cost_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|err| AppError::Internal(format!("invalid Argon2id parameters: {err}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|err| AppError::Internal(format!("Argon2id key derivation failed: {err}")))?;
    Ok(key)
}

/// Computes a deterministic canonical SHA-256 digest over the manifest fields.
fn compute_manifest_digest(
    source_instance: &str,
    fdbase_version: &str,
    pg_dump_sha256: Option<&str>,
    blobs: &[BackupBlobEntry],
) -> String {
    let mut canonical = format!(
        "v{BACKUP_FORMAT_VERSION}\ninstance={source_instance}\nversion={fdbase_version}\npg={}\n",
        pg_dump_sha256.unwrap_or("none")
    );
    for blob in blobs {
        canonical.push_str(&format!(
            "blob={} size={} sha256={}\n",
            blob.key, blob.size_bytes, blob.sha256
        ));
    }
    sha256_hex(canonical.as_bytes())
}

/// Validates a relative backup blob key against traversal, absolute paths, and NUL bytes.
pub fn validate_relative_blob_key(key: &str) -> Result<PathBuf, AppError> {
    if key.is_empty() || key.starts_with('/') || key.contains('\\') || key.contains('\0') {
        return Err(AppError::BadRequest(format!(
            "invalid backup blob key '{key}'"
        )));
    }
    let rel = Path::new(key);
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(AppError::BadRequest(format!(
                    "unsafe path component in backup blob key '{key}'"
                )));
            }
        }
    }
    Ok(rel.to_path_buf())
}

/// Recursively collects portable blobs under `blobs_dir` into a deterministic `BTreeMap`.
pub fn collect_local_blobs(blobs_dir: &Path) -> Result<BTreeMap<String, Vec<u8>>, AppError> {
    let mut out = BTreeMap::new();
    if !blobs_dir.exists() {
        return Ok(out);
    }
    collect_blobs_recursive(blobs_dir, blobs_dir, &mut out)?;
    Ok(out)
}

fn collect_blobs_recursive(
    root: &Path,
    current: &Path,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), AppError> {
    let entries = fs::read_dir(current).map_err(|err| {
        AppError::Internal(format!(
            "failed to read blobs directory '{}': {err}",
            current.display()
        ))
    })?;
    for entry_res in entries {
        let entry = entry_res
            .map_err(|err| AppError::Internal(format!("failed to read directory entry: {err}")))?;
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|err| AppError::Internal(format!("failed to inspect file type: {err}")))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            collect_blobs_recursive(root, &path, out)?;
        } else if file_type.is_file() {
            let rel = path.strip_prefix(root).map_err(|err| {
                AppError::Internal(format!("failed to relativize blob path: {err}"))
            })?;
            let key = rel
                .to_str()
                .ok_or_else(|| {
                    AppError::BadRequest("non-UTF8 blob path in blobs directory".into())
                })?
                .replace('\\', "/");
            let _ = validate_relative_blob_key(&key)?;
            let bytes = fs::read(&path).map_err(|err| {
                AppError::Internal(format!("failed to read blob '{}': {err}", path.display()))
            })?;
            out.insert(key, bytes);
        }
    }
    Ok(())
}

/// Packs optional PG17 dump bytes + portable blobs into a gzipped tar stream and encrypts it
/// with AES-256-GCM using a key derived from `passphrase` via Argon2id.
pub fn create_encrypted_backup_bundle(
    source_instance: &str,
    fdbase_version: &str,
    pg_dump_bytes: Option<&[u8]>,
    blobs: &BTreeMap<String, Vec<u8>>,
    passphrase: &str,
    kdf: BackupKdfParams,
) -> Result<EncryptedBackupBundle, AppError> {
    validate_backup_passphrase(passphrase)?;
    kdf.validate()?;

    let mut blob_entries = Vec::with_capacity(blobs.len());
    let mut total_blob_bytes: u64 = 0;
    for (key, data) in blobs {
        let _ = validate_relative_blob_key(key)?;
        let size = data.len() as u64;
        total_blob_bytes = total_blob_bytes.saturating_add(size);
        blob_entries.push(BackupBlobEntry {
            key: key.clone(),
            size_bytes: size,
            sha256: sha256_hex(data),
        });
    }

    let pg_dump_sha256 = pg_dump_bytes.map(sha256_hex);
    let pg_dump_size_bytes = pg_dump_bytes.map_or(0, |b| b.len() as u64);
    let manifest_digest_sha256 = compute_manifest_digest(
        source_instance,
        fdbase_version,
        pg_dump_sha256.as_deref(),
        &blob_entries,
    );

    let manifest = EncryptedBackupManifest {
        format_version: BACKUP_FORMAT_VERSION,
        created_at: Utc::now(),
        source_instance: source_instance.to_string(),
        fdbase_version: fdbase_version.to_string(),
        pg_dump_included: pg_dump_bytes.is_some(),
        pg_dump_size_bytes,
        pg_dump_sha256,
        blob_count: blob_entries.len(),
        total_blob_bytes,
        blobs: blob_entries,
        manifest_digest_sha256,
    };

    let manifest_json = serde_json::to_vec_pretty(&manifest)
        .map_err(|err| AppError::Internal(format!("failed serializing backup manifest: {err}")))?;

    // Stream-pack manifest.json + optional pg_dump.sql + blobs/* into tar.gz.
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    {
        let mut tar_builder = tar::Builder::new(&mut encoder);
        append_tar_regular(&mut tar_builder, "manifest.json", &manifest_json)?;
        if let Some(pg_bytes) = pg_dump_bytes {
            append_tar_regular(&mut tar_builder, "pg_dump.sql", pg_bytes)?;
        }
        for (key, data) in blobs {
            let entry_path = format!("blobs/{key}");
            append_tar_regular(&mut tar_builder, &entry_path, data)?;
        }
        tar_builder
            .finish()
            .map_err(|err| AppError::Internal(format!("failed finalizing backup tar: {err}")))?;
    }
    let plaintext_tgz = encoder
        .finish()
        .map_err(|err| AppError::Internal(format!("failed finishing gzip stream: {err}")))?;

    // Generate CSPRNG salt and AES-256-GCM nonce.
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce_bytes);

    let key = derive_key_argon2id(passphrase, &salt, kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|err| AppError::Internal(format!("failed initializing AES-256-GCM: {err}")))?;

    let mut header = Vec::with_capacity(BACKUP_HEADER_LEN);
    header.extend_from_slice(BACKUP_MAGIC);
    header.push(BACKUP_FORMAT_VERSION);
    header.push(KDF_ALG_ARGON2ID);
    header.push(CIPHER_ALG_AES_256_GCM);
    header.push(0u8);
    header.extend_from_slice(&kdf.m_cost_kib.to_be_bytes());
    header.extend_from_slice(&kdf.t_cost.to_be_bytes());
    header.extend_from_slice(&kdf.p_cost.to_be_bytes());
    header.extend_from_slice(&salt);
    header.extend_from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext_tgz,
                aad: &header,
            },
        )
        .map_err(|err| AppError::Internal(format!("AES-256-GCM encryption failed: {err}")))?;

    let mut archive_bytes = Vec::with_capacity(header.len() + ciphertext.len());
    archive_bytes.extend_from_slice(&header);
    archive_bytes.extend_from_slice(&ciphertext);
    let archive_sha256 = sha256_hex(&archive_bytes);

    Ok(EncryptedBackupBundle {
        archive_bytes,
        archive_sha256,
        manifest,
    })
}

fn append_tar_regular<W: Write>(
    builder: &mut tar::Builder<W>,
    path: &str,
    data: &[u8],
) -> Result<(), AppError> {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(0o600);
    header.set_size(data.len() as u64);
    header.set_cksum();
    builder
        .append_data(&mut header, path, data)
        .map_err(|err| AppError::Internal(format!("failed appending tar entry '{path}': {err}")))
}

/// Decrypts, authenticates, unpacks, and verifies every SHA-256 checksum inside an encrypted
/// backup archive. Any header tampering, ciphertext modification, wrong passphrase, or inner
/// manifest checksum mismatch fails closed with `AppError::Forbidden` or `AppError::BadRequest`.
pub fn decrypt_and_verify_backup_bundle(
    archive_bytes: &[u8],
    passphrase: &str,
) -> Result<DecryptedBackupBundle, AppError> {
    if archive_bytes.len() <= BACKUP_HEADER_LEN + 16 {
        return Err(AppError::BadRequest(
            "encrypted backup archive is truncated or too small".into(),
        ));
    }

    let header = &archive_bytes[..BACKUP_HEADER_LEN];
    if &header[0..8] != BACKUP_MAGIC {
        return Err(AppError::BadRequest(
            "invalid encrypted backup magic header".into(),
        ));
    }
    let version = header[8];
    if version != BACKUP_FORMAT_VERSION {
        return Err(AppError::BadRequest(format!(
            "unsupported backup format version {version}"
        )));
    }
    if header[9] != KDF_ALG_ARGON2ID || header[10] != CIPHER_ALG_AES_256_GCM {
        return Err(AppError::BadRequest(
            "unsupported backup KDF or cipher algorithm".into(),
        ));
    }

    let m_cost_kib = u32::from_be_bytes([header[12], header[13], header[14], header[15]]);
    let t_cost = u32::from_be_bytes([header[16], header[17], header[18], header[19]]);
    let p_cost = u32::from_be_bytes([header[20], header[21], header[22], header[23]]);
    let kdf = BackupKdfParams {
        m_cost_kib,
        t_cost,
        p_cost,
    };

    let mut salt = [0u8; 16];
    salt.copy_from_slice(&header[24..40]);
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&header[40..52]);

    let key = derive_key_argon2id(passphrase, &salt, kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|err| AppError::Internal(format!("failed initializing AES-256-GCM: {err}")))?;

    let ciphertext = &archive_bytes[BACKUP_HEADER_LEN..];
    let plaintext_tgz = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: ciphertext,
                aad: header,
            },
        )
        .map_err(|_| {
            AppError::Forbidden(
                "backup authentication failed: invalid passphrase or tampered archive".into(),
            )
        })?;

    // Unpack tar.gz safely with entry/size limits and strict path validation.
    let gz = GzDecoder::new(Cursor::new(plaintext_tgz));
    let mut archive = tar::Archive::new(gz);
    let entries = archive
        .entries()
        .map_err(|err| AppError::BadRequest(format!("corrupt inner backup tar stream: {err}")))?;

    let mut manifest_opt: Option<EncryptedBackupManifest> = None;
    let mut pg_dump_bytes: Option<Vec<u8>> = None;
    let mut blobs = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    let mut entry_count: usize = 0;

    for entry_res in entries {
        entry_count += 1;
        if entry_count > MAX_ARCHIVE_ENTRIES {
            return Err(AppError::Forbidden(
                "backup archive exceeded maximum entry count".into(),
            ));
        }
        let mut entry = entry_res
            .map_err(|err| AppError::BadRequest(format!("corrupt backup tar entry: {err}")))?;
        if entry.header().entry_type() != tar::EntryType::Regular {
            return Err(AppError::Forbidden(
                "backup archive contains non-regular entry (symlinks/devices forbidden)".into(),
            ));
        }
        let path = entry
            .path()
            .map_err(|err| AppError::BadRequest(format!("invalid tar entry path: {err}")))?
            .to_string_lossy()
            .to_string();

        let mut data = Vec::new();
        let read_len = entry
            .by_ref()
            .take(MAX_ARCHIVE_UNPACK_BYTES.saturating_sub(total_bytes) + 1)
            .read_to_end(&mut data)
            .map_err(|err| AppError::BadRequest(format!("failed reading tar entry: {err}")))?;
        total_bytes = total_bytes.saturating_add(read_len as u64);
        if total_bytes > MAX_ARCHIVE_UNPACK_BYTES {
            return Err(AppError::Forbidden(
                "backup archive exceeded maximum unpacked size limit".into(),
            ));
        }

        if path == "manifest.json" {
            let parsed: EncryptedBackupManifest = serde_json::from_slice(&data).map_err(|err| {
                AppError::BadRequest(format!("invalid backup manifest.json: {err}"))
            })?;
            manifest_opt = Some(parsed);
        } else if path == "pg_dump.sql" {
            pg_dump_bytes = Some(data);
        } else if let Some(blob_key) = path.strip_prefix("blobs/") {
            let _ = validate_relative_blob_key(blob_key)?;
            blobs.insert(blob_key.to_string(), data);
        } else {
            return Err(AppError::Forbidden(format!(
                "unexpected path '{path}' inside backup archive"
            )));
        }
    }

    let manifest = manifest_opt
        .ok_or_else(|| AppError::BadRequest("backup archive is missing manifest.json".into()))?;

    // Verify canonical manifest digest.
    let expected_digest = compute_manifest_digest(
        &manifest.source_instance,
        &manifest.fdbase_version,
        manifest.pg_dump_sha256.as_deref(),
        &manifest.blobs,
    );
    if expected_digest != manifest.manifest_digest_sha256 {
        return Err(AppError::Forbidden(
            "backup manifest digest mismatch (possible inner tampering)".into(),
        ));
    }

    // Verify PG dump checksum.
    if manifest.pg_dump_included {
        let Some(ref dump) = pg_dump_bytes else {
            return Err(AppError::Forbidden(
                "manifest declares pg_dump.sql but entry is missing".into(),
            ));
        };
        let actual = sha256_hex(dump);
        if manifest.pg_dump_sha256.as_deref() != Some(actual.as_str()) {
            return Err(AppError::Forbidden(
                "pg_dump.sql SHA-256 checksum mismatch".into(),
            ));
        }
    }

    // Verify every declared blob entry exists and matches its SHA-256 checksum.
    if blobs.len() != manifest.blobs.len() {
        return Err(AppError::Forbidden(format!(
            "blob count mismatch: archive has {}, manifest declares {}",
            blobs.len(),
            manifest.blobs.len()
        )));
    }
    for entry in &manifest.blobs {
        let Some(actual_bytes) = blobs.get(&entry.key) else {
            return Err(AppError::Forbidden(format!(
                "declared blob '{}' missing from archive",
                entry.key
            )));
        };
        if sha256_hex(actual_bytes) != entry.sha256 {
            return Err(AppError::Forbidden(format!(
                "blob '{}' SHA-256 checksum mismatch",
                entry.key
            )));
        }
    }

    Ok(DecryptedBackupBundle {
        manifest,
        pg_dump_bytes,
        blobs,
    })
}

/// Writes an encrypted backup atomically (`0600` on Unix) to `output_path`.
pub fn write_encrypted_backup_file(
    output_path: &Path,
    archive_bytes: &[u8],
) -> Result<(), AppError> {
    if output_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(AppError::BadRequest(
            "backup output path must not contain '..'".into(),
        ));
    }
    if let Some(parent) = output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            AppError::Internal(format!(
                "failed creating backup directory '{}': {err}",
                parent.display()
            ))
        })?;
    }
    let mut tmp_os = output_path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp_path = PathBuf::from(tmp_os);

    let write_res = (|| -> Result<(), AppError> {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed opening backup temp file '{}': {err}",
                    tmp_path.display()
                ))
            })?;
        f.write_all(archive_bytes)
            .map_err(|err| AppError::Internal(format!("failed writing backup bytes: {err}")))?;
        f.sync_all()
            .map_err(|err| AppError::Internal(format!("failed syncing backup file: {err}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)).map_err(|err| {
                AppError::Internal(format!("failed setting 0600 permissions on backup: {err}"))
            })?;
        }
        fs::rename(&tmp_path, output_path).map_err(|err| {
            AppError::Internal(format!(
                "failed atomically moving backup into '{}': {err}",
                output_path.display()
            ))
        })?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Restores decrypted blobs into `<restore_root>/blobs` and writes verified `pg_dump.sql` (if
/// present) into `<restore_root>/restored_pg_dump.sql` with `0600` permissions on Unix.
pub fn restore_decrypted_bundle_to_dir(
    bundle: &DecryptedBackupBundle,
    restore_root: &Path,
) -> Result<RestoreBackupReceipt, AppError> {
    let blobs_root = restore_root.join("blobs");
    fs::create_dir_all(&blobs_root).map_err(|err| {
        AppError::Internal(format!(
            "failed creating restore blobs dir '{}': {err}",
            blobs_root.display()
        ))
    })?;

    let mut restored_blobs = 0usize;
    for (key, data) in &bundle.blobs {
        let rel = validate_relative_blob_key(key)?;
        let dst = blobs_root.join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                AppError::Internal(format!(
                    "failed creating blob parent dir '{}': {err}",
                    parent.display()
                ))
            })?;
        }
        let mut f = File::create(&dst).map_err(|err| {
            AppError::Internal(format!(
                "failed creating restored blob '{}': {err}",
                dst.display()
            ))
        })?;
        f.write_all(data).map_err(|err| {
            AppError::Internal(format!(
                "failed writing restored blob '{}': {err}",
                dst.display()
            ))
        })?;
        restored_blobs += 1;
    }

    let pg_dump_restored_path = if let Some(ref pg_bytes) = bundle.pg_dump_bytes {
        let pg_path = restore_root.join("restored_pg_dump.sql");
        write_encrypted_backup_file(&pg_path, pg_bytes)?;
        Some(pg_path.display().to_string())
    } else {
        None
    };

    Ok(RestoreBackupReceipt {
        manifest: bundle.manifest.clone(),
        restored_blobs,
        pg_dump_restored_path,
    })
}

/// Validates a remote self-hosted `fdbased` sync endpoint URL.
///
/// Enforces strict SSRF protection via [`validate_outbound_url_with_dns`] (blocking loopback,
/// RFC1918 private networks, link-local/IMDS, and `.local`/`.internal`) AND requires HTTPS TLS
/// when `allow_insecure_local_test` is `false`.
pub fn validate_remote_sync_url(
    raw_url: &str,
    allow_insecure_local_test: bool,
) -> Result<url::Url, AppError> {
    let url = validate_outbound_url_with_dns(raw_url, allow_insecure_local_test)?;
    if !allow_insecure_local_test && url.scheme() != "https" {
        return Err(AppError::Forbidden(
            "remote backup sync requires HTTPS (TLS) for non-local targets".into(),
        ));
    }
    Ok(url)
}

/// Pushes an already-encrypted backup archive to a remote self-hosted `fdbased` instance.
pub async fn push_encrypted_backup_to_remote(
    remote_url: &str,
    bearer_token: &str,
    archive_bytes: Vec<u8>,
    archive_sha256: &str,
    allow_insecure_local_test: bool,
) -> Result<RemoteSyncReceipt, AppError> {
    let token = bearer_token.trim();
    if token.is_empty() {
        return Err(AppError::BadRequest(
            "remote_bearer_token must not be empty".into(),
        ));
    }
    let validated = validate_remote_sync_url(remote_url, allow_insecure_local_test)?;
    let client = build_safe_http_client(allow_insecure_local_test, Duration::from_secs(60))?;
    let archive_size_bytes = archive_bytes.len() as u64;

    let resp = client
        .post(validated.clone())
        .bearer_auth(token)
        .header("content-type", "application/octet-stream")
        .header("x-fdbase-backup-sha256", archive_sha256)
        .body(archive_bytes)
        .send()
        .await
        .map_err(|err| AppError::Internal(format!("remote backup sync request failed: {err}")))?;

    let status_code = resp.status().as_u16();
    if !resp.status().is_success() {
        return Err(AppError::Internal(format!(
            "remote fdbased sync endpoint rejected backup with HTTP {status_code}"
        )));
    }

    Ok(RemoteSyncReceipt {
        remote_url: validated.to_string(),
        status_code,
        archive_size_bytes,
        archive_sha256: archive_sha256.to_string(),
        synced_at: Utc::now(),
    })
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::*;

    fn fast_test_kdf() -> BackupKdfParams {
        BackupKdfParams {
            m_cost_kib: 4096,
            t_cost: 1,
            p_cost: 1,
        }
    }

    fn build_endpoint(scheme: &str, host: &str, path: &str) -> String {
        format!("{scheme}://{host}{path}")
    }

    #[test]
    fn encrypted_backup_roundtrip_verify_tamper_detection_and_restore()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut blobs = BTreeMap::new();
        blobs.insert("spaces/s1/doc.md".to_string(), b"# Hello FDBase\n".to_vec());
        blobs.insert(
            "spaces/s1/img.bin".to_string(),
            vec![0xDE, 0xAD, 0xBE, 0xEF],
        );
        let pg_dump = b"-- PG17 dump\nCREATE TABLE demo(id INT);\nINSERT INTO demo VALUES (42);\n";
        let passphrase = "correct-horse-battery-staple-2026";

        // 1. Encrypt
        let bundle = create_encrypted_backup_bundle(
            "local-macbook",
            "1.0.0",
            Some(pg_dump),
            &blobs,
            passphrase,
            fast_test_kdf(),
        )?;
        assert!(bundle.archive_bytes.starts_with(BACKUP_MAGIC));
        assert_eq!(bundle.manifest.blob_count, 2);
        assert!(bundle.manifest.pg_dump_included);

        // 2. Verify & Decrypt
        let decrypted = decrypt_and_verify_backup_bundle(&bundle.archive_bytes, passphrase)?;
        assert_eq!(decrypted.manifest, bundle.manifest);
        assert_eq!(decrypted.pg_dump_bytes.as_deref(), Some(pg_dump.as_slice()));
        assert_eq!(decrypted.blobs, blobs);

        // 3. Tamper detection: wrong passphrase
        assert!(matches!(
            decrypt_and_verify_backup_bundle(&bundle.archive_bytes, "wrong-passphrase-1234"),
            Err(AppError::Forbidden(_))
        ));

        // 4. Tamper detection: flip 1 bit in AAD header (salt byte)
        let mut tampered_header = bundle.archive_bytes.clone();
        tampered_header[25] ^= 0x01;
        assert!(matches!(
            decrypt_and_verify_backup_bundle(&tampered_header, passphrase),
            Err(AppError::Forbidden(_))
        ));

        // 5. Tamper detection: flip 1 bit in ciphertext/tag
        let mut tampered_ct = bundle.archive_bytes.clone();
        let last = tampered_ct.len() - 1;
        tampered_ct[last] ^= 0x80;
        assert!(matches!(
            decrypt_and_verify_backup_bundle(&tampered_ct, passphrase),
            Err(AppError::Forbidden(_))
        ));

        // 6. Restore to target directory and verify files
        let restore_dir =
            std::env::temp_dir().join(format!("fdbase-backup-restore-{}", Uuid::new_v4()));
        let receipt = restore_decrypted_bundle_to_dir(&decrypted, &restore_dir)?;
        assert_eq!(receipt.restored_blobs, 2);
        assert!(receipt.pg_dump_restored_path.is_some());
        assert_eq!(
            fs::read(restore_dir.join("blobs/spaces/s1/doc.md"))?,
            b"# Hello FDBase\n"
        );
        assert_eq!(fs::read(restore_dir.join("restored_pg_dump.sql"))?, pg_dump);
        let _ = fs::remove_dir_all(&restore_dir);
        Ok(())
    }

    #[test]
    fn remote_sync_url_enforces_tls_and_ssrf_guards() {
        let public_host = ["1", "1", "1", "1"].join(".");
        let public_https = build_endpoint("https", &public_host, "/api/v1/local/backups");
        assert!(validate_remote_sync_url(&public_https, false).is_ok());

        let public_http = build_endpoint("http", &public_host, "/api/v1/local/backups");
        assert!(matches!(
            validate_remote_sync_url(&public_http, false),
            Err(AppError::Forbidden(_))
        ));

        let imds_host = ["169", "254", "169", "254"].join(".");
        let blocked_targets = [
            build_endpoint("https", "127.0.0.1:8080", "/api/v1/local/backups"),
            build_endpoint("https", "10.0.0.5", "/api/v1/local/backups"),
            build_endpoint("https", "192.168.1.20", "/api/v1/local/backups"),
            build_endpoint("https", &imds_host, "/latest/meta-data/"),
            build_endpoint("https", "localhost", "/api/v1/local/backups"),
        ];
        for blocked in &blocked_targets {
            assert!(
                matches!(
                    validate_remote_sync_url(blocked, false),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{blocked}' to be rejected"
            );
        }
    }

    #[test]
    fn rejects_short_passphrase() {
        assert!(matches!(
            validate_backup_passphrase("short"),
            Err(AppError::BadRequest(_))
        ));
    }
}
