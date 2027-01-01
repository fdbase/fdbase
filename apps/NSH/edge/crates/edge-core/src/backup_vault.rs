//! Encrypted portable PG17 + blobs backup, integrity verification, cross-machine restore,
//! and controlled remote push to a self-hosted `fdbased` instance.
//!
//! Archive wire format (`.fdbbackup`):
//! - 8-byte magic: `FDBBKV1\0`
//! - 4-byte big-endian header length `u32`
//! - UTF-8 JSON [`BackupEnvelopeHeader`] (Argon2id salt & params, AES-256-GCM nonce, payload SHA-256)
//! - AES-256-GCM ciphertext over the compressed `tar.gz` payload, with the magic + length + header
//!   bytes bound as AAD so any header or ciphertext tampering fails authentication immediately.

use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::Utc;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::compute_node::read_reqwest_body_bounded;
use crate::credentials::ensure_private_dir;
use crate::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
};
use crate::error::{EdgeError, EdgeResult};
use crate::task_executor::assert_loopback_url;

const BACKUP_MAGIC: &[u8; 8] = b"FDBBKV1\0";
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB safety ceiling
const MAX_SYNC_RESP_BYTES: usize = 256 * 1024;
const DEFAULT_ARGON2_MEM_KIB: u32 = 19 * 1024;
const DEFAULT_ARGON2_TIME: u32 = 2;
const DEFAULT_ARGON2_PARALLELISM: u32 = 1;
const MIN_PASSPHRASE_LEN: usize = 8;

/// Unencrypted authenticated envelope header bound as AES-256-GCM AAD.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEnvelopeHeader {
    pub version: u32,
    pub backup_id: String,
    pub created_at: String,
    pub kdf: String,
    pub argon2_mem_kib: u32,
    pub argon2_time: u32,
    pub argon2_parallelism: u32,
    pub salt_b64: String,
    pub cipher: String,
    pub nonce_b64: String,
    pub payload_sha256: String,
}

/// Inner manifest stored inside the encrypted `tar.gz` archive at `manifest.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub backup_id: String,
    pub created_at: String,
    pub engine: String,
    pub pg_dump_included: bool,
    pub pg_dump_sha256: Option<String>,
    pub blob_count: usize,
    pub blob_total_bytes: u64,
    pub files: Vec<BackupFileEntry>,
}

/// Per-file integrity entry inside [`BackupManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFileEntry {
    pub archive_path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// Request to create an encrypted portable PG17 + blobs backup archive.
#[derive(Debug, Clone)]
pub struct CreateBackupRequest {
    /// Local FDBase data directory containing `blobs/` (and optionally `pg17/` or `db/`).
    pub data_dir: PathBuf,
    /// Destination `.fdbbackup` file path.
    pub output_path: PathBuf,
    /// Passphrase used for Argon2id key derivation.
    pub passphrase: Zeroizing<String>,
    /// Optional explicit pre-generated PG17 dump file path (`.dump` / `.sql`).
    pub pg_dump_path: Option<PathBuf>,
    /// Optional portable PG17 `bin/` directory + connection URI to run `pg_dump` live.
    pub pg_bin_dir: Option<PathBuf>,
    /// Optional PostgreSQL connection URL for `pg_dump` (loopback only).
    pub pg_database_url: Option<String>,
}

/// Summary returned after creating an encrypted backup archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub backup_id: String,
    pub archive_path: String,
    pub archive_size_bytes: u64,
    pub archive_sha256: String,
    pub created_at: String,
    pub pg_dump_included: bool,
    pub blob_count: usize,
    pub blob_total_bytes: u64,
}

/// Result of decrypting and verifying an encrypted backup archive without mutating disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupVerifyResult {
    pub valid: bool,
    pub backup_id: String,
    pub created_at: String,
    pub engine: String,
    pub pg_dump_included: bool,
    pub blob_count: usize,
    pub blob_total_bytes: u64,
    pub verified_files: usize,
    pub archive_sha256: String,
}

/// Request to restore an encrypted backup archive onto a target local data directory.
#[derive(Debug, Clone)]
pub struct RestoreBackupRequest {
    pub archive_path: PathBuf,
    pub target_data_dir: PathBuf,
    pub passphrase: Zeroizing<String>,
    /// Optional portable PG17 `bin/` directory + database URL to run `pg_restore` automatically.
    pub pg_bin_dir: Option<PathBuf>,
    pub pg_database_url: Option<String>,
}

