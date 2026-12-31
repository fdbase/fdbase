//! Consistent atomic backup and fail-closed restore engine for PostgreSQL 17 + local blobs.

pub mod archive;
pub mod pg;

use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};

use crate::db::{check_min_compatible_version, parse_semver};
use crate::vault::{MASTER_KEY_FILENAME, MasterVault};

use self::archive::{
    DEFAULT_MAX_ARCHIVE_BYTES, TempDirGuard, extract_archive_safely, pack_archive_atomically,
    resolve_archive_format, restore_blobs_atomically, stage_blobs, verify_sha256sums,
    write_sha256sums,
};
use self::pg::{
    backup_with_pg_dump, backup_with_sqlx_copy, find_binary_on_path, restore_with_pg_dump,
    restore_with_sqlx_copy, validate_postgres_url,
};

/// Current backup manifest format version.
pub const BACKUP_FORMAT_VERSION: u32 = 1;
const MANIFEST_FILENAME: &str = "manifest.json";

/// Database backup/restore engine selection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbBackupEngine {
    #[default]
    Auto,
    PgDump,
    SqlxCopy,
}

/// Backup archive compression format.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveFormat {
    #[default]
    Auto,
    TarZst,
    TarGz,
}

/// Options for [`create_backup`].
#[derive(Debug, Clone)]
pub struct BackupOptions {
    pub database_url: String,
    pub data_dir: PathBuf,
    pub migrations_dir: PathBuf,
    pub output_path: PathBuf,
    pub app_version: String,
    pub engine: DbBackupEngine,
    pub format: ArchiveFormat,
    pub pg_dump_bin: Option<PathBuf>,
    pub zstd_bin: Option<PathBuf>,
    pub require_vault: bool,
}

/// Options for [`restore_backup`].
#[derive(Debug, Clone)]
pub struct RestoreOptions {
    pub database_url: String,
    pub data_dir: PathBuf,
    pub migrations_dir: PathBuf,
    pub input_path: PathBuf,
    pub app_version: String,
    pub engine: DbBackupEngine,
    pub psql_bin: Option<PathBuf>,
    pub zstd_bin: Option<PathBuf>,
    pub allow_key_mismatch: bool,
    pub max_archive_bytes: Option<u64>,
}

/// Metadata manifest stored as `manifest.json` inside every backup archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format_version: u32,
    pub app_version: String,
    pub created_at: String,
    pub db_engine: String,
    pub schema_version: i32,
    pub min_compatible_version: String,
    pub vault_present: bool,
    pub vault_key_fingerprint: Option<String>,
    pub blob_count: usize,
    pub blob_bytes: u64,
    pub tables: Vec<String>,
}

/// JSON-serializable summary returned by [`create_backup`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupReport {
    pub output_path: PathBuf,
    pub archive_bytes: u64,
    pub format: ArchiveFormat,
    pub manifest: BackupManifest,
}

/// JSON-serializable summary returned by [`restore_backup`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreReport {
    pub input_path: PathBuf,
    pub db_engine: String,
    pub schema_version: i32,
    pub tables_restored: usize,
    pub blobs_restored: usize,
    pub blob_bytes_restored: u64,
    pub vault_verified: bool,
    pub manifest: BackupManifest,
}

