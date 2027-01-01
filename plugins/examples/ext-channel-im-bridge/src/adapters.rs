//! Config-driven IM adapters (Telegram Bot API, Slack Interactive/Webhook, Generic Webhook).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::card::{ApprovalDecision, CardError, OutboundApprovalCard, validate_callback_token};

/// Telegram `inline_keyboard` `callback_data` strict byte limit.
pub const TELEGRAM_MAX_CALLBACK_DATA_BYTES: usize = 64;

const HTTPS_SCHEME: &str = "https";
const TELEGRAM_API_HOST: &str = "api.telegram.org";
const SLACK_HOOKS_HOST: &str = "hooks.slack.com";
const GENERIC_PLACEHOLDER_HOST: &str = "example.com";
const REDACTED_MARKER: &str = "<REDACTED>";

/// Errors produced by IM rendering, parsing, or HTTP dispatch.
#[derive(Debug, Error)]
pub enum AdapterError {
    #[error("card validation error: {0}")]
    Card(#[from] CardError),

    #[error("unsupported IM provider '{0}'")]
    UnsupportedProvider(String),

    #[error("missing required provider configuration: {0}")]
    MissingConfig(&'static str),

    #[error("invalid webhook URL configuration: {0}")]
    InvalidWebhookUrl(String),

    #[error("malformed inbound IM callback payload: {0}")]
    MalformedCallback(String),

    #[error("IM provider HTTP request failed: {0}")]
    Http(String),
}

/// Supported built-in IM bridge providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImProviderKind {
    Telegram,
    Slack,
    GenericWebhook,
}

impl ImProviderKind {
    /// Parses a provider slug from route path, tool argument, or environment variable.
    pub fn parse(raw: &str) -> Result<Self, AdapterError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "telegram" | "tg" => Ok(Self::Telegram),
            "slack" => Ok(Self::Slack),
            "generic" | "generic_webhook" | "webhook" => Ok(Self::GenericWebhook),
            other => Err(AdapterError::UnsupportedProvider(other.to_string())),
        }
    }

    /// Canonical lowercase provider identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Telegram => "telegram",
            Self::Slack => "slack",
            Self::GenericWebhook => "generic_webhook",
        }
    }
}

/// Runtime configuration for the config-driven IM adapters.
#[derive(Debug, Clone, Default)]
pub struct ImBridgeConfig {
    pub default_provider: Option<ImProviderKind>,
    pub telegram_bot_token: Option<String>,
    pub slack_webhook_url: Option<String>,
    pub generic_webhook_url: Option<String>,
    pub generic_header_name: Option<String>,
    pub generic_header_value: Option<String>,
}

/// Rendered outbound HTTP request payload ready to dispatch to an IM provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenderedImMessage {
    pub provider: ImProviderKind,
    pub target_url: String,
    pub headers: HashMap<String, String>,
    pub body: Value,
}

/// Normalized user click action parsed from an inbound IM callback webhook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedCallbackAction {
    pub provider: ImProviderKind,
    pub callback_token: String,
    pub decision: ApprovalDecision,
    pub actor_external_id: String,
    pub note: Option<String>,
}

/// Validates that a configured outbound webhook URL uses HTTPS, has no embedded credentials,
/// and targets a public DNS hostname (blocking raw/non-standard IP literals and internal/metadata hosts).
///
/// Error messages never echo `raw_url` so webhook secrets cannot leak into tool outputs or logs.
pub fn validate_webhook_url(raw_url: &str, env_name: &'static str) -> Result<String, AdapterError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} must be a non-empty HTTPS URL without control characters"
        )));
    }

    let parsed = reqwest::Url::parse(trimmed).map_err(|_| {
        AdapterError::InvalidWebhookUrl(format!("{env_name} is not a valid HTTPS URL"))
    })?;
    if parsed.scheme() != HTTPS_SCHEME {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} must use the https scheme"
        )));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} must not contain embedded credentials"
        )));
    }

    // Also inspect raw authority before URL host canonicalization so non-standard IP literals
    // like `0177.0.0.1`, `0x7f.0.0.1`, `127.1`, and `169.254.43518` are strictly rejected even
    // before WHATWG/url normalization.
    let raw_after_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("HTTPS://"))
        .unwrap_or_default();
    let raw_authority = raw_after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let raw_host = if raw_authority.starts_with('[') {
        raw_authority
            .strip_prefix('[')
            .and_then(|s| s.split(']').next())
            .unwrap_or_default()
    } else {
        raw_authority.split(':').next().unwrap_or_default()
    };

    let host_from_parser = parsed.host_str().unwrap_or_default();
    for candidate in [raw_host, host_from_parser] {
        validate_public_dns_host(candidate, env_name)?;
    }

    Ok(host_from_parser.trim_end_matches('.').to_ascii_lowercase())
}