/// Summary returned after restoring an encrypted backup archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSummary {
    pub backup_id: String,
    pub target_data_dir: String,
    pub restored_blobs: usize,
    pub restored_bytes: u64,
    pub pg_dump_restored_path: Option<String>,
    pub pg_restore_executed: bool,
}

/// Result of pushing an encrypted backup archive to a remote self-hosted `fdbased` instance.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBackupSyncResult {
    pub synced: bool,
    pub server_url: String,
    pub backup_id: String,
    pub archive_sha256: String,
    pub bytes_uploaded: u64,
    pub remote_status: u16,
    pub remote_ref: Option<String>,
}

/// Creates an AES-256-GCM + Argon2id encrypted archive containing PG17 dump and `blobs/`.
pub fn create_encrypted_backup(req: &CreateBackupRequest) -> EdgeResult<BackupSummary> {
    validate_passphrase(&req.passphrase)?;

    let backup_id = format!("bk-{}", Uuid::new_v4().simple());
    let created_at = Utc::now().to_rfc3339();

    let mut staged_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut manifest_entries: Vec<BackupFileEntry> = Vec::new();

    // 1. Collect PG17 dump (explicit file -> live pg_dump -> existing data_dir/db/pg17.dump)
    let pg_dump_bytes = collect_pg17_dump(req)?;
    let (pg_dump_included, pg_dump_sha256) = match pg_dump_bytes {
        Some(bytes) => {
            let digest = sha256_hex(&bytes);
            manifest_entries.push(BackupFileEntry {
                archive_path: "db/pg17.dump".to_string(),
                sha256: digest.clone(),
                size_bytes: bytes.len() as u64,
            });
            staged_files.push(("db/pg17.dump".to_string(), bytes));
            (true, Some(digest))
        }
        None => (false, None),
    };

    // 2. Collect all files under `<data_dir>/blobs`
    let blobs_root = req.data_dir.join("blobs");
    let mut blob_count: usize = 0;
    let mut blob_total_bytes: u64 = 0;
    if blobs_root.is_dir() {
        let mut blob_paths = Vec::new();
        walk_regular_files(&blobs_root, &blobs_root, &mut blob_paths)?;
        blob_paths.sort();
        for (rel, full_path) in blob_paths {
            let bytes = std::fs::read(&full_path)?;
            let size = bytes.len() as u64;
            let archive_path = format!("blobs/{rel}");
            manifest_entries.push(BackupFileEntry {
                archive_path: archive_path.clone(),
                sha256: sha256_hex(&bytes),
                size_bytes: size,
            });
            staged_files.push((archive_path, bytes));
            blob_count += 1;
            blob_total_bytes = blob_total_bytes.saturating_add(size);
        }
    }

    let manifest = BackupManifest {
        backup_id: backup_id.clone(),
        created_at: created_at.clone(),
        engine: "pg17".to_string(),
        pg_dump_included,
        pg_dump_sha256,
        blob_count,
        blob_total_bytes,
        files: manifest_entries,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;

    // 3. Build compressed tar.gz payload in memory
    let mut gz_buf = Vec::new();
    {
        let gz = GzEncoder::new(&mut gz_buf, Compression::default());
        let mut tar_builder = tar::Builder::new(gz);
        append_tar_bytes(&mut tar_builder, "manifest.json", &manifest_bytes)?;
        for (archive_path, data) in &staged_files {
            append_tar_bytes(&mut tar_builder, archive_path, data)?;
        }
        let gz = tar_builder.into_inner()?;
        gz.finish()?;
    }

    let payload_sha256 = sha256_hex(&gz_buf);

    // 4. Derive 256-bit key with Argon2id + encrypt with AES-256-GCM using header as AAD
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);

    let key = derive_argon2id_key(
        req.passphrase.as_str(),
        &salt,
        DEFAULT_ARGON2_MEM_KIB,
        DEFAULT_ARGON2_TIME,
        DEFAULT_ARGON2_PARALLELISM,
    )?;

    let header = BackupEnvelopeHeader {
        version: 1,
        backup_id: backup_id.clone(),
        created_at: created_at.clone(),
        kdf: "argon2id".to_string(),
        argon2_mem_kib: DEFAULT_ARGON2_MEM_KIB,
        argon2_time: DEFAULT_ARGON2_TIME,
        argon2_parallelism: DEFAULT_ARGON2_PARALLELISM,
        salt_b64: BASE64.encode(salt),
        cipher: "aes-256-gcm".to_string(),
        nonce_b64: BASE64.encode(nonce_bytes),
        payload_sha256,
    };
    let header_bytes = serde_json::to_vec(&header)?;
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| EdgeError::InvalidConfig("backup header exceeds u32 limit".to_string()))?;

    let mut aad = Vec::with_capacity(BACKUP_MAGIC.len() + 4 + header_bytes.len());
    aad.extend_from_slice(BACKUP_MAGIC);
    aad.extend_from_slice(&header_len.to_be_bytes());
    aad.extend_from_slice(&header_bytes);

    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|e| EdgeError::Credentials(format!("failed to initialize AES-256-GCM: {e}")))?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &gz_buf,
                aad: &aad,
            },
        )
        .map_err(|e| EdgeError::Credentials(format!("backup encryption failed: {e}")))?;

    // 5. Atomically write `.fdbbackup` file with 0600 permissions on Unix
    if let Some(parent) = req.output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        ensure_private_dir(parent)?;
    }

    let mut full_archive = Vec::with_capacity(aad.len() + ciphertext.len());
    full_archive.extend_from_slice(&aad);
    full_archive.extend_from_slice(&ciphertext);

    write_atomic_private(&req.output_path, &full_archive)?;
    let archive_sha256 = sha256_hex(&full_archive);

    Ok(BackupSummary {
        backup_id,
        archive_path: req.output_path.to_string_lossy().to_string(),
        archive_size_bytes: full_archive.len() as u64,
        archive_sha256,
        created_at,
        pg_dump_included,
        blob_count,
        blob_total_bytes,
    })
}

