//! Unified `ops doctor` diagnostic engine for fdbase deployments.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::BlobBackend;
use crate::backup::pg::{find_binary_on_path, validate_postgres_url};
use crate::db::{DEFAULT_CLI_DB_MAX_CONNS, DbPool, collect_sorted_sql_files};
use crate::vault::check_master_key_file;

/// Configuration inputs for [`run_ops_doctor`].
#[derive(Debug, Clone)]
pub struct OpsDoctorOptions {
    pub database_url: Option<String>,
    pub data_dir: PathBuf,
    pub migrations_dir: PathBuf,
    pub blob_backend: BlobBackend,
    pub app_version: String,
}

/// Result of a single diagnostic check in [`OpsDoctorReport`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsDoctorCheck {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

/// Aggregated report produced by [`run_ops_doctor`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsDoctorReport {
    pub ok: bool,
    pub checks: Vec<OpsDoctorCheck>,
}

/// Executes all 6 platform ops diagnostic checks and returns a structured JSON-serializable report.
pub async fn run_ops_doctor(opts: &OpsDoctorOptions) -> OpsDoctorReport {
    let mut checks = Vec::with_capacity(6);

    // 1. config
    checks.push(check_config(opts));

    // 2. postgres & 3. migrations
    let db_opt = match opts.database_url.as_deref() {
        Some(url) => match validate_postgres_url(url) {
            Ok(()) => match DbPool::connect(url, DEFAULT_CLI_DB_MAX_CONNS).await {
                Ok(db) => match db.health_check().await {
                    Ok(()) => {
                        checks.push(OpsDoctorCheck {
                            name: "postgres".into(),
                            ok: true,
                            detail: format!(
                                "connected and SELECT 1 succeeded (pool cap {DEFAULT_CLI_DB_MAX_CONNS})"
                            ),
                        });
                        Some(db)
                    }
                    Err(err) => {
                        checks.push(OpsDoctorCheck {
                            name: "postgres".into(),
                            ok: false,
                            detail: format!("health check failed: {err}"),
                        });
                        None
                    }
                },
                Err(err) => {
                    checks.push(OpsDoctorCheck {
                        name: "postgres".into(),
                        ok: false,
                        detail: format!("connection failed: {err}"),
                    });
                    None
                }
            },
            Err(err) => {
                checks.push(OpsDoctorCheck {
                    name: "postgres".into(),
                    ok: false,
                    detail: format!("invalid DATABASE_URL: {err}"),
                });
                None
            }
        },
        None => {
            checks.push(OpsDoctorCheck {
                name: "postgres".into(),
                ok: false,
                detail: "DATABASE_URL is not configured".into(),
            });
            None
        }
    };

    if let Some(db) = db_opt {
        match db
            .migration_status(&opts.migrations_dir, &opts.app_version)
            .await
        {
            Ok(status) => {
                let detail = format!(
                    "schema_meta_exists={}, current_version={:?}, min_compatible={:?}, applied={}, pending={}",
                    status.schema_meta_exists,
                    status.current_schema_version,
                    status.min_compatible_version,
                    status.applied_files.len(),
                    status.pending_files.len(),
                );
                checks.push(OpsDoctorCheck {
                    name: "migrations".into(),
                    ok: status.compatible,
                    detail,
                });
            }
            Err(err) => {
                checks.push(OpsDoctorCheck {
                    name: "migrations".into(),
                    ok: false,
                    detail: format!("failed inspecting migrations: {err}"),
                });
            }
        }
    } else {
        checks.push(OpsDoctorCheck {
            name: "migrations".into(),
            ok: false,
            detail: "skipped because postgres check failed".into(),
        });
    }

    // 4. master_key (NEVER expose raw key bytes — fingerprint prefix only)
    checks.push(check_master_key(&opts.data_dir));

    // 5. blob_store
    checks.push(check_blob_store(&opts.data_dir, &opts.blob_backend));

    // 6. external_tools (non-fatal informational check)
    checks.push(check_external_tools());

    let ok = checks.iter().all(|c| c.ok);
    OpsDoctorReport { ok, checks }
}

fn check_config(opts: &OpsDoctorOptions) -> OpsDoctorCheck {
    let data_dir_ok = opts.data_dir.is_dir();
    let sql_res = collect_sorted_sql_files(&opts.migrations_dir);
    match sql_res {
        Ok(files) if data_dir_ok && !files.is_empty() => OpsDoctorCheck {
            name: "config".into(),
            ok: true,
            detail: format!(
                "data_dir='{}', blob_backend={:?}, migrations_dir='{}' ({} sql files)",
                opts.data_dir.display(),
                opts.blob_backend,
                opts.migrations_dir.display(),
                files.len()
            ),
        },
        Ok(files) => OpsDoctorCheck {
            name: "config".into(),
            ok: false,
            detail: format!(
                "data_dir_exists={data_dir_ok}, migrations_sql_count={}, blob_backend={:?}",
                files.len(),
                opts.blob_backend
            ),
        },
        Err(err) => OpsDoctorCheck {
            name: "config".into(),
            ok: false,
            detail: format!("data_dir_exists={data_dir_ok}, migrations_dir error: {err}"),
        },
    }
}