fn validate_public_dns_host(raw_host: &str, env_name: &'static str) -> Result<(), AdapterError> {
    let host = raw_host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} has an empty or oversized host"
        )));
    }

    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host == "instance-data"
        || host == "home.arpa"
        || host.ends_with(".home.arpa")
    {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} targets a forbidden local or cloud-metadata host"
        )));
    }

    let ip_candidate = host.trim_start_matches('[').trim_end_matches(']');
    if IpAddr::from_str(ip_candidate).is_ok() || host.contains(':') {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} must use a public DNS hostname; raw IP literals are forbidden"
        )));
    }

    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} must target a fully qualified public domain"
        )));
    }
    for label in &labels {
        let bytes = label.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 63
            || bytes[0] == b'-'
            || bytes[bytes.len() - 1] == b'-'
            || !bytes
                .iter()
                .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(AdapterError::InvalidWebhookUrl(format!(
                "{env_name} contains an invalid hostname label"
            )));
        }
    }

    if let Some(tld) = labels.last()
        && !is_valid_dns_tld(tld)
    {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} targets a non-standard IP literal or invalid TLD"
        )));
    }

    Ok(())
}

fn is_valid_dns_tld(tld: &str) -> bool {
    let bytes = tld.as_bytes();
    if bytes.len() < 2 {
        return false;
    }
    if bytes.iter().all(u8::is_ascii_lowercase) {
        return true;
    }
    tld.starts_with("xn--") && bytes.len() > 4
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
    let is_current_net = octets[0] == 0;
    let is_cloud_imds = octets == [100, 100, 100, 200];
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_cgnat
        || is_current_net
        || is_cloud_imds
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    let segs = ip.segments();
    let is_unique_local = (segs[0] & 0xfe00) == 0xfc00;
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
    let is_nat64_well_known = segs[0] == 0x0064
        && segs[1] == 0xff9b
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0;
    let is_nat64_local = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_unique_local
        || is_link_local
        || is_nat64_well_known
        || is_nat64_local
}

async fn verify_resolved_ips_public(
    host: &str,
    port: u16,
    env_name: &'static str,
) -> Result<(), AdapterError> {
    let mut resolved_any = false;
    let addrs = tokio::net::lookup_host((host, port)).await.map_err(|_| {
        AdapterError::InvalidWebhookUrl(format!(
            "{env_name} host '{host}' failed DNS resolution (fail-closed)"
        ))
    })?;
    for addr in addrs {
        resolved_any = true;
        if is_forbidden_ip(addr.ip()) {
            return Err(AdapterError::InvalidWebhookUrl(format!(
                "{env_name} host '{host}' resolved to a forbidden private, loopback, or metadata IP"
            )));
        }
    }
    if !resolved_any {
        return Err(AdapterError::InvalidWebhookUrl(format!(
            "{env_name} host '{host}' resolved to no addresses (fail-closed)"
        )));
    }
    Ok(())
}

/// Renders an [`OutboundApprovalCard`] into a provider-specific interactive message payload.
///
/// Live credentials (`TELEGRAM_BOT_TOKEN`, `SLACK_WEBHOOK_URL`, `GENERIC_WEBHOOK_HEADER_VALUE`)
/// are NEVER embedded in rendered output; they are injected only at final HTTP dispatch time.
pub fn render_approval_card(
    provider: ImProviderKind,
    card: &OutboundApprovalCard,
    config: &ImBridgeConfig,
) -> Result<RenderedImMessage, AdapterError> {
    card.validate()?;
    match provider {
        ImProviderKind::Telegram => render_telegram(card),
        ImProviderKind::Slack => render_slack(card, config),
        ImProviderKind::GenericWebhook => render_generic_webhook(card, config),
    }
}