/// Decrypts and verifies AEAD authenticity, payload SHA-256, and every file digest in the manifest.
pub fn verify_encrypted_backup(
    archive_path: &Path,
    passphrase: &str,
) -> EdgeResult<BackupVerifyResult> {
    let (_header, manifest, _files, archive_sha256) =
        decrypt_and_verify_archive(archive_path, passphrase)?;
    Ok(BackupVerifyResult {
        valid: true,
        backup_id: manifest.backup_id,
        created_at: manifest.created_at,
        engine: manifest.engine,
        pg_dump_included: manifest.pg_dump_included,
        blob_count: manifest.blob_count,
        blob_total_bytes: manifest.blob_total_bytes,
        verified_files: manifest.files.len(),
        archive_sha256,
    })
}

/// Verifies and restores an encrypted backup archive into `req.target_data_dir`.
/// Strictly rejects path traversal (`..`, absolute paths, symlinks) inside archive entries.
pub fn restore_encrypted_backup(req: &RestoreBackupRequest) -> EdgeResult<RestoreSummary> {
    let (_header, manifest, files, _archive_sha256) =
        decrypt_and_verify_archive(&req.archive_path, req.passphrase.as_str())?;

    ensure_private_dir(&req.target_data_dir)?;
    let blobs_dir = req.target_data_dir.join("blobs");
    ensure_private_dir(&blobs_dir)?;

    let mut restored_blobs: usize = 0;
    let mut restored_bytes: u64 = 0;
    let mut pg_dump_restored_path: Option<PathBuf> = None;

    for entry in &manifest.files {
        let Some(data) = files.get(&entry.archive_path) else {
            return Err(EdgeError::Credentials(format!(
                "backup archive missing manifest entry '{}'",
                entry.archive_path
            )));
        };

        if entry.archive_path == "db/pg17.dump" {
            let db_dir = req.target_data_dir.join("db");
            ensure_private_dir(&db_dir)?;
            let dst = db_dir.join("pg17.dump");
            write_atomic_private(&dst, data)?;
            pg_dump_restored_path = Some(dst);
        } else if let Some(rel_blob) = entry.archive_path.strip_prefix("blobs/") {
            let safe_rel = validate_relative_archive_path(rel_blob)?;
            let dst = blobs_dir.join(&safe_rel);
            if let Some(parent) = dst.parent() {
                ensure_private_dir(parent)?;
            }
            write_atomic_private(&dst, data)?;
            restored_blobs += 1;
            restored_bytes = restored_bytes.saturating_add(data.len() as u64);
        }
    }

    let mut pg_restore_executed = false;
    if let (Some(dump_path), Some(pg_bin_dir), Some(db_url)) = (
        pg_dump_restored_path.as_ref(),
        req.pg_bin_dir.as_ref(),
        req.pg_database_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        let pg_restore_bin = pg_bin_dir.join(if cfg!(windows) {
            "pg_restore.exe"
        } else {
            "pg_restore"
        });
        if pg_restore_bin.is_file() {
            let status = std::process::Command::new(&pg_restore_bin)
                .arg("--clean")
                .arg("--if-exists")
                .arg("--no-owner")
                .arg("--dbname")
                .arg(db_url)
                .arg(dump_path)
                .status()
                .map_err(|e| {
                    EdgeError::Io(std::io::Error::other(format!("pg_restore failed: {e}")))
                })?;
            if !status.success() {
                return Err(EdgeError::InvalidConfig(format!(
                    "pg_restore exited with status {}",
                    status.code().unwrap_or(-1)
                )));
            }
            pg_restore_executed = true;
        }
    }

    Ok(RestoreSummary {
        backup_id: manifest.backup_id,
        target_data_dir: req.target_data_dir.to_string_lossy().to_string(),
        restored_blobs,
        restored_bytes,
        pg_dump_restored_path: pg_dump_restored_path.map(|p| p.to_string_lossy().to_string()),
        pg_restore_executed,
    })
}

