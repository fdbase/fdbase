//! FDBase WeCom encrypted callback channel and HITL approval Wire v2 sidecar.

mod crypto;
mod handler;

use std::env;
use std::sync::Arc;
use std::time::{Duration, Instant};

use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireChannelAck, WireChannelOutboundParams,
    WireClient, WireClientConfig, WireToolInvokeParams, WireToolResultParams,
};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::crypto::{WeComCipher, validate_callback_token};
use crate::handler::{WeComHandler, WireHandleDispatcher};

const MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const DEFAULT_WECOM_API_BASE: &str = "https://qyapi.weixin.qq.com";
const TOOL_SEND_APPROVAL_CARD: &str = "wecom_send_approval_card";

#[derive(Debug, Clone)]
struct CachedAccessToken {
    token: String,
    expires_at: Instant,
}

#[derive(Debug, Deserialize)]
struct WeComTokenResponse {
    #[serde(default)]
    errcode: i64,
    #[serde(default)]
    errmsg: String,
    #[serde(default)]
    access_token: String,
    #[serde(default)]
    expires_in: u64,
}

#[derive(Debug, Deserialize)]
struct WeComApiResponse {
    #[serde(default)]
    errcode: i64,
    #[serde(default)]
    errmsg: String,
    #[serde(default)]
    msgid: Option<String>,
}

/// Outbound HTTP client for WeCom REST APIs (configurable `WECOM_API_BASE`).
#[derive(Clone)]
struct WeComApiClient {
    http: Client,
    api_base: String,
    corp_id: String,
    app_secret: Option<String>,
    static_access_token: Option<String>,
    default_agent_id: Option<u64>,
    cached_token: Arc<RwLock<Option<CachedAccessToken>>>,
}