fn render_telegram(card: &OutboundApprovalCard) -> Result<RenderedImMessage, AdapterError> {
    let approve_data = format!("fdb:approve:{}", card.callback_token);
    let reject_data = format!("fdb:reject:{}", card.callback_token);
    debug_assert!(approve_data.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);
    debug_assert!(reject_data.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);

    let requester = card.requester.as_deref().unwrap_or("FDBase Bot");
    let risk = card
        .risk_level
        .as_deref()
        .unwrap_or("write_requires_approval");
    let text = format!(
        "FDBase Approval Required\n\nTitle: {}\nRequester: {requester}\nRisk: {risk}\n\n{}",
        card.title, card.summary
    );

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    Ok(RenderedImMessage {
        provider: ImProviderKind::Telegram,
        target_url: format!(
            "{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot{REDACTED_MARKER}/sendMessage"
        ),
        headers,
        body: json!({
            "chat_id": card.external_chat_id,
            "text": text,
            "reply_markup": {
                "inline_keyboard": [[
                    { "text": "Approve", "callback_data": approve_data },
                    { "text": "Reject", "callback_data": reject_data }
                ]]
            }
        }),
    })
}

fn render_slack(
    card: &OutboundApprovalCard,
    config: &ImBridgeConfig,
) -> Result<RenderedImMessage, AdapterError> {
    let target_url = match config
        .slack_webhook_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let host = validate_webhook_url(raw, "SLACK_WEBHOOK_URL")?;
            format!("{HTTPS_SCHEME}://{host}/{REDACTED_MARKER}")
        }
        None => format!("{HTTPS_SCHEME}://{SLACK_HOOKS_HOST}/services/{REDACTED_MARKER}"),
    };

    let requester = card.requester.as_deref().unwrap_or("FDBase Bot");
    let risk = card
        .risk_level
        .as_deref()
        .unwrap_or("write_requires_approval");
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    Ok(RenderedImMessage {
        provider: ImProviderKind::Slack,
        target_url,
        headers,
        body: json!({
            "channel": card.external_chat_id,
            "text": format!("FDBase Approval Required: {}", card.title),
            "blocks": [
                {
                    "type": "header",
                    "text": {
                        "type": "plain_text",
                        "text": card.title,
                    }
                },
                {
                    "type": "section",
                    "text": {
                        "type": "mrkdwn",
                        "text": card.summary,
                    }
                },
                {
                    "type": "context",
                    "elements": [
                        {
                            "type": "mrkdwn",
                            "text": format!("*Approval ID:* `{}` | *Requester:* {} | *Risk:* `{}`", card.approval_id, requester, risk),
                        }
                    ]
                },
                {
                    "type": "actions",
                    "block_id": format!("fdb_approval_{}", card.callback_token),
                    "elements": [
                        {
                            "type": "button",
                            "style": "primary",
                            "action_id": "fdb_approve",
                            "text": { "type": "plain_text", "text": "Approve" },
                            "value": format!("fdb:approve:{}", card.callback_token),
                        },
                        {
                            "type": "button",
                            "style": "danger",
                            "action_id": "fdb_reject",
                            "text": { "type": "plain_text", "text": "Reject" },
                            "value": format!("fdb:reject:{}", card.callback_token),
                        }
                    ]
                }
            ]
        }),
    })
}

