//! PostgreSQL 17 connection pool, idempotent migrations, and `schema_meta` anti-downgrade lock.

use std::fs;
use std::path::{Path, PathBuf};

use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use sqlx::postgres::{PgConnection, PgPoolOptions};
use sqlx::{PgPool, Row};
use tracing::{debug, info};

include!(concat!(env!("OUT_DIR"), "/embedded_migrations.rs"));

/// Returns the compile-time embedded `(filename, sql)` migration entries sorted by filename.
#[must_use]
pub const fn embedded_migrations() -> &'static [(&'static str, &'static str)] {
    EMBEDDED_MIGRATIONS
}

/// Default connection pool cap for short-lived CLI/ops commands so ops bursts never exhaust
/// PostgreSQL `max_connections`.
pub const DEFAULT_CLI_DB_MAX_CONNS: u32 = 4;

/// Session-level PostgreSQL advisory lock key serializing concurrent `run_migrations` calls
/// (e.g., during rolling upgrades or parallel integration tests).
const MIGRATION_ADVISORY_LOCK_KEY: i64 = 0x6664_6261_7365_0001;

/// Read-only snapshot of schema migration state against the local `migrations/` directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MigrationStatus {
    pub app_version: String,
    pub schema_meta_exists: bool,
    pub current_schema_version: Option<i32>,
    pub min_compatible_version: Option<String>,
    pub compatible: bool,
    pub total_files: usize,
    pub applied_files: Vec<String>,
    pub pending_files: Vec<String>,
}

/// Configuration for the PG17 database pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatabaseConfig {
    pub url: String,
    pub max_connections: u32,
}

impl DatabaseConfig {
    #[must_use]
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            max_connections: 16,
        }
    }
}

/// Managed PostgreSQL 17 connection pool wrapper.
#[derive(Debug, Clone)]
pub struct DbPool {
    pool: PgPool,
}

impl DbPool {
    /// Connects to PostgreSQL 17 with the given URL and pool size.
    pub async fn connect(database_url: &str, max_connections: u32) -> Result<Self, AppError> {
        if database_url.trim().is_empty() {
            return Err(AppError::Config("database_url must not be empty".into()));
        }
        let max_conns = max_connections.max(1);
        let pool = PgPoolOptions::new()
            .max_connections(max_conns)
            .connect(database_url)
            .await
            .map_err(|err| AppError::Config(format!("failed to connect to PostgreSQL: {err}")))?;
        Ok(Self { pool })
    }

    /// Connects using a `DatabaseConfig`.
    pub async fn connect_with_config(config: &DatabaseConfig) -> Result<Self, AppError> {
        Self::connect(&config.url, config.max_connections).await
    }

    /// Wraps an existing `sqlx::PgPool`.
    #[must_use]
    pub const fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Returns a reference to the underlying `PgPool`.
    #[must_use]
    pub const fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Verifies database connectivity via `SELECT 1`.
    pub async fn health_check(&self) -> Result<(), AppError> {
        let one: i32 = sqlx::query_scalar("SELECT 1")
            .fetch_one(&self.pool)
            .await
            .map_err(|err| AppError::Internal(format!("database health check failed: {err}")))?;
        if one != 1 {
            return Err(AppError::Internal(
                "unexpected result from database health check".into(),
            ));
        }
        Ok(())
    }

