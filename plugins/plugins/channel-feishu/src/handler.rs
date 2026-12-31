//! Feishu / Lark webhook handler, Interactive Card 2.0 HITL approval builder,
//! inbound/card-action dispatcher, and outbound OpenAPI client.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fdbase_plugin_sdk::{
    BoxFuture, SdkError, ToolDescriptor, ToolRiskLevel, WireChannelAck,
    WireChannelCardActionParams, WireChannelInboundParams, WireChannelOutboundParams, WireHandle,
    WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::crypto::{
    DEFAULT_NONCE_CACHE_CAPACITY, DEFAULT_NONCE_TTL_SECS, DEFAULT_TIMESTAMP_SKEW_SECS,
    MAX_CALLBACK_TOKEN_BYTES, NonceReplayCache, decrypt_event_payload, validate_callback_token,
    verify_signature, verify_timestamp_skew, verify_verification_token,
};

/// Default Feishu China OpenAPI base URL.
pub const DEFAULT_FEISHU_API_BASE: &str = "https://open.feishu.cn/open-apis";

/// Default maximum UTF-8 characters per outbound plain-text chunk.
pub const DEFAULT_MAX_MESSAGE_CHARS: usize = 4000;

/// Public webhook route for Feishu events (`url_verification`, `im.message.receive_v1`).
pub const ROUTE_EVENTS: &str = "/webhook/feishu/events";

/// Public webhook route for Feishu interactive card callbacks (`card.action.trigger`).
pub const ROUTE_CARD: &str = "/webhook/feishu/card";

/// Canonical tool name for sending HITL interactive cards.
pub const TOOL_FEISHU_SEND_CARD: &str = "feishu_send_card";

/// Runtime configuration for `FeishuHandler`.
#[derive(Debug, Clone)]
pub struct FeishuConfig {
    pub plugin_id: String,
    pub version: String,
    pub app_id: String,
    pub app_secret: String,
    pub encrypt_key: String,
    pub verification_token: String,
    pub api_base: String,
    pub bot_open_id: Option<String>,
    pub default_receive_id: Option<String>,
    pub pwa_base_url: Option<String>,
    pub max_timestamp_skew_secs: i64,
    pub dry_run: bool,
}

impl Default for FeishuConfig {
    fn default() -> Self {
        Self {
            plugin_id: "channel-feishu".to_string(),
            version: "0.1.0".to_string(),
            app_id: String::new(),
            app_secret: String::new(),
            encrypt_key: String::new(),
            verification_token: String::new(),
            api_base: DEFAULT_FEISHU_API_BASE.to_string(),
            bot_open_id: None,
            default_receive_id: None,
            pwa_base_url: None,
            max_timestamp_skew_secs: DEFAULT_TIMESTAMP_SKEW_SECS,
            dry_run: false,
        }
    }
}

/// Errors produced by Feishu outbound API calls or card building.
#[derive(Debug, Error)]
pub enum HandlerError {
    #[error("security error: {0}")]
    Crypto(#[from] crate::crypto::CryptoError),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("feishu http request failed: {0}")]
    Http(String),

    #[error("feishu api returned error (code={code}): {msg}")]
    Api { code: i64, msg: String },
}

/// Abstraction over Wire v2 host RPC dispatching (allows unit testing without a live WebSocket).
pub trait HostDispatcher: Send + Sync {
    fn send_channel_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>>;

    fn send_channel_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>>;
}

/// Production [`HostDispatcher`] backed by a lazily populated [`WireHandle`].
#[derive(Debug, Default)]
pub struct LazyWireDispatcher {
    handle: OnceLock<WireHandle>,
}

impl LazyWireDispatcher {
    /// Creates an empty slot to be populated immediately after `WireClient::build()`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            handle: OnceLock::new(),
        }
    }

    /// Binds the live [`WireHandle`]. Subsequent calls are ignored.
    pub fn bind(&self, handle: WireHandle) {
        let _ = self.handle.set(handle);
    }
}

impl HostDispatcher for LazyWireDispatcher {
    fn send_channel_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let handle = self.handle.get().cloned();
        Box::pin(async move {
            let Some(handle) = handle else {
                return Err(SdkError::Transport(
                    "wire handle not initialized yet".to_string(),
                ));
            };
            handle.send_channel_inbound(params).await
        })
    }

    fn send_channel_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let handle = self.handle.get().cloned();
        Box::pin(async move {
            let Some(handle) = handle else {
                return Err(SdkError::Transport(
                    "wire handle not initialized yet".to_string(),
                ));
            };
            handle.send_channel_card_action(params).await
        })
    }
}

#[derive(Debug, Clone)]
struct CachedToken {
    token: String,
    expires_at_unix: i64,
}

/// Async Feishu OpenAPI client supporting configurable `FEISHU_API_BASE` or local mock endpoints.
#[derive(Debug)]
pub struct FeishuApiClient {
    http: reqwest::Client,
    api_base: String,
    app_id: String,
    app_secret: String,
    dry_run: bool,
    token_cache: RwLock<Option<CachedToken>>,
}

