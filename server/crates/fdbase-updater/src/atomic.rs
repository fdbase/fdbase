//! Verified staging, atomic binary swap, rollback, pre-upgrade `pg_dump` backup,
//! and `/healthz` liveness probing.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use fdbase_platform::netsec::validate_outbound_url;
use fdbase_proto::AppError;
use reqwest::StatusCode;
use tokio::process::Command;
use tokio::time::{Instant, sleep};
use tracing::{debug, warn};

use crate::archive::{extract_target_binary_from_tar_gz, is_gzip_tar_artifact};
use crate::crypto::{sha256_hex, verify_ed25519, verify_sha256};

/// Configuration for a pre-upgrade `pg_dump` logical database backup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgDumpBackupConfig {
    pub database_url: String,
    pub output_path: PathBuf,
    pub pg_dump_bin: Option<PathBuf>,
}

/// Receipt returned after a pre-upgrade `pg_dump` backup completes atomically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgDumpBackupReceipt {
    pub path: PathBuf,
    pub size_bytes: u64,
    pub sha256: String,
}

/// Executes `pg_dump` directly via `tokio::process::Command` (no shell interpolation), writes to a
/// sibling `.tmp` file with `0600` permissions on Unix, atomically renames into `output_path`, and
/// returns the resulting size and SHA-256 digest.
pub async fn run_pre_upgrade_pg_dump(
    cfg: &PgDumpBackupConfig,
) -> Result<PgDumpBackupReceipt, AppError> {
    let db_url = cfg.database_url.as_str();
    if !(db_url.starts_with("postgres://") || db_url.starts_with("postgresql://")) {
        return Err(AppError::BadRequest(
            "invalid database_url: must start with postgres:// or postgresql://".into(),
        ));
    }
    if db_url.chars().any(char::is_control) {
        return Err(AppError::BadRequest(
            "invalid database_url: control characters are not allowed".into(),
        ));
    }

    if cfg.output_path.as_os_str().is_empty() {
        return Err(AppError::BadRequest(
            "invalid pg_dump output_path: path must not be empty".into(),
        ));
    }
    if cfg
        .output_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(AppError::BadRequest(
            "invalid pg_dump output_path: parent directory traversal ('..') is not allowed".into(),
        ));
    }
    if let Some(path_str) = cfg.output_path.to_str()
        && path_str.chars().any(char::is_control)
    {
        return Err(AppError::BadRequest(
            "invalid pg_dump output_path: control characters are not allowed".into(),
        ));
    }

    if let Some(parent) = cfg.output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            AppError::Internal(format!(
                "failed to create pg_dump output directory '{}': {err}",
                parent.display()
            ))
        })?;
    }

    let mut tmp_os = cfg.output_path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp_path = PathBuf::from(tmp_os);

    let bin = cfg
        .pg_dump_bin
        .as_deref()
        .unwrap_or_else(|| Path::new("pg_dump"));

    let output = Command::new(bin)
        .arg("--dbname")
        .arg(db_url)
        .arg("--file")
        .arg(&tmp_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|err| {
            let _ = fs::remove_file(&tmp_path);
            AppError::Internal(format!(
                "failed to spawn pg_dump binary '{}': {err}",
                bin.display()
            ))
        })?;

    if !output.status.success() {
        let _ = fs::remove_file(&tmp_path);
        let stderr_text = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Internal(format!(
            "pg_dump exited with status {}: {}",
            output.status,
            stderr_text.trim()
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(AppError::Internal(format!(
                "failed to set 0600 permissions on pg_dump temp file '{}': {err}",
                tmp_path.display()
            )));
        }
    }

    if let Err(err) = fs::rename(&tmp_path, &cfg.output_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::Internal(format!(
            "failed to atomically rename pg_dump temp file '{}' to '{}': {err}",
            tmp_path.display(),
            cfg.output_path.display()
        )));
    }

    let bytes = fs::read(&cfg.output_path).map_err(|err| {
        AppError::Internal(format!(
            "failed to read completed pg_dump backup '{}': {err}",
            cfg.output_path.display()
        ))
    })?;
    let size_bytes = bytes.len() as u64;
    let sha256 = sha256_hex(&bytes);

    Ok(PgDumpBackupReceipt {
        path: cfg.output_path.clone(),
        size_bytes,
        sha256,
    })
}

