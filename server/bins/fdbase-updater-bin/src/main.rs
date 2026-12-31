//! Standalone CLI executor for FDBase Ed25519 signing, verification, and atomic binary updates.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use clap::{Parser, Subcommand};
use fdbase_proto::AppError;
use fdbase_updater::{
    BinarySwapConfig, KeyRing, ManifestVerifyPolicy, PgDumpBackupConfig, UpdaterService,
    atomic_swap_binary, encode_spki_pem, generate_keypair, key_fingerprint_sha256, probe_healthz,
    rollback_binary, run_pre_upgrade_pg_dump, sha256_hex, sign_bytes,
    stage_and_verify_artifact_for_target, verify_and_parse_signed_manifest, verify_ed25519,
    verify_sha256,
};
use serde_json::json;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "fdbase-updater",
    version,
    about = "Standalone atomic updater executor for fdbased"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Print updater version metadata.
    Version,

    /// Generate an Ed25519 release signing keypair (`release.secret` 0600 + `release.pub` + `release.pub.pem`).
    Keygen {
        /// Directory where `release.secret`, `release.pub`, and `release.pub.pem` will be written.
        #[arg(long)]
        out_dir: PathBuf,
    },

    /// Compute SHA-256 and Ed25519 signature for a release artifact.
    Sign {
        /// Path to the base64-encoded Ed25519 secret key file.
        #[arg(long)]
        secret_key: PathBuf,
        /// Path to the artifact file to sign.
        #[arg(long)]
        file: PathBuf,
    },

    /// Verify SHA-256 digest and Ed25519 signature for an artifact.
    Verify {
        /// Path to the Ed25519 public key file (raw base64 or SPKI PEM).
        #[arg(long)]
        public_key: PathBuf,
        /// Path to the artifact file to verify.
        #[arg(long)]
        file: PathBuf,
        /// Expected lowercase/uppercase hex SHA-256 digest.
        #[arg(long)]
        sha256: String,
        /// Base64-encoded Ed25519 signature.
        #[arg(long)]
        signature: String,
    },

    /// Verify a detached Ed25519 signature over a release manifest BEFORE parsing JSON.
    VerifyManifest {
        /// Path to the raw release manifest JSON file.
        #[arg(long)]
        manifest: PathBuf,
        /// Path to the detached base64 Ed25519 `.sig` file.
        #[arg(long)]
        sig: PathBuf,
        /// Path to the Ed25519 public key file (raw base64 or SPKI PEM).
        #[arg(long)]
        public_key: PathBuf,
        /// Minimum accepted monotonic release sequence number (anti-rollback).
        #[arg(long, default_value_t = 0)]
        min_seq: u64,
        /// Revoked key IDs or SHA-256 fingerprints to reject (may be repeated).
        #[arg(long = "revoked-key-id")]
        revoked_key_ids: Vec<String>,
    },

    /// Check a remote release manifest URL for a newer version.
    Check {
        /// Remote HTTPS/HTTP manifest URL.
        #[arg(long)]
        manifest_url: String,
        /// Currently running semantic version (e.g. `0.1.0`).
        #[arg(long)]
        current_version: String,
    },

    /// Verify, optionally run pre-upgrade `pg_dump`, atomically swap a target binary,
    /// and optionally probe `/healthz` with automatic rollback.
    Apply {
        /// Path to the target binary to replace.
        #[arg(long)]
        target: PathBuf,
        /// Path to the candidate artifact file.
        #[arg(long)]
        artifact: PathBuf,
        /// Expected SHA-256 hex digest of the artifact.
        #[arg(long)]
        sha256: String,
        /// Path to the Ed25519 public key file (raw base64 or SPKI PEM).
        #[arg(long)]
        public_key: PathBuf,
        /// Base64-encoded Ed25519 signature of the artifact.
        #[arg(long)]
        signature: String,
        /// Optional `/healthz` URL to verify after swapping; failure triggers automatic rollback.
        #[arg(long)]
        health_url: Option<String>,
        /// Timeout in seconds when probing `--health-url`.
        #[arg(long, default_value_t = 30)]
        health_timeout_secs: u64,
        /// Optional PostgreSQL connection URL for pre-upgrade `pg_dump` backup.
        #[arg(long)]
        pg_dump_url: Option<String>,
        /// Output file path for pre-upgrade `pg_dump` backup (required when `--pg-dump-url` is set).
        #[arg(long)]
        pg_dump_out: Option<PathBuf>,
        /// Optional custom path to the `pg_dump` binary.
        #[arg(long)]
        pg_dump_bin: Option<PathBuf>,
    },

    /// Atomically restore a target binary from its backup file.
    Rollback {
        /// Path to the target binary to restore.
        #[arg(long)]
        target: PathBuf,
        /// Path to the backup binary file.
        #[arg(long)]
        backup: PathBuf,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();

    let cli = Cli::parse();
    match run(cli.command).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run(command: Command) -> Result<(), AppError> {
    match command {
        Command::Version => {
            println!("fdbase-updater {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Command::Keygen { out_dir } => cmd_keygen(&out_dir),
        Command::Sign { secret_key, file } => cmd_sign(&secret_key, &file),
        Command::Verify {
            public_key,
            file,
            sha256,
            signature,
        } => cmd_verify(&public_key, &file, &sha256, &signature),
        Command::VerifyManifest {
            manifest,
            sig,
            public_key,
            min_seq,
            revoked_key_ids,
        } => cmd_verify_manifest(&manifest, &sig, &public_key, min_seq, &revoked_key_ids),
        Command::Check {
            manifest_url,
            current_version,
        } => cmd_check(&manifest_url, &current_version).await,
        Command::Apply {
            target,
            artifact,
            sha256,
            public_key,
            signature,
            health_url,
            health_timeout_secs,
            pg_dump_url,
            pg_dump_out,
            pg_dump_bin,
        } => {
            let pg_dump = resolve_pg_dump_config(pg_dump_url, pg_dump_out, pg_dump_bin)?;
            cmd_apply(
                &target,
                &artifact,
                &sha256,
                &public_key,
                &signature,
                health_url.as_deref(),
                health_timeout_secs,
                pg_dump.as_ref(),
            )
            .await
        }
        Command::Rollback { target, backup } => cmd_rollback(&target, &backup),
    }
}

fn resolve_pg_dump_config(
    pg_dump_url: Option<String>,
    pg_dump_out: Option<PathBuf>,
    pg_dump_bin: Option<PathBuf>,
) -> Result<Option<PgDumpBackupConfig>, AppError> {
    match (pg_dump_url, pg_dump_out) {
        (None, None) => Ok(None),
        (Some(database_url), Some(output_path)) => Ok(Some(PgDumpBackupConfig {
            database_url,
            output_path,
            pg_dump_bin,
        })),
        _ => Err(AppError::BadRequest(
            "--pg-dump-url and --pg-dump-out must both be provided together".into(),
        )),
    }
}

fn cmd_keygen(out_dir: &Path) -> Result<(), AppError> {
    fs::create_dir_all(out_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed to create key output directory '{}': {err}",
            out_dir.display()
        ))
    })?;

    let (secret_b64, public_b64) = generate_keypair();
    let public_pem = encode_spki_pem(&public_b64)?;
    let fingerprint = key_fingerprint_sha256(&public_b64)?;

    let secret_path = out_dir.join("release.secret");
    let public_path = out_dir.join("release.pub");
    let public_pem_path = out_dir.join("release.pub.pem");

    write_secret_file(&secret_path, &format!("{secret_b64}\n"))?;
    fs::write(&public_path, format!("{public_b64}\n")).map_err(|err| {
        AppError::Internal(format!(
            "failed to write public key '{}': {err}",
            public_path.display()
        ))
    })?;
    fs::write(&public_pem_path, &public_pem).map_err(|err| {
        AppError::Internal(format!(
            "failed to write SPKI PEM public key '{}': {err}",
            public_pem_path.display()
        ))
    })?;

    print_json(&json!({
        "secret_key_path": secret_path,
        "public_key_path": public_path,
        "public_key_pem_path": public_pem_path,
        "public_key_b64": public_b64,
        "key_fingerprint_sha256": fingerprint,
    }))
}

