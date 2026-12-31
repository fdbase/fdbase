//! Thin CLI wrappers for `migrate`, `backup`, `restore`, and `ops doctor`.

use std::env;
use std::path::PathBuf;

use clap::{Args, Subcommand, ValueEnum};
use fdbase_platform::BlobBackend;
use fdbase_platform::backup::{
    ArchiveFormat, BackupOptions, DbBackupEngine, RestoreOptions, create_backup, restore_backup,
};
use fdbase_platform::db::{DEFAULT_CLI_DB_MAX_CONNS, DbPool};
use fdbase_platform::ops::{OpsDoctorOptions, run_ops_doctor};
use fdbase_proto::AppError;
use serde_json::json;

const DEFAULT_DATA_DIR: &str = "./data";
const DEFAULT_MIGRATIONS_DIR: &str = "./migrations";

/// Database backup/restore engine selector exposed on the CLI.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, ValueEnum)]
pub enum PgMode {
    #[default]
    Auto,
    PgDump,
    SqlxCopy,
}

impl From<PgMode> for DbBackupEngine {
    fn from(mode: PgMode) -> Self {
        match mode {
            PgMode::Auto => Self::Auto,
            PgMode::PgDump => Self::PgDump,
            PgMode::SqlxCopy => Self::SqlxCopy,
        }
    }
}

/// Subcommands under `fdbase-cli migrate`.
#[derive(Debug, Subcommand)]
pub enum MigrateCommand {
    /// Inspect PostgreSQL schema version and pending migration files.
    Status(MigrateArgs),
    /// Apply all pending SQL migrations idempotently under an advisory lock.
    Up(MigrateArgs),
}