fn render_generic_webhook(
    card: &OutboundApprovalCard,
    config: &ImBridgeConfig,
) -> Result<RenderedImMessage, AdapterError> {
    let target_url = match config
        .generic_webhook_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            let host = validate_webhook_url(raw, "GENERIC_WEBHOOK_URL")?;
            format!("{HTTPS_SCHEME}://{host}/{REDACTED_MARKER}")
        }
        None => format!("{HTTPS_SCHEME}://{GENERIC_PLACEHOLDER_HOST}/{REDACTED_MARKER}"),
    };

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    if let (Some(name), Some(value)) = (
        config.generic_header_name.as_deref(),
        config.generic_header_value.as_deref(),
    ) && !name.trim().is_empty()
        && !value.trim().is_empty()
    {
        headers.insert(name.trim().to_string(), REDACTED_MARKER.to_string());
    }

    Ok(RenderedImMessage {
        provider: ImProviderKind::GenericWebhook,
        target_url,
        headers,
        body: json!({
            "schema": "fdbase.im.approval_card/v1",
            "chat_id": card.external_chat_id,
            "approval_id": card.approval_id,
            "space_id": card.space_id,
            "callback_token": card.callback_token,
            "title": card.title,
            "summary": card.summary,
            "requester": card.requester,
            "risk_level": card.risk_level,
            "expires_at": card.expires_at,
            "actions": [
                {
                    "id": "approve",
                    "label": "Approve",
                    "callback_value": format!("fdb:approve:{}", card.callback_token),
                },
                {
                    "id": "reject",
                    "label": "Reject",
                    "callback_value": format!("fdb:reject:{}", card.callback_token),
                }
            ],
            "metadata": card.metadata,
        }),
    })
}

/// Parses an inbound IM provider callback JSON payload into a [`ParsedCallbackAction`].
pub fn parse_inbound_callback(
    provider: ImProviderKind,
    payload: &Value,
) -> Result<ParsedCallbackAction, AdapterError> {
    match provider {
        ImProviderKind::Telegram => parse_telegram_callback(payload),
        ImProviderKind::Slack => parse_slack_callback(payload),
        ImProviderKind::GenericWebhook => parse_generic_callback(payload),
    }
}

fn parse_action_value(raw: &str) -> Result<(ApprovalDecision, String), AdapterError> {
    let mut parts = raw.trim().splitn(3, ':');
    let (Some(prefix), Some(dec_str), Some(token_raw)) = (parts.next(), parts.next(), parts.next())
    else {
        return Err(AdapterError::MalformedCallback(
            "expected callback action value formatted as 'fdb:<decision>:<callback_token>'".into(),
        ));
    };
    if prefix != "fdb" {
        return Err(AdapterError::MalformedCallback(
            "callback action value must start with 'fdb:'".into(),
        ));
    }
    let decision = ApprovalDecision::parse(dec_str)?;
    let token = validate_callback_token(token_raw)?;
    Ok((decision, token))
}

fn parse_telegram_callback(payload: &Value) -> Result<ParsedCallbackAction, AdapterError> {
    let cq = payload
        .get("callback_query")
        .ok_or_else(|| AdapterError::MalformedCallback("missing 'callback_query' object".into()))?;
    let data = cq
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| AdapterError::MalformedCallback("missing 'callback_query.data'".into()))?;
    let (decision, callback_token) = parse_action_value(data)?;

    let user_id = cq
        .get("from")
        .and_then(|u| u.get("id"))
        .and_then(|v| {
            v.as_i64()
                .map(|n| n.to_string())
                .or_else(|| v.as_str().map(str::to_string))
        })
        .ok_or_else(|| {
            AdapterError::MalformedCallback("missing 'callback_query.from.id'".into())
        })?;

    Ok(ParsedCallbackAction {
        provider: ImProviderKind::Telegram,
        callback_token,
        decision,
        actor_external_id: format!("telegram:{user_id}"),
        note: None,
    })
}

