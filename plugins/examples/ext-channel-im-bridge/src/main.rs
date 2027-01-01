//! FDBase external IM approval channel bridge sidecar (`ext-channel-im-bridge`).

mod adapters;
mod card;

use std::collections::HashMap;
use std::env;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireChannelAck,
    WireChannelCardActionParams, WireChannelOutboundParams, WireClient, WireClientConfig,
    WireHandle, WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams,
    WireToolResultParams, validate_manifest_str,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::adapters::{
    ImBridgeConfig, ImProviderKind, dispatch_rendered_message, parse_inbound_callback,
    render_approval_card,
};
use crate::card::{OutboundApprovalCard, build_signed_callback};

const MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const PLUGIN_ID: &str = "ext-channel-im-bridge";
const PLUGIN_VERSION: &str = env!("CARGO_PKG_VERSION");
const CALLBACK_ROUTE_PREFIX: &str = "/im/callback/";

#[derive(Debug, Deserialize)]
struct RenderCardArgs {
    provider: ImProviderKind,
    card: OutboundApprovalCard,
}

#[derive(Debug, Deserialize)]
struct DispatchCardArgs {
    provider: ImProviderKind,
    card: OutboundApprovalCard,
    #[serde(default)]
    dry_run: bool,
}

fn load_and_validate_manifest() -> Result<ManifestV2, SdkError> {
    let report = validate_manifest_str(MANIFEST_JSON)?;
    Ok(report.manifest)
}

fn find_tool_descriptor(manifest: &ManifestV2, name: &str) -> Result<ToolDescriptor, SdkError> {
    manifest
        .tools
        .iter()
        .find(|t| t.name == name)
        .cloned()
        .ok_or_else(|| {
            SdkError::InvalidManifest(format!("manifest missing tool descriptor '{name}'"))
        })
}

fn json_http_response(status: u16, body: Value) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    WireHttpInvokeResult {
        status,
        headers,
        body: body.to_string(),
    }
}

fn handle_render_card_tool(
    params: WireToolInvokeParams,
    config: &ImBridgeConfig,
) -> Result<WireToolResultParams, SdkError> {
    let args: RenderCardArgs = serde_json::from_value(params.arguments).map_err(|err| {
        SdkError::Protocol(format!("invalid im_render_approval_card arguments: {err}"))
    })?;
    match render_approval_card(args.provider, &args.card, config) {
        Ok(rendered) => {
            let result_json = serde_json::to_value(&rendered)
                .map_err(|err| SdkError::Protocol(format!("serialize rendered card: {err}")))?;
            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary: format!(
                    "Rendered {} approval card for approval_id '{}'",
                    args.provider.as_str(),
                    args.card.approval_id
                ),
                result_json,
            })
        }
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: format!("Failed to render approval card: {err}"),
            result_json: json!({ "error": err.to_string() }),
        }),
    }
}

async fn handle_dispatch_card_tool(
    params: WireToolInvokeParams,
    config: &ImBridgeConfig,
    http: &reqwest::Client,
) -> Result<WireToolResultParams, SdkError> {
    let args: DispatchCardArgs = serde_json::from_value(params.arguments).map_err(|err| {
        SdkError::Protocol(format!(
            "invalid im_dispatch_approval_card arguments: {err}"
        ))
    })?;

    let rendered = match render_approval_card(args.provider, &args.card, config) {
        Ok(r) => r,
        Err(err) => {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("Invalid approval card: {err}"),
                result_json: json!({ "error": err.to_string() }),
            });
        }
    };

    if args.dry_run {
        let rendered_json = serde_json::to_value(&rendered)
            .map_err(|err| SdkError::Protocol(format!("serialize rendered card: {err}")))?;
        return Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: true,
            summary: format!(
                "Dry-run rendered {} approval card for '{}'",
                args.provider.as_str(),
                args.card.approval_id
            ),
            result_json: json!({ "dry_run": true, "rendered": rendered_json }),
        });
    }

    match dispatch_rendered_message(http, &rendered, config).await {
        Ok(provider_response) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: true,
            summary: format!(
                "Dispatched {} approval card for '{}'",
                args.provider.as_str(),
                args.card.approval_id
            ),
            result_json: json!({
                "dispatched": true,
                "provider": args.provider.as_str(),
                "provider_response": provider_response,
            }),
        }),
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: format!("Failed to dispatch approval card: {err}"),
            result_json: json!({ "dispatched": false, "error": err.to_string() }),
        }),
    }
}