impl FeishuApiClient {
    /// Creates a new [`FeishuApiClient`] with normalized API base URL.
    pub fn new(
        api_base: &str,
        app_id: String,
        app_secret: String,
        dry_run: bool,
    ) -> Result<Self, HandlerError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|err| HandlerError::Http(err.to_string()))?;

        let normalized_base = normalize_api_base(api_base);
        Ok(Self {
            http,
            api_base: normalized_base,
            app_id,
            app_secret,
            dry_run,
            token_cache: RwLock::new(None),
        })
    }

    /// Returns the normalized OpenAPI base URL.
    #[must_use]
    pub fn api_base(&self) -> &str {
        &self.api_base
    }

    async fn tenant_access_token(&self) -> Result<String, HandlerError> {
        let now = current_unix_secs();
        {
            let guard = self.token_cache.read().await;
            if let Some(ref cached) = *guard
                && cached.expires_at_unix > now + 60
            {
                return Ok(cached.token.clone());
            }
        }

        if self.app_id.trim().is_empty() || self.app_secret.trim().is_empty() {
            return Err(HandlerError::InvalidArgument(
                "FEISHU_APP_ID and FEISHU_APP_SECRET are required for live outbound calls"
                    .to_string(),
            ));
        }

        let url = format!("{}/auth/v3/tenant_access_token/internal", self.api_base);
        let resp = self
            .http
            .post(&url)
            .json(&json!({
                "app_id": self.app_id,
                "app_secret": self.app_secret,
            }))
            .send()
            .await
            .map_err(|err| HandlerError::Http(err.to_string()))?;

        let status = resp.status();
        let body: FeishuTokenResponse = resp
            .json()
            .await
            .map_err(|err| HandlerError::Http(format!("decode token response: {err}")))?;

        if !status.is_success() || body.code != 0 || body.tenant_access_token.trim().is_empty() {
            return Err(HandlerError::Api {
                code: body.code,
                msg: if body.msg.is_empty() {
                    format!("http status {status}")
                } else {
                    body.msg
                },
            });
        }

        let ttl = body.expire.max(120);
        let token = body.tenant_access_token;
        {
            let mut guard = self.token_cache.write().await;
            *guard = Some(CachedToken {
                token: token.clone(),
                expires_at_unix: now.saturating_add(ttl),
            });
        }
        Ok(token)
    }

    /// Sends a Feishu message (or replies to an existing message in thread).
    pub async fn send_message(
        &self,
        receive_id: &str,
        msg_type: &str,
        content: &str,
        reply_to: Option<&str>,
        force_dry_run: bool,
    ) -> Result<String, HandlerError> {
        if self.dry_run || force_dry_run {
            return Ok(format!("dryrun-{}", Uuid::new_v4()));
        }

        let token = self.tenant_access_token().await?;
        let (url, payload) = if let Some(reply_id) = reply_to.filter(|s| !s.trim().is_empty()) {
            (
                format!("{}/im/v1/messages/{}/reply", self.api_base, reply_id.trim()),
                json!({
                    "msg_type": msg_type,
                    "content": content,
                    "reply_in_thread": true,
                }),
            )
        } else {
            let trimmed_receive = receive_id.trim();
            if trimmed_receive.is_empty() {
                return Err(HandlerError::InvalidArgument(
                    "receive_id is required when reply_to is absent".to_string(),
                ));
            }
            let receive_id_type = infer_receive_id_type(trimmed_receive);
            (
                format!(
                    "{}/im/v1/messages?receive_id_type={receive_id_type}",
                    self.api_base
                ),
                json!({
                    "receive_id": trimmed_receive,
                    "msg_type": msg_type,
                    "content": content,
                }),
            )
        };

        let resp = self
            .http
            .post(&url)
            .bearer_auth(&token)
            .json(&payload)
            .send()
            .await
            .map_err(|err| HandlerError::Http(err.to_string()))?;

        let status = resp.status();
        let envelope: FeishuMessageResponse = resp
            .json()
            .await
            .map_err(|err| HandlerError::Http(format!("decode send response: {err}")))?;

        if !status.is_success() || envelope.code != 0 {
            return Err(HandlerError::Api {
                code: envelope.code,
                msg: if envelope.msg.is_empty() {
                    format!("http status {status}")
                } else {
                    envelope.msg
                },
            });
        }

        let msg_id = envelope
            .data
            .and_then(|d| d.message_id)
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("feishu-{}", Uuid::new_v4()));
        Ok(msg_id)
    }

    /// Sends a potentially long reply as ordered chunks (streaming-style chunked delivery).
    pub async fn send_streaming_reply(
        &self,
        receive_id: &str,
        text: &str,
        reply_to: Option<&str>,
        force_dry_run: bool,
    ) -> Result<Vec<String>, HandlerError> {
        let chunks = split_message_chunks(text, DEFAULT_MAX_MESSAGE_CHARS);
        if chunks.is_empty() {
            return Err(HandlerError::InvalidArgument(
                "outbound text must not be empty".to_string(),
            ));
        }

        let mut sent_ids = Vec::with_capacity(chunks.len());
        for (idx, chunk) in chunks.iter().enumerate() {
            let content = json!({ "text": chunk }).to_string();
            let target_reply = if idx == 0 { reply_to } else { None };
            let id = self
                .send_message(receive_id, "text", &content, target_reply, force_dry_run)
                .await?;
            sent_ids.push(id);
        }
        Ok(sent_ids)
    }
}

/// Request parameters for building a Feishu Interactive Card 2.0 HITL approval card.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HitlApprovalCardRequest {
    pub card_id: String,
    pub title: String,
    pub summary: String,
    pub callback_token: String,
    #[serde(default)]
    pub fields: BTreeMap<String, String>,
    #[serde(default)]
    pub approve_label: Option<String>,
    #[serde(default)]
    pub reject_label: Option<String>,
    #[serde(default)]
    pub approve_action_id: Option<String>,
    #[serde(default)]
    pub reject_action_id: Option<String>,
    #[serde(default)]
    pub fallback_url: Option<String>,
}

/// Builds a Feishu Interactive Card 2.0 HITL approval card JSON with `approve` and `reject` actions.
///
/// Rejects any `callback_token` exceeding [`MAX_CALLBACK_TOKEN_BYTES`] (32 bytes).
pub fn build_hitl_approval_card(req: &HitlApprovalCardRequest) -> Result<Value, HandlerError> {
    if req.card_id.trim().is_empty() {
        return Err(HandlerError::InvalidArgument(
            "card_id must not be empty".to_string(),
        ));
    }
    if req.title.trim().is_empty() {
        return Err(HandlerError::InvalidArgument(
            "title must not be empty".to_string(),
        ));
    }
    validate_callback_token(&req.callback_token)?;

    let mut elements: Vec<Value> = Vec::new();
    let summary_trim = req.summary.trim();
    if !summary_trim.is_empty() {
        elements.push(json!({
            "tag": "markdown",
            "content": summary_trim,
        }));
    }

    if !req.fields.is_empty() {
        if !elements.is_empty() {
            elements.push(json!({ "tag": "hr" }));
        }
        let pairs: Vec<(&String, &String)> = req.fields.iter().collect();
        for chunk in pairs.chunks(2) {
            let columns: Vec<Value> = chunk
                .iter()
                .map(|(k, v)| {
                    json!({
                        "tag": "column",
                        "width": "weighted",
                        "weight": 1,
                        "elements": [{
                            "tag": "markdown",
                            "content": format!("**{k}**\n{v}"),
                        }]
                    })
                })
                .collect();
            elements.push(json!({
                "tag": "column_set",
                "flex_mode": "bisect",
                "horizontal_spacing": "12px",
                "columns": columns,
            }));
        }
    }

    if !elements.is_empty() {
        elements.push(json!({ "tag": "hr" }));
    }

    let approve_label = req
        .approve_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Approve");
    let reject_label = req
        .reject_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Reject");
    let approve_action_id = req
        .approve_action_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("approve");
    let reject_action_id = req
        .reject_action_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("reject");

    elements.push(json!({
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "8px",
        "columns": [
            {
                "tag": "column",
                "width": "auto",
                "vertical_align": "center",
                "elements": [{
                    "tag": "button",
                    "type": "primary",
                    "text": { "tag": "plain_text", "content": approve_label },
                    "behaviors": [{
                        "type": "callback",
                        "value": {
                            "card_id": req.card_id.trim(),
                            "action_id": approve_action_id,
                            "decision": "approve",
                            "callback_token": req.callback_token,
                        }
                    }]
                }]
            },
            {
                "tag": "column",
                "width": "auto",
                "vertical_align": "center",
                "elements": [{
                    "tag": "button",
                    "type": "danger",
                    "text": { "tag": "plain_text", "content": reject_label },
                    "behaviors": [{
                        "type": "callback",
                        "value": {
                            "card_id": req.card_id.trim(),
                            "action_id": reject_action_id,
                            "decision": "reject",
                            "callback_token": req.callback_token,
                        }
                    }]
                }]
            }
        ]
    }));

    if let Some(url) = req
        .fallback_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        elements.push(json!({ "tag": "hr" }));
        elements.push(json!({
            "tag": "markdown",
            "text_size": "notation",
            "content": format!("[Open in FDBase]({url})"),
        }));
    }

    Ok(json!({
        "schema": "2.0",
        "config": {
            "update_multi": true,
            "width_mode": "fill",
        },
        "header": {
            "template": "blue",
            "title": {
                "tag": "plain_text",
                "content": req.title.trim(),
            },
            "text_tag_list": [{
                "tag": "text_tag",
                "text": { "tag": "plain_text", "content": "Action Required" },
                "color": "blue",
            }]
        },
        "body": {
            "direction": "vertical",
            "padding": "12px 12px 12px 12px",
            "elements": elements,
        }
    }))
}

