//! DTOs for controlled batch push of locally bridged external calendars
//! (`POST /api/v1/calendar/external/push`).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::dto::calendar::{CalendarEventTransparency, CalendarSourceKind, CalendarSummary};
use crate::{CalendarEventStatus, SpaceId};

const fn default_eventkit_source_kind() -> CalendarSourceKind {
    CalendarSourceKind::EventkitLocal
}

/// Single event occurrence pushed from a local external calendar bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExternalCalendarPushEvent {
    pub external_uid: String,
    #[serde(default)]
    pub recurrence_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub location: Option<String>,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    #[serde(default)]
    pub all_day: bool,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub rrule: Option<String>,
    #[serde(default)]
    pub status: Option<CalendarEventStatus>,
    #[serde(default)]
    pub transparency: Option<CalendarEventTransparency>,
    #[serde(default)]
    pub attendees: Vec<String>,
    #[serde(default)]
    pub linked_uris: Vec<String>,
    #[serde(default)]
    pub remote_etag: Option<String>,
    #[serde(default)]
    pub sync_origin: Option<String>,
}

/// Local calendar metadata and window-scoped events included in an external push batch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExternalCalendarPushCalendar {
    pub external_calendar_id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub events: Vec<ExternalCalendarPushEvent>,
}

/// Request payload for `POST /api/v1/calendar/external/push`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExternalCalendarPushRequest {
    pub space_id: SpaceId,
    #[serde(default = "default_eventkit_source_kind")]
    pub source_kind: CalendarSourceKind,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub calendars: Vec<ExternalCalendarPushCalendar>,
}

/// Per-calendar reconciliation summary returned by `POST /api/v1/calendar/external/push`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExternalCalendarPushCalendarResult {
    pub calendar: CalendarSummary,
    pub external_calendar_id: String,
    pub created_calendar: bool,
    pub upserted: usize,
    pub unchanged: usize,
    pub soft_deleted: usize,
    pub item_errors: usize,
}

/// Aggregate reconciliation summary returned by `POST /api/v1/calendar/external/push`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExternalCalendarPushResponse {
    pub space_id: SpaceId,
    pub source_kind: CalendarSourceKind,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub calendars: Vec<ExternalCalendarPushCalendarResult>,
    pub total_upserted: usize,
    pub total_unchanged: usize,
    pub total_soft_deleted: usize,
    pub total_item_errors: usize,
    pub synced_at: DateTime<Utc>,
}

#[cfg(test)]
#[path = "calendar_external_test.rs"]
mod tests;
