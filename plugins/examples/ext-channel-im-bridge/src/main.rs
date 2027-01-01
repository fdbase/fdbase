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
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::adapters::{
    ImBridgeConfig, ImProviderKind, dispatch_rendered_message, parse_inbound_callback,
    render_approval_card,
};
use crate::card::{OutboundApprovalCard, build_signed_callback, constant_time_eq};

type HmacSha256 = Hmac<Sha256>;

const MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const PLUGIN_ID: &str = "ext-channel-im-bridge";
const PLUGIN_VERSION: &str = env!("CARGO_PKG_VERSION");
const CALLBACK_ROUTE_PREFIX: &str = "/im/callback/";
const MAX_CALLBACK_SKEW_SECS: u64 = 300;
const HEADER_TELEGRAM_SECRET: &str = "x-telegram-bot-api-secret-token";
const HEADER_SLACK_TIMESTAMP: &str = "x-slack-request-timestamp";
const HEADER_SLACK_SIGNATURE: &str = "x-slack-signature";
const HEADER_GENERIC_TIMESTAMP: &str = "x-fdbase-timestamp";
const HEADER_GENERIC_SIGNATURE: &str = "x-fdbase-signature";

/// Fail-closed inbound authentication secrets for public `/im/callback/{provider}` routes.
#[derive(Debug, Clone, Default)]
struct InboundAuthConfig {
    telegram_webhook_secret: Option<String>,
    slack_signing_secret: Option<String>,
    generic_callback_secret: Option<String>,
}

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

fn get_header_ci<'a>(headers: &'a HashMap<String, String>, target: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(target))
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
}

fn decode_hex_digest(hex_str: &str) -> Option<[u8; 32]> {
    if hex_str.len() != 64 {
        return None;
    }
    let mut digest = [0u8; 32];
    hex::decode_to_slice(hex_str, &mut digest).ok()?;
    Some(digest)
}

fn verify_hmac_sha256_bytes(secret: &[u8], payload: &[u8], provided_digest: &[u8; 32]) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else {
        return false;
    };
    mac.update(payload);
    mac.verify_slice(provided_digest).is_ok()
}

fn verify_inbound_callback_auth(
    provider: ImProviderKind,
    headers: &HashMap<String, String>,
    raw_body: &str,
    auth: &InboundAuthConfig,
    now_secs: i64,
) -> Result<(), (u16, &'static str)> {
    match provider {
        ImProviderKind::Telegram => {
            let expected = auth
                .telegram_webhook_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or((503, "telegram inbound webhook secret not configured"))?;
            let provided = get_header_ci(headers, HEADER_TELEGRAM_SECRET)
                .ok_or((401, "missing telegram webhook secret token header"))?;
            if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
                return Err((401, "invalid telegram webhook secret token"));
            }
            Ok(())
        }
        ImProviderKind::Slack => {
            let secret = auth
                .slack_signing_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or((503, "slack inbound signing secret not configured"))?;
            let ts_raw = get_header_ci(headers, HEADER_SLACK_TIMESTAMP)
                .ok_or((401, "missing slack request timestamp header"))?;
            let ts = ts_raw
                .parse::<i64>()
                .ok()
                .filter(|&v| v > 0)
                .ok_or((401, "invalid slack request timestamp"))?;
            if ts.abs_diff(now_secs) > MAX_CALLBACK_SKEW_SECS {
                return Err((401, "slack request timestamp outside allowed skew window"));
            }
            let sig_header = get_header_ci(headers, HEADER_SLACK_SIGNATURE)
                .ok_or((401, "missing slack signature header"))?;
            let hex_part = sig_header
                .strip_prefix("v0=")
                .ok_or((401, "malformed slack signature header"))?;
            let provided_digest =
                decode_hex_digest(hex_part).ok_or((401, "malformed slack signature digest"))?;
            let basestring = format!("v0:{ts}:{raw_body}");
            if !verify_hmac_sha256_bytes(secret.as_bytes(), basestring.as_bytes(), &provided_digest)
            {
                return Err((401, "slack signature verification failed"));
            }
            Ok(())
        }
        ImProviderKind::GenericWebhook => {
            let secret = auth
                .generic_callback_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or((503, "generic callback signing secret not configured"))?;
            let ts_raw = get_header_ci(headers, HEADER_GENERIC_TIMESTAMP)
                .ok_or((401, "missing generic callback timestamp header"))?;
            let ts = ts_raw
                .parse::<i64>()
                .ok()
                .filter(|&v| v > 0)
                .ok_or((401, "invalid generic callback timestamp"))?;
            if ts.abs_diff(now_secs) > MAX_CALLBACK_SKEW_SECS {
                return Err((
                    401,
                    "generic callback timestamp outside allowed skew window",
                ));
            }
            let sig_header = get_header_ci(headers, HEADER_GENERIC_SIGNATURE)
                .ok_or((401, "missing generic callback signature header"))?;
            let hex_part = sig_header
                .strip_prefix("sha256=")
                .or_else(|| sig_header.strip_prefix("SHA256="))
                .ok_or((401, "malformed generic callback signature header"))?;
            let provided_digest = decode_hex_digest(hex_part)
                .ok_or((401, "malformed generic callback signature digest"))?;
            let basestring = format!("{ts}.{raw_body}");
            if !verify_hmac_sha256_bytes(secret.as_bytes(), basestring.as_bytes(), &provided_digest)
            {
                return Err((401, "generic callback signature verification failed"));
            }
            Ok(())
        }
    }
}

