// FDBase unified Rust microkernel binary (`fdbase` / backwards-compatible `fdbased`).

mod local_cmd;
mod local_pg;

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use fdbase_core::CoreServices;
use fdbase_ext::ModuleRegistry;
use fdbase_mod_bots::{BotsModule, BotsService};
use fdbase_mod_calendar::{CalendarModule, CalendarService};
use fdbase_mod_channels::{ChannelsModule, ChannelsService};
use fdbase_mod_chat::{ChatModule, ChatService};
use fdbase_mod_collab::{CollabModule, CollabService};
use fdbase_mod_connectors::{ConnectorsModule, ConnectorsService};
use fdbase_mod_devstudio::{DevStudioModule, DevStudioService};
use fdbase_mod_gitkb::{GitKbConfig, GitKbModule, GitKbService};
use fdbase_mod_kb::{KbModule, KbService};
use fdbase_mod_meetings::{MeetingsModule, MeetingsService};
use fdbase_mod_ontology::{OntologyModule, OntologyService};
use fdbase_mod_projects::{ProjectsModule, ProjectsService};
use fdbase_mod_refinery::{
    REFINERY_JOB_TYPE, REFINERY_QUEUE_NAME, RefineryModule, RefineryService,
};
use fdbase_mod_tables::{TablesModule, TablesService};
use fdbase_mod_workflows::{WorkflowService, WorkflowsModule};
use fdbase_platform::PlatformConfig;
use fdbase_platform::blob::{BlobStore, BlobStoreConfig};
use fdbase_platform::db::{DbPool, check_min_compatible_version};
use fdbase_platform::jobs::{
    BackoffPolicy, CancellationToken as JobCancellationToken, ClaimConfig, JobQueue, JobWorkerLoop,
};
use fdbase_platform::vault::{MASTER_KEY_FILENAME, MasterVault};
use fdbase_proto::{AppError, VersionInfo};
use fdbase_server::{AppState, BotTriggerSchedulerConfig, spawn_bot_trigger_scheduler};
use fdbase_updater::UpdaterService;
use serde::Serialize;
use sqlx::Row;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::local_cmd::{LocalArgs, run_local};

const DEFAULT_MIGRATIONS_DIR: &str = "./migrations";
const DEFAULT_DB_POOL_MAX_CONNS: u32 = 16;
const DEFAULT_HEALTH_HOST: &str = "127.0.0.1:8080";

#[derive(Debug, Parser)]
#[command(
    name = "fdbase",
    version,
    about = "FDBase unified Rust microkernel server & CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Start the FDBase HTTP + SSE server with PostgreSQL 17, vault, and blob storage.
    Serve,
    /// Start zero-config single-user local desktop mode (loopback-only + managed portable PG17).
    Local(LocalArgs),
    /// Connect to PostgreSQL 17, run idempotent migrations + anti-downgrade check, and exit.
    Migrate,
    /// Validate environment, PG17 connectivity, schema_meta, .master.key (0600), and BlobStore.
    Doctor,
    /// Print daemon VersionInfo as JSON.
    Version,
    /// Probe a running FDBase server's `/healthz` endpoint.
    Health {
        /// Base URL of the running FDBase server (defaults to local loopback port 8080).
        #[arg(long)]
        url: Option<String>,
    },
    /// Export the OpenAPI 3.1 contract JSON generated from `fdbase-server`.
    Openapi {
        /// Output file path (e.g., `docs/openapi.json`).
        #[arg(long, default_value = "docs/openapi.json")]
        out: PathBuf,
    },
}

#[derive(Debug, Serialize)]
struct DoctorCheck {
    name: &'static str,
    ok: bool,
    detail: String,
}

#[derive(Debug, Serialize)]
struct DoctorReport {
    ok: bool,
    version: &'static str,
    checks: Vec<DoctorCheck>,
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    init_tracing();