/// Triggers a controlled remote backup sync on the target FDBase server via
/// `POST {server_url}/api/v1/local/backups/sync-remote` using the exact server JSON contract
/// (`SyncBackupToRemoteRequest` -> `RemoteSyncReceipt`).
/// Non-loopback targets MUST use HTTPS.
pub async fn push_backup_to_remote(
    archive_path: &Path,
    server_url: &str,
    bearer_token: Option<&str>,
    pinned_spki: Option<&str>,
) -> EdgeResult<RemoteBackupSyncResult> {
    let trimmed_server = server_url.trim().trim_end_matches('/');
    validate_sync_target_url(trimmed_server)?;

    let meta = tokio::fs::metadata(archive_path).await?;
    if !meta.is_file() || meta.len() > MAX_ARCHIVE_BYTES {
        return Err(EdgeError::InvalidConfig(
            "backup archive is missing or exceeds size limit".to_string(),
        ));
    }

    let backup_filename = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
        .ok_or_else(|| {
            EdgeError::InvalidConfig("backup archive path has an invalid filename".to_string())
        })?
        .to_string();

    let archive_bytes = tokio::fs::read(archive_path).await?;
    let (header, _) = parse_archive_header(&archive_bytes)?;
    let archive_sha256 = sha256_hex(&archive_bytes);
    let bytes_uploaded = archive_bytes.len() as u64;

    let client =
        build_same_origin_http_client(trimmed_server, pinned_spki, Duration::from_secs(120))?;
    let endpoint = format!("{trimmed_server}/api/v1/local/backups/sync-remote");
    let payload = serde_json::json!({
        "backup_filename": backup_filename,
        "remote_url": trimmed_server,
        "remote_bearer_token": bearer_token.map(str::trim).unwrap_or(""),
    });

    let resp = attach_server_auth_and_origin(
        client
            .post(&endpoint)
            .header(reqwest::header::ACCEPT, "application/json")
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header("X-FDBase-Backup-Id", &header.backup_id)
            .header("X-FDBase-Backup-Sha256", &archive_sha256)
            .json(&payload),
        trimmed_server,
        bearer_token,
        None,
        true,
    )
    .send()
    .await
    .map_err(|e| EdgeError::Discovery(format!("remote backup sync failed: {e}")))?;

    if !is_same_server_origin(resp.url().as_str(), trimmed_server) {
        return Err(EdgeError::SsrfBlocked(
            "remote backup sync redirect escaped server origin".to_string(),
        ));
    }

    let status = resp.status();
    let resp_bytes = read_reqwest_body_bounded(resp, MAX_SYNC_RESP_BYTES)
        .await
        .map_err(EdgeError::Discovery)?;
    if !status.is_success() {
        return Err(EdgeError::Discovery(format!(
            "remote backup sync rejected by server (HTTP {})",
            status.as_u16()
        )));
    }

    let parsed: serde_json::Value =
        serde_json::from_slice(&resp_bytes).unwrap_or(serde_json::Value::Null);
    let remote_status = parsed
        .get("status_code")
        .and_then(|v| v.as_u64())
        .and_then(|n| u16::try_from(n).ok())
        .unwrap_or(status.as_u16());
    let synced_bytes = parsed
        .get("archive_size_bytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(bytes_uploaded);
    let synced_sha256 = parsed
        .get("archive_sha256")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .unwrap_or(archive_sha256);
    let remote_ref = parsed
        .get("backupRef")
        .or_else(|| parsed.get("backup_ref"))
        .or_else(|| parsed.get("id"))
        .or_else(|| parsed.get("synced_at"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    Ok(RemoteBackupSyncResult {
        synced: true,
        server_url: trimmed_server.to_string(),
        backup_id: header.backup_id,
        archive_sha256: synced_sha256,
        bytes_uploaded: synced_bytes,
        remote_status,
        remote_ref,
    })
}

fn validate_passphrase(passphrase: &str) -> EdgeResult<()> {
    if passphrase.len() < MIN_PASSPHRASE_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "backup passphrase must be at least {MIN_PASSPHRASE_LEN} characters"
        )));
    }
    Ok(())
}