/// File paths governing an atomic binary replacement and rollback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinarySwapConfig {
    pub target_path: PathBuf,
    pub backup_path: PathBuf,
    pub staging_path: PathBuf,
}

impl BinarySwapConfig {
    /// Derives sibling `.bak` and `.staging` paths in the same directory as `target_path`
    /// so `rename(2)` stays atomic on the same filesystem.
    #[must_use]
    pub fn for_target(target_path: impl Into<PathBuf>) -> Self {
        let target_path = target_path.into();
        let mut backup_os = target_path.as_os_str().to_os_string();
        backup_os.push(".bak");
        let mut staging_os = target_path.as_os_str().to_os_string();
        staging_os.push(".staging");
        Self {
            target_path,
            backup_path: PathBuf::from(backup_os),
            staging_path: PathBuf::from(staging_os),
        }
    }
}

/// Verifies SHA-256 checksum and Ed25519 signature over `bytes` BEFORE touching the filesystem.
///
/// When `artifact_path` / `bytes` represents a gzipped `.tar.gz` archive (detected by gzip magic
/// `0x1f 0x8b` or `.tar.gz`/`.tgz` filename), safely unpacks the archive in memory and stages the
/// regular file matching `target_path`'s basename; otherwise stages raw executable `bytes`.
pub fn stage_and_verify_artifact_for_target(
    artifact_path: &Path,
    bytes: &[u8],
    expected_sha256: &str,
    public_key_b64: &str,
    signature_b64: &str,
    target_path: &Path,
    staging_path: &Path,
) -> Result<(), AppError> {
    // Cryptographic and integrity verification MUST succeed before touching the filesystem.
    verify_sha256(bytes, expected_sha256)?;
    verify_ed25519(public_key_b64, bytes, signature_b64)?;

    if is_gzip_tar_artifact(artifact_path, bytes) {
        let target_basename = target_path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.trim().is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "cannot determine target binary basename from '{}'",
                    target_path.display()
                ))
            })?;
        let extracted = extract_target_binary_from_tar_gz(bytes, target_basename)?;
        write_verified_staging_file(&extracted, staging_path)
    } else {
        write_verified_staging_file(bytes, staging_path)
    }
}

/// Verifies both SHA-256 checksum and Ed25519 signature BEFORE writing the artifact to
/// `staging_path` with executable permissions (`0755` on Unix).
pub fn stage_and_verify_artifact(
    bytes: &[u8],
    expected_sha256: &str,
    public_key_b64: &str,
    signature_b64: &str,
    staging_path: &Path,
) -> Result<(), AppError> {
    // Cryptographic and integrity verification MUST succeed before touching the filesystem.
    verify_sha256(bytes, expected_sha256)?;
    verify_ed25519(public_key_b64, bytes, signature_b64)?;
    write_verified_staging_file(bytes, staging_path)
}

fn write_verified_staging_file(bytes: &[u8], staging_path: &Path) -> Result<(), AppError> {
    if let Some(parent) = staging_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            AppError::Internal(format!(
                "failed to create staging parent directory '{}': {err}",
                parent.display()
            ))
        })?;
    }

    let write_res = (|| -> Result<(), AppError> {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(staging_path)
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed to open staging file '{}': {err}",
                    staging_path.display()
                ))
            })?;
        file.write_all(bytes).map_err(|err| {
            AppError::Internal(format!(
                "failed to write staging file '{}': {err}",
                staging_path.display()
            ))
        })?;
        file.sync_all().map_err(|err| {
            AppError::Internal(format!(
                "failed to sync staging file '{}': {err}",
                staging_path.display()
            ))
        })?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = fs::Permissions::from_mode(0o755);
            fs::set_permissions(staging_path, perms).map_err(|err| {
                AppError::Internal(format!(
                    "failed to set executable permissions on '{}': {err}",
                    staging_path.display()
                ))
            })?;
        }

        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(staging_path);
        return Err(err);
    }

    Ok(())
}

