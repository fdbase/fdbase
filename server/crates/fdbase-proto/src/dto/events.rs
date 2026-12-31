//! Realtime server-sent system events DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::approvals::ApprovalSummary;
use super::chat::ConversationSummary;
use crate::{CollabThreadId, OrgId, SpaceId, WorkspaceNodeId};

/// Visual attention indicator attached to realtime events for notification dots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttentionDot {
    #[default]
    None,
    Unread,
    PendingApproval,
    Failed,
}

/// Realtime system event pushed over the SSE event stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SystemEvent {
    ApprovalCreated {
        approval: ApprovalSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    ApprovalDecided {
        approval: ApprovalSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    ConversationUpdated {
        conversation: ConversationSummary,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    CollabActivity {
        org_id: OrgId,
        space_id: SpaceId,
        target_uri: String,
        thread_id: CollabThreadId,
        action: String,
        actor_name: String,
        #[serde(default)]
        mentions: Vec<String>,
        #[serde(default)]
        attention_dot: AttentionDot,
    },
    WorkspaceTreeUpdated {
        org_id: OrgId,
        space_id: SpaceId,
        action: String,
        #[serde(default)]
        node_id: Option<WorkspaceNodeId>,
    },
    Removed {
        org_id: OrgId,
        space_id: Option<SpaceId>,
        resource_kind: String,
        resource_id: String,
    },
    ResyncRequired {
        requested_since: u64,
        oldest_available_rev: u64,
        current_rev: u64,
    },
    UpdateAvailable {
        version: String,
    },
    Heartbeat {
        timestamp: DateTime<Utc>,
    },
}

/// Monotonically sequenced realtime event envelope with flattened [`SystemEvent`] fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SequencedEvent {
    pub rev: u64,
    #[serde(flatten)]
    pub event: SystemEvent,
}