/// Creates a consistent, checksummed, atomic backup archive containing PG17 state, local blobs
/// (never `.master.key`), `manifest.json`, and `SHA256SUMS`.
pub async fn create_backup(opts: &BackupOptions) -> Result<BackupReport, AppError> {
    validate_postgres_url(&opts.database_url)?;
    let _ = parse_semver(&opts.app_version)?;

    let key_path = opts.data_dir.join(MASTER_KEY_FILENAME);
    let (vault_present, vault_key_fingerprint) = if key_path.exists() {
        let vault = MasterVault::load_existing(&opts.data_dir)?;
        (true, Some(vault.key_fingerprint()))
    } else if opts.require_vault {
        return Err(AppError::Config(format!(
            "vault master key required for backup but not found at '{}'",
            key_path.display()
        )));
    } else {
        (false, None)
    };

    let staging = TempDirGuard::new("fdbase-backup-stage")?;
    let db_dir = staging.path().join("db");
    let blobs_dir = staging.path().join("blobs");

    let resolved_engine = match opts.engine {
        DbBackupEngine::PgDump => DbBackupEngine::PgDump,
        DbBackupEngine::SqlxCopy => DbBackupEngine::SqlxCopy,
        DbBackupEngine::Auto => {
            if opts.pg_dump_bin.is_some() || find_binary_on_path("pg_dump").is_some() {
                DbBackupEngine::PgDump
            } else {
                DbBackupEngine::SqlxCopy
            }
        }
    };

    let (db_engine_name, pg_meta) = match resolved_engine {
        DbBackupEngine::PgDump => (
            "pg_dump".to_string(),
            backup_with_pg_dump(
                &opts.database_url,
                &db_dir,
                opts.pg_dump_bin.as_deref(),
                &opts.app_version,
            )
            .await?,
        ),
        DbBackupEngine::SqlxCopy | DbBackupEngine::Auto => (
            "sqlx_copy".to_string(),
            backup_with_sqlx_copy(&opts.database_url, &db_dir, &opts.app_version).await?,
        ),
    };

    let (blob_count, blob_bytes) = stage_blobs(&opts.data_dir, &blobs_dir)?;

    let manifest = BackupManifest {
        format_version: BACKUP_FORMAT_VERSION,
        app_version: opts.app_version.clone(),
        created_at: Utc::now().to_rfc3339(),
        db_engine: db_engine_name,
        schema_version: pg_meta.schema_version,
        min_compatible_version: pg_meta.min_compatible_version,
        vault_present,
        vault_key_fingerprint,
        blob_count,
        blob_bytes,
        tables: pg_meta.tables,
    };

    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|err| AppError::Internal(format!("failed serializing backup manifest: {err}")))?;
    fs::write(staging.path().join(MANIFEST_FILENAME), manifest_json)
        .map_err(|err| AppError::Internal(format!("failed writing manifest.json: {err}")))?;

    write_sha256sums(staging.path())?;

    let format = resolve_archive_format(opts.format, &opts.output_path);
    let archive_bytes = pack_archive_atomically(
        staging.path(),
        &opts.output_path,
        format,
        opts.zstd_bin.as_deref(),
    )?;

    Ok(BackupReport {
        output_path: opts.output_path.clone(),
        archive_bytes,
        format,
        manifest,
    })
}