impl WeComApiClient {
    fn new(
        api_base: impl Into<String>,
        corp_id: impl Into<String>,
        app_secret: Option<String>,
        static_access_token: Option<String>,
        default_agent_id: Option<u64>,
    ) -> Result<Self, SdkError> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| SdkError::Transport(format!("failed to build HTTP client: {err}")))?;

        let trimmed_base = api_base.into().trim_end_matches('/').to_string();
        Ok(Self {
            http,
            api_base: trimmed_base,
            corp_id: corp_id.into(),
            app_secret: app_secret.filter(|s| !s.trim().is_empty()),
            static_access_token: static_access_token.filter(|s| !s.trim().is_empty()),
            default_agent_id,
            cached_token: Arc::new(RwLock::new(None)),
        })
    }

    async fn access_token(&self) -> Result<String, SdkError> {
        if let Some(ref static_tok) = self.static_access_token {
            return Ok(static_tok.clone());
        }

        {
            let guard = self.cached_token.read().await;
            if let Some(ref cached) = *guard
                && Instant::now() < cached.expires_at
            {
                return Ok(cached.token.clone());
            }
        }

        let secret = self.app_secret.as_deref().ok_or_else(|| {
            SdkError::Auth(
                "WECOM_APP_SECRET or WECOM_ACCESS_TOKEN is required for WeCom outbound API"
                    .to_string(),
            )
        })?;

        let url = format!("{}/cgi-bin/gettoken", self.api_base);
        let resp = self
            .http
            .get(&url)
            .query(&[("corpid", self.corp_id.as_str()), ("corpsecret", secret)])
            .send()
            .await
            .map_err(|err| SdkError::Transport(format!("WeCom gettoken request failed: {err}")))?;

        let body: WeComTokenResponse = resp
            .json()
            .await
            .map_err(|err| SdkError::Protocol(format!("invalid WeCom gettoken response: {err}")))?;

        if body.errcode != 0 || body.access_token.is_empty() {
            return Err(SdkError::Auth(format!(
                "WeCom gettoken error ({}): {}",
                body.errcode, body.errmsg
            )));
        }

        let ttl = body.expires_in.saturating_sub(120).max(60);
        let expires_at = Instant::now() + Duration::from_secs(ttl);
        {
            let mut guard = self.cached_token.write().await;
            *guard = Some(CachedAccessToken {
                token: body.access_token.clone(),
                expires_at,
            });
        }

        Ok(body.access_token)
    }

    async fn send_outbound(
        &self,
        params: &WireChannelOutboundParams,
    ) -> Result<WireChannelAck, SdkError> {
        let access_token = match self.access_token().await {
            Ok(tok) => tok,
            Err(err) => {
                return Ok(WireChannelAck {
                    ok: false,
                    message_id: None,
                    error: Some(err.to_string()),
                });
            }
        };

        let (endpoint, payload) =
            build_outbound_request(&self.api_base, &access_token, self.default_agent_id, params);

        let resp = match self.http.post(&endpoint).json(&payload).send().await {
            Ok(r) => r,
            Err(err) => {
                return Ok(WireChannelAck {
                    ok: false,
                    message_id: None,
                    error: Some(format!("WeCom outbound HTTP error: {err}")),
                });
            }
        };

        let parsed: WeComApiResponse = match resp.json().await {
            Ok(p) => p,
            Err(err) => {
                return Ok(WireChannelAck {
                    ok: false,
                    message_id: None,
                    error: Some(format!("invalid WeCom outbound response: {err}")),
                });
            }
        };

        if parsed.errcode == 0 {
            Ok(WireChannelAck {
                ok: true,
                message_id: parsed
                    .msgid
                    .filter(|s| !s.is_empty())
                    .or_else(|| Some(format!("wecom-{}", Uuid::new_v4()))),
                error: None,
            })
        } else {
            Ok(WireChannelAck {
                ok: false,
                message_id: None,
                error: Some(format!(
                    "WeCom API error ({}): {}",
                    parsed.errcode, parsed.errmsg
                )),
            })
        }
    }

    async fn send_approval_card(
        &self,
        params: &WireToolInvokeParams,
    ) -> Result<WireToolResultParams, SdkError> {
        let args = &params.arguments;
        let to_user = args
            .get("to_user")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SdkError::Protocol("missing required argument 'to_user'".to_string()))?;
        let approval_id = args
            .get("approval_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SdkError::Protocol("missing required argument 'approval_id'".to_string())
            })?;
        let title = args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SdkError::Protocol("missing required argument 'title'".to_string()))?;
        let description = args
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SdkError::Protocol("missing required argument 'description'".to_string())
            })?;

        if let Some(cb_token) = args.get("callback_token").and_then(Value::as_str) {
            validate_callback_token(cb_token)
                .map_err(|err| SdkError::Protocol(format!("invalid callback_token: {err}")))?;
        }

        let subtitle = args
            .get("subtitle")
            .and_then(Value::as_str)
            .unwrap_or("FDBase Approval Request");
        let approve_label = args
            .get("approve_label")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Approve");
        let reject_label = args
            .get("reject_label")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Reject");
        let agent_id = args
            .get("agent_id")
            .and_then(Value::as_u64)
            .or(self.default_agent_id)
            .unwrap_or(0);

        let access_token = self.access_token().await?;
        let payload = build_approval_card_payload(
            to_user,
            agent_id,
            approval_id,
            title,
            subtitle,
            description,
            approve_label,
            reject_label,
        );

        let url = format!("{}/cgi-bin/message/send", self.api_base);
        let resp = self
            .http
            .post(&url)
            .query(&[("access_token", access_token.as_str())])
            .json(&payload)
            .send()
            .await
            .map_err(|err| {
                SdkError::Transport(format!("WeCom approval card send failed: {err}"))
            })?;

        let api_resp: WeComApiResponse = resp.json().await.map_err(|err| {
            SdkError::Protocol(format!("invalid WeCom approval card response: {err}"))
        })?;

        if api_resp.errcode != 0 {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name.clone()),
                ok: false,
                summary: format!(
                    "WeCom rejected approval card ({}): {}",
                    api_resp.errcode, api_resp.errmsg
                ),
                result_json: json!({
                    "errcode": api_resp.errcode,
                    "errmsg": api_resp.errmsg,
                    "approval_id": approval_id,
                }),
            });
        }

        Ok(WireToolResultParams {
            tool_name: Some(params.tool_name.clone()),
            ok: true,
            summary: format!("Sent WeCom approval card '{approval_id}' to {to_user}"),
            result_json: json!({
                "approval_id": approval_id,
                "to_user": to_user,
                "message_id": api_resp.msgid,
                "space_id": params.space_id,
            }),
        })
    }
}

