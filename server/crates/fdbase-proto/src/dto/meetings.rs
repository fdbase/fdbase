//! Meeting notes, audio attachment metadata, transcript segments, minutes generation,
//! cross-space promotion, and action item DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    MeetingActionItemId, MeetingActionPriority, MeetingActionStatus, MeetingId, MeetingStatus,
    OrgId, SpaceId, UserId,
};

fn default_consent_mode() -> String {
    "explicit_banner".to_string()
}

fn default_pipeline_status() -> String {
    "idle".to_string()
}

fn default_segment_channel() -> String {
    "mixed".to_string()
}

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

/// A single structured transcript segment with millisecond timestamps, audio channel,
/// and per-meeting speaker label.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MeetingTranscriptSegment {
    pub id: Uuid,
    pub meeting_id: MeetingId,
    pub seq: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub channel: String,
    pub speaker_label: String,
    pub text: String,
    pub confidence: Option<f32>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Input item for upserting a structured transcript segment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct UpsertTranscriptSegmentItem {
    pub seq: i32,
    #[serde(default)]
    pub start_ms: i64,
    #[serde(default)]
    pub end_ms: i64,
    #[serde(default = "default_segment_channel")]
    pub channel: String,
    #[serde(default)]
    pub speaker_label: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub confidence: Option<f32>,
}

/// Request payload for `PUT /api/v1/meetings/{id}/segments`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct UpsertMeetingSegmentsRequest {
    pub segments: Vec<UpsertTranscriptSegmentItem>,
    #[serde(default)]
    pub replace: bool,
}

/// Request payload for `PATCH /api/v1/meetings/{id}/speakers` (single-meeting PIPL scope).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RenameMeetingSpeakerRequest {
    pub from_label: String,
    pub to_label: String,
}

/// Request payload for `POST /api/v1/meetings/{id}/generate-minutes`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GenerateMeetingMinutesRequest {
    /// Template key: `general` | `standup` | `review` | `interview` | `one_on_one`.
    #[serde(default)]
    pub template: Option<String>,
    /// Whether to deduplicate and create extracted action items (defaults to `true`).
    #[serde(default)]
    pub create_action_items: Option<bool>,
    /// Whether to sync extracted decisions/facts to MemoryHub (defaults to `true`).
    #[serde(default)]
    pub sync_memory: Option<bool>,
}

/// Response payload for `POST /api/v1/meetings/{id}/generate-minutes`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct GenerateMeetingMinutesResponse {
    pub detail: MeetingDetail,
    /// `"llm"` when generated via configured LLM gateway, or `"heuristic_fallback"`.
    pub generation_mode: String,
    pub decisions: Vec<String>,
    pub created_action_items: Vec<MeetingActionItemSummary>,
    pub synced_memory_count: usize,
}

/// Request payload for `POST /api/v1/meetings/{id}/extract-actions`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExtractMeetingActionsRequest {
    /// When `true`, deduplicates and persists extracted candidates as action items.
    #[serde(default)]
    pub create: Option<bool>,
}

/// Response payload for `POST /api/v1/meetings/{id}/extract-actions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExtractMeetingActionsResponse {
    pub candidates: Vec<String>,
    pub created: Vec<MeetingActionItemSummary>,
}

/// Request payload for `POST /api/v1/meetings/{id}/promote`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PromoteMeetingRequest {
    pub target_space_id: SpaceId,
    /// Strip raw audio blob during promotion (defaults to `true`; set `false` to copy blob).
    #[serde(default)]
    pub strip_raw_audio: Option<bool>,
    /// Anonymize speaker labels to `参会人 A/B/...` in the promoted copy (defaults to `false`).
    #[serde(default)]
    pub redact_speakers: Option<bool>,
    /// Optional provenance note prepended to promoted notes.
    #[serde(default)]
    pub note: Option<String>,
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
    #[serde(default)]
    pub audio_duration_ms: i64,
    #[serde(default = "default_consent_mode")]
    pub consent_mode: String,
    #[serde(default = "default_pipeline_status")]
    pub transcription_status: String,
    #[serde(default = "default_pipeline_status")]
    pub summary_status: String,
    #[serde(default)]
    pub calendar_event_id: Option<Uuid>,
    pub linked_uris: Vec<String>,
    pub action_item_count: i64,
    pub open_action_count: i64,
    #[serde(default)]
    pub segment_count: i64,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Full meeting payload including transcript, notes, structured segments, and action items.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MeetingDetail {
    pub meeting: MeetingSummary,
    pub transcript_md: String,
    pub notes_md: String,
    pub action_items: Vec<MeetingActionItemSummary>,
    #[serde(default)]
    pub segments: Vec<MeetingTranscriptSegment>,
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
    #[serde(default)]
    pub audio_duration_ms: Option<i64>,
    #[serde(default)]
    pub consent_mode: Option<String>,
    #[serde(default)]
    pub transcription_status: Option<String>,
    #[serde(default)]
    pub summary_status: Option<String>,
    #[serde(default)]
    pub calendar_event_id: Option<Uuid>,
}

/// Request payload to partially update a meeting record.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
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
    #[serde(default)]
    pub audio_duration_ms: Option<i64>,
    #[serde(default)]
    pub consent_mode: Option<String>,
    #[serde(default)]
    pub transcription_status: Option<String>,
    #[serde(default)]
    pub summary_status: Option<String>,
    #[serde(default)]
    pub calendar_event_id: Option<Uuid>,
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
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMeetingActionItemRequest {
    pub title: Option<String>,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub priority: Option<MeetingActionPriority>,
    pub status: Option<MeetingActionStatus>,
    pub linked_uri: Option<String>,
}