fn check_master_key(data_dir: &Path) -> OpsDoctorCheck {
    match check_master_key_file(data_dir) {
        Ok(fp) => {
            let prefix = fp.get(..12).unwrap_or(&fp);
            OpsDoctorCheck {
                name: "master_key".into(),
                ok: true,
                detail: format!(
                    "valid 32-byte key with 0600 permissions (fingerprint {prefix}...)"
                ),
            }
        }
        Err(err) => OpsDoctorCheck {
            name: "master_key".into(),
            ok: false,
            detail: format!("{err}"),
        },
    }
}

fn check_blob_store(data_dir: &Path, backend: &BlobBackend) -> OpsDoctorCheck {
    if *backend != BlobBackend::Local {
        return OpsDoctorCheck {
            name: "blob_store".into(),
            ok: true,
            detail: format!("configured backend={backend:?} (local filesystem probe skipped)"),
        };
    }

    let blobs_dir = data_dir.join("blobs");
    if let Err(err) = fs::create_dir_all(&blobs_dir) {
        return OpsDoctorCheck {
            name: "blob_store".into(),
            ok: false,
            detail: format!(
                "failed creating blobs directory '{}': {err}",
                blobs_dir.display()
            ),
        };
    }

    let probe_path = blobs_dir.join(format!(".doctor-probe-{}", Uuid::new_v4().simple()));
    let payload = b"fdbase-doctor-probe";
    if let Err(err) = fs::write(&probe_path, payload) {
        return OpsDoctorCheck {
            name: "blob_store".into(),
            ok: false,
            detail: format!("write probe failed at '{}': {err}", probe_path.display()),
        };
    }

    let read_res = fs::read(&probe_path);
    let remove_res = fs::remove_file(&probe_path);

    match (read_res, remove_res) {
        (Ok(bytes), Ok(())) if bytes == payload => OpsDoctorCheck {
            name: "blob_store".into(),
            ok: true,
            detail: format!(
                "local blob store write/read/delete probe succeeded in '{}'",
                blobs_dir.display()
            ),
        },
        (Ok(_), Ok(())) => OpsDoctorCheck {
            name: "blob_store".into(),
            ok: false,
            detail: "local blob store probe read back mismatched bytes".into(),
        },
        (Err(err), _) => OpsDoctorCheck {
            name: "blob_store".into(),
            ok: false,
            detail: format!("read probe failed: {err}"),
        },
        (_, Err(err)) => OpsDoctorCheck {
            name: "blob_store".into(),
            ok: false,
            detail: format!("delete probe failed: {err}"),
        },
    }
}

fn check_external_tools() -> OpsDoctorCheck {
    let pg_dump = find_binary_on_path("pg_dump").is_some();
    let psql = find_binary_on_path("psql").is_some();
    let zstd = find_binary_on_path("zstd").is_some();
    OpsDoctorCheck {
        name: "external_tools".into(),
        ok: true,
        detail: format!(
            "pg_dump={pg_dump}, psql={psql}, zstd={zstd} (built-in sqlx_copy + .tar.gz fallback always available)"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::archive::TempDirGuard;
    use crate::db::{DbPool, resolve_test_database_url};
    use crate::vault::MasterVault;

    #[tokio::test]
    async fn pg17_ops_doctor_passes_on_healthy_setup() -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let db = DbPool::connect(&database_url, DEFAULT_CLI_DB_MAX_CONNS).await?;
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let tmp = TempDirGuard::new("fdbase-doctor-test")?;
        let _vault = MasterVault::load_or_create(tmp.path())?;

        let report = run_ops_doctor(&OpsDoctorOptions {
            database_url: Some(database_url),
            data_dir: tmp.path().to_path_buf(),
            migrations_dir,
            blob_backend: BlobBackend::Local,
            app_version: "0.1.0".into(),
        })
        .await;

        assert!(report.ok, "expected healthy doctor report: {report:?}");
        assert_eq!(report.checks.len(), 6);
        assert!(report.checks.iter().all(|c| c.ok));
        Ok(())
    }

    #[tokio::test]
    async fn ops_doctor_reports_missing_database_url_and_master_key()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = TempDirGuard::new("fdbase-doctor-fail-test")?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");

        let report = run_ops_doctor(&OpsDoctorOptions {
            database_url: None,
            data_dir: tmp.path().to_path_buf(),
            migrations_dir,
            blob_backend: BlobBackend::Local,
            app_version: "0.1.0".into(),
        })
        .await;

        assert!(!report.ok);
        assert_eq!(report.checks.len(), 6);
        let pg = report.checks.iter().find(|c| c.name == "postgres");
        let mk = report.checks.iter().find(|c| c.name == "master_key");
        let ext = report.checks.iter().find(|c| c.name == "external_tools");
        assert!(matches!(pg, Some(c) if !c.ok));
        assert!(matches!(mk, Some(c) if !c.ok));
        assert!(matches!(ext, Some(c) if c.ok));
        Ok(())
    }
}
