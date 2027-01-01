//! Calendar, event, recurrence, free/busy conflict, and ICS import DTOs.

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{AppError, CalendarEventId, CalendarEventStatus, CalendarId, OrgId, SpaceId, UserId};

/// RFC 5545 time transparency controlling whether an event blocks free/busy time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CalendarEventTransparency {
    /// Event consumes busy time and participates in conflict detection (RFC 5545 `OPAQUE`).
    #[default]
    Opaque,
    /// Event does not block free/busy time and is skipped by conflict detection (RFC 5545 `TRANSPARENT`).
    Transparent,
}

impl CalendarEventTransparency {
    /// Returns the canonical snake_case string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Opaque => "opaque",
            Self::Transparent => "transparent",
        }
    }
}

impl fmt::Display for CalendarEventTransparency {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for CalendarEventTransparency {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "opaque" => Ok(Self::Opaque),
            "transparent" => Ok(Self::Transparent),
            other => Err(AppError::BadRequest(format!(
                "invalid CalendarEventTransparency value '{other}'"
            ))),
        }
    }
}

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
    #[serde(default)]
    pub transparency: CalendarEventTransparency,
    #[serde(default)]
    pub exdates: Vec<String>,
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
    #[serde(default)]
    pub transparency: CalendarEventTransparency,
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
    #[serde(default)]
    pub transparency: Option<CalendarEventTransparency>,
    #[serde(default)]
    pub exdates: Option<Vec<String>>,
    pub attendees: Option<Vec<String>>,
    pub linked_uris: Option<Vec<String>>,
}

/// Request payload to partially update a calendar event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCalendarEventRequest {
    #[serde(default)]
    pub calendar_id: Option<CalendarId>,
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
    #[serde(default)]
    pub transparency: Option<CalendarEventTransparency>,
    #[serde(default)]
    pub exdates: Option<Vec<String>>,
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
    #[serde(default)]
    pub truncated: bool,
}

/// Request payload to ensure a space has a default calendar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EnsureDefaultCalendarRequest {
    pub space_id: SpaceId,
}

/// Single available free-time slot within a space's working hours.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarFreeSlot {
    pub starts_at: DateTime<Utc>,
    pub ends_at: DateTime<Utc>,
}

/// Suggested free-time slots within a space over a requested time window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FindFreeSlotsResponse {
    pub space_id: SpaceId,
    pub timezone: String,
    pub duration_minutes: u32,
    pub slots: Vec<CalendarFreeSlot>,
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

/// Aggregation granularity for calendar density / heatmap queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CalendarDensityGranularity {
    /// Aggregate occurrences per local calendar date (`YYYY-MM-DD`).
    #[default]
    Day,
    /// Aggregate timed occurrences per local calendar date and hour (`0..=23`).
    Hour,
}

impl CalendarDensityGranularity {
    /// Returns the canonical snake_case string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Hour => "hour",
        }
    }
}

impl fmt::Display for CalendarDensityGranularity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for CalendarDensityGranularity {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "day" => Ok(Self::Day),
            "hour" => Ok(Self::Hour),
            other => Err(AppError::BadRequest(format!(
                "invalid CalendarDensityGranularity value '{other}'"
            ))),
        }
    }
}

/// Single sparse non-zero density bucket for heatmap and schedule rhythm visualizations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarDensityBucket {
    /// Local calendar date (`YYYY-MM-DD`) in the resolved query timezone.
    pub date: String,
    /// Local hour (`0..=23`) when granularity is `hour`; omitted for `day`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hour: Option<u8>,
    /// Number of non-cancelled event occurrences touching this bucket.
    pub event_count: u32,
    /// Total opaque busy minutes within this bucket (capped at 1440/day or 60/hour).
    pub busy_minutes: u32,
}

/// Aggregated calendar density report over a time window for heatmaps and external modules.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CalendarDensityResponse {
    pub space_id: SpaceId,
    pub timezone: String,
    pub granularity: CalendarDensityGranularity,
    pub range_start: DateTime<Utc>,
    pub range_end: DateTime<Utc>,
    pub total_occurrences: u32,
    pub active_days: u32,
    pub buckets: Vec<CalendarDensityBucket>,
    #[serde(default)]
    pub truncated: bool,
}