async fn handle_http_callback(
    req: WireHttpInvokeParams,
    signing_secret: &[u8],
    inbound_auth: &InboundAuthConfig,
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
    if let Err((status, msg)) =
        verify_inbound_callback_auth(provider, &req.headers, body_str, inbound_auth, now_secs)
    {
        return json_http_response(
            status,
            json!({
                "accepted": false,
                "error": msg,
            }),
        );
    }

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
            payload: signed_json,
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

    // Never echo `signed_callback` or HMAC signatures in HTTP responses.
    json_http_response(
        200,
        json!({
            "accepted": true,
            "forwarded": forwarded,
            "provider": provider.as_str(),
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
    let inbound_auth = Arc::new(InboundAuthConfig {
        telegram_webhook_secret: env::var("TELEGRAM_WEBHOOK_SECRET_TOKEN").ok(),
        slack_signing_secret: env::var("SLACK_SIGNING_SECRET").ok(),
        generic_callback_secret: env::var("GENERIC_CALLBACK_SIGNING_SECRET").ok(),
    });
    let signing_secret_bytes = Arc::new(signing_secret.into_bytes());
    let http_client = Arc::new(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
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
    let callback_auth = Arc::clone(&inbound_auth);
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
            let auth = Arc::clone(&callback_auth);
            let slot = Arc::clone(&callback_slot);
            Box::pin(async move {
                let handle = slot.read().await.clone();
                Ok(handle_http_callback(req, &secret, &auth, handle, Utc::now().timestamp()).await)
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

    fn compute_hmac_hex(secret: &str, payload: &str) -> Result<String, Box<dyn std::error::Error>> {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes())?;
        mac.update(payload.as_bytes());
        Ok(hex::encode(mac.finalize().into_bytes()))
    }

    fn http_req(
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<String>,
    ) -> WireHttpInvokeParams {
        WireHttpInvokeParams {
            method: method.to_string(),
            path: path.to_string(),
            query: HashMap::new(),
            headers: headers
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect(),
            body,
        }
    }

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
    async fn render_and_dry_run_tools_never_leak_live_credentials()
    -> Result<(), Box<dyn std::error::Error>> {
        let secrets = [
            "999888777:AAH-LIVE-TELEGRAM-SECRET",
            "https://hooks.slack.com/services/TSECRET/BSECRET/LIVEWEBHOOK",
            "TSECRET/BSECRET/LIVEWEBHOOK",
            "https://hooks.example.com/private/LIVE-PATH-TOKEN",
            "LIVE-PATH-TOKEN",
            "Bearer LIVE-GENERIC-HEADER-SECRET",
        ];
        let cfg = ImBridgeConfig {
            default_provider: Some(ImProviderKind::Telegram),
            telegram_bot_token: Some(secrets[0].to_string()),
            slack_webhook_url: Some(secrets[1].to_string()),
            generic_webhook_url: Some(secrets[3].to_string()),
            generic_header_name: Some("Authorization".to_string()),
            generic_header_value: Some(secrets[5].to_string()),
        };
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let card_json = json!({
            "approval_id": "apr_42",
            "callback_token": "00112233445566778899aabb",
            "space_id": "spc_1",
            "external_chat_id": "-10012345",
            "title": "Approve prod change",
            "summary": "Run migration"
        });

        for provider in ["telegram", "slack", "generic_webhook"] {
            let rendered = handle_render_card_tool(
                WireToolInvokeParams {
                    tool_name: "im_render_approval_card".to_string(),
                    space_id: "spc_1".to_string(),
                    arguments: json!({ "provider": provider, "card": card_json }),
                },
                &cfg,
            )?;
            assert!(rendered.ok);
            let dry_run = handle_dispatch_card_tool(
                WireToolInvokeParams {
                    tool_name: "im_dispatch_approval_card".to_string(),
                    space_id: "spc_1".to_string(),
                    arguments: json!({ "provider": provider, "card": card_json, "dry_run": true }),
                },
                &cfg,
                &http,
            )
            .await?;
            assert!(dry_run.ok);

            for output in [
                rendered.result_json.to_string(),
                dry_run.result_json.to_string(),
            ] {
                for secret in secrets {
                    assert!(!output.contains(secret), "{provider} leaked '{secret}'");
                }
            }
        }

        // SSRF webhook URL must fail without echoing the secret URL.
        let ssrf_cfg = ImBridgeConfig {
            slack_webhook_url: Some("https://169.254.43518/secret-token".to_string()),
            ..Default::default()
        };
        let ssrf_res = handle_dispatch_card_tool(
            WireToolInvokeParams {
                tool_name: "im_dispatch_approval_card".to_string(),
                space_id: "spc_1".to_string(),
                arguments: json!({ "provider": "slack", "card": card_json, "dry_run": false }),
            },
            &ssrf_cfg,
            &http,
        )
        .await?;
        assert!(!ssrf_res.ok);
        assert!(!ssrf_res.summary.contains("secret-token"));
        assert!(!ssrf_res.result_json.to_string().contains("secret-token"));
        Ok(())
    }

    #[tokio::test]
    async fn http_callback_enforces_fail_closed_inbound_auth_and_never_echoes_signed_callback()
    -> Result<(), Box<dyn std::error::Error>> {
        let host_secret = b"super-secret-callback-key";
        let now = 1_750_000_000;
        let auth_cfg = InboundAuthConfig {
            telegram_webhook_secret: Some("tg-secret-token-xyz".to_string()),
            slack_signing_secret: Some("slack-signing-secret-xyz".to_string()),
            generic_callback_secret: Some("generic-hmac-secret-xyz".to_string()),
        };

        let tg_body = json!({
            "callback_query": {
                "id": "cb1",
                "from": { "id": 424242 },
                "data": "fdb:approve:00112233445566778899aabb"
            }
        })
        .to_string();
        let slack_body = json!({
            "user": { "id": "U0123ABCD" },
            "actions": [{ "action_id": "fdb_reject", "value": "fdb:reject:00112233445566778899aabb" }]
        })
        .to_string();
        let generic_body = json!({
            "callback_token": "00112233445566778899aabb",
            "decision": "approve",
            "actor_external_id": "custom:alice"
        })
        .to_string();

        // 1. Unconfigured secrets fail closed (503); missing headers fail (401).
        let empty_auth = InboundAuthConfig::default();
        for (path, body) in [
            ("/im/callback/telegram", &tg_body),
            ("/im/callback/slack", &slack_body),
            ("/im/callback/generic", &generic_body),
        ] {
            let r503 = handle_http_callback(
                http_req("POST", path, &[], Some(body.clone())),
                host_secret,
                &empty_auth,
                None,
                now,
            )
            .await;
            assert_eq!(r503.status, 503, "expected 503 fail-closed on {path}");
            assert!(!r503.body.contains("signed_callback"));

            let r401 = handle_http_callback(
                http_req("POST", path, &[], Some(body.clone())),
                host_secret,
                &auth_cfg,
                None,
                now,
            )
            .await;
            assert_eq!(r401.status, 401, "expected 401 missing auth on {path}");
        }

        // 2. Invalid secret / stale timestamp / bad HMAC all rejected with 401.
        let bad_tg = handle_http_callback(
            http_req(
                "POST",
                "/im/callback/telegram",
                &[("X-Telegram-Bot-Api-Secret-Token", "wrong-token")],
                Some(tg_body.clone()),
            ),
            host_secret,
            &auth_cfg,
            None,
            now,
        )
        .await;
        assert_eq!(bad_tg.status, 401);

        let stale_ts = now - 301;
        let stale_ts_str = stale_ts.to_string();
        let stale_slack_sig = format!(
            "v0={}",
            compute_hmac_hex(
                "slack-signing-secret-xyz",
                &format!("v0:{stale_ts}:{slack_body}")
            )?
        );
        let stale_slack = handle_http_callback(
            http_req(
                "POST",
                "/im/callback/slack",
                &[
                    ("X-Slack-Request-Timestamp", &stale_ts_str),
                    ("X-Slack-Signature", &stale_slack_sig),
                ],
                Some(slack_body.clone()),
            ),
            host_secret,
            &auth_cfg,
            None,
            now,
        )
        .await;
        assert_eq!(stale_slack.status, 401);

        let now_str = now.to_string();
        let bad_gen_sig = format!("sha256={}", "0".repeat(64));
        let bad_gen = handle_http_callback(
            http_req(
                "POST",
                "/im/callback/generic",
                &[
                    ("X-FDBase-Timestamp", &now_str),
                    ("X-FDBase-Signature", &bad_gen_sig),
                ],
                Some(generic_body.clone()),
            ),
            host_secret,
            &auth_cfg,
            None,
            now,
        )
        .await;
        assert_eq!(bad_gen.status, 401);

        // 3. Valid inbound auth for all 3 providers succeeds and NEVER echoes signed_callback.
        let slack_sig = format!(
            "v0={}",
            compute_hmac_hex(
                "slack-signing-secret-xyz",
                &format!("v0:{now}:{slack_body}")
            )?
        );
        let gen_sig = format!(
            "sha256={}",
            compute_hmac_hex("generic-hmac-secret-xyz", &format!("{now}.{generic_body}"))?
        );
        let valid_cases = [
            (
                "/im/callback/telegram",
                vec![("X-Telegram-Bot-Api-Secret-Token", "tg-secret-token-xyz")],
                tg_body,
            ),
            (
                "/im/callback/slack",
                vec![
                    ("X-Slack-Request-Timestamp", now_str.as_str()),
                    ("X-Slack-Signature", slack_sig.as_str()),
                ],
                slack_body,
            ),
            (
                "/im/callback/generic",
                vec![
                    ("X-FDBase-Timestamp", now_str.as_str()),
                    ("X-FDBase-Signature", gen_sig.as_str()),
                ],
                generic_body,
            ),
        ];
        for (path, headers, body) in valid_cases {
            let resp = handle_http_callback(
                http_req("POST", path, &headers, Some(body)),
                host_secret,
                &auth_cfg,
                None,
                now,
            )
            .await;
            assert_eq!(resp.status, 200, "expected 200 on {path}");
            let parsed: Value = serde_json::from_str(&resp.body)?;
            assert_eq!(parsed["accepted"], json!(true));
            assert!(parsed.get("signed_callback").is_none());
            assert!(!resp.body.contains("signature"));
            assert!(!resp.body.contains("00112233445566778899aabb"));
        }

        let health = handle_http_callback(
            http_req("GET", "/healthz", &[], None),
            host_secret,
            &auth_cfg,
            None,
            now,
        )
        .await;
        assert_eq!(health.status, 200);
        Ok(())
    }
}