/// Restores a backup archive with strict fail-closed verification BEFORE touching PG17 or blobs:
/// 1. Safe archive extraction
/// 2. Bidirectional `SHA256SUMS` verification
/// 3. `manifest.json` format & `min_compatible_version` check
/// 4. `.master.key` fingerprint verification (unless `allow_key_mismatch`)
/// 5. Atomic PG17 restore
/// 6. Atomic `<data_dir>/blobs` restore
pub async fn restore_backup(opts: &RestoreOptions) -> Result<RestoreReport, AppError> {
    validate_postgres_url(&opts.database_url)?;
    let _ = parse_semver(&opts.app_version)?;

    let staging = TempDirGuard::new("fdbase-restore-stage")?;
    let max_bytes = opts.max_archive_bytes.unwrap_or(DEFAULT_MAX_ARCHIVE_BYTES);
    extract_archive_safely(
        &opts.input_path,
        staging.path(),
        opts.zstd_bin.as_deref(),
        max_bytes,
    )?;

    verify_sha256sums(staging.path())?;

    let manifest_raw = fs::read_to_string(staging.path().join(MANIFEST_FILENAME))
        .map_err(|err| AppError::Config(format!("missing or unreadable manifest.json: {err}")))?;
    let manifest: BackupManifest = serde_json::from_str(&manifest_raw)
        .map_err(|err| AppError::Config(format!("invalid manifest.json: {err}")))?;

    if manifest.format_version != BACKUP_FORMAT_VERSION {
        return Err(AppError::Config(format!(
            "unsupported backup format_version {} (expected {BACKUP_FORMAT_VERSION})",
            manifest.format_version
        )));
    }
    check_min_compatible_version(&opts.app_version, &manifest.min_compatible_version)?;

    let mut vault_verified = false;
    if manifest.vault_present && !opts.allow_key_mismatch {
        let vault = MasterVault::load_existing(&opts.data_dir).map_err(|err| {
            AppError::Config(format!(
                "backup contains vault-encrypted secrets, but master key is missing or invalid in '{}': {err}",
                opts.data_dir.display()
            ))
        })?;
        let actual_fp = vault.key_fingerprint();
        let expected_fp = manifest.vault_key_fingerprint.as_deref().ok_or_else(|| {
            AppError::Config(
                "backup manifest sets vault_present=true without vault_key_fingerprint".into(),
            )
        })?;
        if actual_fp != expected_fp {
            let actual_prefix = actual_fp.get(..12).unwrap_or(&actual_fp);
            let expected_prefix = expected_fp.get(..12).unwrap_or(expected_fp);
            return Err(AppError::Config(format!(
                "master key fingerprint mismatch (expected {expected_prefix}..., found {actual_prefix}...); refusing restore to protect encrypted secrets"
            )));
        }
        vault_verified = true;
    }

    let resolved_engine = match opts.engine {
        DbBackupEngine::Auto => match manifest.db_engine.as_str() {
            "pg_dump" => DbBackupEngine::PgDump,
            "sqlx_copy" => DbBackupEngine::SqlxCopy,
            other => {
                return Err(AppError::Config(format!(
                    "unsupported manifest db_engine '{other}'"
                )));
            }
        },
        explicit => explicit,
    };

    let db_dir = staging.path().join("db");
    let tables_restored = match resolved_engine {
        DbBackupEngine::PgDump => {
            restore_with_pg_dump(&opts.database_url, &db_dir, opts.psql_bin.as_deref()).await?;
            manifest.tables.len()
        }
        DbBackupEngine::SqlxCopy | DbBackupEngine::Auto => {
            restore_with_sqlx_copy(
                &opts.database_url,
                &opts.migrations_dir,
                &opts.app_version,
                &db_dir,
            )
            .await?
        }
    };

    let (blobs_restored, blob_bytes_restored) =
        restore_blobs_atomically(&staging.path().join("blobs"), &opts.data_dir)?;

    Ok(RestoreReport {
        input_path: opts.input_path.clone(),
        db_engine: manifest.db_engine.clone(),
        schema_version: manifest.schema_version,
        tables_restored,
        blobs_restored,
        blob_bytes_restored,
        vault_verified,
        manifest,
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::db::{DEFAULT_CLI_DB_MAX_CONNS, DbPool, resolve_test_database_url};
    use crate::vault::SecretStore;
    use fdbase_proto::{OrgId, SecretScopeType};
    use uuid::Uuid;

    #[cfg(unix)]
    fn write_executable_script(path: &Path, body: &str) -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, body)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_pg_dump_and_psql_roundtrip_and_fail_closed_key_mismatch()
    -> Result<(), Box<dyn std::error::Error>> {
        let work = TempDirGuard::new("fdbase-mock-pg-test")?;
        let data_dir = work.path().join("data");
        fs::create_dir_all(data_dir.join("blobs/sub"))?;
        let _vault = MasterVault::load_or_create(&data_dir)?;
        fs::write(data_dir.join("blobs/sub/file.txt"), b"blob-content-123")?;

        let mock_pg_dump = work.path().join("mock_pg_dump.sh");
        write_executable_script(
            &mock_pg_dump,
            r#"#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--file" ]; then
    shift
    out="$1"
  fi
  shift
done
printf '%s\n' "-- mock pg_dump output" > "$out"
"#,
        )?;

        let psql_marker = work.path().join("psql_invoked.txt");
        let mock_psql = work.path().join("mock_psql.sh");
        write_executable_script(
            &mock_psql,
            &format!("#!/bin/sh\necho invoked >> \"{}\"\n", psql_marker.display()),
        )?;

        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");

        // Test .tar.gz and (if zstd is on PATH) .tar.zst.
        let mut archive_names = vec!["backup.tar.gz"];
        if find_binary_on_path("zstd").is_some() {
            archive_names.push("backup.tar.zst");
        }

        for name in archive_names {
            let archive_path = work.path().join(name);
            let backup_report = create_backup(&BackupOptions {
                database_url: "postgres://mock@127.0.0.1:1/mockdb".into(),
                data_dir: data_dir.clone(),
                migrations_dir: migrations_dir.clone(),
                output_path: archive_path.clone(),
                app_version: "0.1.0".into(),
                engine: DbBackupEngine::PgDump,
                format: ArchiveFormat::Auto,
                pg_dump_bin: Some(mock_pg_dump.clone()),
                zstd_bin: None,
                require_vault: true,
            })
            .await?;
            assert!(backup_report.manifest.vault_present);
            assert_eq!(backup_report.manifest.blob_count, 1);

            // Wrong .master.key MUST fail closed BEFORE running mock psql or touching blobs.
            let wrong_data_dir = work.path().join(format!("wrong-{name}"));
            let _wrong_vault = MasterVault::load_or_create(&wrong_data_dir)?;
            fs::create_dir_all(wrong_data_dir.join("blobs"))?;
            fs::write(wrong_data_dir.join("blobs/keep.txt"), b"untouched")?;
            let _ = fs::remove_file(&psql_marker);

            let mismatch_res = restore_backup(&RestoreOptions {
                database_url: "postgres://mock@127.0.0.1:1/mockdb".into(),
                data_dir: wrong_data_dir.clone(),
                migrations_dir: migrations_dir.clone(),
                input_path: archive_path.clone(),
                app_version: "0.1.0".into(),
                engine: DbBackupEngine::Auto,
                psql_bin: Some(mock_psql.clone()),
                zstd_bin: None,
                allow_key_mismatch: false,
                max_archive_bytes: None,
            })
            .await;
            assert!(matches!(mismatch_res, Err(AppError::Config(_))));
            assert!(
                !psql_marker.exists(),
                "mock psql must not run on key mismatch"
            );
            assert_eq!(
                fs::read(wrong_data_dir.join("blobs/keep.txt"))?,
                b"untouched"
            );

            // Matching .master.key succeeds and restores blobs.
            let restore_data_dir = work.path().join(format!("restore-{name}"));
            fs::create_dir_all(&restore_data_dir)?;
            fs::copy(
                data_dir.join(MASTER_KEY_FILENAME),
                restore_data_dir.join(MASTER_KEY_FILENAME),
            )?;
            let restore_report = restore_backup(&RestoreOptions {
                database_url: "postgres://mock@127.0.0.1:1/mockdb".into(),
                data_dir: restore_data_dir.clone(),
                migrations_dir: migrations_dir.clone(),
                input_path: archive_path,
                app_version: "0.1.0".into(),
                engine: DbBackupEngine::Auto,
                psql_bin: Some(mock_psql.clone()),
                zstd_bin: None,
                allow_key_mismatch: false,
                max_archive_bytes: None,
            })
            .await?;
            assert!(restore_report.vault_verified);
            assert!(psql_marker.exists());
            assert_eq!(
                fs::read(restore_data_dir.join("blobs/sub/file.txt"))?,
                b"blob-content-123"
            );
        }

        Ok(())
    }

    #[tokio::test]
    async fn pg17_sqlx_copy_backup_and_restore_roundtrip_with_vault_and_blobs()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let work = TempDirGuard::new("fdbase-pg17-backup-rt")?;
        let data_dir = work.path().join("data");
        fs::create_dir_all(data_dir.join("blobs/org"))?;
        let vault = MasterVault::load_or_create(&data_dir)?;
        let blob_path = data_dir.join("blobs/org/sample.bin");
        fs::write(&blob_path, b"golden-blob-bytes-999")?;

        let org_id = OrgId::new();
        let slug = format!("backup-rt-{}", Uuid::new_v4().simple());
        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Backup Roundtrip Org")
            .execute(db.pool())
            .await?;

        let store = SecretStore::new(db.clone(), vault.clone());
        let secret_id = store
            .upsert_secret(
                org_id,
                SecretScopeType::Org,
                None,
                "backup_test_key",
                b"super-secret-roundtrip-value",
                None,
            )
            .await?;

        let archive_path = work.path().join("pg17-backup.tar.gz");
        let backup_report = create_backup(&BackupOptions {
            database_url: database_url.clone(),
            data_dir: data_dir.clone(),
            migrations_dir: migrations_dir.clone(),
            output_path: archive_path.clone(),
            app_version: "0.1.0".into(),
            engine: DbBackupEngine::SqlxCopy,
            format: ArchiveFormat::TarGz,
            pg_dump_bin: None,
            zstd_bin: None,
            require_vault: true,
        })
        .await?;
        assert_eq!(backup_report.manifest.db_engine, "sqlx_copy");
        assert!(backup_report.manifest.vault_present);
        assert_eq!(backup_report.manifest.blob_count, 1);

        // Wipe the secret + org + blob to prove restore recovers them.
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        fs::write(&blob_path, b"corrupted-local-blob")?;

        // Mismatched key MUST fail closed BEFORE touching DB or blobs.
        let bad_dir = work.path().join("bad-key-dir");
        let _bad_vault = MasterVault::load_or_create(&bad_dir)?;
        fs::create_dir_all(bad_dir.join("blobs"))?;
        fs::write(bad_dir.join("blobs/sentinel.txt"), b"still-here")?;
        let bad_res = restore_backup(&RestoreOptions {
            database_url: database_url.clone(),
            data_dir: bad_dir.clone(),
            migrations_dir: migrations_dir.clone(),
            input_path: archive_path.clone(),
            app_version: "0.1.0".into(),
            engine: DbBackupEngine::Auto,
            psql_bin: None,
            zstd_bin: None,
            allow_key_mismatch: false,
            max_archive_bytes: None,
        })
        .await;
        assert!(matches!(bad_res, Err(AppError::Config(_))));
        assert_eq!(fs::read(bad_dir.join("blobs/sentinel.txt"))?, b"still-here");
        // Deleted org must still be absent because restore aborted before DB step.
        assert!(store.get_secret_plaintext(org_id, secret_id).await.is_err());

        // Restore with matching .master.key recovers both PG17 Vault ciphertext and blob bytes.
        let restore_report = restore_backup(&RestoreOptions {
            database_url: database_url.clone(),
            data_dir: data_dir.clone(),
            migrations_dir: migrations_dir.clone(),
            input_path: archive_path,
            app_version: "0.1.0".into(),
            engine: DbBackupEngine::Auto,
            psql_bin: None,
            zstd_bin: None,
            allow_key_mismatch: false,
            max_archive_bytes: None,
        })
        .await?;
        assert!(restore_report.vault_verified);
        assert_eq!(restore_report.blobs_restored, 1);

        let recovered_secret = store.get_secret_plaintext(org_id, secret_id).await?;
        assert_eq!(recovered_secret, b"super-secret-roundtrip-value");
        assert_eq!(fs::read(&blob_path)?, b"golden-blob-bytes-999");

        // Clean up temporary test org.
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