/// Builds a finalized Interactive Card 2.0 (no active buttons) returned on card approval callbacks.
#[must_use]
pub fn build_decision_card(card_id: &str, decision: &str, actor_id: &str) -> Value {
    let lower = decision.to_ascii_lowercase();
    let (template, badge_text, badge_color) = if lower.contains("reject") || lower.contains("deny")
    {
        ("red", "Rejected", "red")
    } else if lower.contains("approv") || lower.contains("accept") {
        ("green", "Approved", "green")
    } else {
        ("grey", "Recorded", "grey")
    };

    json!({
        "schema": "2.0",
        "config": {
            "update_multi": true,
            "width_mode": "fill",
        },
        "header": {
            "template": template,
            "title": {
                "tag": "plain_text",
                "content": format!("Approval {badge_text}"),
            },
            "text_tag_list": [{
                "tag": "text_tag",
                "text": { "tag": "plain_text", "content": badge_text },
                "color": badge_color,
            }]
        },
        "body": {
            "direction": "vertical",
            "padding": "12px 12px 12px 12px",
            "elements": [
                {
                    "tag": "markdown",
                    "content": format!(
                        "Card `{card_id}` marked **{badge_text}** by `{actor_id}`."
                    ),
                }
            ]
        }
    })
}

/// Returns the canonical [`ToolDescriptor`] for `feishu_send_card`.
#[must_use]
pub fn feishu_send_card_descriptor(plugin_id: &str) -> ToolDescriptor {
    ToolDescriptor {
        name: TOOL_FEISHU_SEND_CARD.to_string(),
        module_id: plugin_id.to_string(),
        description: "Send a Feishu Interactive Card 2.0 (including HITL approval cards with approve/reject actions) to a chat or user.".to_string(),
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "receive_id": { "type": "string" },
                "card_id": { "type": "string" },
                "title": { "type": "string" },
                "summary": { "type": "string" },
                "callback_token": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": MAX_CALLBACK_TOKEN_BYTES
                },
                "fields": {
                    "type": "object",
                    "additionalProperties": { "type": "string" }
                },
                "approve_label": { "type": "string" },
                "reject_label": { "type": "string" },
                "fallback_url": { "type": "string" },
                "reply_to": { "type": "string" },
                "dry_run": { "type": "boolean" }
            },
            "required": ["card_id", "title", "summary", "callback_token"]
        }),
    }
}

type ClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Core handler coordinating Feishu HTTP webhooks, outbound channel sends, and card tools.
pub struct FeishuHandler {
    config: FeishuConfig,
    api: FeishuApiClient,
    dispatcher: Arc<dyn HostDispatcher>,
    nonce_cache: NonceReplayCache,
    now_fn: ClockFn,
}

impl FeishuHandler {
    /// Constructs a new [`FeishuHandler`] using wall-clock time.
    pub fn new(
        config: FeishuConfig,
        dispatcher: Arc<dyn HostDispatcher>,
    ) -> Result<Self, HandlerError> {
        let api = FeishuApiClient::new(
            &config.api_base,
            config.app_id.clone(),
            config.app_secret.clone(),
            config.dry_run,
        )?;
        Ok(Self {
            config,
            api,
            dispatcher,
            nonce_cache: NonceReplayCache::new(
                DEFAULT_NONCE_CACHE_CAPACITY,
                DEFAULT_NONCE_TTL_SECS,
            ),
            now_fn: Arc::new(current_unix_secs),
        })
    }

    /// Overrides the clock source for deterministic replay/skew testing.
    #[cfg(test)]
    #[must_use]
    pub fn with_clock(mut self, now_fn: ClockFn) -> Self {
        self.now_fn = now_fn;
        self
    }

    /// Returns a JSON health payload describing the sidecar's current state.
    pub async fn health_payload(&self) -> Value {
        let now = (self.now_fn)();
        let nonce_entries = self.nonce_cache.len(now).await;
        json!({
            "ok": true,
            "plugin_id": self.config.plugin_id,
            "version": self.config.version,
            "driver": "feishu",
            "api_base": self.api.api_base(),
            "encrypt_enabled": !self.config.encrypt_key.trim().is_empty(),
            "verification_token_enabled": !self.config.verification_token.trim().is_empty(),
            "dry_run": self.config.dry_run,
            "nonce_cache_entries": nonce_entries,
        })
    }

    /// Handles `http.invoke` requests routed from the FDBase host.
    pub async fn handle_http(&self, req: WireHttpInvokeParams) -> WireHttpInvokeResult {
        let method = req.method.to_ascii_uppercase();
        let path = req.path.trim_end_matches('/');

        if method == "GET" && (path == "/healthz" || path == "/health") {
            return json_response(200, &self.health_payload().await);
        }

        let is_card_route = path == ROUTE_CARD;
        let is_events_route = path == ROUTE_EVENTS;
        if !is_events_route && !is_card_route {
            return json_response(
                404,
                &json!({ "error": "route not found", "path": req.path }),
            );
        }
        if method != "POST" {
            return json_response(405, &json!({ "error": "method not allowed" }));
        }

        let raw_body = req.body.as_deref().unwrap_or("");
        let decrypted_body = match self
            .verify_and_decrypt(&req.headers, raw_body.as_bytes())
            .await
        {
            Ok(bytes) => bytes,
            Err(err) => {
                return json_response(
                    err.http_status(),
                    &json!({ "error": err.to_string(), "code": err.http_status() }),
                );
            }
        };

        let envelope: FeishuWebhookEnvelope = match serde_json::from_slice(&decrypted_body) {
            Ok(env) => env,
            Err(err) => {
                return json_response(
                    400,
                    &json!({ "error": format!("invalid webhook JSON payload: {err}") }),
                );
            }
        };

        // Constant-time verification_token check when configured.
        let expected_ver_token = self.config.verification_token.trim();
        if !expected_ver_token.is_empty() {
            let provided_token = envelope
                .header
                .as_ref()
                .and_then(|h| h.token.as_deref())
                .filter(|t| !t.is_empty())
                .or(envelope.token.as_deref())
                .unwrap_or("");
            if let Err(err) = verify_verification_token(expected_ver_token, provided_token) {
                return json_response(err.http_status(), &json!({ "error": err.to_string() }));
            }
        }

        // 1. Feishu URL verification challenge handshake.
        if envelope.kind.as_deref() == Some("url_verification") {
            let Some(challenge) = envelope
                .challenge
                .as_deref()
                .map(str::trim)
                .filter(|c| !c.is_empty())
            else {
                return json_response(400, &json!({ "error": "missing challenge field" }));
            };
            return json_response(200, &json!({ "challenge": challenge }));
        }

        // 2. Interactive card callbacks (v2 `card.action.trigger`, legacy `action.value`, or `/webhook/feishu/card`).
        let event_type = envelope
            .header
            .as_ref()
            .and_then(|h| h.event_type.as_deref())
            .unwrap_or("");

        if is_card_route || event_type == "card.action.trigger" || envelope.action.is_some() {
            return self.handle_card_callback(&envelope).await;
        }

        // 3. Message events (`im.message.receive_v1`).
        if event_type == "im.message.receive_v1" {
            return self.handle_message_event(&envelope).await;
        }

        json_response(
            200,
            &json!({ "ok": true, "ignored": true, "event_type": event_type }),
        )
    }

    /// Handles `channel.outbound` RPC requests from the host.
    pub async fn handle_channel_outbound(
        &self,
        params: WireChannelOutboundParams,
    ) -> Result<WireChannelAck, SdkError> {
        let receive_id = if !params.conversation_ref.trim().is_empty() {
            params.conversation_ref.trim()
        } else if let Some(ref default_id) = self.config.default_receive_id {
            default_id.trim()
        } else {
            ""
        };

        let force_dry_run = params
            .metadata
            .get("dry_run")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        // If metadata carries an interactive card payload, send as msg_type="interactive".
        if let Some(card_value) = params.metadata.get("card") {
            let content = serde_json::to_string(card_value)
                .map_err(|err| SdkError::Protocol(format!("serialize outbound card: {err}")))?;
            return match self
                .api
                .send_message(
                    receive_id,
                    "interactive",
                    &content,
                    params.reply_to.as_deref(),
                    force_dry_run,
                )
                .await
            {
                Ok(message_id) => Ok(WireChannelAck {
                    ok: true,
                    message_id: Some(message_id),
                    error: None,
                }),
                Err(err) => Ok(WireChannelAck {
                    ok: false,
                    message_id: None,
                    error: Some(err.to_string()),
                }),
            };
        }

        match self
            .api
            .send_streaming_reply(
                receive_id,
                &params.text,
                params.reply_to.as_deref(),
                force_dry_run,
            )
            .await
        {
            Ok(ids) => Ok(WireChannelAck {
                ok: true,
                message_id: ids.into_iter().next(),
                error: None,
            }),
            Err(err) => Ok(WireChannelAck {
                ok: false,
                message_id: None,
                error: Some(err.to_string()),
            }),
        }
    }