    /// Executes sorted `*.sql` migration files idempotently under a PostgreSQL advisory lock
    /// and enforces the `schema_meta` anti-downgrade version lock against `app_version`.
    ///
    /// Returns the resulting `current_schema_version` recorded in `schema_meta`.
    pub async fn run_migrations(
        &self,
        migrations_dir: &Path,
        app_version: &str,
    ) -> Result<i32, AppError> {
        // Validate app_version format up front.
        let _ = parse_semver(app_version)?;

        let migrations = load_sorted_migrations(migrations_dir)?;
        if migrations.is_empty() {
            return Err(AppError::Config(format!(
                "no .sql migration files found in '{}'",
                migrations_dir.display()
            )));
        }

        let mut conn = self.pool.acquire().await.map_err(|err| {
            AppError::Internal(format!("failed acquiring connection for migrations: {err}"))
        })?;

        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(MIGRATION_ADVISORY_LOCK_KEY)
            .execute(&mut *conn)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed acquiring migration advisory lock: {err}"))
            })?;

        let result = run_migrations_locked(&mut conn, &migrations, app_version).await;

        // Always release the advisory lock before returning the connection to the pool.
        let _ = sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(MIGRATION_ADVISORY_LOCK_KEY)
            .execute(&mut *conn)
            .await;

        result
    }

    /// Inspects `schema_meta` and compares it against the sorted `*.sql` files in `migrations_dir`
    /// (or compile-time embedded migrations when `migrations_dir` does not exist on disk).
    pub async fn migration_status(
        &self,
        migrations_dir: &Path,
        app_version: &str,
    ) -> Result<MigrationStatus, AppError> {
        let _ = parse_semver(app_version)?;
        let migrations = load_sorted_migrations(migrations_dir)?;

        let mut conn = self.pool.acquire().await.map_err(|err| {
            AppError::Internal(format!(
                "failed acquiring connection for migration status: {err}"
            ))
        })?;
        let meta = try_read_schema_meta(&mut conn).await?;

        let total_files = migrations.len();
        let mut applied_files = Vec::new();
        let mut pending_files = Vec::new();

        match meta {
            Some((current_version, min_ver)) => {
                for (name, _) in &migrations {
                    let prefix = parse_migration_prefix(name)?;
                    if prefix <= current_version {
                        applied_files.push(name.clone());
                    } else {
                        pending_files.push(name.clone());
                    }
                }
                let compatible = check_min_compatible_version(app_version, &min_ver).is_ok();
                Ok(MigrationStatus {
                    app_version: app_version.to_string(),
                    schema_meta_exists: true,
                    current_schema_version: Some(current_version),
                    min_compatible_version: Some(min_ver),
                    compatible,
                    total_files,
                    applied_files,
                    pending_files,
                })
            }
            None => {
                for (name, _) in &migrations {
                    let _ = parse_migration_prefix(name)?;
                    pending_files.push(name.clone());
                }
                Ok(MigrationStatus {
                    app_version: app_version.to_string(),
                    schema_meta_exists: false,
                    current_schema_version: None,
                    min_compatible_version: None,
                    compatible: true,
                    total_files,
                    applied_files,
                    pending_files,
                })
            }
        }
    }
}

async fn run_migrations_locked(
    conn: &mut PgConnection,
    migrations: &[(String, String)],
    app_version: &str,
) -> Result<i32, AppError> {
    // Pre-flight anti-downgrade check: if `schema_meta` already exists and requires a newer
    // binary, refuse before executing any migration statements.
    if let Some((_, min_ver)) = try_read_schema_meta(conn).await? {
        check_min_compatible_version(app_version, &min_ver)?;
    }

    for (name, sql) in migrations {
        debug!(migration = %name, "applying SQL migration");
        sqlx::raw_sql(sql)
            .execute(&mut *conn)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed executing migration '{name}': {err}"))
            })?;
    }

    let max_applied_prefix = migrations
        .iter()
        .filter_map(|(name, _)| parse_migration_prefix(name).ok())
        .max();
    if let Some(max_prefix) = max_applied_prefix {
        sqlx::query(
            "UPDATE schema_meta \
             SET current_schema_version = GREATEST(current_schema_version, $1), updated_at = now() \
             WHERE id = 1",
        )
        .bind(max_prefix)
        .execute(&mut *conn)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed advancing schema_meta.current_schema_version to {max_prefix}: {err}"
            ))
        })?;
    }

    let (current_version, min_compatible_version) =
        try_read_schema_meta(conn).await?.ok_or_else(|| {
            AppError::Config("schema_meta row (id=1) missing after migrations".into())
        })?;

    check_min_compatible_version(app_version, &min_compatible_version)?;

    info!(
        current_schema_version = current_version,
        min_compatible_version = %min_compatible_version,
        files_applied = migrations.len(),
        "database migrations verified"
    );
    Ok(current_version)
}

