//! Vendor-neutral [`ChannelAdapter`] narrow-waist contract and trust-ceiling guardrails.

use std::fmt;
use std::future::Future;
use std::ops::{BitAnd, BitOr, BitOrAssign};
use std::pin::Pin;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use fdbase_proto::dto::approvals::TrustCeiling;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub const MAX_INBOUND_BODY_BYTES: usize = 512 * 1024;
pub const MAX_MESSAGE_PARTICIPANTS: usize = 256;
pub const MAX_MESSAGE_ATTACHMENTS: usize = 64;
pub type ChannelFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelProtocol {
    #[default]
    Native,
    Email,
    PluginChannel,
}

impl ChannelProtocol {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Email => "email",
            Self::PluginChannel => "plugin_channel",
        }
    }
}

impl FromStr for ChannelProtocol {
    type Err = ChannelError;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "native" => Ok(Self::Native),
            "email" => Ok(Self::Email),
            "plugin_channel" => Ok(Self::PluginChannel),
            other => Err(ChannelError::InvalidInput(format!(
                "unsupported protocol '{other}'"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageVisibility {
    #[default]
    Public,
    InternalOnly,
}

impl MessageVisibility {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::InternalOnly => "internal_only",
        }
    }
}

impl fmt::Display for ChannelProtocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}
impl fmt::Display for MessageVisibility {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Mandatory low-trust ceiling attached to every external [`InboundMessage`] (`<= TrustCeiling::Ask`).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum SourceCeiling {
    Deny,
    ReadOnly,
    #[default]
    AskHitl,
}

impl SourceCeiling {
    #[must_use]
    pub const fn clamp(ceiling: TrustCeiling) -> Self {
        match ceiling {
            TrustCeiling::Deny => Self::Deny,
            TrustCeiling::Read => Self::ReadOnly,
            TrustCeiling::Ask | TrustCeiling::Auto | TrustCeiling::Allow => Self::AskHitl,
        }
    }
    #[must_use]
    pub const fn as_trust_ceiling(self) -> TrustCeiling {
        match self {
            Self::Deny => TrustCeiling::Deny,
            Self::ReadOnly => TrustCeiling::Read,
            Self::AskHitl => TrustCeiling::Ask,
        }
    }
    #[must_use]
    pub fn effective_with(self, downstream: TrustCeiling) -> TrustCeiling {
        self.as_trust_ceiling().min_ceiling(downstream)
    }
    #[must_use]
    pub const fn strips_allow_always(self) -> bool {
        self.as_trust_ceiling().strips_allow_always()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AdapterCaps(u32);

impl AdapterCaps {
    pub const NONE: Self = Self(0);
    pub const PULL_DELTA: Self = Self(1 << 0);
    pub const PUSH_WEBHOOK: Self = Self(1 << 1);
    pub const SEND_OUTBOUND: Self = Self(1 << 2);
    pub const ATTACHMENTS: Self = Self(1 << 3);
    pub const THREADS: Self = Self(1 << 4);
    pub const GROUP_CONVERSATIONS: Self = Self(1 << 5);
    pub const HTML_RICH_BODY: Self = Self(1 << 6);
    pub const READ_RECEIPTS: Self = Self(1 << 7);
    #[must_use]
    pub const fn from_bits_truncate(bits: u32) -> Self {
        Self(bits & 0xFF)
    }
    #[must_use]
    pub const fn bits(self) -> u32 {
        self.0
    }
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }
    #[must_use]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }
}

impl BitOr for AdapterCaps {
    type Output = Self;
    fn bitor(self, rhs: Self) -> Self {
        Self(self.0 | rhs.0)
    }
}
impl BitOrAssign for AdapterCaps {
    fn bitor_assign(&mut self, rhs: Self) {
        self.0 |= rhs.0;
    }
}
impl BitAnd for AdapterCaps {
    type Output = Self;
    fn bitand(self, rhs: Self) -> Self {
        Self(self.0 & rhs.0)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParticipantRole {
    Sender,
    #[default]
    To,
    Cc,
    Member,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(default)]
pub struct ParticipantRef {
    pub handle: String,
    pub display_name: Option<String>,
    pub role: ParticipantRole,
}

impl ParticipantRef {
    #[must_use]
    pub fn new(handle: impl Into<String>, name: Option<String>, role: ParticipantRole) -> Self {
        Self {
            handle: handle.into().trim().to_string(),
            display_name: name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
            role,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct InboundAttachment {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub content_id: Option<String>,
    pub is_inline: bool,
    pub sha256: Option<String>,
    pub external_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SyncCursor {
    ImapUidValidity {
        uid_validity: u32,
        last_uid: u32,
        modseq: Option<u64>,
    },
    HttpConditional {
        etag: Option<String>,
        last_modified: Option<String>,
    },
    TimestampWatermark {
        since: DateTime<Utc>,
        tie_breaker: Option<String>,
    },
    OpaqueToken {
        token: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct InboundMessage {
    pub adapter_id: String,
    pub protocol: ChannelProtocol,
    pub external_message_id: String,
    pub conversation_key: String,
    pub thread_root_external_id: Option<String>,
    pub sender: ParticipantRef,
    pub participants: Vec<ParticipantRef>,
    pub subject: Option<String>,
    pub text_body: String,
    pub html_summary: Option<String>,
    pub is_folded_bulk: bool,
    pub attachments: Vec<InboundAttachment>,
    pub sent_at: DateTime<Utc>,
    pub visibility: MessageVisibility,
    pub source_ceiling: SourceCeiling,
    pub metadata: Value,
}

impl InboundMessage {
    pub fn validate(&self) -> Result<(), ChannelError> {
        validate_ids(&[
            ("adapter_id", &self.adapter_id, 128),
            ("external_message_id", &self.external_message_id, 512),
            ("conversation_key", &self.conversation_key, 256),
            ("sender.handle", &self.sender.handle, 320),
        ])?;
        validate_body_len(&self.text_body)?;
        if self.participants.len() > MAX_MESSAGE_PARTICIPANTS
            || self.attachments.len() > MAX_MESSAGE_ATTACHMENTS
        {
            return Err(ChannelError::InvalidInput("list limit exceeded".into()));
        }
        if self.source_ceiling.as_trust_ceiling() > TrustCeiling::Ask {
            return Err(ChannelError::TrustCeilingViolation(
                "ceiling exceeds Ask".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct InboundBatch {
    pub messages: Vec<InboundMessage>,
    pub next_cursor: Option<SyncCursor>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OutboundDispatch {
    pub adapter_id: String,
    pub protocol: ChannelProtocol,
    pub idempotency_key: String,
    pub conversation_key: String,
    pub reply_to_external_id: Option<String>,
    pub recipients: Vec<ParticipantRef>,
    pub subject: Option<String>,
    pub text_body: String,
    pub visibility: MessageVisibility,
    pub attachments: Vec<InboundAttachment>,
    #[serde(default = "default_true")]
    pub require_human_approval: bool,
    pub metadata: Value,
}

const fn default_true() -> bool {
    true
}

impl OutboundDispatch {
    pub fn validate_for_external_egress(&self) -> Result<(), ChannelError> {
        if self.visibility == MessageVisibility::InternalOnly {
            return Err(ChannelError::InternalVisibilityBlocked);
        }
        validate_ids(&[
            ("adapter_id", &self.adapter_id, 128),
            ("idempotency_key", &self.idempotency_key, 256),
            ("conversation_key", &self.conversation_key, 256),
        ])?;
        validate_body_len(&self.text_body)?;
        if self.recipients.is_empty()
            || (self.text_body.trim().is_empty() && self.attachments.is_empty())
        {
            return Err(ChannelError::InvalidInput(
                "missing recipients or body".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundReceipt {
    pub external_message_id: String,
    pub accepted_at: DateTime<Utc>,
    #[serde(default)]
    pub remote_cursor: Option<SyncCursor>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AdapterContext {
    pub space_id: String,
    pub adapter_id: String,
    pub vault_secret_ref: Option<String>,
    pub allowed_egress_domains: Vec<String>,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u32,
}

const fn default_timeout_secs() -> u32 {
    20
}

/// Domain error returned by [`ChannelAdapter`] implementations and protocol parsers.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ChannelError {
    #[error("unsupported capability '{0}'")]
    UnsupportedCapability(&'static str),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("payload too large: {actual} > {limit} bytes")]
    PayloadTooLarge { actual: usize, limit: usize },
    #[error("internal_only message cannot be dispatched externally")]
    InternalVisibilityBlocked,
    #[error("trust ceiling violation: {0}")]
    TrustCeilingViolation(String),
    #[error("authentication required: {0}")]
    AuthRequired(String),
    #[error("rate limited: {message}")]
    RateLimited {
        retry_after_secs: Option<u64>,
        message: String,
    },
    #[error("sync cursor expired: {0}")]
    CursorExpired(String),
    #[error("egress blocked: {0}")]
    EgressBlocked(String),
    #[error("malformed message: {0}")]
    MalformedMessage(String),
    #[error("transport error: {0}")]
    Transport(String),
}

impl From<ChannelError> for AppError {
    fn from(err: ChannelError) -> Self {
        use ChannelError as E;
        let msg = err.to_string();
        match err {
            E::UnsupportedCapability(_)
            | E::InvalidInput(_)
            | E::PayloadTooLarge { .. }
            | E::MalformedMessage(_) => Self::BadRequest(msg),
            E::InternalVisibilityBlocked | E::TrustCeilingViolation(_) | E::EgressBlocked(_) => {
                Self::Forbidden(msg)
            }
            E::AuthRequired(_) => Self::Unauthorized(msg),
            E::RateLimited { .. } => Self::RateLimited(msg),
            E::CursorExpired(_) => Self::Conflict(msg),
            E::Transport(_) => Self::ServiceUnavailable(msg),
        }
    }
}

/// Vendor-neutral narrow-waist trait implemented by open-standard and pluggable channel adapters.
pub trait ChannelAdapter: Send + Sync {
    fn adapter_id(&self) -> &str;
    fn protocol(&self) -> ChannelProtocol;
    fn capabilities(&self) -> AdapterCaps;

    fn pull_inbound<'a>(
        &'a self,
        _ctx: &'a AdapterContext,
        _cursor: Option<&'a SyncCursor>,
    ) -> ChannelFuture<'a, Result<InboundBatch, ChannelError>> {
        Box::pin(async { Err(ChannelError::UnsupportedCapability("pull_inbound")) })
    }

    fn parse_webhook(
        &self,
        _ctx: &AdapterContext,
        _headers: &[(String, String)],
        _body: &[u8],
    ) -> Result<InboundBatch, ChannelError> {
        Err(ChannelError::UnsupportedCapability("parse_webhook"))
    }

    fn send_outbound<'a>(
        &'a self,
        _ctx: &'a AdapterContext,
        _dispatch: OutboundDispatch,
    ) -> ChannelFuture<'a, Result<OutboundReceipt, ChannelError>> {
        Box::pin(async { Err(ChannelError::UnsupportedCapability("send_outbound")) })
    }
}

/// Validates capability flags and visibility guardrails before invoking [`ChannelAdapter::send_outbound`].
pub async fn dispatch_outbound_guarded(
    adapter: &dyn ChannelAdapter,
    ctx: &AdapterContext,
    dispatch: OutboundDispatch,
) -> Result<OutboundReceipt, ChannelError> {
    if !adapter.capabilities().contains(AdapterCaps::SEND_OUTBOUND) {
        return Err(ChannelError::UnsupportedCapability("send_outbound"));
    }
    dispatch.validate_for_external_egress()?;
    adapter.send_outbound(ctx, dispatch).await
}

fn validate_body_len(body: &str) -> Result<(), ChannelError> {
    if body.len() > MAX_INBOUND_BODY_BYTES {
        return Err(ChannelError::PayloadTooLarge {
            actual: body.len(),
            limit: MAX_INBOUND_BODY_BYTES,
        });
    }
    Ok(())
}

fn validate_ids(items: &[(&str, &str, usize)]) -> Result<(), ChannelError> {
    for &(field, value, max_bytes) in items {
        let t = value.trim();
        if t.is_empty() || t.len() > max_bytes || t.bytes().any(|b| matches!(b, 0 | b'\r' | b'\n'))
        {
            return Err(ChannelError::InvalidInput(format!("invalid {field}")));
        }
    }
    Ok(())
}