    if let Err(err) = run(cli).await {
        tracing::error!(error = %err, "fdbase exited with error");
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}

async fn run(cli: Cli) -> Result<(), AppError> {
    match cli.command {
        Command::Serve => run_serve().await,
        Command::Local(args) => run_local(args).await,
        Command::Migrate => run_migrate().await,
        Command::Doctor => run_doctor().await,
        Command::Version => run_version(),
        Command::Health { url } => {
            let resolved = url
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(default_health_url);
            run_health(&resolved).await
        }
        Command::Openapi { out } => run_openapi(&out),
    }
}

fn default_health_url() -> String {
    format!("{}://{DEFAULT_HEALTH_HOST}", "http")
}

pub(crate) struct BackgroundWorkers {
    pub refinery_worker: tokio::task::JoinHandle<()>,
    pub bot_trigger_scheduler: Option<tokio::task::JoinHandle<()>>,
}

impl BackgroundWorkers {
    pub(crate) async fn join(self) {
        let _ = self.refinery_worker.await;
        if let Some(scheduler) = self.bot_trigger_scheduler {
            let _ = scheduler.await;
        }
    }

    pub(crate) async fn join_with_timeout(self, timeout: Duration) {
        let _ = tokio::time::timeout(timeout, self.join()).await;
    }
}

async fn run_serve() -> Result<(), AppError> {
    let config = PlatformConfig::from_env()?;
    let database_url = require_database_url(&config)?.to_string();
    let shutdown = CancellationToken::new();
    spawn_shutdown_signal_listener(shutdown.clone());

    let (state, workers) =
        bootstrap_server_state(config, &database_url, false, None, shutdown.clone()).await?;
    let serve_res = fdbase_server::serve_with_state(state).await;
    shutdown.cancel();
    workers.join().await;
    serve_res
}

pub(crate) async fn bootstrap_server_state(
    config: PlatformConfig,
    database_url: &str,
    local_mode: bool,
    local_bootstrap_token: Option<String>,
    shutdown: CancellationToken,
) -> Result<(AppState, BackgroundWorkers), AppError> {
    let migrations_dir = resolve_migrations_dir();
    let app_version = env!("CARGO_PKG_VERSION");

    let db = DbPool::connect(database_url, DEFAULT_DB_POOL_MAX_CONNS).await?;
    let schema_version = db.run_migrations(&migrations_dir, app_version).await?;
    tracing::info!(schema_version, "PostgreSQL 17 schema ready");

    let vault = MasterVault::load_or_create(&config.data_dir)?;
    let blobs = BlobStore::from_config(&BlobStoreConfig {
        backend: config.blob_backend.clone(),
        root_dir: config.data_dir.clone(),
    })?;

    let mut core_services = CoreServices::new(db.clone(), vault)?;
    if local_mode {
        core_services = core_services.with_local_openai_loopback(true);
    }
    let core = Arc::new(core_services);
    let chat = Arc::new(ChatService::new(db.clone()));
    let kb = Arc::new(KbService::new(db.clone(), blobs.clone()));
    let tables = Arc::new(TablesService::new(db.clone()));
    let calendar = Arc::new(CalendarService::new(db.clone()));
    let meetings = Arc::new(MeetingsService::new(db.clone(), blobs.clone()));
    let projects = Arc::new(ProjectsService::new(db.clone()));
    let collab = Arc::new(CollabService::new(db.clone()));
    let refinery_jobs = JobQueue::new(db.clone());
    let refinery = Arc::new(RefineryService::new(
        db.clone(),
        blobs.clone(),
        refinery_jobs.clone(),
    ));

    let allow_loopback_http = local_mode
        || env::var("FDBASE_GITKB_ALLOW_LOOPBACK_HTTP")
            .ok()
            .is_some_and(|v| {
                let trimmed = v.trim();
                trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
            });
    let gitkb_config = GitKbConfig {
        allow_loopback_http,
        ..GitKbConfig::default()
    };
    let gitkb = Arc::new(GitKbService::new(
        db.clone(),
        core.secrets.clone(),
        config.data_dir.clone(),
        gitkb_config,
    ));
    let workflows = Arc::new(WorkflowService::new(db.clone(), core.secrets.clone()));
    let ontology = Arc::new(OntologyService::new(db.clone()));
    let connectors = Arc::new(ConnectorsService::new(db.clone()));
    let channels = Arc::new(ChannelsService::new(db.clone(), core.secrets.clone()));
    let devstudio = Arc::new(DevStudioService::new(db.clone()));
    let bots = Arc::new(BotsService::new(db.clone()));

    let mut updater = UpdaterService::new(app_version)?.with_db(db);
    if let Ok(channel) = env::var("FDBASE_UPDATE_CHANNEL")
        && !channel.trim().is_empty()
    {
        updater = updater.with_channel(channel);
    }
    if let Ok(manifest_url) = env::var("FDBASE_UPDATE_MANIFEST_URL")
        && !manifest_url.trim().is_empty()
    {
        updater = updater.with_manifest_url(manifest_url);
    }
    if let Ok(pubkey) = env::var("FDBASE_UPDATE_PUBLIC_KEY")
        && !pubkey.trim().is_empty()
    {
        updater = updater.with_public_key_b64(pubkey);
    }
    let updater = Arc::new(updater);

    let mut registry = ModuleRegistry::new();
    registry.register(Box::new(ChatModule::new()))?;
    registry.register(Box::new(KbModule::new()))?;
    registry.register(Box::new(TablesModule::new()))?;
    registry.register(Box::new(CalendarModule::new()))?;
    registry.register(Box::new(MeetingsModule::new()))?;
    registry.register(Box::new(ProjectsModule::new()))?;
    registry.register(Box::new(CollabModule::new()))?;
    registry.register(Box::new(RefineryModule::new()))?;
    registry.register(Box::new(GitKbModule::new()))?;
    registry.register(Box::new(WorkflowsModule::new()))?;
    registry.register(Box::new(OntologyModule::new()))?;
    registry.register(Box::new(ConnectorsModule::new()))?;
    registry.register(Box::new(ChannelsModule::new()))?;
    registry.register(Box::new(DevStudioModule::new()))?;
    registry.register(Box::new(BotsModule::new()))?;
    let modules = Arc::new(registry);

    let worker_cancel = JobCancellationToken::new();
    let worker_cancel_bridge = worker_cancel.clone();
    let shutdown_bridge = shutdown.clone();
    tokio::spawn(async move {
        shutdown_bridge.cancelled().await;
        worker_cancel_bridge.cancel();
    });

    let refinery_worker_cancel = worker_cancel.clone();
    let worker_refinery = Arc::clone(&refinery);
    let refinery_worker = tokio::spawn(async move {
        let worker_loop = JobWorkerLoop::new(
            refinery_jobs,
            ClaimConfig::new(
                format!("fdbased-refinery-{}", Uuid::new_v4().simple()),
                REFINERY_QUEUE_NAME,
                Duration::from_secs(60),
            ),
            BackoffPolicy::default(),
        )
        .with_poll_interval(Duration::from_millis(500));
        let res = worker_loop
            .run_until_cancelled(refinery_worker_cancel, move |job| {
                let svc = Arc::clone(&worker_refinery);
                async move {
                    if job.job_type != REFINERY_JOB_TYPE {
                        return Ok(None);
                    }
                    svc.process_job_payload(&job.payload_json)
                        .await
                        .map(Some)
                        .map_err(|err| err.to_string())
                }
            })
            .await;
        if let Err(err) = res {
            tracing::warn!(error = %err, "refinery background worker exited with error");
        }
    });

    let scheduler_shutdown = shutdown.clone();
    let state = AppState::new(
        config, core, chat, kb, tables, calendar, meetings, projects, collab, refinery, gitkb,
        workflows, ontology, connectors, channels, devstudio, bots, updater, modules, blobs,
        shutdown,
    )
    .with_local_bootstrap_token(local_bootstrap_token);

    let bot_trigger_scheduler = state.services.as_ref().map(|svc| {
        spawn_bot_trigger_scheduler(
            Arc::clone(svc),
            BotTriggerSchedulerConfig::from_env(),
            scheduler_shutdown,
        )
    });

    Ok((
        state,
        BackgroundWorkers {
            refinery_worker,
            bot_trigger_scheduler,
        },
    ))
}

async fn run_migrate() -> Result<(), AppError> {
    let config = PlatformConfig::from_env()?;
    let database_url = require_database_url(&config)?;
    let migrations_dir = resolve_migrations_dir();
    let app_version = env!("CARGO_PKG_VERSION");

    let db = DbPool::connect(database_url, 4).await?;
    let schema_version = db.run_migrations(&migrations_dir, app_version).await?;
    println!("migrations complete: current_schema_version={schema_version}");
    Ok(())
}

async fn run_health(url: &str) -> Result<(), AppError> {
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
    let body = resp
        .text()
        .await
        .map_err(|err| AppError::Internal(format!("failed reading health response body: {err}")))?;
    println!("status: {status}");
    println!("{body}");
    if !status.is_success() {
        return Err(AppError::Internal(format!(
            "remote server at '{endpoint}' returned HTTP {status}"
        )));
    }
    Ok(())
}

fn run_openapi(out: &Path) -> Result<(), AppError> {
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
    fs::write(out, format!("{formatted}\n")).map_err(|err| {
        AppError::Internal(format!(
            "failed writing OpenAPI spec to '{}': {err}",
            out.display()
        ))
    })?;
    println!("wrote OpenAPI 3.1 contract to {}", out.display());
    Ok(())
}

async fn run_doctor() -> Result<(), AppError> {
    let report = collect_doctor_report(|key| env::var(key).ok()).await;
    let output = serde_json::to_string_pretty(&report)
        .map_err(|err| AppError::Internal(format!("failed serializing doctor report: {err}")))?;
    println!("{output}");

    if !report.ok {
        return Err(AppError::Config("one or more doctor checks failed".into()));
    }
    Ok(())
}

async fn collect_doctor_report<F>(lookup: F) -> DoctorReport
where
    F: Fn(&str) -> Option<String>,
{
    let app_version = env!("CARGO_PKG_VERSION");
    let mut checks = Vec::new();

    // 1. Environment config check
    let config = match PlatformConfig::from_lookup(lookup) {
        Ok(cfg) => {
            checks.push(DoctorCheck {
                name: "config",
                ok: true,
                detail: format!(
                    "bind_addr={}, data_dir={}, blob_backend={:?}",
                    cfg.bind_addr,
                    cfg.data_dir.display(),
                    cfg.blob_backend
                ),
            });
            Some(cfg)
        }
        Err(err) => {
            checks.push(DoctorCheck {
                name: "config",
                ok: false,
                detail: err.to_string(),
            });
            None
        }
    };

    // 2. PG17 connectivity & schema_meta version check
    if let Some(cfg) = config.as_ref() {
        match cfg.database_url.as_deref() {
            Some(url) => match DbPool::connect(url, 4).await {
                Ok(db) => match db.health_check().await {
                    Ok(()) => {
                        checks.push(DoctorCheck {
                            name: "postgres",
                            ok: true,
                            detail: "connected (SELECT 1 ok)".to_string(),
                        });
                        check_schema_meta(&db, app_version, &mut checks).await;
                    }
                    Err(err) => {
                        checks.push(DoctorCheck {
                            name: "postgres",
                            ok: false,
                            detail: err.to_string(),
                        });
                    }
                },
                Err(err) => {
                    checks.push(DoctorCheck {
                        name: "postgres",
                        ok: false,
                        detail: err.to_string(),
                    });
                }
            },
            None => {
                checks.push(DoctorCheck {
                    name: "postgres",
                    ok: false,
                    detail: "DATABASE_URL is not set".to_string(),
                });
            }
        }

        // 3. .master.key presence & 0600 permissions check
        check_master_key(&cfg.data_dir, &mut checks);

        // 4. BlobStore writability check
        check_blob_store(cfg, &mut checks).await;
    }

    let all_ok = checks.iter().all(|c| c.ok);
    DoctorReport {
        ok: all_ok,
        version: app_version,
        checks,
    }
}

async fn check_schema_meta(db: &DbPool, app_version: &str, checks: &mut Vec<DoctorCheck>) {
    let row_res = sqlx::query(
        "SELECT current_schema_version, min_compatible_version FROM schema_meta WHERE id = 1",
    )
    .fetch_optional(db.pool())
    .await;

    match row_res {
        Ok(Some(row)) => {
            let current: Result<i32, _> = row.try_get("current_schema_version");
            let min_ver: Result<String, _> = row.try_get("min_compatible_version");
            match (current, min_ver) {
                (Ok(cur), Ok(min)) => match check_min_compatible_version(app_version, &min) {
                    Ok(()) => checks.push(DoctorCheck {
                        name: "schema_meta",
                        ok: true,
                        detail: format!(
                            "current_schema_version={cur}, min_compatible_version={min}"
                        ),
                    }),
                    Err(err) => checks.push(DoctorCheck {
                        name: "schema_meta",
                        ok: false,
                        detail: err.to_string(),
                    }),
                },
                _ => checks.push(DoctorCheck {
                    name: "schema_meta",
                    ok: false,
                    detail: "invalid schema_meta columns".to_string(),
                }),
            }
        }
        Ok(None) => checks.push(DoctorCheck {
            name: "schema_meta",
            ok: false,
            detail: "schema_meta row (id=1) not found; run `fdbase migrate`".to_string(),
        }),
        Err(err) => checks.push(DoctorCheck {
            name: "schema_meta",
            ok: false,
            detail: format!("failed querying schema_meta (run `fdbase migrate`): {err}"),
        }),
    }
}

fn check_master_key(data_dir: &Path, checks: &mut Vec<DoctorCheck>) {
    match MasterVault::load_or_create(data_dir) {
        Ok(_) => {
            let key_path = data_dir.join(MASTER_KEY_FILENAME);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                match fs::metadata(&key_path) {
                    Ok(meta) => {
                        let mode = meta.permissions().mode() & 0o777;
                        if mode == 0o600 {
                            checks.push(DoctorCheck {
                                name: "master_key",
                                ok: true,
                                detail: format!("{} (mode 0600)", key_path.display()),
                            });
                        } else {
                            checks.push(DoctorCheck {
                                name: "master_key",
                                ok: false,
                                detail: format!(
                                    "{} has insecure permissions {:04o} (expected 0600)",
                                    key_path.display(),
                                    mode
                                ),
                            });
                        }
                    }
                    Err(err) => checks.push(DoctorCheck {
                        name: "master_key",
                        ok: false,
                        detail: format!("failed stating {}: {err}", key_path.display()),
                    }),
                }
            }
            #[cfg(not(unix))]
            {
                checks.push(DoctorCheck {
                    name: "master_key",
                    ok: true,
                    detail: format!("{} present", key_path.display()),
                });
            }
        }
        Err(err) => checks.push(DoctorCheck {
            name: "master_key",
            ok: false,
            detail: err.to_string(),
        }),
    }
}

