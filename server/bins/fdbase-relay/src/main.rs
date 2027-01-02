use std::{net::SocketAddr, sync::Arc};

use clap::Parser;
use fdbase_relay::{RelayConfig, RelayState, build_router};
use tracing::info;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
struct Args {
    #[arg(long, default_value = "0.0.0.0:8443")]
    bind: SocketAddr,
    #[arg(long, default_value = "fdbase-relay-local")]
    relay_id: String,
    #[arg(long)]
    relay_token: Option<String>,
    #[arg(long, default_value_t = 16)]
    max_links_per_host: usize,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let f = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(f).init();
    let a = Args::parse();
    let tok = a
        .relay_token
        .or_else(|| std::env::var("FDBASE_RELAY_TOKEN").ok());
    let cfg = RelayConfig {
        relay_id: a.relay_id,
        relay_token: tok,
        max_links_per_host: a.max_links_per_host,
        ..Default::default()
    };
    let st = Arc::new(RelayState::new(cfg));
    let (sd, ln) = (
        Arc::clone(&st),
        tokio::net::TcpListener::bind(a.bind).await?,
    );
    info!(bind = %a.bind, "fdbase-relay listening");
    axum::serve(ln, build_router(st))
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            sd.trigger_drain("relay_shutdown", 1_000, None);
            sd.shutdown.cancel();
        })
        .await?;
    Ok(())
}
