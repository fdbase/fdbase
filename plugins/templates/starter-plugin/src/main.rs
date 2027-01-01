//! Community starter plugin demonstrating FDBase `ManifestV2`, Wire v2 sidecar RPC,
//! declarative UI slot cards (`chat_artifact` / `inspector`), and local dev hot-reload helpers.

use std::env;
use std::sync::Arc;

use fdbase_plugin_sdk::{
    DevReloadSession, ManifestAuditReport, SdkError, ToolDescriptor, UiSlot, WireClient,
    WireClientConfig, WireToolInvokeParams, WireToolResultParams, validate_manifest_str,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

const MANIFEST_JSON: &str = include_str!("../manifest.v2.json");

#[derive(Debug, Deserialize)]
struct SummarizeCardArgs {
    title: String,
    #[serde(default)]
    items: Vec<String>,
}

/// Declarative Tone UI card payload rendered natively by FDBase in `chat_artifact` / `inspector`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DeclarativeSlotCard {
    schema: &'static str,
    slot: UiSlot,
    title: String,
    sections: Vec<Value>,
}

fn load_audit_report() -> Result<ManifestAuditReport, SdkError> {
    validate_manifest_str(MANIFEST_JSON)
}

fn find_tool(report: &ManifestAuditReport, name: &str) -> Result<ToolDescriptor, SdkError> {
    report
        .manifest
        .tools
        .iter()
        .find(|t| t.name == name)
        .cloned()
        .ok_or_else(|| SdkError::InvalidManifest(format!("missing tool '{name}' in manifest")))
}

fn build_declarative_card(args: &SummarizeCardArgs) -> DeclarativeSlotCard {
    let bullets: Vec<Value> = args
        .items
        .iter()
        .filter(|s| !s.trim().is_empty())
        .map(|s| json!({ "kind": "bullet", "text": s.trim() }))
        .collect();

    DeclarativeSlotCard {
        schema: "fdbase.ui.declarative/v1",
        slot: UiSlot::ChatArtifact,
        title: args.title.trim().to_string(),
        sections: vec![json!({
            "kind": "list",
            "items": bullets,
        })],
    }
}

fn handle_summarize_card(params: WireToolInvokeParams) -> Result<WireToolResultParams, SdkError> {
    let args: SummarizeCardArgs = serde_json::from_value(params.arguments).map_err(|err| {
        SdkError::Protocol(format!("invalid starter_summarize_card arguments: {err}"))
    })?;
    if args.title.trim().is_empty() {
        return Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: "title must not be empty".to_string(),
            result_json: json!({ "error": "empty_title" }),
        });
    }

    let card = build_declarative_card(&args);
    let card_json = serde_json::to_value(&card)
        .map_err(|err| SdkError::Protocol(format!("serialize declarative UI card: {err}")))?;

    Ok(WireToolResultParams {
        tool_name: Some(params.tool_name),
        ok: true,
        summary: format!("Built declarative chat_artifact card '{}'", card.title),
        result_json: json!({
            "ui_card": card_json,
            "space_id": params.space_id,
        }),
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let report = load_audit_report()?;
    let dev_session = DevReloadSession::new(&report);
    tracing::info!(
        plugin_id = %report.manifest.id,
        fingerprint = %dev_session.last_fingerprint(),
        requires_hitl_prompt = report.permissions.requires_hitl_prompt,
        "starter-plugin manifest validated"
    );

    if env::args().any(|arg| arg == "--validate-only") {
        println!("{}", serde_json::to_string_pretty(&report.permissions)?);
        return Ok(());
    }

    let summarize_desc = find_tool(&report, "starter_summarize_card")?;
    let endpoint = env::var("FDBASE_WIRE_URL")
        .map_err(|_| SdkError::Protocol("FDBASE_WIRE_URL is required".into()))?;
    let token = env::var("FDBASE_PLUGIN_TOKEN")
        .map_err(|_| SdkError::Auth("FDBASE_PLUGIN_TOKEN is required".into()))?;

    let mut config = WireClientConfig::new(
        endpoint,
        token,
        report.manifest.id.clone(),
        report.manifest.version.clone(),
    );
    config.capabilities = report.manifest.capabilities.clone();
    config.manifest = Some(report.manifest);

    let client = WireClient::builder(config)
        .tool(
            summarize_desc,
            Arc::new(|params, _cancel| Box::pin(async move { handle_summarize_card(params) })),
        )
        .build()?;

    let shutdown = CancellationToken::new();
    let sig_token = shutdown.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        sig_token.cancel();
    });

    client.run_with_reconnect(shutdown).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, NetworkPolicy, PluginDriver, PluginGrade};

    use super::*;

    #[test]
    fn manifest_validates_and_parses_sandbox_permissions() -> Result<(), Box<dyn std::error::Error>>
    {
        let report = load_audit_report()?;
        assert_eq!(report.manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(report.permissions.grade, PluginGrade::G1);
        assert_eq!(report.permissions.driver, PluginDriver::Sidecar);
        assert_eq!(report.permissions.network_policy, NetworkPolicy::None);
        assert!(report.permissions.requires_hitl_prompt);
        assert_eq!(
            report.permissions.ui_slots,
            vec![UiSlot::ChatArtifact, UiSlot::Inspector]
        );
        Ok(())
    }

    #[test]
    fn declarative_ui_card_tool_renders_chat_artifact() -> Result<(), Box<dyn std::error::Error>> {
        let res = handle_summarize_card(WireToolInvokeParams {
            tool_name: "starter_summarize_card".to_string(),
            space_id: "spc_demo".to_string(),
            arguments: json!({
                "title": "Weekly Release Checklist",
                "items": ["Verify migrations", "Run make test-plugins"]
            }),
        })?;
        assert!(res.ok);
        assert_eq!(
            res.result_json["ui_card"]["schema"],
            json!("fdbase.ui.declarative/v1")
        );
        assert_eq!(res.result_json["ui_card"]["slot"], json!("chat_artifact"));
        assert_eq!(
            res.result_json["ui_card"]["title"],
            json!("Weekly Release Checklist")
        );
        Ok(())
    }
}