async fn check_blob_store(config: &PlatformConfig, checks: &mut Vec<DoctorCheck>) {
    let store = match BlobStore::from_config(&BlobStoreConfig {
        backend: config.blob_backend.clone(),
        root_dir: config.data_dir.clone(),
    }) {
        Ok(s) => s,
        Err(err) => {
            checks.push(DoctorCheck {
                name: "blob_store",
                ok: false,
                detail: err.to_string(),
            });
            return;
        }
    };

    let probe_key = format!("doctor/probe-{}.txt", Uuid::new_v4().simple());
    let payload = b"fdbase-doctor-probe".to_vec();

    if let Err(err) = store.put(&probe_key, payload.clone()).await {
        checks.push(DoctorCheck {
            name: "blob_store",
            ok: false,
            detail: format!("write failed: {err}"),
        });
        return;
    }

    let read_ok = match store.get(&probe_key).await {
        Ok(bytes) => bytes == payload,
        Err(err) => {
            let _ = store.delete(&probe_key).await;
            checks.push(DoctorCheck {
                name: "blob_store",
                ok: false,
                detail: format!("read failed: {err}"),
            });
            return;
        }
    };

    let _ = store.delete(&probe_key).await;
    if read_ok {
        checks.push(DoctorCheck {
            name: "blob_store",
            ok: true,
            detail: format!("{:?} backend read/write/delete ok", config.blob_backend),
        });
    } else {
        checks.push(DoctorCheck {
            name: "blob_store",
            ok: false,
            detail: "blob roundtrip payload mismatch".to_string(),
        });
    }
}

