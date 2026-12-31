//! WeCom XML parser and HTTP callback / interactive approval card handler.

use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use fdbase_plugin_sdk::{
    BoxFuture, SdkError, WireChannelAck, WireChannelCardActionParams, WireChannelInboundParams,
    WireHandle, WireHttpInvokeParams, WireHttpInvokeResult,
};
use quick_xml::Reader;
use quick_xml::events::Event;
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{Mutex, OnceCell};

use crate::crypto::{
    NonceReplayGuard, WeComCipher, WeComCryptoError, validate_callback_token,
    validate_timestamp_skew,
};

/// Public route for WeCom GET verification and encrypted XML message callbacks.
pub const ROUTE_WECOM_CALLBACK: &str = "/webhook/wecom/callback";

/// Public route for WeCom interactive HITL approval card callbacks.
pub const ROUTE_WECOM_CARD: &str = "/webhook/wecom/card";

/// Optional HTTP header carrying a WeCom callback correlation token (`<= 32` bytes).
pub const HEADER_CALLBACK_TOKEN: &str = "x-wecom-callback-token";

/// Maximum XML body size accepted on callback endpoints (`1 MiB`).
const MAX_XML_BODY_BYTES: usize = 1024 * 1024;

/// Errors returned while parsing WeCom XML payloads.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum XmlParseError {
    #[error("XML body exceeds maximum size of {MAX_XML_BODY_BYTES} bytes")]
    BodyTooLarge,

    #[error("XML parse failure: {0}")]
    MalformedXml(String),

    #[error("missing required <Encrypt> element")]
    MissingEncryptElement,
}

/// Encrypted outer XML envelope delivered by WeCom.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedEnvelope {
    pub to_user_name: Option<String>,
    pub agent_id: Option<String>,
    pub encrypt: String,
}

/// Decrypted WeCom message or event payload (self-built app DM, customer group, or card event).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WeComMessage {
    pub to_user_name: Option<String>,
    pub from_user_name: Option<String>,
    pub create_time: Option<i64>,
    pub msg_type: String,
    pub content: Option<String>,
    pub msg_id: Option<String>,
    pub agent_id: Option<String>,
    pub chat_id: Option<String>,
    pub event: Option<String>,
    pub event_key: Option<String>,
    pub task_id: Option<String>,
    pub card_type: Option<String>,
    pub response_code: Option<String>,
    pub callback_token: Option<String>,
}

/// Parsed approval decision extracted from an interactive card `EventKey`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalDecision {
    Approve,
    Reject,
}

impl ApprovalDecision {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
        }
    }
}

/// Parses an encrypted WeCom callback `<xml><Encrypt>...</Encrypt></xml>` envelope.
pub fn parse_encrypted_envelope(xml: &str) -> Result<EncryptedEnvelope, XmlParseError> {
    if xml.len() > MAX_XML_BODY_BYTES {
        return Err(XmlParseError::BodyTooLarge);
    }

    let fields = parse_flat_xml_fields(xml)?;
    let encrypt = fields
        .get("Encrypt")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or(XmlParseError::MissingEncryptElement)?;

    Ok(EncryptedEnvelope {
        to_user_name: non_empty_field(&fields, "ToUserName"),
        agent_id: non_empty_field(&fields, "AgentID"),
        encrypt,
    })
}

/// Parses a decrypted WeCom XML message (self-built app message, customer group message, or event).
pub fn parse_wecom_message(xml: &str) -> Result<WeComMessage, XmlParseError> {
    if xml.len() > MAX_XML_BODY_BYTES {
        return Err(XmlParseError::BodyTooLarge);
    }

    let fields = parse_flat_xml_fields(xml)?;
    let create_time = fields
        .get("CreateTime")
        .and_then(|s| s.trim().parse::<i64>().ok());

    Ok(WeComMessage {
        to_user_name: non_empty_field(&fields, "ToUserName"),
        from_user_name: non_empty_field(&fields, "FromUserName"),
        create_time,
        msg_type: fields
            .get("MsgType")
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default(),
        content: fields.get("Content").cloned(),
        msg_id: non_empty_field(&fields, "MsgId"),
        agent_id: non_empty_field(&fields, "AgentID"),
        chat_id: non_empty_field(&fields, "ChatId"),
        event: non_empty_field(&fields, "Event").map(|s| s.to_ascii_lowercase()),
        event_key: non_empty_field(&fields, "EventKey"),
        task_id: non_empty_field(&fields, "TaskId"),
        card_type: non_empty_field(&fields, "CardType"),
        response_code: non_empty_field(&fields, "ResponseCode"),
        callback_token: non_empty_field(&fields, "CallbackToken"),
    })
}

