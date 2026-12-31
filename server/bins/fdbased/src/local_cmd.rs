//! `fdbase local` zero-config single-user loopback mode & workspace bootstrap.

use std::env;
use std::io::{BufRead, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use clap::Args;
use fdbase_platform::{BlobBackend, PlatformConfig};
use fdbase_proto::dto::bots::CreateBotRequest;
use fdbase_proto::dto::setup::SetupInitRequest;
use fdbase_proto::{AppError, Principal, Role, SessionId};
use fdbase_server::RuntimeServices;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::local_pg::{ManagedPg, is_process_alive};
use crate::{bootstrap_server_state, spawn_shutdown_signal_listener};

const DEFAULT_LOCAL_BIND_ADDR: &str = "127.0.0.1:0";
const BOOTSTRAP_TOKEN_HEX_LEN: usize = 64;

#[derive(Debug, Args)]
pub(crate) struct LocalArgs {
    /// Loopback bind address (default `127.0.0.1:0` for ephemeral port allocation).
    #[arg(long, default_value = DEFAULT_LOCAL_BIND_ADDR)]
    pub bind: String,
    /// Local data directory (defaults to OS application data directory).
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// Optional path to portable PostgreSQL 17 `bin/` directory.
    #[arg(long)]
    pub pg_bin_dir: Option<PathBuf>,
    /// Optional parent process PID; server shuts down cleanly if parent exits.
    #[arg(long)]
    pub parent_pid: Option<u32>,
    /// Read a single JSON line `{"bootstrap_token":"<64-hex>"}` from stdin to enable local session bootstrap.
    #[arg(long, default_value_t = false)]
    pub bootstrap_token_stdin: bool,
}

#[derive(Debug, Deserialize)]
struct BootstrapTokenPayload {
    bootstrap_token: String,
}

#[derive(Debug, Serialize)]
struct LocalReadyEvent {
    event: &'static str,
    url: String,
    port: u16,
    pg_managed: bool,
}

pub(crate) async fn run_local(args: LocalArgs) -> Result<(), AppError> {
    // 1. Fail-closed loopback bind guard.
    let parsed_bind = validate_loopback_bind_addr(&args.bind)?;

    // 2. Resolve optional bootstrap token (stdin JSON or env var).
    let bootstrap_token = if args.bootstrap_token_stdin {
        Some(read_bootstrap_token_from_stdin()?)
    } else if let Ok(raw) = env::var("FDBASE_LOCAL_BOOTSTRAP_TOKEN") {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            validate_bootstrap_token(trimmed)?;
            Some(trimmed.to_string())
        }
    } else {
        None
    };

    // 3. Resolve local data directory & start managed PG17 if DATABASE_URL is not provided.
    let data_dir = args.data_dir.unwrap_or_else(resolve_default_local_data_dir);
    let env_db_url = env::var("DATABASE_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let (managed_pg, database_url, pg_managed) = match env_db_url {
        Some(url) => (None, url, false),
        None => {
            let pg = ManagedPg::start(&data_dir, args.pg_bin_dir.as_deref()).await?;
            let url = pg.database_url().to_string();
            (Some(pg), url, true)
        }
    };

    let mut config = PlatformConfig::from_env()?;
    config.bind_addr = parsed_bind.to_string();
    config.data_dir = data_dir;
    config.blob_backend = BlobBackend::Local;
    config.database_url = Some(database_url.clone());

    let shutdown = CancellationToken::new();
    spawn_shutdown_signal_listener(shutdown.clone());
    if let Some(ppid) = args.parent_pid {
        spawn_parent_pid_watcher(ppid, shutdown.clone());
    }
    if args.bootstrap_token_stdin {
        spawn_stdin_eof_watcher(shutdown.clone());
    }

    let bootstrap_res = bootstrap_server_state(
        config,
        &database_url,
        true,
        bootstrap_token,
        shutdown.clone(),
    )
    .await;

    let (state, refinery_worker) = match bootstrap_res {
        Ok(pair) => pair,
        Err(err) => {
            if let Some(pg) = managed_pg {
                pg.shutdown().await;
            }
            return Err(err);
        }
    };

    // 4. Auto-initialize single-user local workspace on first run.
    if let Some(services) = state.services.as_ref()
        && let Err(err) = ensure_local_workspace_initialized(services).await
    {
        shutdown.cancel();
        let _ = refinery_worker.await;
        if let Some(pg) = managed_pg {
            pg.shutdown().await;
        }
        return Err(err);
    }

    if shutdown.is_cancelled() {
        let _ = refinery_worker.await;
        if let Some(pg) = managed_pg {
            pg.shutdown().await;
        }
        return Ok(());
    }

    // 5. Bind HTTP listener (supporting `:0`) and emit single-line JSON ready event.
    let listener = match TcpListener::bind(parsed_bind).await {
        Ok(l) => l,
        Err(err) => {
            shutdown.cancel();
            let _ = refinery_worker.await;
            if let Some(pg) = managed_pg {
                pg.shutdown().await;
            }
            return Err(AppError::Internal(format!(
                "failed to bind local listener '{parsed_bind}': {err}"
            )));
        }
    };
    let actual_addr = listener.local_addr().map_err(|err| {
        AppError::Internal(format!("failed reading local listener address: {err}"))
    })?;
    let ready = LocalReadyEvent {
        event: "fdbase_local_ready",
        url: format_loopback_http_url(actual_addr),
        port: actual_addr.port(),
        pg_managed,
    };
    let ready_line = serde_json::to_string(&ready)
        .map_err(|err| AppError::Internal(format!("failed serializing ready event: {err}")))?;
    let _ = writeln!(std::io::stdout(), "{ready_line}");
    let _ = std::io::stdout().flush();

    let serve_res = fdbase_server::serve_with_listener(state, listener).await;
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(1), refinery_worker).await;
    if let Some(pg) = managed_pg {
        pg.shutdown().await;
    }
    serve_res
}