fn build_version_info() -> VersionInfo {
    VersionInfo {
        name: "fdbased".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        edition: "2024".to_string(),
        api_version: "v1".to_string(),
    }
}

fn run_version() -> Result<(), AppError> {
    let info = build_version_info();
    let json = serde_json::to_string_pretty(&info)
        .map_err(|err| AppError::Internal(format!("failed serializing version info: {err}")))?;
    println!("{json}");
    Ok(())
}

fn require_database_url(config: &PlatformConfig) -> Result<&str, AppError> {
    config.database_url.as_deref().ok_or_else(|| {
        AppError::Config("DATABASE_URL must be configured to connect to PostgreSQL 17".into())
    })
}

fn resolve_migrations_dir() -> PathBuf {
    resolve_migrations_dir_from_lookup(|key| env::var(key).ok())
}

fn resolve_migrations_dir_from_lookup<F>(lookup: F) -> PathBuf
where
    F: Fn(&str) -> Option<String>,
{
    lookup("FDBASE_MIGRATIONS_DIR")
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_MIGRATIONS_DIR))
}

struct IgnoreBrokenPipeStderr;

impl std::io::Write for IgnoreBrokenPipeStderr {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match std::io::stderr().write(buf) {
            Ok(n) => Ok(n),
            Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(buf.len()),
            Err(err) => Err(err),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match std::io::stderr().flush() {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
            Err(err) => Err(err),
        }
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_writer(|| IgnoreBrokenPipeStderr)
        .with_env_filter(filter)
        .try_init();
}

pub(crate) fn spawn_shutdown_signal_listener(shutdown: CancellationToken) {
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        shutdown.cancel();
        tracing::info!("shutdown signal received, draining server");
    });
}