fn write_secret_file(path: &Path, content: &str) -> Result<(), AppError> {
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(path).map_err(|err| {
        AppError::Internal(format!(
            "failed to create secret key file '{}': {err}",
            path.display()
        ))
    })?;
    file.write_all(content.as_bytes()).map_err(|err| {
        AppError::Internal(format!(
            "failed to write secret key file '{}': {err}",
            path.display()
        ))
    })?;
    file.sync_all().map_err(|err| {
        AppError::Internal(format!(
            "failed to sync secret key file '{}': {err}",
            path.display()
        ))
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            AppError::Internal(format!(
                "failed to enforce 0600 permissions on '{}': {err}",
                path.display()
            ))
        })?;
    }

    Ok(())
}

fn cmd_sign(secret_key_path: &Path, file_path: &Path) -> Result<(), AppError> {
    let secret_key_b64 = read_trimmed_text(secret_key_path, "secret key")?;
    let bytes = read_binary(file_path, "artifact")?;
    let sha256 = sha256_hex(&bytes);
    let signature_b64 = sign_bytes(&secret_key_b64, &bytes)?;
    let size_bytes = bytes.len() as u64;

    print_json(&json!({
        "sha256": sha256,
        "signature_b64": signature_b64,
        "size_bytes": size_bytes,
    }))
}