    /// Handles `tool.invoke` for `feishu_send_card`.
    pub async fn handle_send_card_tool(
        &self,
        params: WireToolInvokeParams,
    ) -> Result<WireToolResultParams, SdkError> {
        let args: SendCardToolArgs = serde_json::from_value(params.arguments).map_err(|err| {
            SdkError::Protocol(format!("invalid feishu_send_card arguments: {err}"))
        })?;

        let fallback_url = args.fallback_url.or_else(|| {
            self.config
                .pwa_base_url
                .as_deref()
                .map(|base| format!("{}/approvals/{}", base.trim_end_matches('/'), args.card_id))
        });

        let card_req = HitlApprovalCardRequest {
            card_id: args.card_id.clone(),
            title: args.title,
            summary: args.summary,
            callback_token: args.callback_token,
            fields: args.fields,
            approve_label: args.approve_label,
            reject_label: args.reject_label,
            approve_action_id: args.approve_action_id,
            reject_action_id: args.reject_action_id,
            fallback_url,
        };

        let card_json = match build_hitl_approval_card(&card_req) {
            Ok(card) => card,
            Err(err) => {
                return Ok(WireToolResultParams {
                    tool_name: Some(params.tool_name),
                    ok: false,
                    summary: format!("failed to build Feishu card: {err}"),
                    result_json: json!({ "error": err.to_string() }),
                });
            }
        };

        let receive_id = args
            .receive_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| self.config.default_receive_id.as_deref().map(str::trim))
            .unwrap_or("");

        let serialized_card = serde_json::to_string(&card_json)
            .map_err(|err| SdkError::Protocol(format!("serialize Feishu card: {err}")))?;