/// Parses an interactive approval card `EventKey` (e.g. `"approve"`, `"reject"`,
/// `"approve:req-42"`, `"reject|req-42"`).
#[must_use]
pub fn parse_card_event_key(
    event_key: &str,
    fallback_task_id: Option<&str>,
) -> Option<(ApprovalDecision, String)> {
    let trimmed = event_key.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (action_raw, action_id_opt) = if let Some((left, right)) = trimmed.split_once(':') {
        (left.trim(), Some(right.trim()))
    } else if let Some((left, right)) = trimmed.split_once('|') {
        (left.trim(), Some(right.trim()))
    } else {
        (trimmed, None)
    };

    let decision = match action_raw.to_ascii_lowercase().as_str() {
        "approve" | "approved" => ApprovalDecision::Approve,
        "reject" | "rejected" => ApprovalDecision::Reject,
        _ => return None,
    };

    let action_id = action_id_opt
        .filter(|s| !s.is_empty())
        .or_else(|| fallback_task_id.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(trimmed)
        .to_string();

    Some((decision, action_id))
}

fn non_empty_field(fields: &HashMap<String, String>, key: &str) -> Option<String> {
    fields
        .get(key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Extracts top-level child elements under `<xml>...</xml>` using `quick-xml`,
/// properly handling both `<![CDATA[...]]>` and escaped text nodes.
fn parse_flat_xml_fields(xml: &str) -> Result<HashMap<String, String>, XmlParseError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut fields: HashMap<String, String> = HashMap::new();
    let mut stack: Vec<String> = Vec::new();
    let mut saw_root = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8(e.name().as_ref().to_vec())
                    .map_err(|err| XmlParseError::MalformedXml(err.to_string()))?;
                if stack.is_empty() {
                    if name != "xml" {
                        return Err(XmlParseError::MalformedXml(format!(
                            "unexpected root element <{name}>; expected <xml>"
                        )));
                    }
                    saw_root = true;
                }
                stack.push(name);
            }
            Ok(Event::End(_)) => {
                stack.pop();
            }
            Ok(Event::Empty(e)) => {
                if stack.len() == 1 {
                    let name = String::from_utf8(e.name().as_ref().to_vec())
                        .map_err(|err| XmlParseError::MalformedXml(err.to_string()))?;
                    fields.entry(name).or_default();
                }
            }
            Ok(Event::Text(e)) => {
                if stack.len() == 2
                    && let Some(tag) = stack.last()
                {
                    let unescaped = e
                        .unescape()
                        .map_err(|err| XmlParseError::MalformedXml(err.to_string()))?;
                    fields.entry(tag.clone()).or_default().push_str(&unescaped);
                }
            }
            Ok(Event::CData(e)) => {
                if stack.len() == 2
                    && let Some(tag) = stack.last()
                {
                    let text = std::str::from_utf8(e.as_ref())
                        .map_err(|err| XmlParseError::MalformedXml(err.to_string()))?;
                    fields.entry(tag.clone()).or_default().push_str(text);
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(XmlParseError::MalformedXml(err.to_string())),
        }
    }

    if !saw_root {
        return Err(XmlParseError::MalformedXml(
            "missing <xml> root element".to_string(),
        ));
    }

    Ok(fields)
}

/// Host RPC bridge invoked by [`WeComHandler`] to forward inbound messages and card actions.
pub trait HostDispatcher: Send + Sync {
    fn send_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>>;

    fn send_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>>;
}

/// Production [`HostDispatcher`] backed by a lazily initialized [`WireHandle`].
#[derive(Clone, Default)]
pub struct WireHandleDispatcher {
    handle: Arc<OnceCell<WireHandle>>,
}

impl WireHandleDispatcher {
    /// Creates an empty dispatcher slot to be bound once [`fdbase_plugin_sdk::WireClient`] is built.
    #[must_use]
    pub fn new() -> Self {
        Self {
            handle: Arc::new(OnceCell::new()),
        }
    }

    /// Binds the active [`WireHandle`] prior to starting the Wire v2 reconnect loop.
    pub fn bind(&self, handle: WireHandle) {
        let _ = self.handle.set(handle);
    }
}

impl HostDispatcher for WireHandleDispatcher {
    fn send_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let handle = self.handle.get().cloned();
        Box::pin(async move {
            let wire = handle.ok_or_else(|| {
                SdkError::Transport("wire handle not yet bound for channel.inbound".to_string())
            })?;
            wire.send_channel_inbound(params).await
        })
    }

    fn send_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let handle = self.handle.get().cloned();
        Box::pin(async move {
            let wire = handle.ok_or_else(|| {
                SdkError::Transport("wire handle not yet bound for channel.card_action".to_string())
            })?;
            wire.send_channel_card_action(params).await
        })
    }
}

