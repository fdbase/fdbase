//! Vendor-agnostic bidirectional channel protocol models (`core.channels`).
//!
//! Per `docs/DECISIONS.md` #13, the official core kernel never couples to third-party IM vendor
//! SDKs. External plugins, MCP servers, or webhook bridges translate provider-specific payloads
//! into these standardized models.

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::channels::ChannelImCardSummary;
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ApprovalStatus, ChannelBindingId, ChannelCardId,
    ChannelProviderKind, ConversationId, SpaceId,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Maximum allowed inbound message text length in characters.
pub const MAX_INBOUND_TEXT_LEN: usize = 16_000;

/// Maximum allowed external message ID length in bytes.
pub const MAX_EXTERNAL_MESSAGE_ID_LEN: usize = 256;

/// Maximum allowed approval callback comment length in characters.
pub const MAX_CALLBACK_COMMENT_LEN: usize = 2000;

/// Standardized action kind triggered from an external IM approval card.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalActionKind {
    Approve,
    Reject,
    Comment,
}

impl ApprovalActionKind {
    /// Canonical lowercase wire representation used in HMAC signing and audit logs.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
            Self::Comment => "comment",
        }
    }

    /// Maps terminal approval actions (`Approve`/`Reject`) to kernel [`ApprovalDecision`].
    /// Returns `None` for non-terminal [`Self::Comment`].
    #[must_use]
    pub const fn to_approval_decision(self) -> Option<ApprovalDecision> {
        match self {
            Self::Approve => Some(ApprovalDecision::Approve),
            Self::Reject => Some(ApprovalDecision::Reject),
            Self::Comment => None,
        }
    }
}

impl fmt::Display for ApprovalActionKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ApprovalActionKind {
    type Err = AppError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "approve" => Ok(Self::Approve),
            "reject" => Ok(Self::Reject),
            "comment" => Ok(Self::Comment),
            other => Err(AppError::BadRequest(format!(
                "unsupported approval callback action '{other}'"
            ))),
        }
    }
}

/// Standardized inbound message normalized from any external IM or webhook adapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InboundMessage {
    pub channel_id: ChannelBindingId,
    pub external_message_id: String,
    pub external_chat_id: String,
    pub actor_external_id: String,
    pub actor_display_name: Option<String>,
    pub text: String,
    pub reply_to_external_id: Option<String>,
    pub received_at: DateTime<Utc>,
    #[serde(default)]
    pub metadata: serde_json::Value,
}

/// Standardized HITL approval action submitted by an external IM reviewer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApprovalCallbackAction {
    pub action: ApprovalActionKind,
    pub approval_id: ApprovalId,
    pub actor_external_id: String,
    pub channel_id: ChannelBindingId,
    pub callback_token: String,
    pub comment: Option<String>,
}

/// Standardized outbound approval card payload delivered to external IM plugins or webhooks.
///
/// Carries a clear human-readable approval summary, compact `<= 32B` action token, expiration
/// timestamp, and HMAC-SHA256 signature so external bridges can verify kernel authenticity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OutboundApprovalCard {
    pub card_id: ChannelCardId,
    pub channel_id: ChannelBindingId,
    pub space_id: SpaceId,
    pub approval_id: ApprovalId,
    pub provider_kind: ChannelProviderKind,
    pub external_chat_id: String,
    pub title: String,
    pub summary: String,
    pub rendered_markdown: String,
    pub action_token: String,
    pub available_actions: Vec<ApprovalActionKind>,
    pub expires_at: DateTime<Utc>,
    pub signed_timestamp: i64,
    pub callback_signature: String,
}

/// Signed request envelope for `POST /api/v1/channels/webhook/inbound`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InboundWebhookRequest {
    pub message: InboundMessage,
    pub timestamp: i64,
    pub nonce: String,
    pub signature: String,
}