fn cmd_verify(
    public_key_path: &Path,
    file_path: &Path,
    expected_sha256: &str,
    signature_b64: &str,
) -> Result<(), AppError> {
    let public_key = read_trimmed_text(public_key_path, "public key")?;
    let bytes = read_binary(file_path, "artifact")?;

    verify_sha256(&bytes, expected_sha256)?;
    verify_ed25519(&public_key, &bytes, signature_b64)?;

    print_json(&json!({
        "verified": true,
        "sha256": sha256_hex(&bytes),
        "size_bytes": bytes.len() as u64,
    }))
}

fn cmd_verify_manifest(
    manifest_path: &Path,
    sig_path: &Path,
    public_key_path: &Path,
    min_seq: u64,
    revoked_key_ids: &[String],
) -> Result<(), AppError> {
    let raw_manifest = read_binary(manifest_path, "manifest")?;
    let detached_sig = read_trimmed_text(sig_path, "signature")?;
    let public_key = read_trimmed_text(public_key_path, "public key")?;
    let fingerprint = key_fingerprint_sha256(&public_key)?;

    let keyring = KeyRing::from_single_key(fingerprint, &public_key)
        .with_revoked_key_ids(revoked_key_ids.iter().cloned());
    let policy = ManifestVerifyPolicy {
        min_seq,
        ..ManifestVerifyPolicy::default()
    };

    let manifest =
        verify_and_parse_signed_manifest(&raw_manifest, &detached_sig, &keyring, &policy)?;

    print_json(&json!({
        "verified": true,
        "version": manifest.version,
        "channel": manifest.channel,
        "seq": manifest.seq,
        "key_id": manifest.key_id,
        "expires_at": manifest.expires_at,
        "artifacts_count": manifest.artifacts.len(),
    }))
}

