//! Config-driven IM adapters (Telegram Bot API, Slack Interactive/Webhook, Generic Webhook).

use std::collections::HashMap;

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

/// Errors produced by IM rendering, parsing, or HTTP dispatch.
#[derive(Debug, Error)]
pub enum AdapterError {
    #[error("card validation error: {0}")]
    Card(#[from] CardError),

    #[error("unsupported IM provider '{0}'")]
    UnsupportedProvider(String),

    #[error("missing required provider configuration: {0}")]
    MissingConfig(&'static str),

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

/// Renders an [`OutboundApprovalCard`] into a provider-specific interactive message payload.
pub fn render_approval_card(
    provider: ImProviderKind,
    card: &OutboundApprovalCard,
    config: &ImBridgeConfig,
) -> Result<RenderedImMessage, AdapterError> {
    card.validate()?;
    match provider {
        ImProviderKind::Telegram => render_telegram(card, config),
        ImProviderKind::Slack => render_slack(card, config),
        ImProviderKind::GenericWebhook => render_generic_webhook(card, config),
    }
}

fn render_telegram(
    card: &OutboundApprovalCard,
    config: &ImBridgeConfig,
) -> Result<RenderedImMessage, AdapterError> {
    let token = config
        .telegram_bot_token
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("<TELEGRAM_BOT_TOKEN>");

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
        target_url: format!("{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot{token}/sendMessage"),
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
    let target_url = config
        .slack_webhook_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!("{HTTPS_SCHEME}://{SLACK_HOOKS_HOST}/services/T000/B000/REPLACE_ME")
        });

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
    let target_url = config
        .generic_webhook_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!("{HTTPS_SCHEME}://{GENERIC_PLACEHOLDER_HOST}/fdbase-im-webhook")
        });

    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    if let (Some(name), Some(value)) = (
        config.generic_header_name.as_deref(),
        config.generic_header_value.as_deref(),
    ) && !name.trim().is_empty()
        && !value.trim().is_empty()
    {
        headers.insert(name.trim().to_string(), value.trim().to_string());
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
pub async fn dispatch_rendered_message(
    http: &reqwest::Client,
    rendered: &RenderedImMessage,
    config: &ImBridgeConfig,
) -> Result<Value, AdapterError> {
    match rendered.provider {
        ImProviderKind::Telegram
            if config
                .telegram_bot_token
                .as_deref()
                .unwrap_or("")
                .is_empty() =>
        {
            return Err(AdapterError::MissingConfig("TELEGRAM_BOT_TOKEN"));
        }
        ImProviderKind::Slack if config.slack_webhook_url.as_deref().unwrap_or("").is_empty() => {
            return Err(AdapterError::MissingConfig("SLACK_WEBHOOK_URL"));
        }
        ImProviderKind::GenericWebhook
            if config
                .generic_webhook_url
                .as_deref()
                .unwrap_or("")
                .is_empty() =>
        {
            return Err(AdapterError::MissingConfig("GENERIC_WEBHOOK_URL"));
        }
        _ => {}
    }

    let mut req = http.post(&rendered.target_url).json(&rendered.body);
    for (k, v) in &rendered.headers {
        req = req.header(k, v);
    }

    let resp = req
        .send()
        .await
        .map_err(|err| AdapterError::Http(format!("POST {} failed: {err}", rendered.target_url)))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|err| AdapterError::Http(format!("read provider response: {err}")))?;
    if !(200..300).contains(&status) {
        return Err(AdapterError::Http(format!(
            "provider returned HTTP {status}: {text}"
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
            format!("{HTTPS_SCHEME}://{TELEGRAM_API_HOST}/bot12345:TEST/sendMessage")
        );
        let btn_data = tg.body["reply_markup"]["inline_keyboard"][0][0]["callback_data"]
            .as_str()
            .unwrap_or_default();
        assert!(btn_data.len() <= TELEGRAM_MAX_CALLBACK_DATA_BYTES);
        assert_eq!(btn_data, "fdb:approve:a1b2c3d4e5f60718293a4b5c");

        let slack = render_approval_card(ImProviderKind::Slack, &card, &cfg)?;
        assert_eq!(slack.body["blocks"][3]["type"], json!("actions"));
        assert_eq!(
            slack.body["blocks"][3]["elements"][1]["value"],
            json!("fdb:reject:a1b2c3d4e5f60718293a4b5c")
        );

        let generic = render_approval_card(ImProviderKind::GenericWebhook, &card, &cfg)?;
        assert_eq!(
            generic.headers.get("X-Bridge-Key").map(String::as_str),
            Some("secret-1")
        );
        assert_eq!(generic.body["schema"], json!("fdbase.im.approval_card/v1"));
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
