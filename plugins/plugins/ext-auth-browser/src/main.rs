//! FDBase external authenticated browser bridge plugin (`ext-auth-browser`).
//!
//! Exposes controlled web automation tools over standard MCP JSON-RPC 2.0 stdio
//! while delegating actual browser execution to a user-owned local CDP or
//! `ego-browser` proxy endpoint.

mod bridge;
mod guard;
mod mcp;

use std::env;
use std::net::Ipv4Addr;
use std::sync::Arc;

use fdbase_plugin_sdk::{ManifestV2, SdkError, validate_manifest_str};
use tokio::io::BufReader;
use tracing_subscriber::EnvFilter;

use crate::bridge::{
    BridgeConfig, BridgeMode, BrowserBridge, DryRunBrowserBridge, HttpBrowserBridge,
};
use crate::guard::DomainAllowlist;
use crate::mcp::McpBrowserServer;

const MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const DEFAULT_BRIDGE_PORT: u16 = 9222;

fn default_bridge_endpoint() -> String {
    format!("{}://{}:{DEFAULT_BRIDGE_PORT}", "http", Ipv4Addr::LOCALHOST)
}

fn load_and_validate_manifest() -> Result<ManifestV2, SdkError> {
    let report = validate_manifest_str(MANIFEST_JSON)?;
    Ok(report.manifest)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Log to stderr so stdout remains clean for MCP JSON-RPC 2.0 frames.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let manifest = load_and_validate_manifest()?;

    let mode_raw = env::var("AUTH_BROWSER_BRIDGE_MODE").unwrap_or_else(|_| "ego_browser".into());
    let mode = BridgeMode::parse(&mode_raw)?;
    let endpoint =
        env::var("AUTH_BROWSER_BRIDGE_URL").unwrap_or_else(|_| default_bridge_endpoint());
    let token = env::var("AUTH_BROWSER_BRIDGE_TOKEN").ok();
    let timeout_secs = env::var("AUTH_BROWSER_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(20);

    let allowed_csv = env::var("AUTH_BROWSER_ALLOWED_DOMAINS")
        .unwrap_or_else(|_| manifest.permissions.egress_domains.join(","));
    let allowlist = DomainAllowlist::from_csv(&allowed_csv)?;
    if allowlist.is_empty() {
        return Err(SdkError::InvalidManifest(
            "AUTH_BROWSER_ALLOWED_DOMAINS must contain at least one allowed domain".into(),
        )
        .into());
    }

    let bridge: Arc<dyn BrowserBridge> = match mode {
        BridgeMode::DryRun => Arc::new(DryRunBrowserBridge::new()),
        BridgeMode::EgoBrowser | BridgeMode::CdpProxy => {
            let cfg = BridgeConfig::new(mode, endpoint, token, timeout_secs)?;
            Arc::new(HttpBrowserBridge::new(cfg)?)
        }
    };

    let server = McpBrowserServer::new(
        manifest.id,
        manifest.version,
        manifest.tools,
        allowlist,
        bridge,
    );

    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    server.serve_io(stdin, stdout).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, PluginDriver, PluginGrade, ToolRiskLevel};

    use super::*;

    #[test]
    fn embedded_manifest_satisfies_v2_constitution() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_and_validate_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-auth-browser");
        assert_eq!(manifest.effective_driver(), PluginDriver::Mcp);
        assert_eq!(manifest.effective_grade(), PluginGrade::G1);
        assert_eq!(manifest.tools.len(), 5);

        let mut read_only = 0usize;
        let mut approval_required = 0usize;
        for tool in &manifest.tools {
            match tool.risk_level {
                ToolRiskLevel::ReadOnly => read_only += 1,
                ToolRiskLevel::WriteRequiresApproval => approval_required += 1,
            }
        }
        assert_eq!(read_only, 3);
        assert_eq!(approval_required, 2);
        Ok(())
    }
}
