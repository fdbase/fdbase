//! Unified Communication Hub DTOs (ADR-0012).

use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use super::approvals::TrustCeiling;
use super::chat::{ConversationSummary, MessageView};
use crate::{AppError, ConversationId, DocumentId, MessageId, OrgId, ProviderId, SpaceId, UserId};

macro_rules! comm_str_enum {
    ($name:ident, $label:literal, default => $def:ident, $( $variant:ident => $str:literal ),+ ; empty => $empty_arm:expr) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
        #[serde(rename_all = "snake_case")]
        pub enum $name { $( $variant, )+ }
        impl Default for $name { fn default() -> Self { Self::$def } }
        impl $name {
            #[must_use]
            pub const fn as_str(self) -> &'static str { match self { $( Self::$variant => $str, )+ } }
        }
        impl FromStr for $name {
            type Err = AppError;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s.trim().to_ascii_lowercase().as_str() {
                    "" => $empty_arm,
                    $( $str => Ok(Self::$variant), )+
                    other => Err(AppError::BadRequest(format!("invalid {} '{other}'", $label))),
                }
            }
        }
    };
}

comm_str_enum!(CommIdentityKind, "comm identity kind", default => External, Internal => "internal", External => "external", Agent => "agent"; empty => Err(AppError::BadRequest("invalid comm identity kind ''".into())));
comm_str_enum!(CommProtocol, "comm protocol", default => Native, Native => "native", Email => "email", PluginChannel => "plugin_channel"; empty => Ok(Self::Native));
comm_str_enum!(CommSpaceKind, "space_kind", default => Direct, Direct => "direct", Group => "group", Topic => "topic"; empty => Ok(Self::Direct));
comm_str_enum!(ParticipantRole, "member_role", default => Member, Owner => "owner", Admin => "admin", Member => "member", Agent => "agent"; empty => Ok(Self::Member));
comm_str_enum!(MessageVisibility, "visibility", default => Public, Public => "public", InternalOnly => "internal_only"; empty => Ok(Self::Public));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CommChannelBindingView {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub identity_id: Uuid,
    pub protocol: CommProtocol,
    pub adapter_id: String,
    pub external_handle: String,
    pub display_label: String,
    pub is_primary: bool,
    pub metadata_json: Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CommIdentityView {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub kind: CommIdentityKind,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub bio: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<UserId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    pub ai_profile_json: Value,
    #[serde(default)]
    pub channel_bindings: Vec<CommChannelBindingView>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct UpsertChannelBindingRequest {
    pub protocol: CommProtocol,
    pub adapter_id: Option<String>,
    pub external_handle: String,
    pub display_label: Option<String>,
    pub is_primary: Option<bool>,
    pub metadata_json: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct CreateCommIdentityRequest {
    pub kind: CommIdentityKind,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub bio: Option<String>,
    pub user_id: Option<UserId>,
    pub bot_id: Option<Uuid>,
    pub plugin_id: Option<String>,
    pub ai_profile_json: Option<Value>,
    pub channel_bindings: Vec<UpsertChannelBindingRequest>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct UpdateCommIdentityRequest {
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub bio: Option<String>,
    pub bot_id: Option<Uuid>,
    pub plugin_id: Option<String>,
    pub ai_profile_json: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MergeCommIdentitiesRequest {
    pub source_identity_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConversationParticipantView {
    pub conversation_id: ConversationId,
    pub identity_id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub member_role: ParticipantRole,
    pub joined_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_read_at: Option<DateTime<Utc>>,
    pub display_name: String,
    pub identity_kind: CommIdentityKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<UserId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AddParticipantRequest {
    pub identity_id: Uuid,
    #[serde(default)]
    pub member_role: Option<ParticipantRole>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct MarkConversationReadRequest {
    pub identity_id: Option<Uuid>,
    pub read_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct PostCommMessageRequest {
    pub content: String,
    pub sender_identity_id: Option<Uuid>,
    pub reply_to_id: Option<MessageId>,
    pub protocol: Option<CommProtocol>,
    pub adapter_id: Option<String>,
    pub visibility: Option<MessageVisibility>,
    pub external_message_id: Option<String>,
    pub metadata_json: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ThreadViewResponse {
    pub conversation_id: ConversationId,
    pub root_message: MessageView,
    pub replies: Vec<MessageView>,
    pub reply_count: usize,
    pub effective_ceiling: TrustCeiling,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CommMessageResponse {
    pub message: MessageView,
    pub effective_ceiling: TrustCeiling,
    pub allow_always_stripped: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct IngestEmailRequest {
    pub raw_email: String,
    pub adapter_id: Option<String>,
    pub conversation_id: Option<ConversationId>,
    pub source_ceiling: Option<TrustCeiling>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct InboundParticipantDto {
    pub handle: String,
    pub display_name: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct InboundAttachmentDto {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub content_id: Option<String>,
    pub is_inline: bool,
    pub sha256: Option<String>,
    pub external_ref: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct IngestChannelMessageRequest {
    pub adapter_id: String,
    pub protocol: Option<CommProtocol>,
    pub external_message_id: String,
    pub conversation_key: String,
    pub thread_root_external_id: Option<String>,
    pub space_kind: Option<CommSpaceKind>,
    pub sender: InboundParticipantDto,
    pub participants: Vec<InboundParticipantDto>,
    pub subject: Option<String>,
    pub text_body: String,
    pub html_summary: Option<String>,
    pub is_folded_bulk: bool,
    pub attachments: Vec<InboundAttachmentDto>,
    pub sent_at: Option<DateTime<Utc>>,
    pub source_ceiling: Option<TrustCeiling>,
    pub metadata_json: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CommIngestResponse {
    pub conversation: ConversationSummary,
    pub message: MessageView,
    pub sender_identity: CommIdentityView,
    pub participant_identities: Vec<CommIdentityView>,
    pub deduplicated: bool,
    pub effective_ceiling: TrustCeiling,
    pub allow_always_stripped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SyncAgentIdentitiesResponse {
    pub identities: Vec<CommIdentityView>,
    pub created_count: usize,
    pub updated_count: usize,
    pub deactivated_count: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct ForwardMessageRequest {
    pub target_conversation_id: Option<ConversationId>,
    pub target_identity_id: Option<Uuid>,
    pub comment: Option<String>,
    pub visibility: Option<MessageVisibility>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ForwardMessageResponse {
    pub target_conversation: ConversationSummary,
    pub forwarded_message: MessageView,
    pub source_conversation_id: ConversationId,
    pub source_message_id: MessageId,
    pub effective_ceiling: TrustCeiling,
    pub allow_always_stripped: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct DraftThreadReplyRequest {
    pub instruction: String,
    pub agent_identity_id: Option<Uuid>,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    pub referenced_doc_ids: Vec<DocumentId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DraftThreadReplyResponse {
    pub message: MessageView,
    pub effective_ceiling: TrustCeiling,
    pub allow_always_stripped: bool,
    pub generation_mode: String,
}