/// Fail-closed WeCom HTTP callback and interactive card handler.
pub struct WeComHandler<D: HostDispatcher> {
    cipher: WeComCipher,
    nonce_cache: Mutex<NonceReplayGuard>,
    dispatcher: D,
}

impl<D: HostDispatcher> WeComHandler<D> {
    /// Creates a new [`WeComHandler`] with the default bounded nonce cache.
    #[must_use]
    pub fn new(cipher: WeComCipher, dispatcher: D) -> Self {
        Self {
            cipher,
            nonce_cache: Mutex::new(NonceReplayGuard::default()),
            dispatcher,
        }
    }

    /// Creates a new [`WeComHandler`] with an explicit [`NonceReplayGuard`] configuration.
    #[must_use]
    #[allow(dead_code)]
    pub fn with_nonce_guard(
        cipher: WeComCipher,
        nonce_guard: NonceReplayGuard,
        dispatcher: D,
    ) -> Self {
        Self {
            cipher,
            nonce_cache: Mutex::new(nonce_guard),
            dispatcher,
        }
    }

    /// Handles an incoming `http.invoke` request using the current wall-clock Unix timestamp.
    pub async fn handle_http(&self, req: WireHttpInvokeParams) -> WireHttpInvokeResult {
        self.handle_http_at(req, Utc::now().timestamp()).await
    }

    /// Deterministic HTTP handler entry point accepting explicit `now_unix_secs`.
    pub async fn handle_http_at(
        &self,
        req: WireHttpInvokeParams,
        now_unix_secs: i64,
    ) -> WireHttpInvokeResult {
        let path = normalize_path(&req.path);
        match (req.method.to_ascii_uppercase().as_str(), path) {
            ("GET", ROUTE_WECOM_CALLBACK | ROUTE_WECOM_CARD) => {
                self.handle_get_verify(&req, now_unix_secs).await
            }
            ("POST", ROUTE_WECOM_CALLBACK) => {
                self.handle_post_callback(&req, now_unix_secs, false).await
            }
            ("POST", ROUTE_WECOM_CARD) => {
                self.handle_post_callback(&req, now_unix_secs, true).await
            }
            _ => json_response(404, json!({ "error": "not found" })),
        }
    }

    async fn handle_get_verify(
        &self,
        req: &WireHttpInvokeParams,
        now_unix_secs: i64,
    ) -> WireHttpInvokeResult {
        if let Err(resp) = check_request_callback_token(req) {
            return resp;
        }

        let Some(echostr) = non_empty_query(req, "echostr") else {
            return json_response(400, json!({ "error": "missing echostr query parameter" }));
        };

        let plaintext = match self.verify_and_decrypt(req, echostr, now_unix_secs).await {
            Ok(pt) => pt,
            Err(resp) => return resp,
        };

        plain_response(200, plaintext)
    }

    async fn handle_post_callback(
        &self,
        req: &WireHttpInvokeParams,
        now_unix_secs: i64,
        require_card: bool,
    ) -> WireHttpInvokeResult {
        if let Err(resp) = check_request_callback_token(req) {
            return resp;
        }

        let Some(body) = req.body.as_deref().filter(|b| !b.trim().is_empty()) else {
            return json_response(400, json!({ "error": "missing XML callback body" }));
        };

        let envelope = match parse_encrypted_envelope(body) {
            Ok(env) => env,
            Err(XmlParseError::BodyTooLarge) => {
                return json_response(413, json!({ "error": "callback payload too large" }));
            }
            Err(err) => {
                return json_response(400, json!({ "error": err.to_string() }));
            }
        };

        let decrypted_xml = match self
            .verify_and_decrypt(req, &envelope.encrypt, now_unix_secs)
            .await
        {
            Ok(xml) => xml,
            Err(resp) => return resp,
        };

        let message = match parse_wecom_message(&decrypted_xml) {
            Ok(msg) => msg,
            Err(err) => {
                return json_response(
                    400,
                    json!({ "error": format!("failed to parse decrypted XML: {err}") }),
                );
            }
        };

        // Strict <= 32 byte callback_token check on decrypted XML payload if present.
        if let Some(ref xml_token) = message.callback_token
            && let Err(err) = validate_callback_token(xml_token)
        {
            return json_response(403, json!({ "error": err.to_string() }));
        }

        let is_card_event = require_card
            || (message.msg_type == "event"
                && matches!(
                    message.event.as_deref(),
                    Some("template_card_event" | "click")
                )
                && message
                    .event_key
                    .as_deref()
                    .and_then(|k| parse_card_event_key(k, message.task_id.as_deref()))
                    .is_some());

        if is_card_event {
            return self.dispatch_card_callback(req, &message).await;
        }

        self.dispatch_inbound_message(&message).await
    }