/// Verified acknowledgement returned by `POST /api/v1/channels/webhook/inbound`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InboundWebhookResponse {
    pub accepted: bool,
    pub verified: bool,
    pub channel_id: ChannelBindingId,
    pub space_id: SpaceId,
    pub conversation_id: Option<ConversationId>,
    pub message: InboundMessage,
}

/// Signed request envelope for `POST /api/v1/channels/approvals/callback`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApprovalCallbackRequest {
    pub action: ApprovalCallbackAction,
    pub timestamp: i64,
    pub nonce: String,
    pub signature: String,
}

/// Service-level outcome after verifying and applying an [`ApprovalCallbackRequest`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalCallbackOutcome {
    pub card: ChannelImCardSummary,
    pub action: ApprovalCallbackAction,
    pub verified: bool,
    pub resolved_decision: Option<ApprovalDecision>,
}

/// HTTP response returned by `POST /api/v1/channels/approvals/callback`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApprovalCallbackResponse {
    pub card: ChannelImCardSummary,
    pub action: ApprovalCallbackAction,
    pub verified: bool,
    pub approval_bridged: bool,
    pub approval_status: Option<ApprovalStatus>,
    pub bridge_error: Option<String>,
}

/// Request payload for `POST /api/v1/channels/approvals/dispatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DispatchApprovalNotificationRequest {
    pub channel_id: ChannelBindingId,
    pub approval_id: ApprovalId,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub ttl_secs: Option<i64>,
}

/// Validates and normalizes an [`InboundMessage`].
pub fn validate_inbound_message(mut msg: InboundMessage) -> Result<InboundMessage, AppError> {
    let external_message_id = msg.external_message_id.trim();
    if external_message_id.is_empty() {
        return Err(AppError::BadRequest(
            "external_message_id must not be empty".into(),
        ));
    }
    if external_message_id.len() > MAX_EXTERNAL_MESSAGE_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "external_message_id exceeds {MAX_EXTERNAL_MESSAGE_ID_LEN} bytes"
        )));
    }
    msg.external_message_id = external_message_id.to_string();

    msg.external_chat_id = crate::domain::validate_external_chat_id(&msg.external_chat_id)?;
    msg.actor_external_id = crate::domain::validate_actor_external_id(&msg.actor_external_id)?;

    let text = msg.text.trim();
    if text.is_empty() {
        return Err(AppError::BadRequest(
            "inbound message text must not be empty".into(),
        ));
    }
    if text.chars().count() > MAX_INBOUND_TEXT_LEN {
        return Err(AppError::BadRequest(format!(
            "inbound message text exceeds {MAX_INBOUND_TEXT_LEN} characters"
        )));
    }
    msg.text = text.to_string();

    msg.actor_display_name = msg
        .actor_display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    msg.reply_to_external_id = msg
        .reply_to_external_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    Ok(msg)
}

/// Validates and normalizes an optional approval callback comment.
pub fn validate_callback_comment(
    action: ApprovalActionKind,
    comment: Option<&str>,
) -> Result<Option<String>, AppError> {
    let normalized = comment
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(ref text) = normalized
        && text.chars().count() > MAX_CALLBACK_COMMENT_LEN
    {
        return Err(AppError::BadRequest(format!(
            "callback comment exceeds {MAX_CALLBACK_COMMENT_LEN} characters"
        )));
    }

    if action == ApprovalActionKind::Comment && normalized.is_none() {
        return Err(AppError::BadRequest(
            "comment action requires a non-empty comment".into(),
        ));
    }

    Ok(normalized)
}

/// Renders a clean vendor-agnostic Markdown approval summary suitable for any IM bridge.
#[must_use]
pub fn render_outbound_approval_markdown(
    title: &str,
    summary: &str,
    approval_id: ApprovalId,
    expires_at: DateTime<Utc>,
) -> String {
    format!(
        "**[HITL Approval Required] {title}**\n\n\
         {summary}\n\n\
         - Approval ID: `{approval_id}`\n\
         - Expires At: `{}`\n\
         - Actions: `approve` | `reject` | `comment`",
        expires_at.to_rfc3339()
    )
}