/// Shared flags for `migrate status` and `migrate up`.
#[derive(Debug, Args)]
pub struct MigrateArgs {
    /// PostgreSQL connection URL (falls back to `DATABASE_URL`).
    #[arg(long)]
    pub database_url: Option<String>,
    /// Path to SQL migrations directory (falls back to `FDBASE_MIGRATIONS_DIR`, default `./migrations`).
    #[arg(long)]
    pub migrations_dir: Option<PathBuf>,
    /// Emit machine-readable JSON output.
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

/// Flags for `fdbase-cli backup`.
#[derive(Debug, Args)]
pub struct BackupArgs {
    /// Output archive path (`.tar.zst` or `.tar.gz`).
    #[arg(long)]
    pub out: PathBuf,
    /// PostgreSQL connection URL (falls back to `DATABASE_URL`).
    #[arg(long)]
    pub database_url: Option<String>,
    /// Local data directory containing `blobs/` and `.master.key` (falls back to `FDBASE_DATA_DIR`, default `./data`).
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// Path to SQL migrations directory (falls back to `FDBASE_MIGRATIONS_DIR`, default `./migrations`).
    #[arg(long)]
    pub migrations_dir: Option<PathBuf>,
    /// PostgreSQL dump engine (`auto`, `pg-dump`, or `sqlx-copy`).
    #[arg(long, value_enum, default_value_t = PgMode::Auto)]
    pub pg_mode: PgMode,
    /// Explicit path to `pg_dump` binary (falls back to `FDBASE_PG_DUMP_BIN`).
    #[arg(long)]
    pub pg_dump_bin: Option<PathBuf>,
    /// Explicit path to `zstd` binary (falls back to `FDBASE_ZSTD_BIN`).
    #[arg(long)]
    pub zstd_bin: Option<PathBuf>,
    /// Fail if `<data_dir>/.master.key` is absent.
    #[arg(long, default_value_t = false)]
    pub require_vault: bool,
    /// Emit machine-readable JSON output.
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

/// Flags for `fdbase-cli restore`.
#[derive(Debug, Args)]
pub struct RestoreArgs {
    /// Input backup archive path (`.tar.zst` or `.tar.gz`).
    #[arg(long = "in", alias = "input")]
    pub input: PathBuf,
    /// PostgreSQL connection URL (falls back to `DATABASE_URL`).
    #[arg(long)]
    pub database_url: Option<String>,
    /// Local data directory containing `blobs/` and `.master.key` (falls back to `FDBASE_DATA_DIR`, default `./data`).
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// Path to SQL migrations directory (falls back to `FDBASE_MIGRATIONS_DIR`, default `./migrations`).
    #[arg(long)]
    pub migrations_dir: Option<PathBuf>,
    /// PostgreSQL restore engine (`auto`, `pg-dump`, or `sqlx-copy`).
    #[arg(long, value_enum, default_value_t = PgMode::Auto)]
    pub pg_mode: PgMode,
    /// Explicit path to `psql` binary (falls back to `FDBASE_PSQL_BIN`).
    #[arg(long)]
    pub psql_bin: Option<PathBuf>,
    /// Explicit path to `zstd` binary (falls back to `FDBASE_ZSTD_BIN`).
    #[arg(long)]
    pub zstd_bin: Option<PathBuf>,
    /// Bypass `.master.key` fingerprint check during restore.
    #[arg(long, default_value_t = false)]
    pub allow_key_mismatch: bool,
    /// Emit machine-readable JSON output.
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

/// Subcommands under `fdbase-cli ops`.
#[derive(Debug, Subcommand)]
pub enum OpsCommand {
    /// Run unified deployment diagnostics (config, postgres, migrations, master_key, blob_store, external_tools).
    Doctor(OpsDoctorArgs),
}

/// Flags for `fdbase-cli ops doctor`.
#[derive(Debug, Args)]
pub struct OpsDoctorArgs {
    /// PostgreSQL connection URL (falls back to `DATABASE_URL`).
    #[arg(long)]
    pub database_url: Option<String>,
    /// Local data directory (falls back to `FDBASE_DATA_DIR`, default `./data`).
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// Path to SQL migrations directory (falls back to `FDBASE_MIGRATIONS_DIR`, default `./migrations`).
    #[arg(long)]
    pub migrations_dir: Option<PathBuf>,
    /// Emit machine-readable JSON output.
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

pub async fn run_migrate(cmd: MigrateCommand) -> Result<(), AppError> {
    match cmd {
        MigrateCommand::Status(args) => run_migrate_status(args).await,
        MigrateCommand::Up(args) => run_migrate_up(args).await,
    }
}

async fn run_migrate_status(args: MigrateArgs) -> Result<(), AppError> {
    let database_url = resolve_required_database_url(args.database_url)?;
    let migrations_dir = resolve_path_or_env(
        args.migrations_dir,
        "FDBASE_MIGRATIONS_DIR",
        DEFAULT_MIGRATIONS_DIR,
    );
    let app_version = env!("CARGO_PKG_VERSION");

    let db = DbPool::connect(&database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
    let status = db.migration_status(&migrations_dir, app_version).await?;

    if args.json {
        print_serialized(serde_json::to_string_pretty(&status))?;
    } else {
        println!(
            "schema_meta_exists={} current_schema_version={:?} min_compatible_version={:?} compatible={} applied={} pending={}",
            status.schema_meta_exists,
            status.current_schema_version,
            status.min_compatible_version,
            status.compatible,
            status.applied_files.len(),
            status.pending_files.len(),
        );
    }

    if !status.compatible {
        return Err(AppError::Config(format!(
            "database schema (min_compatible_version={:?}) is incompatible with fdbase-cli {app_version}",
            status.min_compatible_version
        )));
    }
    Ok(())
}

async fn run_migrate_up(args: MigrateArgs) -> Result<(), AppError> {
    let database_url = resolve_required_database_url(args.database_url)?;
    let migrations_dir = resolve_path_or_env(
        args.migrations_dir,
        "FDBASE_MIGRATIONS_DIR",
        DEFAULT_MIGRATIONS_DIR,
    );
    let app_version = env!("CARGO_PKG_VERSION");

    let db = DbPool::connect(&database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
    let current_schema_version = db.run_migrations(&migrations_dir, app_version).await?;

    if args.json {
        print_serialized(serde_json::to_string_pretty(&json!({
            "app_version": app_version,
            "migrations_dir": migrations_dir,
            "current_schema_version": current_schema_version,
        })))?;
    } else {
        println!("migrations applied; current_schema_version={current_schema_version}");
    }
    Ok(())
}

pub async fn run_backup(args: BackupArgs) -> Result<(), AppError> {
    let database_url = resolve_required_database_url(args.database_url)?;
    let data_dir = resolve_path_or_env(args.data_dir, "FDBASE_DATA_DIR", DEFAULT_DATA_DIR);
    let migrations_dir = resolve_path_or_env(
        args.migrations_dir,
        "FDBASE_MIGRATIONS_DIR",
        DEFAULT_MIGRATIONS_DIR,
    );

    let opts = BackupOptions {
        database_url,
        data_dir,
        migrations_dir,
        output_path: args.out,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        engine: args.pg_mode.into(),
        format: ArchiveFormat::Auto,
        pg_dump_bin: resolve_optional_path(args.pg_dump_bin, "FDBASE_PG_DUMP_BIN"),
        zstd_bin: resolve_optional_path(args.zstd_bin, "FDBASE_ZSTD_BIN"),
        require_vault: args.require_vault,
    };

    let report = create_backup(&opts).await?;
    if args.json {
        print_serialized(serde_json::to_string_pretty(&report))?;
    } else {
        println!(
            "backup written to {} ({} bytes, engine={}, schema_version={}, blobs={}, vault_present={})",
            report.output_path.display(),
            report.archive_bytes,
            report.manifest.db_engine,
            report.manifest.schema_version,
            report.manifest.blob_count,
            report.manifest.vault_present,
        );
    }
    Ok(())
}

pub async fn run_restore(args: RestoreArgs) -> Result<(), AppError> {
    let database_url = resolve_required_database_url(args.database_url)?;
    let data_dir = resolve_path_or_env(args.data_dir, "FDBASE_DATA_DIR", DEFAULT_DATA_DIR);
    let migrations_dir = resolve_path_or_env(
        args.migrations_dir,
        "FDBASE_MIGRATIONS_DIR",
        DEFAULT_MIGRATIONS_DIR,
    );

    let opts = RestoreOptions {
        database_url,
        data_dir,
        migrations_dir,
        input_path: args.input,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        engine: args.pg_mode.into(),
        psql_bin: resolve_optional_path(args.psql_bin, "FDBASE_PSQL_BIN"),
        zstd_bin: resolve_optional_path(args.zstd_bin, "FDBASE_ZSTD_BIN"),
        allow_key_mismatch: args.allow_key_mismatch,
        max_archive_bytes: None,
    };

    let report = restore_backup(&opts).await?;
    if args.json {
        print_serialized(serde_json::to_string_pretty(&report))?;
    } else {
        println!(
            "restored from {} (engine={}, schema_version={}, tables={}, blobs={}, vault_verified={})",
            report.input_path.display(),
            report.db_engine,
            report.schema_version,
            report.tables_restored,
            report.blobs_restored,
            report.vault_verified,
        );
    }
    Ok(())
}

pub async fn run_ops(cmd: OpsCommand) -> Result<(), AppError> {
    match cmd {
        OpsCommand::Doctor(args) => run_doctor(args).await,
    }
}

async fn run_doctor(args: OpsDoctorArgs) -> Result<(), AppError> {
    let database_url = resolve_optional_database_url(args.database_url);
    let data_dir = resolve_path_or_env(args.data_dir, "FDBASE_DATA_DIR", DEFAULT_DATA_DIR);
    let migrations_dir = resolve_path_or_env(
        args.migrations_dir,
        "FDBASE_MIGRATIONS_DIR",
        DEFAULT_MIGRATIONS_DIR,
    );
    let blob_backend = match env::var("FDBASE_BLOB_BACKEND") {
        Ok(raw) if !raw.trim().is_empty() => BlobBackend::parse(&raw)?,
        _ => BlobBackend::Local,
    };

    let report = run_ops_doctor(&OpsDoctorOptions {
        database_url,
        data_dir,
        migrations_dir,
        blob_backend,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    })
    .await;

    if args.json {
        print_serialized(serde_json::to_string_pretty(&report))?;
    } else {
        for check in &report.checks {
            let tag = if check.ok { "PASS" } else { "FAIL" };
            println!("[{tag}] {}: {}", check.name, check.detail);
        }
    }

    if !report.ok {
        let failed: Vec<&str> = report
            .checks
            .iter()
            .filter(|c| !c.ok)
            .map(|c| c.name.as_str())
            .collect();
        return Err(AppError::Config(format!(
            "ops doctor failed checks: {}",
            failed.join(", ")
        )));
    }
    Ok(())
}

fn resolve_required_database_url(flag: Option<String>) -> Result<String, AppError> {
    resolve_optional_database_url(flag)
        .ok_or_else(|| AppError::Config("missing --database-url (or DATABASE_URL env)".into()))
}

fn resolve_optional_database_url(flag: Option<String>) -> Option<String> {
    match flag {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => env::var("DATABASE_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()),
    }
}

fn resolve_path_or_env(flag: Option<PathBuf>, env_key: &str, default_val: &str) -> PathBuf {
    if let Some(path) = flag {
        return path;
    }
    if let Ok(raw) = env::var(env_key) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(default_val)
}

fn resolve_optional_path(flag: Option<PathBuf>, env_key: &str) -> Option<PathBuf> {
    if flag.is_some() {
        return flag;
    }
    env::var(env_key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn print_serialized(res: Result<String, serde_json::Error>) -> Result<(), AppError> {
    let formatted =
        res.map_err(|err| AppError::Internal(format!("failed serializing JSON output: {err}")))?;
    println!("{formatted}");
    Ok(())
}