async fn ensure_local_workspace_initialized(services: &RuntimeServices) -> Result<(), AppError> {
    let status = services.core.setup.status().await?;
    if status.initialized {
        return Ok(());
    }

    let mut random_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut random_bytes);
    let random_password = hex::encode(random_bytes);

    match services
        .core
        .setup
        .initialize(
            SetupInitRequest {
                site_name: "我的本机".to_string(),
                admin_email: "local@fdbase.local".to_string(),
                admin_display_name: "本机用户".to_string(),
                admin_password: random_password,
                default_space_name: "个人空间".to_string(),
            },
            Some("fdbase-local"),
            Some("127.0.0.1"),
        )
        .await
    {
        Ok(init_res) => {
            let principal = Principal {
                user_id: init_res.user.id,
                org_id: init_res.org.id,
                role: Role::Owner,
                email: init_res.user.email,
                display_name: init_res.user.display_name,
                session_id: SessionId::new(),
            };
            if let Err(err) = services
                .bots
                .create_bot(
                    &principal,
                    init_res.default_space.id,
                    CreateBotRequest {
                        slug: "assistant".to_string(),
                        name: "本机助手".to_string(),
                        description: Some("整理会议纪要、梳理本地项目与日常问答".to_string()),
                        avatar_emoji: None,
                        system_prompt: Some(
                            "你是运行在本机工作台的个人协作助手，回答简洁、清晰、直接可用。"
                                .to_string(),
                        ),
                        harness_engine: None,
                        model: None,
                        enabled: Some(true),
                    },
                )
                .await
            {
                tracing::warn!(error = %err, "failed seeding starter local bot (non-fatal)");
            }
            tracing::info!("initialized default local workspace (我的本机 / 个人空间)");
            Ok(())
        }
        Err(AppError::Conflict(_)) => Ok(()),
        Err(err) => Err(err),
    }
}

pub(crate) fn validate_loopback_bind_addr(raw: &str) -> Result<SocketAddr, AppError> {
    let addr: SocketAddr = raw.trim().parse().map_err(|err| {
        AppError::Config(format!(
            "invalid --bind address '{raw}': {err} (expected loopback ip:port, e.g. 127.0.0.1:0)"
        ))
    })?;
    if !addr.ip().is_loopback() {
        return Err(AppError::Config(format!(
            "fdbase local refuses to bind non-loopback address '{addr}'; use 127.0.0.1:<port> or [::1]:<port>"
        )));
    }
    Ok(addr)
}