        match self
            .api
            .send_message(
                receive_id,
                "interactive",
                &serialized_card,
                args.reply_to.as_deref(),
                args.dry_run.unwrap_or(false),
            )
            .await
        {
            Ok(message_id) => Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary: format!(
                    "sent Feishu approval card '{}' (message_id={message_id})",
                    args.card_id
                ),
                result_json: json!({
                    "card_id": args.card_id,
                    "message_id": message_id,
                    "receive_id": receive_id,
                    "card": card_json,
                }),
            }),
            Err(err) => Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("failed to send Feishu card: {err}"),
                result_json: json!({ "error": err.to_string() }),
            }),
        }
    }

    async fn verify_and_decrypt(
        &self,
        headers: &HashMap<String, String>,
        raw_body: &[u8],
    ) -> Result<Vec<u8>, crate::crypto::CryptoError> {
        let encrypt_key = self.config.encrypt_key.trim();
        let ver_token = self.config.verification_token.trim();
        if encrypt_key.is_empty() && ver_token.is_empty() {
            return Err(crate::crypto::CryptoError::MissingEncryptKey);
        }

        let now = (self.now_fn)();
        let ts = header_ci(headers, "X-Lark-Request-Timestamp").unwrap_or("");
        let nonce = header_ci(headers, "X-Lark-Request-Nonce").unwrap_or("");
        let sig = header_ci(headers, "X-Lark-Signature").unwrap_or("");

        if !encrypt_key.is_empty() {
            // 1. Validate ±300s timestamp skew.
            verify_timestamp_skew(ts, now, self.config.max_timestamp_skew_secs)?;
            // 2. Verify SHA-256 signature BEFORE mutating the nonce replay cache.
            verify_signature(ts, nonce, encrypt_key, raw_body, sig)?;
            // 3. Reject replayed nonces via bounded TTL cache.
            self.nonce_cache.check_and_insert(nonce, now).await?;
        } else {
            if !ts.trim().is_empty() {
                verify_timestamp_skew(ts, now, self.config.max_timestamp_skew_secs)?;
            }
            if !nonce.trim().is_empty() {
                self.nonce_cache.check_and_insert(nonce, now).await?;
            }
        }

        // Decrypt AES-256-CBC `{"encrypt": "..."}` wrapper if present.
        if let Ok(enc) = serde_json::from_slice::<EncryptedEnvelope>(raw_body)
            && let Some(cipher_b64) = enc.encrypt.filter(|s| !s.trim().is_empty())
        {
            return decrypt_event_payload(encrypt_key, &cipher_b64);
        }

        Ok(raw_body.to_vec())
    }

    async fn handle_message_event(&self, envelope: &FeishuWebhookEnvelope) -> WireHttpInvokeResult {
        let Some(ref raw_event) = envelope.event else {
            return json_response(400, &json!({ "error": "missing event payload" }));
        };
        let payload: MessageReceiveEvent = match serde_json::from_value(raw_event.clone()) {
            Ok(p) => p,
            Err(err) => {
                return json_response(
                    400,
                    &json!({ "error": format!("invalid im.message.receive_v1 event: {err}") }),
                );
            }
        };

        // Prevent echo loops on app-originated messages.
        if payload
            .sender
            .sender_type
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case("app"))
        {
            return json_response(200, &json!({ "ok": true, "ignored": true }));
        }

        let mut text = extract_message_text(
            payload.message.message_type.as_deref().unwrap_or("text"),
            payload.message.content.as_deref().unwrap_or(""),
        );

        let is_group = payload
            .message
            .chat_type
            .as_deref()
            .is_some_and(|ct| ct.eq_ignore_ascii_case("group"));
        let bot_open_id = self
            .config
            .bot_open_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut mentioned_bot = false;
        let mut mention_meta = Vec::with_capacity(payload.message.mentions.len());
        for mention in &payload.message.mentions {
            let m_key = mention.key.as_deref().unwrap_or("").trim();
            let m_name = mention.name.as_deref().unwrap_or("").trim();
            let m_open_id = mention
                .id
                .as_ref()
                .and_then(|id| id.open_id.as_deref())
                .unwrap_or("")
                .trim();

            mention_meta.push(json!({
                "key": m_key,
                "name": m_name,
                "open_id": m_open_id,
            }));

            if m_key.is_empty() {
                continue;
            }
            let is_bot_mention = bot_open_id.map_or_else(
                || is_group && m_key == "@_user_1",
                |bot_id| m_open_id == bot_id,
            );
            if is_bot_mention {
                mentioned_bot = true;
                text = strip_mention_token(&text, m_key);
            } else if !m_name.is_empty() {
                text = text.replace(m_key, &format!("@{m_name}"));
            }
        }
        text = text.replace("@_all", "@all").trim().to_string();

        let sender_id = payload
            .sender
            .sender_id
            .as_ref()
            .and_then(FeishuUserId::best_id)
            .unwrap_or("unknown")
            .to_string();
        let event_id = envelope
            .header
            .as_ref()
            .and_then(|h| h.event_id.clone())
            .unwrap_or_default();

        let inbound = WireChannelInboundParams {
            channel: "feishu".to_string(),
            conversation_ref: payload.message.chat_id.clone(),
            sender_id,
            sender_name: None,
            text,
            depth: 0,
            metadata: json!({
                "event_id": event_id,
                "message_id": payload.message.message_id,
                "chat_type": payload.message.chat_type,
                "is_group": is_group,
                "mentioned_bot": mentioned_bot,
                "mentions": mention_meta,
                "root_id": payload.message.root_id,
                "parent_id": payload.message.parent_id,
                "thread_id": payload.message.thread_id,
                "message_type": payload.message.message_type,
            }),
        };

        match self.dispatcher.send_channel_inbound(inbound).await {
            Ok(ack) => json_response(
                200,
                &json!({
                    "ok": ack.ok,
                    "forwarded": true,
                    "message_id": ack.message_id,
                }),
            ),
            Err(err) => {
                tracing::warn!(error = %err, "failed forwarding channel.inbound to host");
                json_response(
                    502,
                    &json!({ "ok": false, "error": format!("host inbound dispatch failed: {err}") }),
                )
            }
        }
    }

    async fn handle_card_callback(&self, envelope: &FeishuWebhookEnvelope) -> WireHttpInvokeResult {
        let parsed = match parse_card_callback(envelope) {
            Ok(p) => p,
            Err(err) => {
                return json_response(400, &json!({ "error": err }));
            }
        };

        // Strict <= 32 byte callback_token validation (rejects >32B with HTTP 403).
        if let Err(err) = validate_callback_token(&parsed.callback_token) {
            return json_response(
                err.http_status(),
                &json!({ "error": err.to_string(), "code": err.http_status() }),
            );
        }

        let decision = normalize_card_decision(&parsed.action_id, parsed.decision.as_deref());
        let card_action = WireChannelCardActionParams {
            channel: "feishu".to_string(),
            action_id: decision.clone(),
            actor_id: parsed.actor_id.clone(),
            payload: json!({
                "card_id": parsed.card_id,
                "action_id": parsed.action_id,
                "decision": decision,
                "callback_token": parsed.callback_token,
                "open_message_id": parsed.open_message_id,
                "open_chat_id": parsed.open_chat_id,
                "event_id": parsed.event_id,
                "value": parsed.raw_value,
            }),
        };

        match self.dispatcher.send_channel_card_action(card_action).await {
            Ok(ack) => {
                let updated_card =
                    build_decision_card(&parsed.card_id, &decision, &parsed.actor_id);
                json_response(
                    200,
                    &json!({
                        "ok": ack.ok,
                        "toast": {
                            "type": if decision == "reject" { "warning" } else { "success" },
                            "content": format!("Decision recorded: {decision}"),
                        },
                        "card": updated_card,
                    }),
                )
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed forwarding channel.card_action to host");
                json_response(
                    502,
                    &json!({
                        "ok": false,
                        "error": format!("host card_action dispatch failed: {err}"),
                    }),
                )
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct EncryptedEnvelope {
    encrypt: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FeishuWebhookEnvelope {
    #[serde(rename = "type")]
    kind: Option<String>,
    challenge: Option<String>,
    token: Option<String>,
    uuid: Option<String>,
    open_id: Option<String>,
    user_id: Option<String>,
    open_message_id: Option<String>,
    open_chat_id: Option<String>,
    action: Option<CardActionBlock>,
    header: Option<FeishuEventHeader>,
    event: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct FeishuEventHeader {
    event_id: Option<String>,
    event_type: Option<String>,
    token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CardActionBlock {
    option: Option<String>,
    #[serde(default)]
    value: HashMap<String, Value>,
}

#[derive(Debug, Deserialize)]
struct CardActionV2Event {
    #[serde(default)]
    operator: Option<FeishuUserId>,
    action: CardActionBlock,
    #[serde(default)]
    context: Option<CardContext>,
}

#[derive(Debug, Deserialize)]
struct CardContext {
    open_message_id: Option<String>,
    open_chat_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MessageReceiveEvent {
    sender: MessageSender,
    message: FeishuMessage,
}

#[derive(Debug, Deserialize)]
struct MessageSender {
    sender_type: Option<String>,
    sender_id: Option<FeishuUserId>,
}

#[derive(Debug, Deserialize)]
struct FeishuUserId {
    open_id: Option<String>,
    union_id: Option<String>,
    user_id: Option<String>,
}

impl FeishuUserId {
    fn best_id(&self) -> Option<&str> {
        self.open_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.union_id.as_deref().filter(|s| !s.trim().is_empty()))
            .or_else(|| self.user_id.as_deref().filter(|s| !s.trim().is_empty()))
    }
}

#[derive(Debug, Deserialize)]
struct FeishuMessage {
    message_id: String,
    root_id: Option<String>,
    parent_id: Option<String>,
    thread_id: Option<String>,
    chat_id: String,
    chat_type: Option<String>,
    message_type: Option<String>,
    content: Option<String>,
    #[serde(default)]
    mentions: Vec<FeishuMention>,
}

#[derive(Debug, Deserialize)]
struct FeishuMention {
    key: Option<String>,
    name: Option<String>,
    id: Option<FeishuUserId>,
}

#[derive(Debug, Deserialize)]
struct FeishuTokenResponse {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    msg: String,
    #[serde(default)]
    tenant_access_token: String,
    #[serde(default)]
    expire: i64,
}

#[derive(Debug, Deserialize)]
struct FeishuMessageResponse {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    msg: String,
    data: Option<FeishuMessageData>,
}

#[derive(Debug, Deserialize)]
struct FeishuMessageData {
    message_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SendCardToolArgs {
    receive_id: Option<String>,
    card_id: String,
    title: String,
    summary: String,
    callback_token: String,
    #[serde(default)]
    fields: BTreeMap<String, String>,
    approve_label: Option<String>,
    reject_label: Option<String>,
    approve_action_id: Option<String>,
    reject_action_id: Option<String>,
    fallback_url: Option<String>,
    reply_to: Option<String>,
    dry_run: Option<bool>,
}

struct ParsedCardCallback {
    event_id: String,
    card_id: String,
    action_id: String,
    decision: Option<String>,
    callback_token: String,
    actor_id: String,
    open_message_id: String,
    open_chat_id: String,
    raw_value: HashMap<String, Value>,
}

fn parse_card_callback(envelope: &FeishuWebhookEnvelope) -> Result<ParsedCardCallback, String> {
    if let Some(ref event_val) = envelope.event {
        let ev: CardActionV2Event = serde_json::from_value(event_val.clone())
            .map_err(|err| format!("invalid card.action.trigger event: {err}"))?;
        let callback_token = value_map_str(&ev.action.value, "callback_token");
        let card_id = value_map_str(&ev.action.value, "card_id");
        let action_id = non_empty(
            &value_map_str(&ev.action.value, "action_id"),
            ev.action.option.as_deref().unwrap_or(""),
        );
        let decision = {
            let d = value_map_str(&ev.action.value, "decision");
            if d.is_empty() { None } else { Some(d) }
        };
        let actor_id = ev
            .operator
            .as_ref()
            .and_then(FeishuUserId::best_id)
            .unwrap_or("unknown")
            .to_string();
        let event_id = envelope
            .header
            .as_ref()
            .and_then(|h| h.event_id.clone())
            .unwrap_or_default();
        let (open_message_id, open_chat_id) = ev.context.map_or_else(
            || (String::new(), String::new()),
            |c| {
                (
                    c.open_message_id.unwrap_or_default(),
                    c.open_chat_id.unwrap_or_default(),
                )
            },
        );
        return Ok(ParsedCardCallback {
            event_id,
            card_id,
            action_id,
            decision,
            callback_token,
            actor_id,
            open_message_id,
            open_chat_id,
            raw_value: ev.action.value,
        });
    }

    if let Some(ref action) = envelope.action {
        let callback_token = value_map_str(&action.value, "callback_token");
        let card_id = value_map_str(&action.value, "card_id");
        let action_id = non_empty(
            &value_map_str(&action.value, "action_id"),
            action.option.as_deref().unwrap_or(""),
        );
        let decision = {
            let d = value_map_str(&action.value, "decision");
            if d.is_empty() { None } else { Some(d) }
        };
        let actor_id = envelope
            .open_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| envelope.user_id.as_deref().filter(|s| !s.trim().is_empty()))
            .unwrap_or("unknown")
            .to_string();
        return Ok(ParsedCardCallback {
            event_id: envelope.uuid.clone().unwrap_or_default(),
            card_id,
            action_id,
            decision,
            callback_token,
            actor_id,
            open_message_id: envelope.open_message_id.clone().unwrap_or_default(),
            open_chat_id: envelope.open_chat_id.clone().unwrap_or_default(),
            raw_value: action.value.clone(),
        });
    }

    Err("missing card callback action payload".to_string())
}

fn normalize_card_decision(action_id: &str, decision: Option<&str>) -> String {
    let candidate = decision
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| action_id.trim());
    let lower = candidate.to_ascii_lowercase();
    if lower == "approve" || lower == "approved" || lower == "accept" {
        "approve".to_string()
    } else if lower == "reject" || lower == "rejected" || lower == "deny" || lower == "decline" {
        "reject".to_string()
    } else if candidate.is_empty() {
        "approve".to_string()
    } else {
        candidate.to_string()
    }
}

fn value_map_str(map: &HashMap<String, Value>, key: &str) -> String {
    map.get(key)
        .and_then(|v| match v {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            Value::Bool(b) => Some(b.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

fn non_empty(primary: &str, fallback: &str) -> String {
    if !primary.trim().is_empty() {
        primary.trim().to_string()
    } else {
        fallback.trim().to_string()
    }
}

fn header_ci<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn json_response(status: u16, body: &Value) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    WireHttpInvokeResult {
        status,
        headers,
        body: body.to_string(),
    }
}

fn normalize_api_base(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return DEFAULT_FEISHU_API_BASE.to_string();
    }
    if trimmed.ends_with("/open-apis") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/open-apis")
    }
}

/// Infers Feishu `receive_id_type` from the target identifier prefix.
#[must_use]
pub fn infer_receive_id_type(receive_id: &str) -> &'static str {
    if receive_id.starts_with("ou_") {
        "open_id"
    } else if receive_id.starts_with("on_") {
        "union_id"
    } else if receive_id.starts_with("oc_") {
        "chat_id"
    } else if receive_id.contains('@') {
        "email"
    } else {
        "chat_id"
    }
}

fn strip_mention_token(text: &str, token: &str) -> String {
    if token.is_empty() || !text.contains(token) {
        return text.to_string();
    }
    let spaced = format!(" {token} ");
    let trailing = format!("{token} ");
    let leading = format!(" {token}");
    text.replace(&spaced, " ")
        .replace(&trailing, "")
        .replace(&leading, "")
        .replace(token, "")
}

/// Extracts plain text from Feishu `im.message.receive_v1` `message.content` JSON.
#[must_use]
pub fn extract_message_text(msg_type: &str, content: &str) -> String {
    match msg_type.trim().to_ascii_lowercase().as_str() {
        "text" => serde_json::from_str::<Value>(content)
            .ok()
            .and_then(|v| {
                v.get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| content.to_string()),
        "post" => extract_post_text(content).unwrap_or_else(|| content.to_string()),
        "image" => "[image]".to_string(),
        "file" => serde_json::from_str::<Value>(content)
            .ok()
            .and_then(|v| {
                v.get("file_name")
                    .or_else(|| v.get("file_key"))
                    .and_then(Value::as_str)
                    .map(|name| format!("[file: {name}]"))
            })
            .unwrap_or_else(|| "[file]".to_string()),
        "audio" => "[audio]".to_string(),
        "media" => "[media]".to_string(),
        "interactive" => serde_json::from_str::<Value>(content)
            .ok()
            .and_then(|v| {
                v.get("title")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| "[interactive card]".to_string()),
        _ => serde_json::from_str::<Value>(content)
            .ok()
            .and_then(|v| {
                v.get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| content.to_string()),
    }
}

fn extract_post_text(content: &str) -> Option<String> {
    let val: Value = serde_json::from_str(content).ok()?;
    let body = if val.get("content").is_some() || val.get("title").is_some() {
        &val
    } else {
        val.get("zh_cn")
            .or_else(|| val.get("en_us"))
            .or_else(|| val.as_object().and_then(|obj| obj.values().next()))?
    };

    let mut lines = Vec::new();
    if let Some(title) = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(title.to_string());
    }
    if let Some(paras) = body.get("content").and_then(Value::as_array) {
        for para in paras {
            let Some(items) = para.as_array() else {
                continue;
            };
            let mut line = String::new();
            for el in items {
                let tag = el.get("tag").and_then(Value::as_str).unwrap_or("");
                match tag {
                    "at" => {
                        if let Some(name) = el
                            .get("user_name")
                            .or_else(|| el.get("user_id"))
                            .and_then(Value::as_str)
                        {
                            line.push('@');
                            line.push_str(name);
                        }
                    }
                    "img" => line.push_str("[image]"),
                    _ => {
                        if let Some(text) = el.get("text").and_then(Value::as_str) {
                            line.push_str(text);
                        }
                    }
                }
            }
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                lines.push(trimmed.to_string());
            }
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

/// Splits long UTF-8 text into chunks of at most `max_chars` Unicode scalar values.
#[must_use]
pub fn split_message_chunks(text: &str, max_chars: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(1);
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= limit {
        return vec![trimmed.to_string()];
    }

    let mut chunks = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let remaining = chars.len() - start;
        if remaining <= limit {
            let tail: String = chars[start..].iter().collect();
            let tail = tail.trim();
            if !tail.is_empty() {
                chunks.push(tail.to_string());
            }
            break;
        }
        let end = start + limit;
        let min_search = start + limit / 2;
        let split_at = (min_search..end)
            .rev()
            .find(|&idx| chars[idx] == '\n')
            .or_else(|| {
                (min_search..end)
                    .rev()
                    .find(|&idx| chars[idx].is_whitespace())
            })
            .map_or(end, |idx| idx + 1);

        let piece: String = chars[start..split_at].iter().collect();
        let piece = piece.trim();
        if !piece.is_empty() {
            chunks.push(piece.to_string());
        }
        start = split_at;
        while start < chars.len() && chars[start].is_whitespace() {
            start += 1;
        }
    }
    chunks
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::ManifestV2;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;
    use crate::crypto::{compute_signature, encrypt_event_payload};

    const FIXED_NOW: i64 = 1_735_600_000;
    const TEST_ENCRYPT_KEY: &str = "feishu-unit-test-encrypt-key";
    const TEST_VER_TOKEN: &str = "feishu-unit-test-ver-token";

    #[derive(Default)]
    struct MockHost {
        inbounds: Arc<Mutex<Vec<WireChannelInboundParams>>>,
        card_actions: Arc<Mutex<Vec<WireChannelCardActionParams>>>,
    }

    impl HostDispatcher for MockHost {
        fn send_channel_inbound(
            &self,
            params: WireChannelInboundParams,
        ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
            let store = Arc::clone(&self.inbounds);
            Box::pin(async move {
                store.lock().await.push(params);
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some("host-inbound-1".to_string()),
                    error: None,
                })
            })
        }

        fn send_channel_card_action(
            &self,
            params: WireChannelCardActionParams,
        ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
            let store = Arc::clone(&self.card_actions);
            Box::pin(async move {
                store.lock().await.push(params);
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some("host-card-1".to_string()),
                    error: None,
                })
            })
        }
    }

    fn make_handler(host: Arc<MockHost>) -> Result<FeishuHandler, Box<dyn std::error::Error>> {
        let cfg = FeishuConfig {
            encrypt_key: TEST_ENCRYPT_KEY.to_string(),
            verification_token: TEST_VER_TOKEN.to_string(),
            bot_open_id: Some("ou_bot_999".to_string()),
            default_receive_id: Some("oc_default_chat".to_string()),
            dry_run: true,
            ..FeishuConfig::default()
        };
        let handler = FeishuHandler::new(cfg, host)?.with_clock(Arc::new(|| FIXED_NOW));
        Ok(handler)
    }

    fn signed_encrypted_request(
        path: &str,
        ts: i64,
        nonce: &str,
        plain_json: &Value,
    ) -> Result<WireHttpInvokeParams, Box<dyn std::error::Error>> {
        let iv = [0x42u8; 16];
        let cipher_b64 =
            encrypt_event_payload(TEST_ENCRYPT_KEY, iv, plain_json.to_string().as_bytes())?;
        let raw_body = json!({ "encrypt": cipher_b64 }).to_string();
        let ts_str = ts.to_string();
        let sig = compute_signature(&ts_str, nonce, TEST_ENCRYPT_KEY, raw_body.as_bytes());
        let mut headers = HashMap::new();
        headers.insert("X-Lark-Request-Timestamp".to_string(), ts_str);
        headers.insert("X-Lark-Request-Nonce".to_string(), nonce.to_string());
        headers.insert("X-Lark-Signature".to_string(), sig);
        Ok(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: path.to_string(),
            query: HashMap::new(),
            headers,
            body: Some(raw_body),
        })
    }

    #[test]
    fn embedded_manifest_v2_is_valid() -> Result<(), Box<dyn std::error::Error>> {
        let raw = include_str!("../fdbase-extension.json");
        let manifest: ManifestV2 = serde_json::from_str(raw)?;
        manifest.validate()?;
        assert_eq!(manifest.id, "channel-feishu");
        assert_eq!(manifest.slug, "channel-feishu");
        assert_eq!(
            manifest.public_routes,
            vec!["/webhook/feishu/events", "/webhook/feishu/card"]
        );
        let secret_keys: Vec<&str> = manifest
            .vault_secrets
            .iter()
            .map(|s| s.key.as_str())
            .collect();
        assert_eq!(
            secret_keys,
            vec![
                "FEISHU_APP_SECRET",
                "FEISHU_ENCRYPT_KEY",
                "FEISHU_VERIFICATION_TOKEN"
            ]
        );
        Ok(())
    }

    #[tokio::test]
    async fn url_verification_challenge_succeeds_encrypted()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(host)?;
        let req = signed_encrypted_request(
            ROUTE_EVENTS,
            FIXED_NOW,
            "nonce-url-verify-1",
            &json!({
                "type": "url_verification",
                "token": TEST_VER_TOKEN,
                "challenge": "challenge-xyz-789"
            }),
        )?;

        let resp = handler.handle_http(req).await;
        assert_eq!(resp.status, 200);
        let body: Value = serde_json::from_str(&resp.body)?;
        assert_eq!(body["challenge"], "challenge-xyz-789");
        Ok(())
    }

    #[tokio::test]
    async fn group_mention_message_strips_bot_and_forwards_inbound()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(Arc::clone(&host))?;
        let req = signed_encrypted_request(
            ROUTE_EVENTS,
            FIXED_NOW,
            "nonce-msg-1",
            &json!({
                "schema": "2.0",
                "header": {
                    "event_id": "ev_msg_001",
                    "event_type": "im.message.receive_v1",
                    "token": TEST_VER_TOKEN
                },
                "event": {
                    "sender": {
                        "sender_type": "user",
                        "sender_id": { "open_id": "ou_alice" }
                    },
                    "message": {
                        "message_id": "om_1001",
                        "chat_id": "oc_group_42",
                        "chat_type": "group",
                        "message_type": "text",
                        "content": "{\"text\":\"@_user_1 summarize Q4 report for @_user_2\"}",
                        "mentions": [
                            {
                                "key": "@_user_1",
                                "name": "FDBaseBot",
                                "id": { "open_id": "ou_bot_999" }
                            },
                            {
                                "key": "@_user_2",
                                "name": "Bob",
                                "id": { "open_id": "ou_bob" }
                            }
                        ]
                    }
                }
            }),
        )?;

        let resp = handler.handle_http(req).await;
        assert_eq!(resp.status, 200);

        let guard = host.inbounds.lock().await;
        assert_eq!(guard.len(), 1);
        let inbound = &guard[0];
        assert_eq!(inbound.channel, "feishu");
        assert_eq!(inbound.conversation_ref, "oc_group_42");
        assert_eq!(inbound.sender_id, "ou_alice");
        assert_eq!(inbound.text, "summarize Q4 report for @Bob");
        assert_eq!(inbound.metadata["mentioned_bot"], true);
        assert_eq!(inbound.metadata["is_group"], true);
        Ok(())
    }

    #[tokio::test]
    async fn single_chat_p2p_and_app_echo_suppression() -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(Arc::clone(&host))?;

        let dm_req = signed_encrypted_request(
            ROUTE_EVENTS,
            FIXED_NOW,
            "nonce-p2p-1",
            &json!({
                "schema": "2.0",
                "header": {
                    "event_id": "ev_p2p_001",
                    "event_type": "im.message.receive_v1",
                    "token": TEST_VER_TOKEN
                },
                "event": {
                    "sender": {
                        "sender_type": "user",
                        "sender_id": { "open_id": "ou_direct_user" }
                    },
                    "message": {
                        "message_id": "om_dm_1",
                        "chat_id": "oc_dm_1",
                        "chat_type": "p2p",
                        "message_type": "text",
                        "content": "{\"text\":\"hello bot\"}"
                    }
                }
            }),
        )?;
        assert_eq!(handler.handle_http(dm_req).await.status, 200);

        // App-originated message must be ignored to prevent bot echo loops.
        let app_req = signed_encrypted_request(
            ROUTE_EVENTS,
            FIXED_NOW,
            "nonce-app-echo-1",
            &json!({
                "schema": "2.0",
                "header": {
                    "event_id": "ev_app_echo",
                    "event_type": "im.message.receive_v1",
                    "token": TEST_VER_TOKEN
                },
                "event": {
                    "sender": {
                        "sender_type": "app",
                        "sender_id": { "open_id": "ou_bot_999" }
                    },
                    "message": {
                        "message_id": "om_bot_1",
                        "chat_id": "oc_dm_1",
                        "chat_type": "p2p",
                        "message_type": "text",
                        "content": "{\"text\":\"echo\"}"
                    }
                }
            }),
        )?;
        let app_resp = handler.handle_http(app_req).await;
        assert_eq!(app_resp.status, 200);
        let app_body: Value = serde_json::from_str(&app_resp.body)?;
        assert_eq!(app_body["ignored"], true);

        let guard = host.inbounds.lock().await;
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].text, "hello bot");
        assert_eq!(guard[0].metadata["is_group"], false);
        Ok(())
    }

    #[tokio::test]
    async fn valid_signature_card_approval_callback_dispatches_card_action()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(Arc::clone(&host))?;
        let req = signed_encrypted_request(
            ROUTE_CARD,
            FIXED_NOW,
            "nonce-card-approve-1",
            &json!({
                "schema": "2.0",
                "header": {
                    "event_id": "ev_card_001",
                    "event_type": "card.action.trigger",
                    "token": TEST_VER_TOKEN
                },
                "event": {
                    "operator": { "open_id": "ou_approver_1" },
                    "action": {
                        "tag": "button",
                        "value": {
                            "card_id": "approval-99",
                            "action_id": "approve",
                            "decision": "approve",
                            "callback_token": "tok_ok_32_bytes_max_1234567890"
                        }
                    },
                    "context": {
                        "open_message_id": "om_card_1",
                        "open_chat_id": "oc_group_42"
                    }
                }
            }),
        )?;

        let resp = handler.handle_http(req).await;
        assert_eq!(resp.status, 200);
        let body: Value = serde_json::from_str(&resp.body)?;
        assert_eq!(body["ok"], true);
        assert_eq!(body["card"]["header"]["template"], "green");

        let guard = host.card_actions.lock().await;
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].channel, "feishu");
        assert_eq!(guard[0].action_id, "approve");
        assert_eq!(guard[0].actor_id, "ou_approver_1");
        assert_eq!(guard[0].payload["card_id"], "approval-99");
        Ok(())
    }

    #[tokio::test]
    async fn negative_security_tests_reject_bad_sig_expired_ts_replayed_nonce_and_oversized_token()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(Arc::clone(&host))?;

        let card_payload = json!({
            "schema": "2.0",
            "header": {
                "event_id": "ev_sec_1",
                "event_type": "card.action.trigger",
                "token": TEST_VER_TOKEN
            },
            "event": {
                "operator": { "open_id": "ou_actor" },
                "action": {
                    "value": {
                        "card_id": "approval-sec",
                        "action_id": "reject",
                        "callback_token": "tok_valid_123"
                    }
                }
            }
        });

        // 1. Bad signature -> 401
        let mut bad_sig_req =
            signed_encrypted_request(ROUTE_CARD, FIXED_NOW, "nonce-bad-sig", &card_payload)?;
        bad_sig_req
            .headers
            .insert("X-Lark-Signature".to_string(), "0000forged".to_string());
        let bad_sig_resp = handler.handle_http(bad_sig_req).await;
        assert_eq!(bad_sig_resp.status, 401);

        // 2. Expired timestamp (> 300s old) -> 401
        let expired_req =
            signed_encrypted_request(ROUTE_CARD, FIXED_NOW - 301, "nonce-expired", &card_payload)?;
        let expired_resp = handler.handle_http(expired_req).await;
        assert_eq!(expired_resp.status, 401);

        // 3. Replayed nonce -> first succeeds (200), second rejected (403)
        let replay_req_1 =
            signed_encrypted_request(ROUTE_CARD, FIXED_NOW, "nonce-replay-same", &card_payload)?;
        let replay_req_2 = replay_req_1.clone();
        assert_eq!(handler.handle_http(replay_req_1).await.status, 200);
        assert_eq!(handler.handle_http(replay_req_2).await.status, 403);

        // 4. Oversized > 32B callback_token -> 403
        let oversized_payload = json!({
            "schema": "2.0",
            "header": {
                "event_id": "ev_sec_oversize",
                "event_type": "card.action.trigger",
                "token": TEST_VER_TOKEN
            },
            "event": {
                "operator": { "open_id": "ou_actor" },
                "action": {
                    "value": {
                        "card_id": "approval-sec",
                        "action_id": "approve",
                        "callback_token": "x".repeat(33)
                    }
                }
            }
        });
        let oversized_req = signed_encrypted_request(
            ROUTE_CARD,
            FIXED_NOW,
            "nonce-oversized-tok",
            &oversized_payload,
        )?;
        let oversized_resp = handler.handle_http(oversized_req).await;
        assert_eq!(oversized_resp.status, 403);

        // Only the single legitimate non-replayed request should have reached the host.
        let guard = host.card_actions.lock().await;
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].action_id, "reject");
        Ok(())
    }

    #[tokio::test]
    async fn hitl_card_builder_and_send_card_tool_validate_callback_token()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(host)?;

        let mut fields = BTreeMap::new();
        fields.insert("Action".to_string(), "Deploy v1.2".to_string());
        fields.insert("Requester".to_string(), "Alice".to_string());

        let valid_tool = handler
            .handle_send_card_tool(WireToolInvokeParams {
                tool_name: TOOL_FEISHU_SEND_CARD.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "receive_id": "oc_team_1",
                    "card_id": "hitl-001",
                    "title": "Production Deploy Approval",
                    "summary": "Approve deployment to prod?",
                    "callback_token": "tok_hitl_001",
                    "fields": fields,
                    "dry_run": true
                }),
            })
            .await?;
        assert!(valid_tool.ok);
        assert_eq!(valid_tool.result_json["card"]["schema"], "2.0");

        // >32B callback_token must fail cleanly.
        let bad_tool = handler
            .handle_send_card_tool(WireToolInvokeParams {
                tool_name: TOOL_FEISHU_SEND_CARD.to_string(),
                space_id: "space-1".to_string(),
                arguments: json!({
                    "receive_id": "oc_team_1",
                    "card_id": "hitl-002",
                    "title": "Bad Token Card",
                    "summary": "Should fail",
                    "callback_token": "z".repeat(33),
                    "dry_run": true
                }),
            })
            .await?;
        assert!(!bad_tool.ok);
        Ok(())
    }

    #[tokio::test]
    async fn outbound_channel_handles_text_and_card_in_dry_run()
    -> Result<(), Box<dyn std::error::Error>> {
        let host = Arc::new(MockHost::default());
        let handler = make_handler(host)?;

        let text_ack = handler
            .handle_channel_outbound(WireChannelOutboundParams {
                channel: "feishu".to_string(),
                conversation_ref: "oc_group_42".to_string(),
                text: "Hello from FDBase!".to_string(),
                reply_to: Some("om_1001".to_string()),
                metadata: json!({}),
            })
            .await?;
        assert!(text_ack.ok);
        assert!(text_ack.message_id.is_some());

        let card_ack = handler
            .handle_channel_outbound(WireChannelOutboundParams {
                channel: "feishu".to_string(),
                conversation_ref: "ou_user_1".to_string(),
                text: "Fallback".to_string(),
                reply_to: None,
                metadata: json!({
                    "card": { "schema": "2.0", "header": { "title": { "tag": "plain_text", "content": "Card" } } }
                }),
            })
            .await?;
        assert!(card_ack.ok);
        assert!(card_ack.message_id.is_some());
        Ok(())
    }

    #[tokio::test]
    async fn outbound_client_posts_to_configurable_mock_feishu_api_base()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let Ok(n) = socket.read(&mut buf).await else {
                    break;
                };
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let resp_body = if req_str.contains("/tenant_access_token/internal") {
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "tenant_access_token": "t-mock-token-123",
                        "expire": 7200
                    })
                    .to_string()
                } else {
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "data": { "message_id": "om_mock_sent_99" }
                    })
                    .to_string()
                };
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
            }
        });

        let host = Arc::new(MockHost::default());
        let cfg = FeishuConfig {
            app_id: "cli_mock_app".to_string(),
            app_secret: "mock_secret".to_string(),
            api_base: format!("http://{addr}"),
            dry_run: false,
            ..FeishuConfig::default()
        };
        let handler = FeishuHandler::new(cfg, host)?;
        let ack = handler
            .handle_channel_outbound(WireChannelOutboundParams {
                channel: "feishu".to_string(),
                conversation_ref: "oc_mock_chat".to_string(),
                text: "Live mock outbound".to_string(),
                reply_to: None,
                metadata: json!({}),
            })
            .await?;
        assert!(ack.ok);
        assert_eq!(ack.message_id.as_deref(), Some("om_mock_sent_99"));
        let _ = server.await;
        Ok(())
    }
}
