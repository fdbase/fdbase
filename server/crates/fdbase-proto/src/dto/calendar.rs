//! Calendar, event, recurrence, free/busy conflict, and ICS import DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{CalendarEventId, CalendarEventStatus, CalendarId, OrgId, SpaceId, UserId};

/// Distinguishes between an omitted JSON field (`None`), an explicit `null` (`Some(None)`),
/// and a concrete value (`Some(Some(v))`) for nullable PATCH fields.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Summary view of a calendar within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarSummary {
    pub id: CalendarId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub name: String,
    pub description: String,
    pub color: String,
    pub timezone: String,
    pub is_default: bool,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new calendar in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateCalendarRequest {
    pub space_id: SpaceId,
    pub name: String,
    pub description: Option<String>,
    pub color: Option<String>,
    pub timezone: Option<String>,
}

/// Request payload to update calendar metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCalendarRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub color: Option<String>,
    pub timezone: Option<String>,
}

/// Summary view of a persisted calendar event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarEventSummary {
    pub id: CalendarEventId,
    pub calendar_id: CalendarId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub description: String,
    pub location: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: bool,
    pub timezone: String,
    pub rrule: Option<String>,
    pub status: CalendarEventStatus,
    pub attendees: Vec<String>,
    pub linked_uris: Vec<String>,
    pub external_uid: Option<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Expanded concrete occurrence of a single or recurring calendar event within a query window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarEventOccurrence {
    pub event_id: CalendarEventId,
    pub calendar_id: CalendarId,
    pub space_id: SpaceId,
    pub title: String,
    pub location: String,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: bool,
    pub status: CalendarEventStatus,
    pub is_recurring: bool,
    pub rrule: Option<String>,
}

/// Request payload to create a calendar event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateCalendarEventRequest {
    pub calendar_id: CalendarId,
    pub title: String,
    pub description: Option<String>,
    pub location: Option<String>,
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
    pub all_day: Option<bool>,
    pub timezone: Option<String>,
    pub rrule: Option<String>,
    pub status: Option<CalendarEventStatus>,
    pub attendees: Option<Vec<String>>,
    pub linked_uris: Option<Vec<String>>,
}

/// Request payload to partially update a calendar event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCalendarEventRequest {
    pub title: Option<String>,
    pub description: Option<String>,
    pub location: Option<String>,
    pub starts_at: Option<DateTime<Utc>>,
    pub ends_at: Option<DateTime<Utc>>,
    pub all_day: Option<bool>,
    pub timezone: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub rrule: Option<Option<String>>,
    pub status: Option<CalendarEventStatus>,
    pub attendees: Option<Vec<String>>,
    pub linked_uris: Option<Vec<String>>,
}

/// Detected overlapping interval between two calendar event occurrences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarConflict {
    pub event_a: CalendarEventOccurrence,
    pub event_b: CalendarEventOccurrence,
    pub overlap_start: DateTime<Utc>,
    pub overlap_end: DateTime<Utc>,
}

/// Free/busy schedule and conflict report for a space over a time window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FreeBusyResponse {
    pub space_id: SpaceId,
    pub range_start: DateTime<Utc>,
    pub range_end: DateTime<Utc>,
    pub occurrences: Vec<CalendarEventOccurrence>,
    pub conflicts: Vec<CalendarConflict>,
}

/// Request payload to import RFC 5545 ICS content into a calendar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportIcsRequest {
    pub calendar_id: CalendarId,
    pub ics_content: String,
}

/// Result summary of an ICS import operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportIcsResponse {
    pub imported_count: usize,
    pub updated_count: usize,
    pub events: Vec<CalendarEventSummary>,
}