    async fn verify_and_decrypt(
        &self,
        req: &WireHttpInvokeParams,
        encrypted_payload: &str,
        now_unix_secs: i64,
    ) -> Result<String, WireHttpInvokeResult> {
        let Some(signature) = non_empty_query(req, "msg_signature") else {
            return Err(json_response(
                401,
                json!({ "error": "missing msg_signature" }),
            ));
        };
        let Some(timestamp) = non_empty_query(req, "timestamp") else {
            return Err(json_response(401, json!({ "error": "missing timestamp" })));
        };
        let Some(nonce) = non_empty_query(req, "nonce") else {
            return Err(json_response(401, json!({ "error": "missing nonce" })));
        };

        if let Err(err) = validate_timestamp_skew(timestamp, now_unix_secs) {
            return Err(map_crypto_error(err));
        }

        if let Err(err) =
            self.cipher
                .verify_signature(timestamp, nonce, encrypted_payload, signature)
        {
            return Err(map_crypto_error(err));
        }

        {
            let mut guard = self.nonce_cache.lock().await;
            if let Err(err) = guard.check_and_record(nonce, now_unix_secs) {
                return Err(map_crypto_error(err));
            }
        }

        self.cipher
            .decrypt(encrypted_payload)
            .map_err(map_crypto_error)
    }

    async fn dispatch_card_callback(
        &self,
        req: &WireHttpInvokeParams,
        message: &WeComMessage,
    ) -> WireHttpInvokeResult {
        let Some(event_key) = message.event_key.as_deref() else {
            return json_response(400, json!({ "error": "missing EventKey in card callback" }));
        };
        let Some((decision, action_id)) =
            parse_card_event_key(event_key, message.task_id.as_deref())
        else {
            return json_response(
                400,
                json!({ "error": "unsupported card EventKey; expected approve or reject" }),
            );
        };

        let Some(actor_id) = message.from_user_name.clone() else {
            return json_response(
                400,
                json!({ "error": "missing FromUserName in card callback" }),
            );
        };

        let callback_token = message
            .callback_token
            .clone()
            .or_else(|| non_empty_query(req, "callback_token").map(str::to_string))
            .or_else(|| header_ci(req, HEADER_CALLBACK_TOKEN).map(str::to_string));

        let params = WireChannelCardActionParams {
            channel: "wecom".to_string(),
            action_id: action_id.clone(),
            actor_id,
            payload: json!({
                "decision": decision.as_str(),
                "event_key": event_key,
                "task_id": message.task_id,
                "chat_id": message.chat_id,
                "card_type": message.card_type,
                "response_code": message.response_code,
                "agent_id": message.agent_id,
                "callback_token": callback_token,
            }),
        };

        match self.dispatcher.send_card_action(params).await {
            Ok(ack) if ack.ok => json_response(
                200,
                json!({
                    "ok": true,
                    "decision": decision.as_str(),
                    "action_id": action_id,
                    "message_id": ack.message_id,
                }),
            ),
            Ok(ack) => json_response(
                502,
                json!({
                    "ok": false,
                    "error": ack.error.unwrap_or_else(|| "host rejected card action".to_string()),
                }),
            ),
            Err(err) => json_response(
                502,
                json!({
                    "ok": false,
                    "error": format!("failed to dispatch card action: {err}"),
                }),
            ),
        }
    }