/// Backs up the existing `target_path` binary to `backup_path` (if present) and atomically
/// renames `staging_path` into `target_path`.
pub fn atomic_swap_binary(cfg: &BinarySwapConfig) -> Result<(), AppError> {
    if !cfg.staging_path.exists() {
        return Err(AppError::NotFound(format!(
            "staging binary '{}' does not exist",
            cfg.staging_path.display()
        )));
    }

    if let Some(parent) = cfg.target_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|err| {
            AppError::Internal(format!(
                "failed to create target parent directory '{}': {err}",
                parent.display()
            ))
        })?;
    }

    if cfg.target_path.exists() {
        if let Some(parent) = cfg.backup_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|err| {
                AppError::Internal(format!(
                    "failed to create backup parent directory '{}': {err}",
                    parent.display()
                ))
            })?;
        }
        fs::copy(&cfg.target_path, &cfg.backup_path).map_err(|err| {
            AppError::Internal(format!(
                "failed to back up '{}' to '{}': {err}",
                cfg.target_path.display(),
                cfg.backup_path.display()
            ))
        })?;
    }

    fs::rename(&cfg.staging_path, &cfg.target_path).map_err(|err| {
        AppError::Internal(format!(
            "failed to atomically rename '{}' to '{}': {err}",
            cfg.staging_path.display(),
            cfg.target_path.display()
        ))
    })?;

    Ok(())
}

/// Atomically restores `backup_path` back onto `target_path`.
pub fn rollback_binary(cfg: &BinarySwapConfig) -> Result<(), AppError> {
    if !cfg.backup_path.exists() {
        return Err(AppError::NotFound(format!(
            "backup binary '{}' does not exist",
            cfg.backup_path.display()
        )));
    }

    fs::rename(&cfg.backup_path, &cfg.target_path).map_err(|err| {
        AppError::Internal(format!(
            "failed to rollback '{}' from '{}': {err}",
            cfg.target_path.display(),
            cfg.backup_path.display()
        ))
    })?;

    Ok(())
}