fn parse_slack_callback(payload: &Value) -> Result<ParsedCallbackAction, AdapterError> {
    let actions = payload
        .get("actions")
        .and_then(Value::as_array)
        .ok_or_else(|| AdapterError::MalformedCallback("missing Slack 'actions' array".into()))?;
    let first = actions
        .first()
        .ok_or_else(|| AdapterError::MalformedCallback("Slack 'actions' array is empty".into()))?;
    let value = first.get("value").and_then(Value::as_str).ok_or_else(|| {
        AdapterError::MalformedCallback("missing Slack 'actions[0].value'".into())
    })?;
    let (decision, callback_token) = parse_action_value(value)?;

    let user_id = payload
        .get("user")
        .and_then(|u| u.get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| AdapterError::MalformedCallback("missing Slack 'user.id'".into()))?;

    Ok(ParsedCallbackAction {
        provider: ImProviderKind::Slack,
        callback_token,
        decision,
        actor_external_id: format!("slack:{user_id}"),
        note: payload
            .get("note")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

fn parse_generic_callback(payload: &Value) -> Result<ParsedCallbackAction, AdapterError> {
    let (decision, callback_token) =
        if let Some(val) = payload.get("callback_value").and_then(Value::as_str) {
            parse_action_value(val)?
        } else {
            let token_raw = payload
                .get("callback_token")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AdapterError::MalformedCallback(
                        "missing 'callback_token' or 'callback_value'".into(),
                    )
                })?;
            let dec_raw = payload
                .get("decision")
                .and_then(Value::as_str)
                .ok_or_else(|| AdapterError::MalformedCallback("missing 'decision'".into()))?;
            (
                ApprovalDecision::parse(dec_raw)?,
                validate_callback_token(token_raw)?,
            )
        };

    let actor = payload
        .get("actor_external_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AdapterError::MalformedCallback("missing 'actor_external_id'".into()))?;

    Ok(ParsedCallbackAction {
        provider: ImProviderKind::GenericWebhook,
        callback_token,
        decision,
        actor_external_id: actor.to_string(),
        note: payload
            .get("note")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Dispatches a rendered [`RenderedImMessage`] to the external IM provider via HTTP POST.
///
/// Live credentials are resolved and injected strictly here at final dispatch time, after SSRF
/// host and DNS IP verification, and are scrubbed from all error messages via `without_url()`.
pub async fn dispatch_rendered_message(
    http: &reqwest::Client,
    rendered: &RenderedImMessage,
    config: &ImBridgeConfig,
) -> Result<Value, AdapterError> {
    let mut dispatch_headers = rendered.headers.clone();
    let (actual_url, redacted_target) = match rendered.provider {
        ImProviderKind::Telegram => {
            let token = config
                .telegram_bot_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or(AdapterError::MissingConfig("TELEGRAM_BOT_TOKEN"))?;
            if token.chars().any(|c| {
                c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\' | '?' | '#' | '@')
            }) {
                return Err(AdapterError::InvalidWebhookUrl(
                    "TELEGRAM_BOT_TOKEN contains forbidden URL characters".into(),
                ));
            }
            (
                format!("{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot{token}/sendMessage"),
                format!("{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot{REDACTED_MARKER}/sendMessage"),
            )
        }
        ImProviderKind::Slack => {
            let raw_url = config
                .slack_webhook_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or(AdapterError::MissingConfig("SLACK_WEBHOOK_URL"))?;
            let host = validate_webhook_url(raw_url, "SLACK_WEBHOOK_URL")?;
            let port = reqwest::Url::parse(raw_url)
                .ok()
                .and_then(|u| u.port_or_known_default())
                .unwrap_or(443);
            verify_resolved_ips_public(&host, port, "SLACK_WEBHOOK_URL").await?;
            (
                raw_url.to_string(),
                format!("{HTTPS_SCHEME}://{host}/{REDACTED_MARKER}"),
            )
        }
        ImProviderKind::GenericWebhook => {
            let raw_url = config
                .generic_webhook_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or(AdapterError::MissingConfig("GENERIC_WEBHOOK_URL"))?;
            let host = validate_webhook_url(raw_url, "GENERIC_WEBHOOK_URL")?;
            let port = reqwest::Url::parse(raw_url)
                .ok()
                .and_then(|u| u.port_or_known_default())
                .unwrap_or(443);
            verify_resolved_ips_public(&host, port, "GENERIC_WEBHOOK_URL").await?;
            if let (Some(name), Some(value)) = (
                config.generic_header_name.as_deref(),
                config.generic_header_value.as_deref(),
            ) && !name.trim().is_empty()
                && !value.trim().is_empty()
            {
                dispatch_headers.insert(name.trim().to_string(), value.trim().to_string());
            }
            (
                raw_url.to_string(),
                format!("{HTTPS_SCHEME}://{host}/{REDACTED_MARKER}"),
            )
        }
    };

    let mut req = http.post(&actual_url).json(&rendered.body);
    for (k, v) in &dispatch_headers {
        req = req.header(k, v);
    }

    let resp = req.send().await.map_err(|err| {
        AdapterError::Http(format!(
            "POST {redacted_target} failed: {}",
            err.without_url()
        ))
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|err| {
        AdapterError::Http(format!(
            "read provider response from {redacted_target}: {}",
            err.without_url()
        ))
    })?;
    if !(200..300).contains(&status) {
        return Err(AdapterError::Http(format!(
            "provider {redacted_target} returned HTTP {status}"
        )));
    }
    Ok(serde_json::from_str(&text).unwrap_or_else(|_| json!({ "status": status, "body": text })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_card() -> OutboundApprovalCard {
        OutboundApprovalCard {
            approval_id: "apr_01".to_string(),
            callback_token: "a1b2c3d4e5f60718293a4b5c".to_string(),
            space_id: "spc_ops".to_string(),
            external_chat_id: "-1001234567890".to_string(),
            title: "Deploy release v2.4.0".to_string(),
            summary: "Bot requests approval to run production database migration.".to_string(),
            requester: Some("OnCall Bot".to_string()),
            risk_level: Some("write_requires_approval".to_string()),
            expires_at: None,
            metadata: json!({ "env": "prod" }),
        }
    }

    #[test]
    fn renders_telegram_slack_and_generic_approval_cards() -> Result<(), AdapterError> {
        let card = sample_card();
        let cfg = ImBridgeConfig {
            default_provider: Some(ImProviderKind::Telegram),
            telegram_bot_token: Some("12345:TEST".to_string()),
            slack_webhook_url: Some(format!(
                "{HTTPS_SCHEME}://{SLACK_HOOKS_HOST}/services/T1/B1/S1"
            )),
            generic_webhook_url: Some(format!(
                "{HTTPS_SCHEME}://{GENERIC_PLACEHOLDER_HOST}/hooks/approval"
            )),
            generic_header_name: Some("X-Bridge-Key".to_string()),
            generic_header_value: Some("secret-1".to_string()),
        };

        let tg = render_approval_card(ImProviderKind::Telegram, &card, &cfg)?;
        assert_eq!(
            tg.target_url,
            format!("{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot{REDACTED_MARKER}/sendMessage")
        );
        assert!(!tg.target_url.contains("12345:TEST"));
        let btn_data = tg.body["reply_markup"]["inline_keyboard"][0][0]["callback_data"]
            .as_str()
            .unwrap_or_default();
        assert!(btn_data.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);
        assert_eq!(btn_data, "fdb:approve:a1b2c3d4e5f60718293a4b5c");

        let slack = render_approval_card(ImProviderKind::Slack, &card, &cfg)?;
        assert_eq!(
            slack.target_url,
            format!("{HTTPS_SCHEME}://{SLACK_HOOKS_HOST}/{REDACTED_MARKER}")
        );
        assert!(!slack.target_url.contains("T1/B1/S1"));
        assert_eq!(slack.body["blocks"][3]["type"], json!("actions"));
        assert_eq!(
            slack.body["blocks"][3]["elements"][1]["value"],
            json!("fdb:reject:a1b2c3d4e5f60718293a4b5c")
        );

        let generic = render_approval_card(ImProviderKind::GenericWebhook, &card, &cfg)?;
        assert_eq!(
            generic.target_url,
            format!("{HTTPS_SCHEME}://{GENERIC_PLACEHOLDER_HOST}/{REDACTED_MARKER}")
        );
        assert!(!generic.target_url.contains("hooks/approval"));
        assert_eq!(
            generic.headers.get("X-Bridge-Key").map(String::as_str),
            Some(REDACTED_MARKER)
        );
        assert_eq!(generic.body["schema"], json!("fdbase.im.approval_card/v1"));
        Ok(())
    }

    #[test]
    fn webhook_ssrf_guard_blocks_private_nonstandard_ips_and_non_https() {
        for bad_url in [
            "http://hooks.slack.com/services/T1/B1/S1",
            "file:///etc/passwd",
            "https://user:pass@hooks.slack.com/services/T1/B1/S1",
            "https://localhost/hook",
            "https://svc.local/hook",
            "https://db.internal/hook",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://127.0.0.1/hook",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/hook",
            "https://1.1.1.1/hook",
            "https://0177.0.0.1/hook",
            "https://0x7f.0.0.1/hook",
            "https://127.1/hook",
            "https://169.254.43518/hook",
            "https://0x7f.0x0.0x0.0x1/hook",
            "https://127.0x1/hook",
        ] {
            let err = validate_webhook_url(bad_url, "SLACK_WEBHOOK_URL");
            assert!(err.is_err(), "expected webhook URL '{bad_url}' to fail");
            if let Err(e) = err {
                assert!(
                    !e.to_string().contains(bad_url),
                    "error message must not echo secret webhook URL"
                );
            }
        }

        assert_eq!(
            validate_webhook_url(
                "https://hooks.slack.com/services/T1/B1/S1",
                "SLACK_WEBHOOK_URL"
            )
            .ok()
            .as_deref(),
            Some("hooks.slack.com")
        );
    }

    #[tokio::test]
    async fn dispatch_never_leaks_credentials_in_errors() -> Result<(), Box<dyn std::error::Error>>
    {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let card = sample_card();

        // 1. Telegram token containing URL injection is rejected without echoing the token.
        let bad_tg_cfg = ImBridgeConfig {
            telegram_bot_token: Some("987654:SUPER-SECRET-TOKEN/evil".to_string()),
            ..Default::default()
        };
        let tg_rendered = render_approval_card(ImProviderKind::Telegram, &card, &bad_tg_cfg)?;
        let tg_err = dispatch_rendered_message(&http, &tg_rendered, &bad_tg_cfg)
            .await
            .err()
            .ok_or("expected telegram token injection error")?;
        assert!(!tg_err.to_string().contains("SUPER-SECRET-TOKEN"));

        // 2. Generic webhook failing DNS (RFC 2606 .invalid) fails closed and never leaks URL path or header value.
        let bad_gen_cfg = ImBridgeConfig {
            generic_webhook_url: Some(
                "https://nonexistent.invalid/secret-webhook-token-abc".to_string(),
            ),
            generic_header_name: Some("Authorization".to_string()),
            generic_header_value: Some("Bearer ULTRA-SECRET-HEADER-XYZ".to_string()),
            ..Default::default()
        };
        let gen_rendered =
            render_approval_card(ImProviderKind::GenericWebhook, &card, &bad_gen_cfg)?;
        let gen_err = dispatch_rendered_message(&http, &gen_rendered, &bad_gen_cfg)
            .await
            .err()
            .ok_or("expected fail-closed DNS error")?;
        let gen_err_str = gen_err.to_string();
        assert!(!gen_err_str.contains("secret-webhook-token-abc"));
        assert!(!gen_err_str.contains("ULTRA-SECRET-HEADER-XYZ"));
        Ok(())
    }

    #[test]
    fn parses_inbound_callbacks_for_all_three_providers() -> Result<(), AdapterError> {
        let tg = parse_inbound_callback(
            ImProviderKind::Telegram,
            &json!({
                "callback_query": {
                    "id": "cbq_1",
                    "from": { "id": 998877 },
                    "data": "fdb:approve:a1b2c3d4e5f60718293a4b5c"
                }
            }),
        )?;
        assert_eq!(tg.decision, ApprovalDecision::Approve);
        assert_eq!(tg.actor_external_id, "telegram:998877");

        let slack = parse_inbound_callback(
            ImProviderKind::Slack,
            &json!({
                "user": { "id": "U0123ABCD" },
                "actions": [
                    { "action_id": "fdb_reject", "value": "fdb:reject:a1b2c3d4e5f60718293a4b5c" }
                ],
                "note": "Hold until Monday"
            }),
        )?;
        assert_eq!(slack.decision, ApprovalDecision::Reject);
        assert_eq!(slack.actor_external_id, "slack:U0123ABCD");
        assert_eq!(slack.note.as_deref(), Some("Hold until Monday"));

        let generic = parse_inbound_callback(
            ImProviderKind::GenericWebhook,
            &json!({
                "callback_token": "a1b2c3d4e5f60718293a4b5c",
                "decision": "approve",
                "actor_external_id": "custom:alice"
            }),
        )?;
        assert_eq!(generic.decision, ApprovalDecision::Approve);
        assert_eq!(generic.actor_external_id, "custom:alice");
        Ok(())
    }
}
