//! Meeting notes, audio attachment metadata, and action item DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    MeetingActionItemId, MeetingActionPriority, MeetingActionStatus, MeetingId, MeetingStatus,
    OrgId, SpaceId, UserId,
};

/// Summary view of an action item extracted from or attached to a meeting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeetingActionItemSummary {
    pub id: MeetingActionItemId,
    pub meeting_id: MeetingId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub priority: MeetingActionPriority,
    pub status: MeetingActionStatus,
    pub linked_uri: Option<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Summary view of a meeting record for list and timeline views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeetingSummary {
    pub id: MeetingId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub status: MeetingStatus,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    pub location: String,
    pub participants: Vec<String>,
    pub summary_md: String,
    pub has_audio_blob: bool,
    pub audio_filename: Option<String>,
    pub audio_mime_type: Option<String>,
    pub audio_size_bytes: i64,
    pub linked_uris: Vec<String>,
    pub action_item_count: i64,
    pub open_action_count: i64,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Full meeting payload including transcript, notes, and action items.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeetingDetail {
    pub meeting: MeetingSummary,
    pub transcript_md: String,
    pub notes_md: String,
    pub action_items: Vec<MeetingActionItemSummary>,
}

/// Request payload to create a meeting record in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateMeetingRequest {
    pub space_id: SpaceId,
    pub title: String,
    pub status: Option<MeetingStatus>,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    pub location: Option<String>,
    pub participants: Option<Vec<String>>,
    pub summary_md: Option<String>,
    pub transcript_md: Option<String>,
    pub notes_md: Option<String>,
    pub linked_uris: Option<Vec<String>>,
}

/// Request payload to partially update a meeting record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMeetingRequest {
    pub title: Option<String>,
    pub status: Option<MeetingStatus>,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    pub location: Option<String>,
    pub participants: Option<Vec<String>>,
    pub summary_md: Option<String>,
    pub transcript_md: Option<String>,
    pub notes_md: Option<String>,
    pub linked_uris: Option<Vec<String>>,
}

/// Request payload to create an action item for a meeting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateMeetingActionItemRequest {
    pub title: String,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub priority: Option<MeetingActionPriority>,
    pub linked_uri: Option<String>,
}

/// Request payload to partially update a meeting action item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMeetingActionItemRequest {
    pub title: Option<String>,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub priority: Option<MeetingActionPriority>,
    pub status: Option<MeetingActionStatus>,
    pub linked_uri: Option<String>,
}