pub(crate) async fn try_read_schema_meta(
    conn: &mut PgConnection,
) -> Result<Option<(i32, String)>, AppError> {
    let table_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('public.schema_meta') IS NOT NULL")
            .fetch_one(&mut *conn)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed checking schema_meta table: {err}"))
            })?;

    if !table_exists {
        return Ok(None);
    }

    let row = sqlx::query(
        "SELECT current_schema_version, min_compatible_version FROM schema_meta WHERE id = 1",
    )
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| AppError::Internal(format!("failed reading schema_meta: {err}")))?;

    match row {
        Some(r) => {
            let current_version: i32 = r.try_get("current_schema_version").map_err(|err| {
                AppError::Internal(format!("invalid current_schema_version column: {err}"))
            })?;
            let min_version: String = r.try_get("min_compatible_version").map_err(|err| {
                AppError::Internal(format!("invalid min_compatible_version column: {err}"))
            })?;
            Ok(Some((current_version, min_version)))
        }
        None => Ok(None),
    }
}

/// Loads sorted `(filename, sql)` migrations, preferring on-disk `migrations_dir` when it exists
/// and seamlessly falling back to compile-time `EMBEDDED_MIGRATIONS` when `migrations_dir` is absent.
pub(crate) fn load_sorted_migrations(
    migrations_dir: &Path,
) -> Result<Vec<(String, String)>, AppError> {
    if migrations_dir.is_dir() {
        let files = collect_sorted_sql_files(migrations_dir)?;
        let mut entries = Vec::with_capacity(files.len());
        for path in files {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| {
                    AppError::Config(format!("non-UTF-8 migration filename '{}'", path.display()))
                })?
                .to_string();
            let sql = fs::read_to_string(&path).map_err(|err| {
                AppError::Config(format!(
                    "failed to read migration file '{}': {err}",
                    path.display()
                ))
            })?;
            entries.push((name, sql));
        }
        return Ok(entries);
    }

    if !migrations_dir.exists() {
        debug!(
            migrations_dir = %migrations_dir.display(),
            embedded_count = EMBEDDED_MIGRATIONS.len(),
            "migrations directory absent on disk; using compile-time embedded SQL migrations"
        );
        return Ok(EMBEDDED_MIGRATIONS
            .iter()
            .map(|(name, sql)| ((*name).to_string(), (*sql).to_string()))
            .collect());
    }

    Err(AppError::Config(format!(
        "migrations path '{}' is not a directory",
        migrations_dir.display()
    )))
}

pub(crate) fn collect_sorted_sql_files(migrations_dir: &Path) -> Result<Vec<PathBuf>, AppError> {
    let entries = fs::read_dir(migrations_dir).map_err(|err| {
        AppError::Config(format!(
            "failed to read migrations directory '{}': {err}",
            migrations_dir.display()
        ))
    })?;

    let mut files = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            AppError::Config(format!(
                "failed reading directory entry in '{}': {err}",
                migrations_dir.display()
            ))
        })?;
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("sql") {
            files.push(path);
        }
    }
    files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    Ok(files)
}

fn parse_migration_prefix(file_name: &str) -> Result<i32, AppError> {
    let prefix = file_name.split('_').next().unwrap_or("");
    if prefix.len() != 4 || !prefix.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::Config(format!(
            "invalid migration filename '{file_name}': expected 4-digit numeric prefix"
        )));
    }
    prefix.parse::<i32>().map_err(|err| {
        AppError::Config(format!(
            "invalid migration numeric prefix in '{file_name}': {err}"
        ))
    })
}

/// Parses a `major.minor.patch` semantic version (tolerating an optional leading `v` and
/// trailing `-prerelease`/`+build` metadata).
pub fn parse_semver(raw: &str) -> Result<(u64, u64, u64), AppError> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parse_component(parts.next(), raw)?;
    let minor = parse_component(parts.next(), raw)?;
    let patch = parse_component(parts.next(), raw)?;
    if parts.next().is_some() {
        return Err(AppError::Config(format!("invalid semver string '{raw}'")));
    }
    Ok((major, minor, patch))
}

fn parse_component(part: Option<&str>, raw: &str) -> Result<u64, AppError> {
    let text = part.ok_or_else(|| AppError::Config(format!("invalid semver string '{raw}'")))?;
    if text.is_empty() {
        return Err(AppError::Config(format!("invalid semver string '{raw}'")));
    }
    text.parse::<u64>()
        .map_err(|_| AppError::Config(format!("invalid semver string '{raw}'")))
}

