//! Multi-space chat, messaging, and SSE stream DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::approvals::ApprovalSummary;
use super::comm::{CommProtocol, CommSpaceKind, MessageVisibility};
use super::ext::ToolExecutionOutput;
use crate::{
    ApprovalId, ConversationId, DocumentId, MessageId, MessageRole, MessageStatus, OrgId,
    ProviderId, SpaceId, UserId,
};

fn default_native_adapter_id() -> String {
    "native".to_string()
}

/// Structural role of a conversation inside the unified `core.agent` hub (ADR-0008).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    /// Regular user-initiated chat conversation.
    #[default]
    Standard,
    /// Single pinned Super Agent conversation per Space (`★ 总管`).
    Supervisor,
    /// Isomorphic background worker sub-conversation spawned by the Space supervisor.
    Worker,
    /// Background automation / workflow-triggered conversation.
    Automation,
}

impl ConversationKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Supervisor => "supervisor",
            Self::Worker => "worker",
            Self::Automation => "automation",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, crate::AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "standard" | "" => Ok(Self::Standard),
            "supervisor" => Ok(Self::Supervisor),
            "worker" => Ok(Self::Worker),
            "automation" => Ok(Self::Automation),
            other => Err(crate::AppError::BadRequest(format!(
                "invalid conversation_kind '{other}'"
            ))),
        }
    }

    /// Returns whether users may directly rewind this conversation.
    #[must_use]
    pub const fn is_user_writable(self) -> bool {
        matches!(self, Self::Standard | Self::Supervisor | Self::Worker)
    }
}

/// Lifecycle state of an isomorphic worker conversation (ADR-0008 §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkerConversationStatus {
    Running,
    Completed,
    Blocked,
}

impl WorkerConversationStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Blocked => "blocked",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "running" => Some(Self::Running),
            "completed" => Some(Self::Completed),
            "blocked" => Some(Self::Blocked),
            _ => None,
        }
    }

    /// Returns `true` once the worker has settled into `completed` or `blocked`.
    #[must_use]
    pub const fn is_settled(self) -> bool {
        matches!(self, Self::Completed | Self::Blocked)
    }
}

/// Canonical single-dot priority order (`needs_you` > `failed` > `unread`, ADR-0008 §5.2).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum AgentDotPriority {
    Unread,
    Failed,
    NeedsYou,
}

impl AgentDotPriority {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unread => "unread",
            Self::Failed => "failed",
            Self::NeedsYou => "needs_you",
        }
    }

    /// Picks the highest-priority dot from an iterator (`NeedsYou > Failed > Unread > None`).
    #[must_use]
    pub fn highest<I>(dots: I) -> Option<Self>
    where
        I: IntoIterator<Item = Option<Self>>,
    {
        dots.into_iter().flatten().max()
    }
}

/// Hot-swappable execution target for a conversation (cloud ZeroClaw/ReAct or local compute node).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExecutorTargetDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<String>,
}

/// Conversation summary displayed in the unified Agent Hub sidebar, including live approval
/// indicators, supervisor/worker hierarchy, active executor, and single-dot attention priority.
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
    #[serde(default)]
    pub conversation_kind: ConversationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_conversation_id: Option<ConversationId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_status: Option<WorkerConversationStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_executor: Option<Box<ExecutorTargetDto>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_dot: Option<AgentDotPriority>,
    #[serde(default)]
    pub space_kind: CommSpaceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_slug: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub muted_folded: bool,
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

/// Request payload to update conversation metadata, pinning/folding, topic slug, or model overrides.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateConversationRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub provider_id: Option<ProviderId>,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub space_kind: Option<CommSpaceKind>,
    #[serde(default)]
    pub topic_slug: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub muted_folded: Option<bool>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_identity_id: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_root_id: Option<MessageId>,
    #[serde(default)]
    pub protocol: CommProtocol,
    #[serde(default = "default_native_adapter_id")]
    pub adapter_id: String,
    #[serde(default)]
    pub visibility: MessageVisibility,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_message_id: Option<String>,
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
