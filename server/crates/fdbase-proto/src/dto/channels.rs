//! Channels (`core.channels`) DTOs: IM/webhook channel bindings, interactive approval cards
//! (`imcard`), and signed callback payloads.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalDecision, ApprovalId, ChannelBindingId, ChannelCardId, ChannelCardStatus,
    ChannelProviderKind, ConversationId, OrgId, SpaceId,
};

/// Public summary of a space-scoped external channel binding.
///
/// Plaintext signing secrets are never serialized into this DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChannelBindingSummary {
    pub id: ChannelBindingId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub provider_kind: ChannelProviderKind,
    pub display_name: String,
    pub external_chat_id: String,
    pub conversation_id: Option<ConversationId>,
    pub enabled: bool,
    pub has_signing_secret: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to bind an external IM/webhook channel to a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateChannelBindingRequest {
    pub space_id: SpaceId,
    pub provider_kind: ChannelProviderKind,
    pub display_name: String,
    pub external_chat_id: String,
    pub conversation_id: Option<ConversationId>,
    pub signing_secret: Option<String>,
}

/// Public summary of an interactive IM approval card (`imcard`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChannelImCardSummary {
    pub id: ChannelCardId,
    pub binding_id: ChannelBindingId,
    pub space_id: SpaceId,
    pub approval_id: ApprovalId,
    pub callback_token: String,
    pub title: String,
    pub summary: String,
    pub status: ChannelCardStatus,
    pub expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub resolved_at: Option<DateTime<Utc>>,
}

/// Request payload to dispatch an interactive IM approval card (`imcard`) over a channel binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SendChannelImCardRequest {
    pub binding_id: ChannelBindingId,
    pub approval_id: ApprovalId,
    pub title: String,
    pub summary: String,
    pub ttl_secs: Option<i64>,
}

/// Signed callback payload submitted when a reviewer acts on an interactive IM approval card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChannelImCardCallbackRequest {
    pub callback_token: String,
    pub decision: ApprovalDecision,
    pub timestamp: i64,
    pub nonce: String,
    pub signature: String,
    pub actor_external_id: String,
    pub note: Option<String>,
}

/// Verified outcome returned after processing an interactive IM card callback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChannelImCardCallbackResponse {
    pub card: ChannelImCardSummary,
    pub approval_id: ApprovalId,
    pub decision: ApprovalDecision,
    pub verified: bool,
}