/// Refuses startup if `app_version < min_compatible_version`.
pub fn check_min_compatible_version(
    app_version: &str,
    min_compatible_version: &str,
) -> Result<(), AppError> {
    let app = parse_semver(app_version)?;
    let min = parse_semver(min_compatible_version)?;
    if app < min {
        return Err(AppError::Config(format!(
            "database schema requires newer fdbased version >= {min_compatible_version} (running {app_version})"
        )));
    }
    Ok(())
}

/// Resolves the PostgreSQL 17 test database URL from environment variables
/// (`DATABASE_URL` and `REQUIRE_PG_TESTS`), refusing silent test skips when
/// `REQUIRE_PG_TESTS` is set to `1` or `true`.
#[cfg(any(test, feature = "test-helpers"))]
#[must_use]
pub fn resolve_test_database_url() -> Option<String> {
    resolve_test_database_url_with(
        std::env::var("DATABASE_URL").ok(),
        std::env::var("REQUIRE_PG_TESTS").ok(),
    )
}

/// Pure helper backing [`resolve_test_database_url`].
///
/// - Returns `Some(url)` if `database_url` is non-empty after trimming.
/// - Panics if `database_url` is missing/empty and `require_pg_tests` is `"1"` or `"true"`
///   (case-insensitive, trimmed), preventing silent PG17 test skips in CI or verification runs.
/// - Otherwise returns `None`.
#[cfg(any(test, feature = "test-helpers"))]
#[must_use]
pub fn resolve_test_database_url_with(
    database_url: Option<String>,
    require_pg_tests: Option<String>,
) -> Option<String> {
    if let Some(url) = database_url {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }

    if let Some(flag) = require_pg_tests {
        let normalized = flag.trim().to_ascii_lowercase();
        if normalized == "1" || normalized == "true" {
            panic!(
                "REQUIRE_PG_TESTS=1 is set, but DATABASE_URL is missing or empty — refusing silent PG17 test skip"
            );
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_test_database_url_returns_some_when_url_present() {
        assert_eq!(
            resolve_test_database_url_with(
                Some("  postgres://fdbase:pass@127.0.0.1:5436/fdbase  ".to_string()),
                None,
            ),
            Some("postgres://fdbase:pass@127.0.0.1:5436/fdbase".to_string())
        );
        assert_eq!(
            resolve_test_database_url_with(
                Some("postgres://fdbase:pass@127.0.0.1:5436/fdbase".to_string()),
                Some("1".to_string()),
            ),
            Some("postgres://fdbase:pass@127.0.0.1:5436/fdbase".to_string())
        );
    }

    #[test]
    fn resolve_test_database_url_returns_none_when_optional_and_missing() {
        assert_eq!(resolve_test_database_url_with(None, None), None);
        assert_eq!(
            resolve_test_database_url_with(Some("   ".to_string()), None),
            None
        );
        assert_eq!(
            resolve_test_database_url_with(None, Some("0".to_string())),
            None
        );
        assert_eq!(
            resolve_test_database_url_with(Some(String::new()), Some("false".to_string())),
            None
        );
    }

    #[test]
    #[should_panic(expected = "REQUIRE_PG_TESTS=1")]
    fn resolve_test_database_url_panics_when_required_and_missing() {
        let _ = resolve_test_database_url_with(None, Some("1".to_string()));
    }

    #[test]
    #[should_panic(expected = "REQUIRE_PG_TESTS=1")]
    fn resolve_test_database_url_panics_when_required_true_and_empty() {
        let _ = resolve_test_database_url_with(Some("   ".to_string()), Some(" TRUE ".to_string()));
    }

    #[test]
    fn semver_parsing_handles_standard_and_prefixed_versions()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(parse_semver("0.1.0")?, (0, 1, 0));
        assert_eq!(parse_semver("v1.2.3")?, (1, 2, 3));
        assert_eq!(parse_semver("2.10.4-rc.1+build.9")?, (2, 10, 4));
        assert!(parse_semver("0.1").is_err());
        assert!(parse_semver("0.1.x").is_err());
        assert!(parse_semver("1.2.3.4").is_err());
        Ok(())
    }

    #[test]
    fn embedded_migrations_are_non_empty_sorted_and_valid() -> Result<(), Box<dyn std::error::Error>>
    {
        let embedded = embedded_migrations();
        assert!(!embedded.is_empty());
        assert!(embedded[0].0.starts_with("0001_"));
        let mut prev_name = "";
        let mut prev_prefix = 0_i32;
        for (name, sql) in embedded {
            assert!(*name > prev_name, "expected sorted migration filenames");
            let prefix = parse_migration_prefix(name)?;
            assert!(prefix >= prev_prefix);
            assert!(!sql.trim().is_empty(), "migration {name} must not be empty");
            prev_name = name;
            prev_prefix = prefix;
        }
        Ok(())
    }

    #[test]
    fn load_sorted_migrations_prefers_disk_and_falls_back_to_embedded()
    -> Result<(), Box<dyn std::error::Error>> {
        let missing_dir = std::env::temp_dir().join(format!(
            "fdbase-missing-mig-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let fallback = load_sorted_migrations(&missing_dir)?;
        assert_eq!(fallback.len(), embedded_migrations().len());
        assert_eq!(fallback[0].0, embedded_migrations()[0].0);

        let tmp_dir =
            std::env::temp_dir().join(format!("fdbase-disk-mig-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp_dir)?;
        fs::write(tmp_dir.join("0001_custom.sql"), "SELECT 1;")?;
        let on_disk = load_sorted_migrations(&tmp_dir)?;
        assert_eq!(on_disk.len(), 1);
        assert_eq!(on_disk[0].0, "0001_custom.sql");
        assert_eq!(on_disk[0].1, "SELECT 1;");
        fs::remove_dir_all(&tmp_dir)?;
        Ok(())
    }

    #[test]
    fn schema_meta_downgrade_guard_blocks_older_binaries() {
        assert!(check_min_compatible_version("0.1.0", "0.1.0").is_ok());
        assert!(check_min_compatible_version("0.2.0", "0.1.0").is_ok());
        assert!(check_min_compatible_version("1.0.0", "0.9.9").is_ok());

        let err = check_min_compatible_version("0.1.0", "0.2.0");
        assert!(matches!(err, Err(AppError::Config(_))));
        if let Err(AppError::Config(msg)) = err {
            assert!(msg.contains("database schema requires newer fdbased version"));
        }
    }

    #[tokio::test]
    async fn pg17_run_migrations_and_health_check_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        db.health_check().await?;

        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let version = db.run_migrations(&migrations_dir, "0.1.0").await?;
        assert!(version >= 5);

        // Running migrations a second time must remain idempotent.
        let version_again = db.run_migrations(&migrations_dir, "0.1.0").await?;
        assert_eq!(version, version_again);

        // Anti-downgrade guard must reject an older app version against min_compatible_version.
        let err = db.run_migrations(&migrations_dir, "0.0.9").await;
        assert!(matches!(err, Err(AppError::Config(_))));

        let status = db.migration_status(&migrations_dir, "0.1.0").await?;
        assert!(status.schema_meta_exists);
        assert_eq!(status.current_schema_version, Some(version));
        assert!(status.compatible);
        assert!(
            status.pending_files.is_empty(),
            "expected zero pending migrations after run_migrations, got {:?}",
            status.pending_files
        );
        assert_eq!(status.applied_files.len(), status.total_files);
        assert_eq!(status.applied_files.len(), usize::try_from(version)?);

        // When migrations_dir only contains files up to current_schema_version, pending is empty.
        let tmp_mig = std::env::temp_dir().join(format!(
            "fdbase-mig-status-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp_mig)?;
        fs::write(tmp_mig.join("0001_init.sql"), "-- init")?;
        let zero_pending = db.migration_status(&tmp_mig, "0.1.0").await?;
        assert!(zero_pending.pending_files.is_empty());
        assert_eq!(zero_pending.applied_files, vec!["0001_init.sql"]);
        fs::remove_dir_all(&tmp_mig)?;

        let incompat = db.migration_status(&migrations_dir, "0.0.9").await?;
        assert!(!incompat.compatible);

        Ok(())
    }
}
