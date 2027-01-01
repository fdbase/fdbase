//! Multi-space chat, messaging, and SSE stream DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::approvals::ApprovalSummary;
use super::ext::ToolExecutionOutput;
use crate::{
    ApprovalId, ConversationId, DocumentId, MessageId, MessageRole, MessageStatus, OrgId,
    ProviderId, SpaceId, UserId,
};

/// Conversation summary displayed in the Codync-style Roster, including live approval indicators.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConversationSummary {
    pub id: ConversationId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub agent_name: String,
    pub agent_color: String,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    pub last_message_preview: String,
    pub last_message_at: Option<DateTime<Utc>>,
    pub pending_approval_count: i64,
    pub pending_approval_title: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new conversation in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateConversationRequest {
    pub space_id: SpaceId,
    pub title: Option<String>,
    pub agent_name: Option<String>,
    pub agent_color: Option<String>,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
}

/// Request payload to update conversation metadata or model overrides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateConversationRequest {
    pub title: Option<String>,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
}

/// Persisted chat message view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MessageView {
    pub id: MessageId,
    pub conversation_id: ConversationId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub role: MessageRole,
    pub author_user_id: Option<UserId>,
    pub author_name: String,
    pub content: String,
    pub reply_to_id: Option<MessageId>,
    pub approval_id: Option<ApprovalId>,
    pub status: MessageStatus,
    pub metadata_json: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

/// Request payload to send a user message and stream the assistant response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SendMessageRequest {
    pub content: String,
    pub reply_to_id: Option<MessageId>,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    #[serde(default)]
    pub referenced_doc_ids: Vec<DocumentId>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Token consumption metrics for a completed generation turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TokenUsage {
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub total_tokens: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

/// Request payload to truncate conversation history at or after a specific message
/// (used for edit-and-resend workflows).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TruncateMessagesRequest {
    /// When `true`, also deletes the target message itself (e.g., before re-sending an edited turn).
    /// Defaults to `false` (keeps the target message and deletes strictly subsequent messages).
    #[serde(default)]
    pub include_target: bool,
}

/// Response returned after truncating conversation history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TruncateMessagesResponse {
    pub conversation_id: ConversationId,
    pub target_message_id: MessageId,
    pub include_target: bool,
    pub deleted_count: u64,
    pub remaining_last_message_id: Option<MessageId>,
}

/// Request payload to edit a user message, truncate subsequent history, and re-stream the reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EditMessageStreamRequest {
    pub content: String,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    #[serde(default)]
    pub referenced_doc_ids: Vec<DocumentId>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Request payload to regenerate the last assistant response in a conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RegenerateMessageRequest {
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    #[serde(default)]
    pub referenced_doc_ids: Vec<DocumentId>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Server-sent event frames emitted during a chat streaming response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatStreamEvent {
    MessageStarted {
        message_id: MessageId,
        conversation_id: ConversationId,
    },
    ThinkingDelta {
        delta: String,
        elapsed_ms: u64,
    },
    Delta {
        text: String,
    },
    ToolStarted {
        tool_name: String,
        arguments: serde_json::Value,
    },
    ToolCompleted {
        output: ToolExecutionOutput,
    },
    ApprovalRequired {
        approval: ApprovalSummary,
    },
    Completed {
        message: MessageView,
        usage: Option<TokenUsage>,
    },
    Cancelled,
    Error {
        code: String,
        message: String,
    },
}
