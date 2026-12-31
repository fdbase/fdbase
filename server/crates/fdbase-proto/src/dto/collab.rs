//! Collaboration annotation threads, comments, mentions, and space presence DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{CollabCommentId, CollabThreadId, CollabThreadStatus, OrgId, SpaceId, UserId};

/// Anchored position within a target `fdb://` resource (quote, section, page, offsets, or bbox).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CollabAnchor {
    pub quote: Option<String>,
    pub section_path: Option<String>,
    pub page_no: Option<i32>,
    pub start_offset: Option<i32>,
    pub end_offset: Option<i32>,
    pub bbox_json: Option<serde_json::Value>,
}

/// A single comment inside a collaboration annotation thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CollabCommentView {
    pub id: CollabCommentId,
    pub thread_id: CollabThreadId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub author_user_id: UserId,
    pub author_name: String,
    pub body: String,
    pub mentions: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Summary view of an anchored collaboration thread including its comments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CollabThreadSummary {
    pub id: CollabThreadId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub target_uri: String,
    pub status: CollabThreadStatus,
    pub anchor: CollabAnchor,
    pub created_by: UserId,
    pub created_by_name: String,
    pub resolved_by: Option<UserId>,
    pub resolved_at: Option<DateTime<Utc>>,
    pub comment_count: i64,
    pub comments: Vec<CollabCommentView>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new anchored collaboration thread with its opening comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateCollabThreadRequest {
    pub space_id: SpaceId,
    pub target_uri: String,
    pub anchor: Option<CollabAnchor>,
    pub body: String,
}

/// Request payload to append a reply comment to an existing collaboration thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateCollabCommentRequest {
    pub body: String,
}

/// Request payload to resolve or reopen a collaboration thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCollabThreadStatusRequest {
    pub status: CollabThreadStatus,
}

/// Request payload for space-scoped presence heartbeat on a target resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CollabPresenceHeartbeatRequest {
    pub space_id: SpaceId,
    pub target_uri: String,
    pub cursor_label: Option<String>,
}

/// Active participant presence record for a target resource within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CollabPresenceMember {
    pub user_id: UserId,
    pub display_name: String,
    pub target_uri: String,
    pub cursor_label: Option<String>,
    pub last_seen_at: DateTime<Utc>,
}