    async fn dispatch_inbound_message(&self, message: &WeComMessage) -> WireHttpInvokeResult {
        let Some(sender_id) = message.from_user_name.clone() else {
            return json_response(400, json!({ "error": "missing FromUserName in message" }));
        };

        let (conversation_ref, conversation_kind) = match message.chat_id.as_deref() {
            Some(chat_id) => (format!("chat:{chat_id}"), "group"),
            None => (format!("user:{sender_id}"), "direct"),
        };

        let text = match message.content.as_deref() {
            Some(content) if !content.is_empty() => content.to_string(),
            _ => match message.event.as_deref() {
                Some(ev) => format!("[event:{ev}]"),
                None => format!("[{}]", message.msg_type),
            },
        };

        let params = WireChannelInboundParams {
            channel: "wecom".to_string(),
            conversation_ref,
            sender_id,
            sender_name: None,
            text,
            depth: 0,
            metadata: json!({
                "msg_type": message.msg_type,
                "msg_id": message.msg_id,
                "chat_id": message.chat_id,
                "agent_id": message.agent_id,
                "to_user_name": message.to_user_name,
                "create_time": message.create_time,
                "event": message.event,
                "event_key": message.event_key,
                "conversation_kind": conversation_kind,
            }),
        };

        match self.dispatcher.send_inbound(params).await {
            Ok(ack) if ack.ok => plain_response(200, "success".to_string()),
            Ok(ack) => json_response(
                502,
                json!({
                    "ok": false,
                    "error": ack.error.unwrap_or_else(|| "host rejected inbound message".to_string()),
                }),
            ),
            Err(err) => json_response(
                502,
                json!({
                    "ok": false,
                    "error": format!("failed to dispatch inbound message: {err}"),
                }),
            ),
        }
    }
}

fn check_request_callback_token(req: &WireHttpInvokeParams) -> Result<(), WireHttpInvokeResult> {
    if let Some(raw_query_token) = req.query.get("callback_token") {
        validate_callback_token(raw_query_token)
            .map_err(|err| json_response(403, json!({ "error": err.to_string() })))?;
    }
    if let Some(raw_header_token) = header_ci(req, HEADER_CALLBACK_TOKEN) {
        validate_callback_token(raw_header_token)
            .map_err(|err| json_response(403, json!({ "error": err.to_string() })))?;
    }
    Ok(())
}

fn map_crypto_error(err: WeComCryptoError) -> WireHttpInvokeResult {
    let status = match err {
        WeComCryptoError::InvalidSignature
        | WeComCryptoError::InvalidTimestamp
        | WeComCryptoError::TimestampExpired { .. }
        | WeComCryptoError::InvalidCiphertextBase64
        | WeComCryptoError::InvalidCiphertextLength
        | WeComCryptoError::CipherFailure
        | WeComCryptoError::InvalidPadding => 401,
        WeComCryptoError::ReplayedNonce
        | WeComCryptoError::InvalidNonce
        | WeComCryptoError::CorpIdMismatch
        | WeComCryptoError::EmptyCallbackToken
        | WeComCryptoError::CallbackTokenTooLong { .. }
        | WeComCryptoError::InvalidCallbackTokenChars => 403,
        _ => 400,
    };
    json_response(status, json!({ "error": err.to_string() }))
}

fn normalize_path(path: &str) -> &str {
    let without_query = path.split('?').next().unwrap_or(path);
    without_query.trim_end_matches('/')
}

fn non_empty_query<'a>(req: &'a WireHttpInvokeParams, key: &str) -> Option<&'a str> {
    req.query
        .get(key)
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn header_ci<'a>(req: &'a WireHttpInvokeParams, name: &str) -> Option<&'a str> {
    req.headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn json_response(status: u16, body: Value) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    WireHttpInvokeResult {
        status,
        headers,
        body: body.to_string(),
    }
}

