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

/// Request payload to regenerate an assistant turn or edit-and-resend a user prompt.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RegenerateMessageRequest {
    #[serde(default)]
    pub message_id: Option<MessageId>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub provider_id: Option<ProviderId>,
    #[serde(default)]
    pub model_override: Option<String>,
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

/// Server-sent event frames emitted during a chat streaming response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatStreamEvent {
    MessageStarted {
        message_id: MessageId,
        conversation_id: ConversationId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_message_id: Option<MessageId>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_started_user_message_id_serializes_and_remains_backward_compatible()
    -> Result<(), serde_json::Error> {
        let msg_id = MessageId::new();
        let conv_id = ConversationId::new();
        let user_msg_id = MessageId::new();

        let with_user = ChatStreamEvent::MessageStarted {
            message_id: msg_id,
            conversation_id: conv_id,
            user_message_id: Some(user_msg_id),
        };
        let encoded = serde_json::to_value(&with_user)?;
        assert_eq!(encoded["type"], "message_started");
        assert_eq!(encoded["user_message_id"], user_msg_id.to_string());
        let decoded: ChatStreamEvent = serde_json::from_value(encoded)?;
        assert_eq!(decoded, with_user);

        let without_user = ChatStreamEvent::MessageStarted {
            message_id: msg_id,
            conversation_id: conv_id,
            user_message_id: None,
        };
        let encoded_none = serde_json::to_value(&without_user)?;
        assert!(encoded_none.get("user_message_id").is_none());

        let legacy_json = serde_json::json!({
            "type": "message_started",
            "message_id": msg_id,
            "conversation_id": conv_id,
        });
        let legacy_decoded: ChatStreamEvent = serde_json::from_value(legacy_json)?;
        assert_eq!(legacy_decoded, without_user);
        Ok(())
    }
}