async fn cmd_check(manifest_url: &str, current_version: &str) -> Result<(), AppError> {
    let service = UpdaterService::new(current_version)?.with_manifest_url(manifest_url);
    let response = service.check_for_updates().await?;
    let pretty = serde_json::to_string_pretty(&response)
        .map_err(|err| AppError::Internal(format!("failed to serialize JSON output: {err}")))?;
    println!("{pretty}");
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn cmd_apply(
    target: &Path,
    artifact: &Path,
    expected_sha256: &str,
    public_key_path: &Path,
    signature_b64: &str,
    health_url: Option<&str>,
    health_timeout_secs: u64,
    pg_dump_cfg: Option<&PgDumpBackupConfig>,
) -> Result<(), AppError> {
    let public_key = read_trimmed_text(public_key_path, "public key")?;
    let bytes = read_binary(artifact, "artifact")?;
    let cfg = BinarySwapConfig::for_target(target);

    stage_and_verify_artifact_for_target(
        artifact,
        &bytes,
        expected_sha256,
        &public_key,
        signature_b64,
        &cfg.target_path,
        &cfg.staging_path,
    )?;

    let pg_dump_receipt = if let Some(dump_cfg) = pg_dump_cfg {
        Some(run_pre_upgrade_pg_dump(dump_cfg).await?)
    } else {
        None
    };

    atomic_swap_binary(&cfg)?;

    if let Some(url) = health_url {
        let timeout = Duration::from_secs(health_timeout_secs.max(1));
        if let Err(probe_err) = probe_healthz(url, timeout, Duration::from_millis(500)).await {
            let rollback_outcome = rollback_binary(&cfg);
            return match rollback_outcome {
                Ok(()) => Err(AppError::Internal(format!(
                    "health probe failed ({probe_err}); automatically rolled back '{}'",
                    cfg.target_path.display()
                ))),
                Err(rb_err) => Err(AppError::Internal(format!(
                    "health probe failed ({probe_err}) and automatic rollback also failed ({rb_err})"
                ))),
            };
        }
    }

    print_json(&json!({
        "status": "succeeded",
        "target": cfg.target_path,
        "backup": cfg.backup_path,
        "health_verified": health_url.is_some(),
        "pg_dump_backup": pg_dump_receipt.map(|r| json!({
            "path": r.path,
            "size_bytes": r.size_bytes,
            "sha256": r.sha256,
        })),
    }))
}

fn cmd_rollback(target: &Path, backup: &Path) -> Result<(), AppError> {
    let mut cfg = BinarySwapConfig::for_target(target);
    cfg.backup_path = backup.to_path_buf();
    rollback_binary(&cfg)?;

    print_json(&json!({
        "status": "rolled_back",
        "target": cfg.target_path,
    }))
}

fn read_trimmed_text(path: &Path, label: &str) -> Result<String, AppError> {
    let text = fs::read_to_string(path).map_err(|err| {
        AppError::BadRequest(format!(
            "failed to read {label} file '{}': {err}",
            path.display()
        ))
    })?;
    Ok(text.trim().to_string())
}

fn read_binary(path: &Path, label: &str) -> Result<Vec<u8>, AppError> {
    fs::read(path).map_err(|err| {
        AppError::BadRequest(format!(
            "failed to read {label} file '{}': {err}",
            path.display()
        ))
    })
}

fn print_json(value: &serde_json::Value) -> Result<(), AppError> {
    let pretty = serde_json::to_string_pretty(value)
        .map_err(|err| AppError::Internal(format!("failed to serialize JSON output: {err}")))?;
    println!("{pretty}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> Result<PathBuf, std::io::Error> {
        let dir =
            std::env::temp_dir().join(format!("fdbase-updater-bin-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[tokio::test]
    async fn cli_keygen_sign_verify_apply_and_rollback_e2e()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = temp_dir("e2e")?;
        let keys_dir = dir.join("keys");
        cmd_keygen(&keys_dir)?;

        let secret_path = keys_dir.join("release.secret");
        let pub_path = keys_dir.join("release.pub");
        let pub_pem_path = keys_dir.join("release.pub.pem");
        assert!(secret_path.exists());
        assert!(pub_path.exists());
        assert!(pub_pem_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&secret_path)?.permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let target = dir.join("fdbased");
        let artifact = dir.join("fdbased-v2");
        fs::write(&target, b"binary-v1")?;
        fs::write(&artifact, b"binary-v2")?;

        let secret_b64 = read_trimmed_text(&secret_path, "secret")?;
        let bytes = read_binary(&artifact, "artifact")?;
        let sha = sha256_hex(&bytes);
        let sig = sign_bytes(&secret_b64, &bytes)?;

        // Verify works with both raw base64 and SPKI PEM.
        cmd_verify(&pub_path, &artifact, &sha, &sig)?;
        cmd_verify(&pub_pem_path, &artifact, &sha, &sig)?;

        // Verify-manifest works pre-parse with SPKI PEM and rejects revoked key.
        let manifest_path = dir.join("release.json");
        let sig_path = dir.join("release.json.sig");
        let manifest_json = serde_json::to_vec(&json!({
            "version": "0.3.0-rc.1",
            "channel": "stable",
            "min_compatible_version": "0.1.0",
            "published_at": "2026-06-01T00:00:00Z",
            "seq": 4,
            "notes_md": "RC 1",
            "artifacts": []
        }))?;
        let manifest_sig = sign_bytes(&secret_b64, &manifest_json)?;
        fs::write(&manifest_path, &manifest_json)?;
        fs::write(&sig_path, &manifest_sig)?;

        cmd_verify_manifest(&manifest_path, &sig_path, &pub_pem_path, 4, &[])?;
        assert!(matches!(
            cmd_verify_manifest(&manifest_path, &sig_path, &pub_pem_path, 5, &[]),
            Err(AppError::Forbidden(_))
        ));

        let pub_pem = read_trimmed_text(&pub_pem_path, "public key")?;
        let fp = key_fingerprint_sha256(&pub_pem)?;
        assert!(matches!(
            cmd_verify_manifest(&manifest_path, &sig_path, &pub_pem_path, 4, &[fp]),
            Err(AppError::Forbidden(_))
        ));

        cmd_apply(&target, &artifact, &sha, &pub_pem_path, &sig, None, 5, None).await?;
        assert_eq!(fs::read(&target)?, b"binary-v2");

        let backup = BinarySwapConfig::for_target(&target).backup_path;
        assert_eq!(fs::read(&backup)?, b"binary-v1");

        cmd_rollback(&target, &backup)?;
        assert_eq!(fs::read(&target)?, b"binary-v1");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