fn plain_response(status: u16, body: String) -> WireHttpInvokeResult {
    let mut headers = HashMap::new();
    headers.insert(
        "content-type".to_string(),
        "text/plain; charset=utf-8".to_string(),
    );
    WireHttpInvokeResult {
        status,
        headers,
        body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_CORP_ID: &str = "ww1234567890abcdef";
    const TEST_TOKEN: &str = "wecom_cb_token_2026";
    const TEST_AES_KEY: &str = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";
    const NOW: i64 = 1_700_000_000;

    #[derive(Clone, Default)]
    struct MockDispatcher {
        inbounds: Arc<Mutex<Vec<WireChannelInboundParams>>>,
        card_actions: Arc<Mutex<Vec<WireChannelCardActionParams>>>,
    }

    impl HostDispatcher for MockDispatcher {
        fn send_inbound(
            &self,
            params: WireChannelInboundParams,
        ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
            let inbounds = Arc::clone(&self.inbounds);
            Box::pin(async move {
                inbounds.lock().await.push(params);
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some("inb-1".to_string()),
                    error: None,
                })
            })
        }

        fn send_card_action(
            &self,
            params: WireChannelCardActionParams,
        ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
            let card_actions = Arc::clone(&self.card_actions);
            Box::pin(async move {
                card_actions.lock().await.push(params);
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some("card-1".to_string()),
                    error: None,
                })
            })
        }
    }

    fn make_handler() -> Result<
        (WeComCipher, MockDispatcher, WeComHandler<MockDispatcher>),
        Box<dyn std::error::Error>,
    > {
        let cipher = WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, TEST_AES_KEY)?;
        let dispatcher = MockDispatcher::default();
        let handler = WeComHandler::new(cipher.clone(), dispatcher.clone());
        Ok((cipher, dispatcher, handler))
    }

    fn signed_post_request(
        cipher: &WeComCipher,
        path: &str,
        inner_xml: &str,
        timestamp: i64,
        nonce: &str,
    ) -> Result<WireHttpInvokeParams, Box<dyn std::error::Error>> {
        let encrypted = cipher.encrypt_with_random(inner_xml, [0x11; 16])?;
        let ts_str = timestamp.to_string();
        let sig = cipher.sign(&ts_str, nonce, &encrypted);
        let body = format!(
            "<xml><ToUserName><![CDATA[{TEST_CORP_ID}]]></ToUserName><Encrypt><![CDATA[{encrypted}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>"
        );
        let mut query = HashMap::new();
        query.insert("msg_signature".to_string(), sig);
        query.insert("timestamp".to_string(), ts_str);
        query.insert("nonce".to_string(), nonce.to_string());
        Ok(WireHttpInvokeParams {
            method: "POST".to_string(),
            path: path.to_string(),
            query,
            headers: HashMap::new(),
            body: Some(body),
        })
    }

    #[test]
    fn xml_parser_handles_cdata_and_group_fields() -> Result<(), Box<dyn std::error::Error>> {
        let raw_envelope = "<xml><ToUserName><![CDATA[ww123]]></ToUserName><Encrypt><![CDATA[abc==]]></Encrypt><AgentID>1000002</AgentID></xml>";
        let env = parse_encrypted_envelope(raw_envelope)?;
        assert_eq!(env.to_user_name.as_deref(), Some("ww123"));
        assert_eq!(env.agent_id.as_deref(), Some("1000002"));
        assert_eq!(env.encrypt, "abc==");

        let decrypted = r#"<xml>
            <ToUserName><![CDATA[ww123]]></ToUserName>
            <FromUserName><![CDATA[zhangsan]]></FromUserName>
            <CreateTime>1700000000</CreateTime>
            <MsgType><![CDATA[text]]></MsgType>
            <Content><![CDATA[hello & <world>]]></Content>
            <MsgId>99887766</MsgId>
            <ChatId><![CDATA[wrGroupChat01]]></ChatId>
            <AgentID>1000002</AgentID>
        </xml>"#;
        let msg = parse_wecom_message(decrypted)?;
        assert_eq!(msg.msg_type, "text");
        assert_eq!(msg.from_user_name.as_deref(), Some("zhangsan"));
        assert_eq!(msg.content.as_deref(), Some("hello & <world>"));
        assert_eq!(msg.chat_id.as_deref(), Some("wrGroupChat01"));
        assert_eq!(msg.create_time, Some(1_700_000_000));
        Ok(())
    }

    #[tokio::test]
    async fn get_echostr_verification_succeeds() -> Result<(), Box<dyn std::error::Error>> {
        let (cipher, _disp, handler) = make_handler()?;
        let echo_plain = "wecom_echo_challenge_98765";
        let echo_enc = cipher.encrypt(echo_plain)?;
        let ts = NOW.to_string();
        let nonce = "verify-nonce-1";
        let sig = cipher.sign(&ts, nonce, &echo_enc);

        let mut query = HashMap::new();
        query.insert("msg_signature".to_string(), sig);
        query.insert("timestamp".to_string(), ts);
        query.insert("nonce".to_string(), nonce.to_string());
        query.insert("echostr".to_string(), echo_enc);

        let res = handler
            .handle_http_at(
                WireHttpInvokeParams {
                    method: "GET".to_string(),
                    path: ROUTE_WECOM_CALLBACK.to_string(),
                    query,
                    headers: HashMap::new(),
                    body: None,
                },
                NOW,
            )
            .await;

        assert_eq!(res.status, 200);
        assert_eq!(res.body, echo_plain);
        Ok(())
    }

    #[tokio::test]
    async fn post_callback_routes_self_built_dm_and_customer_group()
    -> Result<(), Box<dyn std::error::Error>> {
        let (cipher, disp, handler) = make_handler()?;

        let dm_xml = "<xml><ToUserName><![CDATA[ww1234567890abcdef]]></ToUserName><FromUserName><![CDATA[alice]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[check order status]]></Content><MsgId>101</MsgId><AgentID>1000002</AgentID></xml>";
        let dm_req = signed_post_request(&cipher, ROUTE_WECOM_CALLBACK, dm_xml, NOW, "n-dm-1")?;
        let dm_res = handler.handle_http_at(dm_req, NOW).await;
        assert_eq!(dm_res.status, 200);
        assert_eq!(dm_res.body, "success");

        let grp_xml = "<xml><ToUserName><![CDATA[ww1234567890abcdef]]></ToUserName><FromUserName><![CDATA[bob]]></FromUserName><CreateTime>1700000001</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[@bot summarize thread]]></Content><ChatId><![CDATA[wrCustGroup99]]></ChatId><MsgId>102</MsgId></xml>";
        let grp_req = signed_post_request(&cipher, ROUTE_WECOM_CALLBACK, grp_xml, NOW, "n-grp-1")?;
        let grp_res = handler.handle_http_at(grp_req, NOW).await;
        assert_eq!(grp_res.status, 200);

        let recorded = disp.inbounds.lock().await;
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].channel, "wecom");
        assert_eq!(recorded[0].conversation_ref, "user:alice");
        assert_eq!(recorded[0].sender_id, "alice");
        assert_eq!(recorded[0].text, "check order status");

        assert_eq!(recorded[1].conversation_ref, "chat:wrCustGroup99");
        assert_eq!(recorded[1].sender_id, "bob");
        assert_eq!(recorded[1].metadata["conversation_kind"], "group");
        Ok(())
    }

    #[tokio::test]
    async fn valid_approval_card_callbacks_approve_and_reject()
    -> Result<(), Box<dyn std::error::Error>> {
        let (cipher, disp, handler) = make_handler()?;

        let approve_xml = "<xml><ToUserName><![CDATA[ww1234567890abcdef]]></ToUserName><FromUserName><![CDATA[approver_li]]></FromUserName><CreateTime>1700000000</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[approve:apr-7788]]></EventKey><TaskId><![CDATA[apr-7788]]></TaskId><CardType><![CDATA[button_interaction]]></CardType><CallbackToken><![CDATA[tok_ok_16bytes!!]]></CallbackToken></xml>";
        let mut req_approve =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, approve_xml, NOW, "n-card-1")?;
        req_approve.headers.insert(
            HEADER_CALLBACK_TOKEN.to_string(),
            "hdr_ok_token".to_string(),
        );

        let res_approve = handler.handle_http_at(req_approve, NOW).await;
        assert_eq!(res_approve.status, 200);
        let body_json: Value = serde_json::from_str(&res_approve.body)?;
        assert_eq!(body_json["ok"], true);
        assert_eq!(body_json["decision"], "approve");
        assert_eq!(body_json["action_id"], "apr-7788");

        let reject_xml = "<xml><ToUserName><![CDATA[ww1234567890abcdef]]></ToUserName><FromUserName><![CDATA[approver_wang]]></FromUserName><CreateTime>1700000002</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[reject:apr-7789]]></EventKey><TaskId><![CDATA[apr-7789]]></TaskId></xml>";
        let req_reject =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, reject_xml, NOW, "n-card-2")?;
        let res_reject = handler.handle_http_at(req_reject, NOW).await;
        assert_eq!(res_reject.status, 200);

        let actions = disp.card_actions.lock().await;
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].channel, "wecom");
        assert_eq!(actions[0].action_id, "apr-7788");
        assert_eq!(actions[0].actor_id, "approver_li");
        assert_eq!(actions[0].payload["decision"], "approve");
        assert_eq!(actions[1].action_id, "apr-7789");
        assert_eq!(actions[1].payload["decision"], "reject");
        Ok(())
    }

    #[tokio::test]
    async fn negative_attacks_fail_closed_with_401_or_403() -> Result<(), Box<dyn std::error::Error>>
    {
        let (cipher, disp, handler) = make_handler()?;
        let card_xml = "<xml><FromUserName><![CDATA[attacker]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[approve:apr-evil]]></EventKey></xml>";

        // 1. Bad signature -> 401
        let mut bad_sig_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW, "n-atk-1")?;
        bad_sig_req
            .query
            .insert("msg_signature".to_string(), "0".repeat(40));
        let res = handler.handle_http_at(bad_sig_req, NOW).await;
        assert_eq!(res.status, 401);

        // 2. Expired timestamp (>300s old) -> 401
        let expired_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW - 301, "n-atk-2")?;
        let res = handler.handle_http_at(expired_req, NOW).await;
        assert_eq!(res.status, 401);

        // 3. Replayed nonce -> first succeeds, second fails with 403
        let valid_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW, "n-replay-99")?;
        let first_res = handler.handle_http_at(valid_req.clone(), NOW).await;
        assert_eq!(first_res.status, 200);
        let replay_res = handler.handle_http_at(valid_req, NOW + 5).await;
        assert_eq!(replay_res.status, 403);

        // 4. >32B callback_token in header -> 403
        let mut long_hdr_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW, "n-atk-4")?;
        long_hdr_req
            .headers
            .insert(HEADER_CALLBACK_TOKEN.to_string(), "x".repeat(33));
        let res = handler.handle_http_at(long_hdr_req, NOW).await;
        assert_eq!(res.status, 403);

        // 5. >32B callback_token in query -> 403
        let mut long_query_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW, "n-atk-5")?;
        long_query_req
            .query
            .insert("callback_token".to_string(), "y".repeat(33));
        let res = handler.handle_http_at(long_query_req, NOW).await;
        assert_eq!(res.status, 403);

        // 6. >32B <CallbackToken> inside decrypted XML -> 403
        let overlong_xml = format!(
            "<xml><FromUserName><![CDATA[u1]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[approve:apr-long]]></EventKey><CallbackToken><![CDATA[{}]]></CallbackToken></xml>",
            "z".repeat(33)
        );
        let long_xml_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, &overlong_xml, NOW, "n-atk-6")?;
        let res = handler.handle_http_at(long_xml_req, NOW).await;
        assert_eq!(res.status, 403);

        // 7. CorpID mismatch inside encrypted payload -> 403
        let wrong_corp_cipher = WeComCipher::new("ww_foreign_corp", TEST_TOKEN, TEST_AES_KEY)?;
        let foreign_req = signed_post_request(
            &wrong_corp_cipher,
            ROUTE_WECOM_CARD,
            card_xml,
            NOW,
            "n-atk-7",
        )?;
        let res = handler.handle_http_at(foreign_req, NOW).await;
        assert_eq!(res.status, 403);

        // Only the single valid request before replay should have reached host dispatcher.
        assert_eq!(disp.card_actions.lock().await.len(), 1);

        // 8. Future timestamp beyond +300s -> 401
        let future_req =
            signed_post_request(&cipher, ROUTE_WECOM_CARD, card_xml, NOW + 301, "n-atk-8")?;
        let res = handler.handle_http_at(future_req, NOW).await;
        assert_eq!(res.status, 401);

        // 9. Unknown route -> 404
        let not_found_res = handler
            .handle_http_at(
                WireHttpInvokeParams {
                    method: "GET".to_string(),
                    path: "/webhook/wecom/unknown".to_string(),
                    query: HashMap::new(),
                    headers: HashMap::new(),
                    body: None,
                },
                NOW,
            )
            .await;
        assert_eq!(not_found_res.status, 404);
        Ok(())
    }

    #[tokio::test]
    async fn callback_route_also_routes_template_card_event_to_card_action()
    -> Result<(), Box<dyn std::error::Error>> {
        let (cipher, disp, handler) = make_handler()?;
        let card_xml = "<xml><FromUserName><![CDATA[mgr_chen]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[reject|apr-500]]></EventKey><TaskId><![CDATA[apr-500]]></TaskId></xml>";
        let req = signed_post_request(&cipher, ROUTE_WECOM_CALLBACK, card_xml, NOW, "n-cb-card-1")?;
        let res = handler.handle_http_at(req, NOW).await;
        assert_eq!(res.status, 200);

        let actions = disp.card_actions.lock().await;
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].action_id, "apr-500");
        assert_eq!(actions[0].actor_id, "mgr_chen");
        assert_eq!(actions[0].payload["decision"], "reject");
        assert!(disp.inbounds.lock().await.is_empty());
        Ok(())
    }
}