fn build_outbound_request(
    api_base: &str,
    access_token: &str,
    default_agent_id: Option<u64>,
    params: &WireChannelOutboundParams,
) -> (String, Value) {
    let chat_id = params
        .conversation_ref
        .strip_prefix("chat:")
        .or_else(|| params.metadata.get("chat_id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(cid) = chat_id {
        let url = format!("{api_base}/cgi-bin/appchat/send?access_token={access_token}");
        let payload = json!({
            "chatid": cid,
            "msgtype": "text",
            "text": {
                "content": params.text,
            },
            "safe": 0,
        });
        (url, payload)
    } else {
        let to_user = params
            .conversation_ref
            .strip_prefix("user:")
            .unwrap_or(&params.conversation_ref);
        let agent_id = params
            .metadata
            .get("agent_id")
            .and_then(Value::as_u64)
            .or(default_agent_id)
            .unwrap_or(0);
        let url = format!("{api_base}/cgi-bin/message/send?access_token={access_token}");
        let payload = json!({
            "touser": to_user,
            "msgtype": "text",
            "agentid": agent_id,
            "text": {
                "content": params.text,
            },
            "safe": 0,
        });
        (url, payload)
    }
}

#[allow(clippy::too_many_arguments)]
fn build_approval_card_payload(
    to_user: &str,
    agent_id: u64,
    approval_id: &str,
    title: &str,
    subtitle: &str,
    description: &str,
    approve_label: &str,
    reject_label: &str,
) -> Value {
    json!({
        "touser": to_user,
        "msgtype": "template_card",
        "agentid": agent_id,
        "template_card": {
            "card_type": "button_interaction",
            "main_title": {
                "title": title,
                "desc": subtitle,
            },
            "sub_title_text": description,
            "task_id": approval_id,
            "button_list": [
                {
                    "text": approve_label,
                    "style": 1,
                    "key": format!("approve:{approval_id}"),
                },
                {
                    "text": reject_label,
                    "style": 3,
                    "key": format!("reject:{approval_id}"),
                }
            ]
        }
    })
}

fn load_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse fdbase-extension.json: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn approval_card_tool_descriptor(module_id: &str) -> ToolDescriptor {
    ToolDescriptor {
        name: TOOL_SEND_APPROVAL_CARD.to_string(),
        module_id: module_id.to_string(),
        description:
            "Send an interactive WeCom HITL approval template card with Approve and Reject actions."
                .to_string(),
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "to_user": { "type": "string" },
                "approval_id": { "type": "string" },
                "title": { "type": "string" },
                "description": { "type": "string" },
                "subtitle": { "type": "string" },
                "approve_label": { "type": "string" },
                "reject_label": { "type": "string" },
                "agent_id": { "type": "integer", "minimum": 1 },
                "callback_token": { "type": "string", "maxLength": 32 }
            },
            "required": ["to_user", "approval_id", "title", "description"],
            "additionalProperties": false
        }),
    }
}