fn format_loopback_http_url(addr: SocketAddr) -> String {
    let scheme = "http";
    match addr {
        SocketAddr::V4(v4) => format!("{scheme}://{}:{}", v4.ip(), v4.port()),
        SocketAddr::V6(v6) => format!("{scheme}://[{}]:{}", v6.ip(), v6.port()),
    }
}

fn read_bootstrap_token_from_stdin() -> Result<String, AppError> {
    let stdin = std::io::stdin();
    let mut line = String::new();
    let bytes_read = stdin.lock().read_line(&mut line).map_err(|err| {
        AppError::Config(format!("failed reading bootstrap token from stdin: {err}"))
    })?;
    if bytes_read == 0 || line.trim().is_empty() {
        return Err(AppError::Config(
            "expected JSON line {\"bootstrap_token\":\"<64-hex>\"} on stdin".into(),
        ));
    }
    parse_bootstrap_token_json(&line)
}

pub(crate) fn parse_bootstrap_token_json(raw_line: &str) -> Result<String, AppError> {
    let payload: BootstrapTokenPayload = serde_json::from_str(raw_line.trim()).map_err(|err| {
        AppError::Config(format!(
            "invalid bootstrap token JSON payload on stdin: {err}"
        ))
    })?;
    let token = payload.bootstrap_token.trim().to_string();
    validate_bootstrap_token(&token)?;
    Ok(token)
}

fn validate_bootstrap_token(token: &str) -> Result<(), AppError> {
    if token.len() != BOOTSTRAP_TOKEN_HEX_LEN || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::Config(format!(
            "bootstrap_token must be a {BOOTSTRAP_TOKEN_HEX_LEN}-character hex string"
        )));
    }
    Ok(())
}

fn resolve_default_local_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home).join("Library/Application Support/FDBase");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = env::var("APPDATA")
            && !appdata.trim().is_empty()
        {
            return PathBuf::from(appdata).join("FDBase");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg).join("fdbase");
        }
        if let Ok(home) = env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home).join(".local/share/fdbase");
        }
    }
    PathBuf::from("./data")
}

fn spawn_parent_pid_watcher(parent_pid: u32, shutdown: CancellationToken) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = shutdown.cancelled() => break,
                () = tokio::time::sleep(Duration::from_secs(1)) => {
                    if !is_process_alive(parent_pid) {
                        shutdown.cancel();
                        tracing::info!(parent_pid, "parent process exited; shutting down fdbase local");
                        break;
                    }
                }
            }
        }
    });
}

fn spawn_stdin_eof_watcher(shutdown: CancellationToken) {
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut handle = stdin.lock();
        let mut buf = String::new();
        loop {
            buf.clear();
            match handle.read_line(&mut buf) {
                Ok(0) | Err(_) => {
                    shutdown.cancel();
                    tracing::info!("stdin closed (EOF); shutting down fdbase local");
                    break;
                }
                Ok(_) => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_bind_validation_rejects_non_loopback_and_accepts_loopback()
    -> Result<(), Box<dyn std::error::Error>> {
        let v4 = validate_loopback_bind_addr("127.0.0.1:0")?;
        assert!(v4.ip().is_loopback());
        let v6 = validate_loopback_bind_addr("[::1]:8080")?;
        assert!(v6.ip().is_loopback());

        assert!(matches!(
            validate_loopback_bind_addr("0.0.0.0:8080"),
            Err(AppError::Config(_))
        ));
        assert!(matches!(
            validate_loopback_bind_addr("192.168.1.5:8080"),
            Err(AppError::Config(_))
        ));
        assert!(matches!(
            validate_loopback_bind_addr("not-an-addr"),
            Err(AppError::Config(_))
        ));
        Ok(())
    }

    #[test]
    fn bootstrap_token_parser_enforces_64_hex_format() -> Result<(), Box<dyn std::error::Error>> {
        let valid_tok = "0123456789abcdef".repeat(4);
        let parsed =
            parse_bootstrap_token_json(&format!(r#"{{"bootstrap_token":"{valid_tok}"}}"#))?;
        assert_eq!(parsed, valid_tok);

        assert!(parse_bootstrap_token_json(r#"{"bootstrap_token":"too-short"}"#).is_err());
        assert!(parse_bootstrap_token_json(r#"{"bootstrap_token":"zzzz"}"#).is_err());
        assert!(parse_bootstrap_token_json("not json").is_err());
        Ok(())
    }
}