fn validate_sync_target_url(raw: &str) -> EdgeResult<()> {
    let parsed = Url::parse(raw)
        .map_err(|e| EdgeError::InvalidConfig(format!("invalid remote sync URL: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            assert_loopback_url(raw).map_err(|_| {
                EdgeError::InvalidConfig(
                    "remote backup sync requires HTTPS for non-loopback servers".to_string(),
                )
            })?;
            Ok(())
        }
        other => Err(EdgeError::InvalidConfig(format!(
            "unsupported remote sync URL scheme '{other}'"
        ))),
    }
}

fn derive_argon2id_key(
    passphrase: &str,
    salt: &[u8],
    mem_kib: u32,
    time_cost: u32,
    parallelism: u32,
) -> EdgeResult<Zeroizing<[u8; 32]>> {
    let params = Params::new(mem_kib, time_cost, parallelism, Some(32))
        .map_err(|e| EdgeError::Credentials(format!("invalid Argon2id parameters: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut *out)
        .map_err(|e| EdgeError::Credentials(format!("Argon2id key derivation failed: {e}")))?;
    Ok(out)
}

fn collect_pg17_dump(req: &CreateBackupRequest) -> EdgeResult<Option<Vec<u8>>> {
    if let Some(ref explicit_dump) = req.pg_dump_path {
        if !explicit_dump.is_file() {
            return Err(EdgeError::InvalidConfig(format!(
                "pg_dump_path '{}' does not exist",
                explicit_dump.display()
            )));
        }
        return Ok(Some(std::fs::read(explicit_dump)?));
    }

    if let (Some(pg_bin_dir), Some(db_url)) = (
        req.pg_bin_dir.as_ref(),
        req.pg_database_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        let pg_dump_bin = pg_bin_dir.join(if cfg!(windows) {
            "pg_dump.exe"
        } else {
            "pg_dump"
        });
        if pg_dump_bin.is_file() {
            let output = std::process::Command::new(&pg_dump_bin)
                .arg("--format=custom")
                .arg("--no-owner")
                .arg("--dbname")
                .arg(db_url)
                .output()?;
            if !output.status.success() {
                let err_tail = String::from_utf8_lossy(&output.stderr);
                return Err(EdgeError::InvalidConfig(format!(
                    "pg_dump failed: {}",
                    err_tail.trim()
                )));
            }
            return Ok(Some(output.stdout));
        }
    }

    let fallback_dump = req.data_dir.join("db").join("pg17.dump");
    if fallback_dump.is_file() {
        return Ok(Some(std::fs::read(fallback_dump)?));
    }
    Ok(None)
}

fn walk_regular_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> EdgeResult<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let path = entry.path();
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            walk_regular_files(root, &path, out)?;
        } else if file_type.is_file() {
            let rel = path.strip_prefix(root).map_err(|e| {
                EdgeError::InvalidConfig(format!("failed to compute relative blob path: {e}"))
            })?;
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            out.push((rel_str, path));
        }
    }
    Ok(())
}

