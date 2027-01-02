//! FDBase administration & OpenAPI contract CLI (`fdbase-cli`).

mod connect_cmd;
mod ops_cmd;

use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use clap::{Parser, Subcommand};
use fdbase_proto::{AppError, VersionInfo};

use crate::connect_cmd::ConnectArgs;
use crate::ops_cmd::{BackupArgs, MigrateCommand, OpsCommand, RestoreArgs};

#[derive(Debug, Parser)]
#[command(name = "fdbase-cli", version, about = "FDBase administration CLI")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Print CLI VersionInfo JSON.
    Version,
    /// Export the OpenAPI 3.1 contract JSON generated from `fdbase-server`.
    Openapi {
        /// Output file path (e.g., `docs/openapi.json`).
        #[arg(long, default_value = "docs/openapi.json")]
        out: PathBuf,
    },
    /// Probe a running FDBase server's `/healthz` endpoint.
    Health {
        /// Base URL of the running FDBase server.
        #[arg(long, default_value = "http://127.0.0.1:8080")]
        url: String,
    },
    /// Inspect or apply PostgreSQL 17 schema migrations.
    Migrate {
        #[command(subcommand)]
        command: MigrateCommand,
    },
    /// Create a consistent, checksummed backup archive of PostgreSQL 17 + local blobs.
    Backup(BackupArgs),
    /// Restore PostgreSQL 17 + local blobs from a backup archive with fail-closed verification.
    Restore(RestoreArgs),
    /// Operational diagnostics and maintenance utilities.
    Ops {
        #[command(subcommand)]
        command: OpsCommand,
    },
    /// Headless remote connect management (`status`, `pair`, `claim`, `devices`).
    Connect(ConnectArgs),
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    if let Err(err) = run(cli).await {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

async fn run(cli: Cli) -> Result<(), AppError> {
    match cli.command {
        Command::Version => {
            let info = VersionInfo {
                name: "fdbase-cli".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                edition: "2024".to_string(),
                api_version: "v1".to_string(),
            };
            let json = serde_json::to_string_pretty(&info)
                .map_err(|err| AppError::Internal(format!("failed serializing version: {err}")))?;
            println!("{json}");
            Ok(())
        }
        Command::Openapi { out } => {
            let spec = fdbase_server::openapi_spec();
            let formatted = serde_json::to_string_pretty(&spec)
                .map_err(|err| AppError::Internal(format!("failed serializing OpenAPI: {err}")))?;
            if let Some(parent) = out.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent).map_err(|err| {
                    AppError::Internal(format!(
                        "failed creating directory '{}': {err}",
                        parent.display()
                    ))
                })?;
            }
            fs::write(&out, format!("{formatted}\n")).map_err(|err| {
                AppError::Internal(format!(
                    "failed writing OpenAPI spec to '{}': {err}",
                    out.display()
                ))
            })?;
            println!("wrote OpenAPI 3.1 contract to {}", out.display());
            Ok(())
        }
        Command::Health { url } => {
            let base = url.trim().trim_end_matches('/');
            let endpoint = format!("{base}/healthz");
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()
                .map_err(|err| AppError::Internal(format!("failed building HTTP client: {err}")))?;
            let resp = client.get(&endpoint).send().await.map_err(|err| {
                AppError::Internal(format!(
                    "health check request to '{endpoint}' failed: {err}"
                ))
            })?;
            let status = resp.status();
            let body = resp.text().await.map_err(|err| {
                AppError::Internal(format!("failed reading health response body: {err}"))
            })?;
            println!("status: {status}");
            println!("{body}");
            if !status.is_success() {
                return Err(AppError::Internal(format!(
                    "remote server at '{endpoint}' returned HTTP {status}"
                )));
            }
            Ok(())
        }
        Command::Migrate { command } => ops_cmd::run_migrate(command).await,
        Command::Backup(args) => ops_cmd::run_backup(args).await,
        Command::Restore(args) => ops_cmd::run_restore(args).await,
        Command::Ops { command } => ops_cmd::run_ops(command).await,
        Command::Connect(args) => connect_cmd::run_connect(args).await,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicU64, Ordering};

    use clap::error::ErrorKind;
    use fdbase_platform::db::resolve_test_database_url;
    use fdbase_platform::vault::MasterVault;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::ops_cmd::PgMode;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("fdbase-cli-{prefix}-{}-{seq}", std::process::id()));
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    async fn spawn_mock_health_server(status_line: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local tcp listener");
        let addr = listener.local_addr().expect("listener local addr");

        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0_u8; 1024];
                let _ = stream.read(&mut buf).await;
                let response = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        format!("{}://{addr}", "http")
    }

    #[test]
    fn cli_parses_version_openapi_and_health_subcommands() {
        let cli = Cli::try_parse_from(["fdbase-cli", "version"]).expect("parse version");
        assert!(matches!(cli.command, Command::Version));

        let cli = Cli::try_parse_from(["fdbase-cli", "openapi"]).expect("parse default openapi");
        match cli.command {
            Command::Openapi { out } => assert_eq!(out, PathBuf::from("docs/openapi.json")),
            other => panic!("expected openapi command, got {other:?}"),
        }

        let cli = Cli::try_parse_from(["fdbase-cli", "openapi", "--out", "/tmp/custom.json"])
            .expect("parse custom openapi");
        match cli.command {
            Command::Openapi { out } => assert_eq!(out, PathBuf::from("/tmp/custom.json")),
            other => panic!("expected openapi command, got {other:?}"),
        }

        let default_url = format!("{}://127.0.0.1:8080", "http");
        let cli = Cli::try_parse_from(["fdbase-cli", "health"]).expect("parse default health");
        match cli.command {
            Command::Health { url } => assert_eq!(url, default_url),
            other => panic!("expected health command, got {other:?}"),
        }

        let custom_url = format!("{}://127.0.0.1:9090/", "http");
        let cli = Cli::try_parse_from(["fdbase-cli", "health", "--url", &custom_url])
            .expect("parse custom health");
        match cli.command {
            Command::Health { url } => assert_eq!(url, custom_url),
            other => panic!("expected health command, got {other:?}"),
        }
    }

    #[test]
    fn cli_parses_ops_subcommands() {
        let cli = Cli::try_parse_from([
            "fdbase-cli",
            "migrate",
            "status",
            "--database-url",
            "postgres://u@127.0.0.1:5432/db",
            "--migrations-dir",
            "/tmp/mig",
            "--json",
        ])
        .expect("parse migrate status");
        match cli.command {
            Command::Migrate {
                command: MigrateCommand::Status(args),
            } => {
                assert_eq!(
                    args.database_url.as_deref(),
                    Some("postgres://u@127.0.0.1:5432/db")
                );
                assert_eq!(args.migrations_dir, Some(PathBuf::from("/tmp/mig")));
                assert!(args.json);
            }
            other => panic!("expected migrate status, got {other:?}"),
        }

        let cli = Cli::try_parse_from(["fdbase-cli", "migrate", "up"]).expect("parse migrate up");
        assert!(matches!(
            cli.command,
            Command::Migrate {
                command: MigrateCommand::Up(_)
            }
        ));

        let cli = Cli::try_parse_from([
            "fdbase-cli",
            "backup",
            "--out",
            "/tmp/out.tar.zst",
            "--pg-mode",
            "sqlx-copy",
            "--require-vault",
            "--json",
        ])
        .expect("parse backup");
        match cli.command {
            Command::Backup(args) => {
                assert_eq!(args.out, PathBuf::from("/tmp/out.tar.zst"));
                assert_eq!(args.pg_mode, PgMode::SqlxCopy);
                assert!(args.require_vault);
                assert!(args.json);
            }
            other => panic!("expected backup, got {other:?}"),
        }

        let cli = Cli::try_parse_from([
            "fdbase-cli",
            "restore",
            "--in",
            "/tmp/in.tar.zst",
            "--pg-mode",
            "pg-dump",
            "--allow-key-mismatch",
            "--json",
        ])
        .expect("parse restore");
        match cli.command {
            Command::Restore(args) => {
                assert_eq!(args.input, PathBuf::from("/tmp/in.tar.zst"));
                assert_eq!(args.pg_mode, PgMode::PgDump);
                assert!(args.allow_key_mismatch);
                assert!(args.json);
            }
            other => panic!("expected restore, got {other:?}"),
        }

        let cli = Cli::try_parse_from(["fdbase-cli", "ops", "doctor", "--json"])
            .expect("parse ops doctor");
        match cli.command {
            Command::Ops {
                command: OpsCommand::Doctor(args),
            } => assert!(args.json),
            other => panic!("expected ops doctor, got {other:?}"),
        }
    }

    #[test]
    fn cli_rejects_missing_or_invalid_subcommands_and_flags() {
        assert!(Cli::try_parse_from(["fdbase-cli"]).is_err());

        let err = Cli::try_parse_from(["fdbase-cli", "unknown-cmd"]).expect_err("reject unknown");
        assert_eq!(err.kind(), ErrorKind::InvalidSubcommand);

        let err = Cli::try_parse_from(["fdbase-cli", "openapi", "--bogus", "x"])
            .expect_err("reject unknown flag");
        assert_eq!(err.kind(), ErrorKind::UnknownArgument);

        let err = Cli::try_parse_from(["fdbase-cli", "health", "--out", "x"])
            .expect_err("reject mismatched flag");
        assert_eq!(err.kind(), ErrorKind::UnknownArgument);

        let err =
            Cli::try_parse_from(["fdbase-cli", "backup"]).expect_err("backup must require --out");
        assert_eq!(err.kind(), ErrorKind::MissingRequiredArgument);

        let err =
            Cli::try_parse_from(["fdbase-cli", "restore"]).expect_err("restore must require --in");
        assert_eq!(err.kind(), ErrorKind::MissingRequiredArgument);

        let err = Cli::try_parse_from([
            "fdbase-cli",
            "backup",
            "--out",
            "a.tar.gz",
            "--pg-mode",
            "bogus",
        ])
        .expect_err("reject invalid pg-mode");
        assert_eq!(err.kind(), ErrorKind::InvalidValue);
    }

    #[tokio::test]
    async fn run_version_returns_ok() {
        let res = run(Cli {
            command: Command::Version,
        })
        .await;
        assert!(res.is_ok());
    }

    #[tokio::test]
    async fn run_ops_doctor_fails_closed_when_db_and_master_key_missing() {
        let dir = TempDirGuard::new("doctor-fail");
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");

        let cli = Cli::try_parse_from([
            "fdbase-cli",
            "ops",
            "doctor",
            "--database-url",
            "",
            "--data-dir",
            dir.path.to_str().expect("utf8 path"),
            "--migrations-dir",
            migrations_dir.to_str().expect("utf8 path"),
            "--json",
        ])
        .expect("parse ops doctor");

        let err = run(cli).await.expect_err("doctor must fail closed");
        match err {
            AppError::Config(msg) => {
                assert!(msg.contains("postgres"), "expected postgres failure: {msg}");
                assert!(
                    msg.contains("master_key"),
                    "expected master_key failure: {msg}"
                );
            }
            other => panic!("expected AppError::Config, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn run_openapi_writes_valid_openapi_3_1_json() {
        let dir = TempDirGuard::new("openapi");
        let out = dir.path.join("nested").join("openapi.json");

        run(Cli {
            command: Command::Openapi { out: out.clone() },
        })
        .await
        .expect("openapi export should succeed");

        let raw = fs::read_to_string(&out).expect("read exported openapi file");
        let doc: serde_json::Value = serde_json::from_str(&raw).expect("parse openapi json");

        let version = doc["openapi"]
            .as_str()
            .expect("openapi field must be a string");
        assert!(
            version.starts_with("3.1"),
            "expected OpenAPI 3.1.x, got {version}"
        );

        let paths = doc["paths"]
            .as_object()
            .expect("paths field must be a JSON object");
        assert!(
            paths.contains_key("/healthz"),
            "OpenAPI spec must include /healthz path"
        );
        assert!(
            paths.len() >= 50,
            "expected at least 50 OpenAPI paths, got {}",
            paths.len()
        );
    }

    #[tokio::test]
    async fn run_health_succeeds_on_200_ok() {
        let url = spawn_mock_health_server("200 OK", r#"{"status":"ok"}"#).await;
        let res = run(Cli {
            command: Command::Health { url },
        })
        .await;
        assert!(res.is_ok(), "expected Ok(()) on 200 OK, got {res:?}");
    }

    #[tokio::test]
    async fn run_health_returns_internal_error_on_503() {
        let url =
            spawn_mock_health_server("503 Service Unavailable", r#"{"status":"degraded"}"#).await;
        let err = run(Cli {
            command: Command::Health { url },
        })
        .await
        .expect_err("expected Err on 503");

        match err {
            AppError::Internal(msg) => {
                assert!(
                    msg.contains("503"),
                    "expected error message to mention 503, got: {msg}"
                );
            }
            other => panic!("expected AppError::Internal, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn pg17_cli_ops_subcommands_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = resolve_test_database_url() else {
            return Ok(());
        };

        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let mig_str = migrations_dir.to_str().ok_or("non-utf8 migrations_dir")?;

        let work = TempDirGuard::new("pg17-ops");
        let data_dir = work.path.join("data");
        fs::create_dir_all(data_dir.join("blobs/cli"))?;
        let _vault = MasterVault::load_or_create(&data_dir)?;
        let blob_path = data_dir.join("blobs/cli/hello.txt");
        fs::write(&blob_path, b"cli-e2e-blob-payload")?;
        let data_str = data_dir.to_str().ok_or("non-utf8 data_dir")?;

        // 1. migrate up
        run(Cli::try_parse_from([
            "fdbase-cli",
            "migrate",
            "up",
            "--database-url",
            &database_url,
            "--migrations-dir",
            mig_str,
            "--json",
        ])?)
        .await?;

        // 2. migrate status
        run(Cli::try_parse_from([
            "fdbase-cli",
            "migrate",
            "status",
            "--database-url",
            &database_url,
            "--migrations-dir",
            mig_str,
            "--json",
        ])?)
        .await?;

        // 3. ops doctor
        run(Cli::try_parse_from([
            "fdbase-cli",
            "ops",
            "doctor",
            "--database-url",
            &database_url,
            "--data-dir",
            data_str,
            "--migrations-dir",
            mig_str,
            "--json",
        ])?)
        .await?;

        // 4. backup
        let archive_path = work.path.join("cli-backup.tar.zst");
        let archive_str = archive_path.to_str().ok_or("non-utf8 archive path")?;
        run(Cli::try_parse_from([
            "fdbase-cli",
            "backup",
            "--out",
            archive_str,
            "--database-url",
            &database_url,
            "--data-dir",
            data_str,
            "--migrations-dir",
            mig_str,
            "--pg-mode",
            "sqlx-copy",
            "--require-vault",
            "--json",
        ])?)
        .await?;
        assert!(archive_path.is_file());

        // 5. restore with mismatched .master.key MUST fail closed
        let wrong_dir = work.path.join("wrong-data");
        let _wrong_vault = MasterVault::load_or_create(&wrong_dir)?;
        let wrong_str = wrong_dir.to_str().ok_or("non-utf8 wrong_dir")?;
        let mismatch = run(Cli::try_parse_from([
            "fdbase-cli",
            "restore",
            "--in",
            archive_str,
            "--database-url",
            &database_url,
            "--data-dir",
            wrong_str,
            "--migrations-dir",
            mig_str,
            "--json",
        ])?)
        .await;
        assert!(matches!(mismatch, Err(AppError::Config(_))));

        // 6. restore with matching .master.key recovers mutated blob
        fs::write(&blob_path, b"corrupted")?;
        run(Cli::try_parse_from([
            "fdbase-cli",
            "restore",
            "--in",
            archive_str,
            "--database-url",
            &database_url,
            "--data-dir",
            data_str,
            "--migrations-dir",
            mig_str,
            "--json",
        ])?)
        .await?;
        assert_eq!(fs::read(&blob_path)?, b"cli-e2e-blob-payload");

        Ok(())
    }

    #[test]
    fn cli_manifest_has_no_direct_db_or_s3_dependencies() {
        let manifest = include_str!("../Cargo.toml");
        let mut in_dependencies = false;
        let mut direct_deps = BTreeSet::new();

        for raw_line in manifest.lines() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                in_dependencies = line == "[dependencies]";
                continue;
            }
            if !in_dependencies {
                continue;
            }
            if let Some((lhs, _)) = line.split_once('=') {
                let dep_name = lhs.trim().split('.').next().unwrap_or("").trim();
                if !dep_name.is_empty() {
                    direct_deps.insert(dep_name.to_string());
                }
            }
        }

        assert!(
            !direct_deps.is_empty(),
            "failed to parse [dependencies] from bins/fdbase-cli/Cargo.toml"
        );

        let forbidden = [
            "sqlx",
            "object_store",
            "fdbase-core",
            "fdbase-mod-chat",
            "fdbase-mod-kb",
            "fdbase-mod-tables",
            "wasmtime",
            "argon2",
            "aes-gcm",
        ];

        for dep in forbidden {
            assert!(
                !direct_deps.contains(dep),
                "fdbase-cli must not directly depend on forbidden heavy crate `{dep}`"
            );
        }
    }
}