async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            let _ = sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use clap::error::ErrorKind;
    use fdbase_platform::BlobBackend;

    use super::*;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Result<Self, std::io::Error> {
            let path =
                env::temp_dir().join(format!("fdbased-{prefix}-{}", Uuid::new_v4().simple()));
            fs::create_dir_all(&path)?;
            Ok(Self { path })
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn cli_parses_all_subcommands() -> Result<(), Box<dyn std::error::Error>> {
        let serve = Cli::try_parse_from(["fdbase", "serve"])?;
        assert!(matches!(serve.command, Command::Serve));

        let local = Cli::try_parse_from([
            "fdbase",
            "local",
            "--bind",
            "127.0.0.1:0",
            "--data-dir",
            "/tmp/fdb-local",
            "--pg-bin-dir",
            "/opt/pg17/bin",
            "--parent-pid",
            "1234",
            "--bootstrap-token-stdin",
        ])?;
        match local.command {
            Command::Local(args) => {
                assert_eq!(args.bind, "127.0.0.1:0");
                assert_eq!(args.data_dir, Some(PathBuf::from("/tmp/fdb-local")));
                assert_eq!(args.pg_bin_dir, Some(PathBuf::from("/opt/pg17/bin")));
                assert_eq!(args.parent_pid, Some(1234));
                assert!(args.bootstrap_token_stdin);
            }
            other => panic!("expected Command::Local, got {other:?}"),
        }

        let migrate = Cli::try_parse_from(["fdbased", "migrate"])?;
        assert!(matches!(migrate.command, Command::Migrate));

        let doctor = Cli::try_parse_from(["fdbased", "doctor"])?;
        assert!(matches!(doctor.command, Command::Doctor));

        let version = Cli::try_parse_from(["fdbased", "version"])?;
        assert!(matches!(version.command, Command::Version));

        let health_url = format!("{}://127.0.0.1:9000", "http");
        let health = Cli::try_parse_from(["fdbase", "health", "--url", &health_url])?;
        match health.command {
            Command::Health { url } => assert_eq!(url.as_deref(), Some(health_url.as_str())),
            other => panic!("expected Command::Health, got {other:?}"),
        }

        let openapi = Cli::try_parse_from(["fdbase", "openapi", "--out", "/tmp/openapi.json"])?;
        match openapi.command {
            Command::Openapi { out } => assert_eq!(out, PathBuf::from("/tmp/openapi.json")),
            other => panic!("expected Command::Openapi, got {other:?}"),
        }
        Ok(())
    }

    #[test]
    fn cli_rejects_invalid_args_and_handles_help_and_version_flags() {
        let Err(missing) = Cli::try_parse_from(["fdbased"]) else {
            panic!("missing subcommand must fail");
        };
        assert_eq!(
            missing.kind(),
            ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
        );

        let Err(unknown) = Cli::try_parse_from(["fdbased", "bogus"]) else {
            panic!("unknown subcommand must fail");
        };
        assert_eq!(unknown.kind(), ErrorKind::InvalidSubcommand);

        let Err(extra_flag) = Cli::try_parse_from(["fdbased", "serve", "--unknown"]) else {
            panic!("unknown flag must fail");
        };
        assert_eq!(extra_flag.kind(), ErrorKind::UnknownArgument);

        let Err(help) = Cli::try_parse_from(["fdbased", "--help"]) else {
            panic!("help flag must return DisplayHelp");
        };
        assert_eq!(help.kind(), ErrorKind::DisplayHelp);

        let Err(ver) = Cli::try_parse_from(["fdbased", "--version"]) else {
            panic!("version flag must return DisplayVersion");
        };
        assert_eq!(ver.kind(), ErrorKind::DisplayVersion);
    }

    #[test]
    fn require_database_url_fails_closed_when_missing_and_returns_value_when_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let missing_cfg = PlatformConfig {
            database_url: None,
            bind_addr: "127.0.0.1:8080".to_string(),
            data_dir: PathBuf::from("./data"),
            blob_backend: BlobBackend::Local,
            cors_origins: Vec::new(),
        };
        let err = require_database_url(&missing_cfg);
        assert!(matches!(err, Err(AppError::Config(ref msg)) if msg.contains("DATABASE_URL")));

        let db_url = format!("{}://postgres@localhost:5432/fdbase", "postgres");
        let present_cfg = PlatformConfig {
            database_url: Some(db_url.clone()),
            ..missing_cfg
        };
        let url = require_database_url(&present_cfg)?;
        assert_eq!(url, db_url);
        Ok(())
    }

    #[test]
    fn resolve_migrations_dir_uses_default_and_override() {
        assert_eq!(
            resolve_migrations_dir_from_lookup(|_| None),
            PathBuf::from(DEFAULT_MIGRATIONS_DIR)
        );
        assert_eq!(
            resolve_migrations_dir_from_lookup(|_| Some("   ".to_string())),
            PathBuf::from(DEFAULT_MIGRATIONS_DIR)
        );
        assert_eq!(
            resolve_migrations_dir_from_lookup(|k| {
                (k == "FDBASE_MIGRATIONS_DIR").then(|| "/opt/fdbase/migrations".to_string())
            }),
            PathBuf::from("/opt/fdbase/migrations")
        );
    }

    #[tokio::test]
    async fn run_version_returns_ok_with_expected_metadata() {
        let info = build_version_info();
        assert_eq!(info.name, "fdbased");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.edition, "2024");
        assert_eq!(info.api_version, "v1");

        let res = run(Cli {
            command: Command::Version,
        })
        .await;
        assert!(res.is_ok());
    }

    #[tokio::test]
    async fn doctor_reports_missing_database_url_while_passing_local_checks()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = TempDirGuard::new("doctor-missing-db")?;
        let vars = HashMap::from([("FDBASE_DATA_DIR", dir.path.to_string_lossy().into_owned())]);

        let report = collect_doctor_report(|k| vars.get(k).cloned()).await;
        assert!(!report.ok, "doctor report must fail without DATABASE_URL");
        assert_eq!(report.version, env!("CARGO_PKG_VERSION"));

        let config_check = report
            .checks
            .iter()
            .find(|c| c.name == "config")
            .ok_or("config check missing")?;
        assert!(config_check.ok);

        let pg_check = report
            .checks
            .iter()
            .find(|c| c.name == "postgres")
            .ok_or("postgres check missing")?;
        assert!(!pg_check.ok);
        assert!(
            pg_check.detail.contains("DATABASE_URL is not set"),
            "unexpected postgres detail: {}",
            pg_check.detail
        );

        let key_check = report
            .checks
            .iter()
            .find(|c| c.name == "master_key")
            .ok_or("master_key check missing")?;
        assert!(key_check.ok, "master_key failed: {}", key_check.detail);

        let blob_check = report
            .checks
            .iter()
            .find(|c| c.name == "blob_store")
            .ok_or("blob_store check missing")?;
        assert!(blob_check.ok, "blob_store failed: {}", blob_check.detail);
        Ok(())
    }

    #[tokio::test]
    async fn doctor_fails_closed_when_config_is_invalid() {
        let report = collect_doctor_report(|k| {
            (k == "FDBASE_BLOB_BACKEND").then(|| "invalid-backend".to_string())
        })
        .await;

        assert!(!report.ok);
        assert_eq!(report.checks.len(), 1);
        assert_eq!(report.checks[0].name, "config");
        assert!(!report.checks[0].ok);
        assert!(report.checks[0].detail.contains("FDBASE_BLOB_BACKEND"));
    }

    #[cfg(unix)]
    #[test]
    fn check_master_key_rejects_insecure_permissions() -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDirGuard::new("master-key-perms")?;
        let _vault = MasterVault::load_or_create(&dir.path)?;
        let key_path = dir.path.join(MASTER_KEY_FILENAME);
        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644))?;

        let mut checks = Vec::new();
        check_master_key(&dir.path, &mut checks);
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0].name, "master_key");
        assert!(!checks[0].ok);
        assert!(
            checks[0].detail.contains("insecure permissions"),
            "unexpected detail: {}",
            checks[0].detail
        );
        Ok(())
    }
}