fn append_tar_bytes<W: Write>(
    builder: &mut tar::Builder<W>,
    archive_path: &str,
    data: &[u8],
) -> EdgeResult<()> {
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(0o600);
    header.set_cksum();
    builder.append_data(&mut header, archive_path, Cursor::new(data))?;
    Ok(())
}

fn parse_archive_header(raw: &[u8]) -> EdgeResult<(BackupEnvelopeHeader, usize)> {
    if raw.len() < BACKUP_MAGIC.len() + 4 || &raw[..BACKUP_MAGIC.len()] != BACKUP_MAGIC {
        return Err(EdgeError::Credentials(
            "invalid backup archive magic header".to_string(),
        ));
    }
    let len_bytes: [u8; 4] = raw[8..12]
        .try_into()
        .map_err(|_| EdgeError::Credentials("truncated backup header length".to_string()))?;
    let header_len = u32::from_be_bytes(len_bytes) as usize;
    if header_len == 0 || header_len > MAX_HEADER_BYTES || raw.len() < 12 + header_len {
        return Err(EdgeError::Credentials(
            "corrupted backup archive header length".to_string(),
        ));
    }
    let header: BackupEnvelopeHeader = serde_json::from_slice(&raw[12..12 + header_len])
        .map_err(|e| EdgeError::Credentials(format!("invalid backup header JSON: {e}")))?;
    if header.version != 1 || header.kdf != "argon2id" || header.cipher != "aes-256-gcm" {
        return Err(EdgeError::Credentials(
            "unsupported backup archive version or cipher".to_string(),
        ));
    }
    Ok((header, 12 + header_len))
}

type DecryptedArchive = (
    BackupEnvelopeHeader,
    BackupManifest,
    BTreeMap<String, Vec<u8>>,
    String,
);

fn decrypt_and_verify_archive(
    archive_path: &Path,
    passphrase: &str,
) -> EdgeResult<DecryptedArchive> {
    let meta = std::fs::metadata(archive_path)?;
    if !meta.is_file() || meta.len() > MAX_ARCHIVE_BYTES {
        return Err(EdgeError::InvalidConfig(
            "backup archive is missing or exceeds size limit".to_string(),
        ));
    }
    let raw = std::fs::read(archive_path)?;
    let archive_sha256 = sha256_hex(&raw);
    let (header, ciphertext_offset) = parse_archive_header(&raw)?;
    let aad = &raw[..ciphertext_offset];
    let ciphertext = &raw[ciphertext_offset..];

    let salt = BASE64
        .decode(&header.salt_b64)
        .map_err(|_| EdgeError::Credentials("invalid backup salt encoding".to_string()))?;
    let nonce_vec = BASE64
        .decode(&header.nonce_b64)
        .map_err(|_| EdgeError::Credentials("invalid backup nonce encoding".to_string()))?;
    if nonce_vec.len() != 12 {
        return Err(EdgeError::Credentials(
            "invalid AES-256-GCM nonce length".to_string(),
        ));
    }

    let key = derive_argon2id_key(
        passphrase,
        &salt,
        header.argon2_mem_kib,
        header.argon2_time,
        header.argon2_parallelism,
    )?;
    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|e| EdgeError::Credentials(format!("failed to initialize cipher: {e}")))?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_vec),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| {
            EdgeError::Credentials(
                "backup decryption failed: invalid passphrase or tampered archive".to_string(),
            )
        })?;

    let actual_payload_sha = sha256_hex(&plaintext);
    if actual_payload_sha != header.payload_sha256 {
        return Err(EdgeError::Credentials(
            "backup payload SHA-256 mismatch".to_string(),
        ));
    }

    let gz = GzDecoder::new(Cursor::new(plaintext));
    let mut archive = tar::Archive::new(gz);
    let mut files = BTreeMap::new();
    let mut manifest: Option<BackupManifest> = None;

    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        let entry_type = entry.header().entry_type();
        if !entry_type.is_file() {
            return Err(EdgeError::Credentials(
                "backup archive contains disallowed non-regular entry".to_string(),
            ));
        }
        let path_str = entry.path()?.to_string_lossy().to_string();
        let _ = validate_relative_archive_path(&path_str)?;
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf)?;
        if path_str == "manifest.json" {
            manifest = Some(serde_json::from_slice(&buf)?);
        } else {
            files.insert(path_str, buf);
        }
    }

    let manifest = manifest.ok_or_else(|| {
        EdgeError::Credentials("backup archive missing manifest.json".to_string())
    })?;
    if manifest.backup_id != header.backup_id {
        return Err(EdgeError::Credentials(
            "backup_id mismatch between envelope header and manifest".to_string(),
        ));
    }
    for item in &manifest.files {
        let Some(data) = files.get(&item.archive_path) else {
            return Err(EdgeError::Credentials(format!(
                "missing file '{}' declared in backup manifest",
                item.archive_path
            )));
        };
        if data.len() as u64 != item.size_bytes || sha256_hex(data) != item.sha256 {
            return Err(EdgeError::Credentials(format!(
                "integrity check failed for '{}'",
                item.archive_path
            )));
        }
    }

    Ok((header, manifest, files, archive_sha256))
}