fn require_env(name: &str) -> Result<String, SdkError> {
    env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| SdkError::Protocol(format!("{name} environment variable is required")))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let manifest = load_manifest()?;

    let endpoint = require_env("FDBASE_WIRE_URL")?;
    let plugin_token = env::var("FDBASE_PLUGIN_TOKEN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| {
            SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".to_string())
        })?;
    let plugin_id = env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| manifest.id.clone());
    let version = env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| manifest.version.clone());

    let corp_id = require_env("WECOM_CORP_ID")?;
    let wecom_token = require_env("WECOM_TOKEN")?;
    let encoding_aes_key = require_env("WECOM_ENCODING_AES_KEY")?;
    let api_base =
        env::var("WECOM_API_BASE").unwrap_or_else(|_| DEFAULT_WECOM_API_BASE.to_string());
    let app_secret = env::var("WECOM_APP_SECRET")
        .ok()
        .or_else(|| env::var("WECOM_CORP_SECRET").ok());
    let static_access_token = env::var("WECOM_ACCESS_TOKEN").ok();
    let default_agent_id = env::var("WECOM_AGENT_ID")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok());

    let cipher = WeComCipher::new(&corp_id, &wecom_token, &encoding_aes_key)
        .map_err(|err| SdkError::Protocol(format!("invalid WeCom crypto configuration: {err}")))?;

    let api_client = Arc::new(WeComApiClient::new(
        api_base,
        corp_id,
        app_secret,
        static_access_token,
        default_agent_id,
    )?);

    let dispatcher = WireHandleDispatcher::new();
    let http_handler = Arc::new(WeComHandler::new(cipher, dispatcher.clone()));

    let mut config = WireClientConfig::new(endpoint, plugin_token, plugin_id.clone(), version);
    config.capabilities = manifest.capabilities.clone();
    config.manifest = Some(manifest);

    let tool_api = Arc::clone(&api_client);
    let outbound_api = Arc::clone(&api_client);
    let http_ref = Arc::clone(&http_handler);

    let client = WireClient::builder(config)
        .tool(
            approval_card_tool_descriptor(&plugin_id),
            Arc::new(move |params, _cancel| {
                let api = Arc::clone(&tool_api);
                Box::pin(async move { api.send_approval_card(&params).await })
            }),
        )
        .on_http(Arc::new(move |req, _cancel| {
            let handler = Arc::clone(&http_ref);
            Box::pin(async move { Ok(handler.handle_http(req).await) })
        }))
        .on_channel_outbound(Arc::new(move |msg, _cancel| {
            let api = Arc::clone(&outbound_api);
            Box::pin(async move { api.send_outbound(&msg).await })
        }))
        .build()?;

    dispatcher.bind(client.handle());

    let mut shutdown_slot = None;
    let run_fut = client.run_with_reconnect(Clone::clone(
        shutdown_slot.get_or_insert_with(Default::default),
    ));
    if let Some(signal_token) = shutdown_slot {
        tokio::spawn(async move {
            wait_for_shutdown_signal().await;
            tracing::info!("shutdown signal received; closing channel-wecom sidecar");
            signal_token.cancel();
        });
    }

    run_fut.await?;
    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, RuntimeTier, TransportType};

    use super::*;

    #[test]
    fn manifest_v2_is_valid_and_matches_requirements() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "channel-wecom");
        assert_eq!(manifest.slug, "channel-wecom");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(
            manifest.capabilities,
            vec!["tools", "http", "channel.outbound"]
        );
        assert_eq!(
            manifest.public_routes,
            vec!["/webhook/wecom/callback", "/webhook/wecom/card"]
        );
        let secret_keys: Vec<&str> = manifest
            .vault_secrets
            .iter()
            .map(|s| s.key.as_str())
            .collect();
        assert_eq!(
            secret_keys,
            vec!["WECOM_CORP_ID", "WECOM_TOKEN", "WECOM_ENCODING_AES_KEY"]
        );
        Ok(())
    }

    #[test]
    fn outbound_request_builds_dm_and_group_payloads() {
        let dm = WireChannelOutboundParams {
            channel: "wecom".to_string(),
            conversation_ref: "user:alice".to_string(),
            text: "hello alice".to_string(),
            reply_to: None,
            metadata: Value::Null,
        };
        let (url, body) = build_outbound_request("https://wecom.test", "tok1", Some(1000002), &dm);
        assert_eq!(
            url,
            "https://wecom.test/cgi-bin/message/send?access_token=tok1"
        );
        assert_eq!(body["touser"], "alice");
        assert_eq!(body["agentid"], 1000002);
        assert_eq!(body["text"]["content"], "hello alice");

        let grp = WireChannelOutboundParams {
            channel: "wecom".to_string(),
            conversation_ref: "chat:wrGroup01".to_string(),
            text: "hello group".to_string(),
            reply_to: None,
            metadata: Value::Null,
        };
        let (url, body) = build_outbound_request("https://wecom.test", "tok1", Some(1000002), &grp);
        assert_eq!(
            url,
            "https://wecom.test/cgi-bin/appchat/send?access_token=tok1"
        );
        assert_eq!(body["chatid"], "wrGroup01");
        assert_eq!(body["text"]["content"], "hello group");
    }

    #[test]
    fn approval_card_payload_contains_approve_and_reject_buttons() {
        let payload = build_approval_card_payload(
            "zhangsan",
            1000002,
            "apr-42",
            "Deploy v0.8.0",
            "Production Release",
            "Approve production rollout?",
            "Approve",
            "Reject",
        );
        assert_eq!(payload["touser"], "zhangsan");
        assert_eq!(payload["msgtype"], "template_card");
        assert_eq!(payload["template_card"]["task_id"], "apr-42");
        assert_eq!(
            payload["template_card"]["button_list"][0]["key"],
            "approve:apr-42"
        );
        assert_eq!(
            payload["template_card"]["button_list"][1]["key"],
            "reject:apr-42"
        );
    }

    #[tokio::test]
    async fn send_approval_card_rejects_overlong_callback_token()
    -> Result<(), Box<dyn std::error::Error>> {
        let api = WeComApiClient::new(
            "https://wecom.test",
            "ww123",
            None,
            Some("tok".to_string()),
            Some(1000002),
        )?;
        let params = WireToolInvokeParams {
            tool_name: TOOL_SEND_APPROVAL_CARD.to_string(),
            space_id: "space-1".to_string(),
            arguments: json!({
                "to_user": "alice",
                "approval_id": "apr-1",
                "title": "Test",
                "description": "Desc",
                "callback_token": "x".repeat(33),
            }),
        };
        let err = api.send_approval_card(&params).await;
        assert!(err.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn outbound_and_approval_card_work_against_configurable_api_base()
    -> Result<(), Box<dyn std::error::Error>> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let api_base = format!("http://{addr}");

        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let resp_body = if req_text.starts_with("GET /cgi-bin/gettoken") {
                    r#"{"errcode":0,"errmsg":"ok","access_token":"mock_tok_123","expires_in":7200}"#
                } else if req_text.starts_with("POST /cgi-bin/message/send") {
                    r#"{"errcode":0,"errmsg":"ok","msgid":"msg_wecom_001"}"#
                } else {
                    r#"{"errcode":40001,"errmsg":"unexpected path"}"#
                };
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
            }
        });

        let api = WeComApiClient::new(
            api_base,
            "ww_mock_corp",
            Some("mock_secret".to_string()),
            None,
            Some(1000002),
        )?;

        let outbound = WireChannelOutboundParams {
            channel: "wecom".to_string(),
            conversation_ref: "user:alice".to_string(),
            text: "Order approved".to_string(),
            reply_to: None,
            metadata: Value::Null,
        };
        let ack = api.send_outbound(&outbound).await?;
        assert!(ack.ok);
        assert_eq!(ack.message_id.as_deref(), Some("msg_wecom_001"));

        // Second call should reuse cached access_token and hit /cgi-bin/message/send directly
        let card_params = WireToolInvokeParams {
            tool_name: TOOL_SEND_APPROVAL_CARD.to_string(),
            space_id: "space-prod".to_string(),
            arguments: json!({
                "to_user": "approver_li",
                "approval_id": "apr-2026-01",
                "title": "Approve Purchase Order",
                "description": "Amount: $12,500",
                "callback_token": "tok_valid_16byte",
            }),
        };
        let tool_res = api.send_approval_card(&card_params).await?;
        assert!(tool_res.ok);
        assert_eq!(tool_res.result_json["message_id"], "msg_wecom_001");
        assert_eq!(tool_res.result_json["approval_id"], "apr-2026-01");

        let _ = server.await;
        Ok(())
    }
}