async fn handle_channel_outbound(
    params: WireChannelOutboundParams,
    config: &ImBridgeConfig,
    http: &reqwest::Client,
) -> Result<WireChannelAck, SdkError> {
    let provider = ImProviderKind::parse(&params.channel)
        .or_else(|_| {
            config
                .default_provider
                .ok_or_else(|| adapters::AdapterError::UnsupportedProvider(params.channel.clone()))
        })
        .map_err(|err| SdkError::Protocol(err.to_string()))?;

    let card: OutboundApprovalCard = if let Some(card_val) = params.metadata.get("approval_card") {
        serde_json::from_value(card_val.clone())
            .map_err(|err| SdkError::Protocol(format!("invalid metadata.approval_card: {err}")))?
    } else {
        return Ok(WireChannelAck {
            ok: false,
            message_id: None,
            error: Some("channel.outbound metadata.approval_card is required".to_string()),
        });
    };

    let rendered = match render_approval_card(provider, &card, config) {
        Ok(r) => r,
        Err(err) => {
            return Ok(WireChannelAck {
                ok: false,
                message_id: None,
                error: Some(err.to_string()),
            });
        }
    };

    match dispatch_rendered_message(http, &rendered, config).await {
        Ok(_) => Ok(WireChannelAck {
            ok: true,
            message_id: Some(format!("{}:{}", provider.as_str(), card.approval_id)),
            error: None,
        }),
        Err(err) => Ok(WireChannelAck {
            ok: false,
            message_id: None,
            error: Some(err.to_string()),
        }),
    }
}