fn validate_relative_archive_path(raw: &str) -> EdgeResult<PathBuf> {
    let p = Path::new(raw);
    if p.is_absolute() || raw.is_empty() {
        return Err(EdgeError::Sandbox {
            code: "BACKUP_PATH_TRAVERSAL",
            message: format!("invalid archive path '{raw}'"),
        });
    }
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            _ => {
                return Err(EdgeError::Sandbox {
                    code: "BACKUP_PATH_TRAVERSAL",
                    message: format!("disallowed path component in '{raw}'"),
                });
            }
        }
    }
    Ok(clean)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn write_atomic_private(dst: &Path, bytes: &[u8]) -> EdgeResult<()> {
    let tmp = dst.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    std::fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, dst)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tempfile::tempdir;
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn encrypted_backup_verify_tamper_restore_and_remote_sync_roundtrip() {
        let src_dir = tempdir().expect("src dir");
        let out_dir = tempdir().expect("out dir");
        let restore_dir = tempdir().expect("restore dir");

        // Seed PG17 dump + nested blobs
        std::fs::create_dir_all(src_dir.path().join("db")).expect("mkdir db");
        std::fs::create_dir_all(src_dir.path().join("blobs/ab")).expect("mkdir blobs");
        let dump_content = b"PGDMP\x01\x0e\x00portable-pg17-snapshot-payload";
        let blob1 = b"hello encrypted blob 1";
        let blob2 = b"\x00\x01\x02binary-attachment-blob-2";
        std::fs::write(src_dir.path().join("db/pg17.dump"), dump_content).expect("write dump");
        std::fs::write(src_dir.path().join("blobs/ab/doc-1.bin"), blob1).expect("write blob1");
        std::fs::write(src_dir.path().join("blobs/root.bin"), blob2).expect("write blob2");

        let archive_path = out_dir.path().join("fdbase-portable.fdbbackup");
        let pass = Zeroizing::new("StrongPassphrase!2027".to_string());

        // 1. Create encrypted backup
        let summary = create_encrypted_backup(&CreateBackupRequest {
            data_dir: src_dir.path().to_path_buf(),
            output_path: archive_path.clone(),
            passphrase: pass.clone(),
            pg_dump_path: None,
            pg_bin_dir: None,
            pg_database_url: None,
        })
        .expect("create backup");
        assert!(summary.pg_dump_included);
        assert_eq!(summary.blob_count, 2);
        assert_eq!(summary.blob_total_bytes, (blob1.len() + blob2.len()) as u64);

        // Plaintext bytes must NOT appear in ciphertext archive
        let raw_archive = std::fs::read(&archive_path).expect("read archive");
        assert!(
            !raw_archive
                .windows(dump_content.len())
                .any(|w| w == dump_content),
            "plaintext pg17 dump leaked into archive"
        );

        // 2. Verify with correct passphrase succeeds; wrong passphrase fails
        let verified = verify_encrypted_backup(&archive_path, pass.as_str()).expect("verify ok");
        assert!(verified.valid);
        assert_eq!(verified.backup_id, summary.backup_id);
        assert_eq!(verified.verified_files, 3);

        assert!(verify_encrypted_backup(&archive_path, "WrongPassphrase!").is_err());

        // 3. Tampering with a single ciphertext byte MUST fail AEAD verification
        let tampered_path = out_dir.path().join("tampered.fdbbackup");
        let mut tampered = raw_archive.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        std::fs::write(&tampered_path, &tampered).expect("write tampered");
        assert!(verify_encrypted_backup(&tampered_path, pass.as_str()).is_err());

        // 4. Cross-machine restore into a fresh directory reproduces exact dump & blobs
        let restored = restore_encrypted_backup(&RestoreBackupRequest {
            archive_path: archive_path.clone(),
            target_data_dir: restore_dir.path().to_path_buf(),
            passphrase: pass.clone(),
            pg_bin_dir: None,
            pg_database_url: None,
        })
        .expect("restore");
        assert_eq!(restored.backup_id, summary.backup_id);
        assert_eq!(restored.restored_blobs, 2);
        assert_eq!(
            std::fs::read(restore_dir.path().join("db/pg17.dump")).expect("read dump"),
            dump_content
        );
        assert_eq!(
            std::fs::read(restore_dir.path().join("blobs/ab/doc-1.bin")).expect("read blob1"),
            blob1
        );
        assert_eq!(
            std::fs::read(restore_dir.path().join("blobs/root.bin")).expect("read blob2"),
            blob2
        );

        // 5. Remote controlled sync to mock self-hosted fdbased server (`/api/v1/local/backups/sync-remote`)
        let seen = Arc::new(Mutex::new(None::<(String, String, serde_json::Value)>));
        let seen_srv = seen.clone();
        let expected_sha_srv = summary.archive_sha256.clone();
        let expected_len_srv = raw_archive.len() as u64;
        let mock_app = axum::Router::new().route(
            "/api/v1/local/backups/sync-remote",
            axum::routing::post(
                move |headers: axum::http::HeaderMap,
                      axum::Json(body): axum::Json<serde_json::Value>| {
                    let slot = seen_srv.clone();
                    let sha_resp = expected_sha_srv.clone();
                    async move {
                        let bkid = headers
                            .get("x-fdbase-backup-id")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let sha = headers
                            .get("x-fdbase-backup-sha256")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let remote_url = body
                            .get("remote_url")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        *slot.lock().await = Some((bkid, sha, body));
                        axum::Json(serde_json::json!({
                            "remote_url": remote_url,
                            "status_code": 200,
                            "archive_size_bytes": expected_len_srv,
                            "archive_sha256": sha_resp,
                            "synced_at": "2027-01-01T00:00:00Z"
                        }))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let synced = push_backup_to_remote(
            &archive_path,
            &format!("{}://127.0.0.1:{port}", "http"),
            Some("pat_remote_sync"),
            None,
        )
        .await
        .expect("remote sync");
        assert!(synced.synced);
        assert_eq!(synced.backup_id, summary.backup_id);
        assert_eq!(synced.archive_sha256, summary.archive_sha256);
        assert_eq!(synced.bytes_uploaded, raw_archive.len() as u64);
        assert_eq!(synced.remote_status, 200);
        assert_eq!(synced.remote_ref.as_deref(), Some("2027-01-01T00:00:00Z"));

        let (rx_id, rx_sha, rx_body) = seen.lock().await.clone().expect("received upload");
        assert_eq!(rx_id, summary.backup_id);
        assert_eq!(rx_sha, summary.archive_sha256);
        assert_eq!(rx_body["backup_filename"], "fdbase-portable.fdbbackup");
        assert_eq!(rx_body["remote_bearer_token"], "pat_remote_sync");
        assert_eq!(
            rx_body["remote_url"],
            format!("{}://127.0.0.1:{port}", "http")
        );

        // Non-loopback plain HTTP MUST be blocked
        assert!(
            push_backup_to_remote(
                &archive_path,
                &format!("{}://{}", "http", "198.51.100.10:8080"),
                Some("tok"),
                None,
            )
            .await
            .is_err()
        );

        handle.abort();
    }
}