/// Polls a `/healthz` endpoint until it returns HTTP `200 OK` or `timeout` elapses.
pub async fn probe_healthz(
    url: &str,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<(), AppError> {
    let parsed = validate_outbound_url(url, true)?;
    let interval = poll_interval.max(Duration::from_millis(10));
    let per_request_timeout = timeout
        .min(Duration::from_secs(5))
        .max(Duration::from_millis(100));

    let client = reqwest::Client::builder()
        .timeout(per_request_timeout)
        .build()
        .map_err(|err| AppError::Internal(format!("failed to build health probe client: {err}")))?;

    let deadline = Instant::now() + timeout;

    loop {
        let last_failure = match client.get(parsed.clone()).send().await {
            Ok(resp) if resp.status() == StatusCode::OK => {
                debug!(url = %parsed, "health probe succeeded with HTTP 200 OK");
                return Ok(());
            }
            Ok(resp) => {
                let failure = format!("HTTP {}", resp.status());
                debug!(url = %parsed, status = %resp.status(), "health probe not ready yet");
                failure
            }
            Err(err) => {
                let failure = err.to_string();
                debug!(url = %parsed, error = %err, "health probe attempt failed");
                failure
            }
        };

        let now = Instant::now();
        if now >= deadline {
            warn!(url = %parsed, last_failure = %last_failure, "health probe timed out");
            return Err(AppError::Internal(format!(
                "health probe '{parsed}' timed out after {:?}: {last_failure}",
                timeout
            )));
        }

        let remaining = deadline.saturating_duration_since(now);
        sleep(interval.min(remaining)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{generate_keypair, sha256_hex, sign_bytes};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    fn local_health_url(addr: std::net::SocketAddr) -> String {
        format!("{}://{addr}/healthz", "http")
    }

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Result<Self, std::io::Error> {
            let dir =
                std::env::temp_dir().join(format!("fdbase-updater-{prefix}-{}", Uuid::new_v4()));
            fs::create_dir_all(&dir)?;
            Ok(Self(dir))
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn pg_dump_rejects_invalid_urls_control_chars_and_traversal()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = TempDirGuard::new("pgdump-reject")?;
        let good_out = tmp.path().join("backup.sql");

        let bad_scheme = PgDumpBackupConfig {
            database_url: "mysql://user:pass@localhost/db".to_string(),
            output_path: good_out.clone(),
            pg_dump_bin: None,
        };
        assert!(matches!(
            run_pre_upgrade_pg_dump(&bad_scheme).await,
            Err(AppError::BadRequest(_))
        ));

        let newline_url = PgDumpBackupConfig {
            database_url: "postgres://user:pass@localhost/db\n;rm -rf /".to_string(),
            output_path: good_out.clone(),
            pg_dump_bin: None,
        };
        assert!(matches!(
            run_pre_upgrade_pg_dump(&newline_url).await,
            Err(AppError::BadRequest(_))
        ));

        let nul_url = PgDumpBackupConfig {
            database_url: "postgresql://user:pass@localhost/db\0extra".to_string(),
            output_path: good_out,
            pg_dump_bin: None,
        };
        assert!(matches!(
            run_pre_upgrade_pg_dump(&nul_url).await,
            Err(AppError::BadRequest(_))
        ));

        let traversal = PgDumpBackupConfig {
            database_url: "postgres://user:pass@localhost/db".to_string(),
            output_path: tmp.path().join("../escape.sql"),
            pg_dump_bin: None,
        };
        assert!(matches!(
            run_pre_upgrade_pg_dump(&traversal).await,
            Err(AppError::BadRequest(_))
        ));

        let empty_out = PgDumpBackupConfig {
            database_url: "postgres://user:pass@localhost/db".to_string(),
            output_path: PathBuf::new(),
            pg_dump_bin: None,
        };
        assert!(matches!(
            run_pre_upgrade_pg_dump(&empty_out).await,
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pg_dump_mock_script_writes_0600_atomic_backup_and_sha256_receipt()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDirGuard::new("pgdump-mock")?;
        let mock_bin = tmp.path().join("mock-pg-dump.sh");
        let expected_sql = b"-- fdbase pre-upgrade dump\nSELECT 1;\n";

        let script = r#"#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --file)
      out="$2"
      shift 2
      ;;
    --dbname)
      shift 2
      ;;
    *)
      shift 1
      ;;
  esac
done
printf '%s\n%s\n' '-- fdbase pre-upgrade dump' 'SELECT 1;' > "$out"
"#;
        fs::write(&mock_bin, script)?;
        fs::set_permissions(&mock_bin, fs::Permissions::from_mode(0o755))?;

        let out_path = tmp.path().join("backups/pre-upgrade.sql");
        let cfg = PgDumpBackupConfig {
            database_url: "postgres://fdbase:secret@127.0.0.1:5436/fdbase".to_string(),
            output_path: out_path.clone(),
            pg_dump_bin: Some(mock_bin),
        };

        let receipt = run_pre_upgrade_pg_dump(&cfg).await?;
        assert_eq!(receipt.path, out_path);
        assert_eq!(receipt.size_bytes, expected_sql.len() as u64);
        assert_eq!(receipt.sha256, sha256_hex(expected_sql));
        assert_eq!(fs::read(&out_path)?, expected_sql);

        let mode = fs::metadata(&out_path)?.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert!(!tmp.path().join("backups/pre-upgrade.sql.tmp").exists());
        Ok(())
    }

    #[test]
    fn stage_rejects_bad_hash_or_signature_without_writing_file()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = TempDirGuard::new("stage-reject")?;
        let (secret_b64, public_b64) = generate_keypair();
        let payload = b"#!/bin/sh\necho v2\n";
        let sha = sha256_hex(payload);
        let sig = sign_bytes(&secret_b64, payload)?;
        let staging = tmp.path().join("fdbased.staging");

        // Bad SHA-256 must fail and must NOT create staging file.
        let bad_sha = "0".repeat(64);
        assert!(stage_and_verify_artifact(payload, &bad_sha, &public_b64, &sig, &staging).is_err());
        assert!(!staging.exists());

        // Wrong public key must fail and must NOT create staging file.
        let (_other_sec, other_pub) = generate_keypair();
        assert!(stage_and_verify_artifact(payload, &sha, &other_pub, &sig, &staging).is_err());
        assert!(!staging.exists());

        Ok(())
    }

    #[test]
    fn atomic_swap_and_rollback_preserve_contents_and_mode()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = TempDirGuard::new("swap-rollback")?;
        let target = tmp.path().join("fdbased");
        let cfg = BinarySwapConfig::for_target(&target);

        fs::write(&target, b"old-binary-v1")?;

        let (secret_b64, public_b64) = generate_keypair();
        let new_bytes = b"new-binary-v2";
        let sha = sha256_hex(new_bytes);
        let sig = sign_bytes(&secret_b64, new_bytes)?;

        stage_and_verify_artifact(new_bytes, &sha, &public_b64, &sig, &cfg.staging_path)?;
        assert!(cfg.staging_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cfg.staging_path)?.permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }

        atomic_swap_binary(&cfg)?;
        assert_eq!(fs::read(&cfg.target_path)?, new_bytes);
        assert_eq!(fs::read(&cfg.backup_path)?, b"old-binary-v1");
        assert!(!cfg.staging_path.exists());

        rollback_binary(&cfg)?;
        assert_eq!(fs::read(&cfg.target_path)?, b"old-binary-v1");
        assert!(!cfg.backup_path.exists());
        Ok(())
    }

    #[tokio::test]
    async fn probe_healthz_succeeds_on_200_and_triggers_rollback_on_timeout()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1) Spin up a tiny loopback TCP listener that returns 503 once, then 200 OK.
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server_task = tokio::spawn(async move {
            for attempt in 0..2u8 {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf).await;
                    let response = if attempt == 0 {
                        "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"
                    } else {
                        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                }
            }
        });

        let ok_url = local_health_url(addr);
        probe_healthz(&ok_url, Duration::from_secs(2), Duration::from_millis(30)).await?;
        let _ = server_task.await;

        // 2) Probe a dead/unhealthy endpoint -> timeout -> verify rollback restores v1.
        let dead_listener = TcpListener::bind("127.0.0.1:0").await?;
        let dead_addr = dead_listener.local_addr()?;
        drop(dead_listener);

        let tmp = TempDirGuard::new("probe-rollback")?;
        let target = tmp.path().join("fdbased");
        let cfg = BinarySwapConfig::for_target(&target);
        fs::write(&target, b"v1")?;

        let (secret_b64, public_b64) = generate_keypair();
        let v2 = b"v2-broken";
        let sha = sha256_hex(v2);
        let sig = sign_bytes(&secret_b64, v2)?;
        stage_and_verify_artifact(v2, &sha, &public_b64, &sig, &cfg.staging_path)?;
        atomic_swap_binary(&cfg)?;
        assert_eq!(fs::read(&cfg.target_path)?, v2);

        let dead_url = local_health_url(dead_addr);
        let probe_res = probe_healthz(
            &dead_url,
            Duration::from_millis(180),
            Duration::from_millis(40),
        )
        .await;
        assert!(probe_res.is_err());

        rollback_binary(&cfg)?;
        assert_eq!(fs::read(&cfg.target_path)?, b"v1");
        Ok(())
    }

    #[test]
    fn stage_and_swap_valid_tar_gz_and_reject_malicious_archives()
    -> Result<(), Box<dyn std::error::Error>> {
        use flate2::Compression;
        use flate2::write::GzEncoder;

        fn build_tar_gz(entries: &[(&str, tar::EntryType, &[u8], Option<&str>)]) -> Vec<u8> {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            {
                let mut builder = tar::Builder::new(&mut encoder);
                for (path, entry_type, content, link_target) in entries {
                    let mut header = tar::Header::new_gnu();
                    header.set_entry_type(*entry_type);
                    header.set_mode(0o755);
                    header.set_size(content.len() as u64);
                    if let Some(link) = link_target {
                        let _ = header.set_link_name(link);
                    }
                    header.set_cksum();
                    if *entry_type == tar::EntryType::Regular {
                        let _ = builder.append_data(&mut header, *path, *content);
                    } else {
                        let _ = builder.append_link(&mut header, *path, link_target.unwrap_or(""));
                    }
                }
                let _ = builder.finish();
            }
            encoder.finish().unwrap_or_default()
        }

        let tmp = TempDirGuard::new("targz-swap")?;
        let target = tmp.path().join("fdbased");
        let cfg = BinarySwapConfig::for_target(&target);
        fs::write(&target, b"old-v1")?;

        let (secret_b64, public_b64) = generate_keypair();

        // 1. Valid .tar.gz containing nested release/fdbased -> stages & swaps atomically.
        let new_bin = b"#!/bin/sh\necho fdbased-v2\n";
        let valid_tgz =
            build_tar_gz(&[("release/fdbased", tar::EntryType::Regular, new_bin, None)]);
        let sha = sha256_hex(&valid_tgz);
        let sig = sign_bytes(&secret_b64, &valid_tgz)?;
        let artifact_path = tmp.path().join("fdbased-v2.tar.gz");

        stage_and_verify_artifact_for_target(
            &artifact_path,
            &valid_tgz,
            &sha,
            &public_b64,
            &sig,
            &cfg.target_path,
            &cfg.staging_path,
        )?;
        atomic_swap_binary(&cfg)?;
        assert_eq!(fs::read(&cfg.target_path)?, new_bin);
        assert_eq!(fs::read(&cfg.backup_path)?, b"old-v1");

        // 2. Signed malicious .tar.gz with path traversal `../evil` -> fail-closed, no staging file.
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut raw_header = [0u8; 512];
            let name = b"../evil";
            raw_header[..name.len()].copy_from_slice(name);
            raw_header[100..108].copy_from_slice(b"0000755\0");
            raw_header[108..116].copy_from_slice(b"0000000\0");
            raw_header[116..124].copy_from_slice(b"0000000\0");
            raw_header[124..136].copy_from_slice(b"00000000004\0");
            raw_header[136..148].copy_from_slice(b"00000000000\0");
            raw_header[148..156].copy_from_slice(b"        ");
            raw_header[156] = b'0';
            let checksum: u32 = raw_header.iter().map(|&b| u32::from(b)).sum();
            let cksum_str = format!("{checksum:06o}\0 ");
            raw_header[148..156].copy_from_slice(cksum_str.as_bytes());
            enc.write_all(&raw_header)?;
            let mut data_block = [0u8; 512];
            data_block[..4].copy_from_slice(b"evil");
            enc.write_all(&data_block)?;
            enc.write_all(&[0u8; 1024])?;
        }
        let traversal_tgz = enc.finish()?;
        let t_sha = sha256_hex(&traversal_tgz);
        let t_sig = sign_bytes(&secret_b64, &traversal_tgz)?;
        let traversal_res = stage_and_verify_artifact_for_target(
            &artifact_path,
            &traversal_tgz,
            &t_sha,
            &public_b64,
            &t_sig,
            &cfg.target_path,
            &cfg.staging_path,
        );
        assert!(matches!(traversal_res, Err(AppError::Forbidden(_))));
        assert!(!cfg.staging_path.exists());

        // 3. Signed malicious .tar.gz with symlink -> fail-closed, no staging file.
        let symlink_tgz =
            build_tar_gz(&[("fdbased", tar::EntryType::Symlink, b"", Some("/etc/passwd"))]);
        let s_sha = sha256_hex(&symlink_tgz);
        let s_sig = sign_bytes(&secret_b64, &symlink_tgz)?;
        let symlink_res = stage_and_verify_artifact_for_target(
            &artifact_path,
            &symlink_tgz,
            &s_sha,
            &public_b64,
            &s_sig,
            &cfg.target_path,
            &cfg.staging_path,
        );
        assert!(matches!(symlink_res, Err(AppError::Forbidden(_))));
        assert!(!cfg.staging_path.exists());

        Ok(())
    }
}