async fn handle_http_callback(
    req: WireHttpInvokeParams,
    signing_secret: &[u8],
    wire_handle: Option<WireHandle>,
    now_secs: i64,
) -> WireHttpInvokeResult {
    if req.path == "/healthz" {
        if !req.method.eq_ignore_ascii_case("GET") {
            return json_http_response(405, json!({ "error": "method_not_allowed" }));
        }
        return json_http_response(
            200,
            json!({
                "ok": true,
                "plugin": PLUGIN_ID,
                "version": PLUGIN_VERSION,
            }),
        );
    }

    let Some(provider_slug) = req.path.strip_prefix(CALLBACK_ROUTE_PREFIX) else {
        return json_http_response(404, json!({ "error": "not_found" }));
    };

    if !req.method.eq_ignore_ascii_case("POST") {
        return json_http_response(405, json!({ "error": "method_not_allowed" }));
    }

    let provider = match ImProviderKind::parse(provider_slug) {
        Ok(p) => p,
        Err(err) => return json_http_response(404, json!({ "error": err.to_string() })),
    };

    let body_str = req.body.as_deref().unwrap_or("");
    let payload: Value = match serde_json::from_str(body_str) {
        Ok(v) => v,
        Err(err) => {
            return json_http_response(
                400,
                json!({ "error": format!("invalid callback JSON body: {err}") }),
            );
        }
    };

    let action = match parse_inbound_callback(provider, &payload) {
        Ok(a) => a,
        Err(err) => return json_http_response(400, json!({ "error": err.to_string() })),
    };

    let signed = match build_signed_callback(
        signing_secret,
        &action.callback_token,
        action.decision,
        &action.actor_external_id,
        action.note.clone(),
        now_secs,
        None,
    ) {
        Ok(s) => s,
        Err(err) => return json_http_response(422, json!({ "error": err.to_string() })),
    };

    let signed_json = match serde_json::to_value(&signed) {
        Ok(v) => v,
        Err(err) => {
            return json_http_response(
                500,
                json!({ "error": format!("serialize signed callback: {err}") }),
            );
        }
    };

    let mut forwarded = false;
    if let Some(handle) = wire_handle {
        let card_action = WireChannelCardActionParams {
            channel: provider.as_str().to_string(),
            action_id: format!("imcard:{}", signed.decision.as_str()),
            actor_id: signed.actor_external_id.clone(),
            payload: signed_json.clone(),
        };
        match handle.send_channel_card_action(card_action).await {
            Ok(ack) if ack.ok => forwarded = true,
            Ok(ack) => {
                tracing::warn!(
                    provider = provider.as_str(),
                    error = ?ack.error,
                    "host rejected forwarded channel.card_action"
                );
            }
            Err(err) => {
                tracing::warn!(
                    provider = provider.as_str(),
                    error = %err,
                    "failed to forward signed callback via wire channel.card_action"
                );
            }
        }
    }

    json_http_response(
        200,
        json!({
            "accepted": true,
            "forwarded": forwarded,
            "provider": provider.as_str(),
            "signed_callback": signed_json,
        }),
    )
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let mut manifest = load_and_validate_manifest()?;
    let render_desc = find_tool_descriptor(&manifest, "im_render_approval_card")?;
    let dispatch_desc = find_tool_descriptor(&manifest, "im_dispatch_approval_card")?;
    if render_desc.risk_level != ToolRiskLevel::ReadOnly {
        return Err(
            SdkError::InvalidManifest("im_render_approval_card must be ReadOnly".into()).into(),
        );
    }
    if dispatch_desc.risk_level != ToolRiskLevel::WriteRequiresApproval {
        return Err(SdkError::InvalidManifest(
            "im_dispatch_approval_card must be WriteRequiresApproval".into(),
        )
        .into());
    }

    let endpoint = env::var("FDBASE_WIRE_URL")
        .map_err(|_| SdkError::Protocol("FDBASE_WIRE_URL is required".into()))?;
    let token = env::var("FDBASE_PLUGIN_TOKEN")
        .map_err(|_| SdkError::Auth("FDBASE_PLUGIN_TOKEN is required".into()))?;
    let signing_secret = env::var("FDBASE_CALLBACK_SIGNING_SECRET")
        .map_err(|_| SdkError::Auth("FDBASE_CALLBACK_SIGNING_SECRET is required".into()))?;

    let default_provider = env::var("IM_DEFAULT_PROVIDER")
        .ok()
        .and_then(|v| ImProviderKind::parse(&v).ok());
    let bridge_config = Arc::new(ImBridgeConfig {
        default_provider,
        telegram_bot_token: env::var("TELEGRAM_BOT_TOKEN").ok(),
        slack_webhook_url: env::var("SLACK_WEBHOOK_URL").ok(),
        generic_webhook_url: env::var("GENERIC_WEBHOOK_URL").ok(),
        generic_header_name: env::var("GENERIC_WEBHOOK_HEADER_NAME").ok(),
        generic_header_value: env::var("GENERIC_WEBHOOK_HEADER_VALUE").ok(),
    });
    let signing_secret_bytes = Arc::new(signing_secret.into_bytes());
    let http_client = Arc::new(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| SdkError::Transport(format!("build HTTP client: {err}")))?,
    );

    let plugin_id = env::var("FDBASE_PLUGIN_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| PLUGIN_ID.to_string());
    let plugin_version = env::var("FDBASE_PLUGIN_VERSION")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| PLUGIN_VERSION.to_string());
    manifest.id = plugin_id.clone();
    manifest.version = plugin_version.clone();

    let mut wire_cfg = WireClientConfig::new(endpoint, token, plugin_id, plugin_version);
    wire_cfg.capabilities = manifest.capabilities.clone();
    wire_cfg.manifest = Some(manifest);

    let handle_slot: Arc<tokio::sync::RwLock<Option<WireHandle>>> =
        Arc::new(tokio::sync::RwLock::new(None));

    let render_cfg = Arc::clone(&bridge_config);
    let dispatch_cfg = Arc::clone(&bridge_config);
    let dispatch_http = Arc::clone(&http_client);
    let outbound_cfg = Arc::clone(&bridge_config);
    let outbound_http = Arc::clone(&http_client);
    let callback_secret = Arc::clone(&signing_secret_bytes);
    let callback_slot = Arc::clone(&handle_slot);

    let client = WireClient::builder(wire_cfg)
        .tool(
            render_desc,
            Arc::new(move |params, _cancel| {
                let cfg = Arc::clone(&render_cfg);
                Box::pin(async move { handle_render_card_tool(params, &cfg) })
            }),
        )
        .tool(
            dispatch_desc,
            Arc::new(move |params, _cancel| {
                let cfg = Arc::clone(&dispatch_cfg);
                let http = Arc::clone(&dispatch_http);
                Box::pin(async move { handle_dispatch_card_tool(params, &cfg, &http).await })
            }),
        )
        .on_channel_outbound(Arc::new(move |params, _cancel| {
            let cfg = Arc::clone(&outbound_cfg);
            let http = Arc::clone(&outbound_http);
            Box::pin(async move { handle_channel_outbound(params, &cfg, &http).await })
        }))
        .on_http(Arc::new(move |req, _cancel| {
            let secret = Arc::clone(&callback_secret);
            let slot = Arc::clone(&callback_slot);
            Box::pin(async move {
                let handle = slot.read().await.clone();
                Ok(handle_http_callback(req, &secret, handle, Utc::now().timestamp()).await)
            })
        }))
        .build()?;

    {
        let mut guard = handle_slot.write().await;
        *guard = Some(client.handle());
    }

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
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, PluginDriver, PluginGrade};

    use super::*;
    use crate::card::{ApprovalDecision, verify_card_callback_signature};

    #[test]
    fn embedded_manifest_is_valid_manifest_v2() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_and_validate_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-channel-im-bridge");
        assert_eq!(manifest.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(manifest.effective_grade(), PluginGrade::G1);
        assert_eq!(manifest.public_routes.len(), 3);
        Ok(())
    }

    #[tokio::test]
    async fn http_callback_signs_telegram_and_slack_actions_with_hmac_sha256()
    -> Result<(), Box<dyn std::error::Error>> {
        let secret = b"super-secret-callback-key";
        let now = 1_750_000_000;

        let tg_req = WireHttpInvokeParams {
            method: "POST".to_string(),
            path: "/im/callback/telegram".to_string(),
            query: HashMap::new(),
            headers: HashMap::new(),
            body: Some(
                json!({
                    "callback_query": {
                        "id": "cb1",
                        "from": { "id": 424242 },
                        "data": "fdb:approve:00112233445566778899aabb"
                    }
                })
                .to_string(),
            ),
        };
        let tg_resp = handle_http_callback(tg_req, secret, None, now).await;
        assert_eq!(tg_resp.status, 200);
        let parsed: Value = serde_json::from_str(&tg_resp.body)?;
        assert_eq!(parsed["accepted"], json!(true));
        let cb = &parsed["signed_callback"];
        let sig = cb["signature"].as_str().ok_or("missing signature")?;
        let nonce = cb["nonce"].as_str().ok_or("missing nonce")?;
        assert!(verify_card_callback_signature(
            secret,
            "00112233445566778899aabb",
            ApprovalDecision::Approve,
            now,
            nonce,
            "telegram:424242",
            sig,
        )?);

        let health = handle_http_callback(
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/healthz".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
            secret,
            None,
            now,
        )
        .await;
        assert_eq!(health.status, 200);
        Ok(())
    }
}
