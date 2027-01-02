//! Cross-module L1 calendar bridge DTOs:
//! - `POST /api/v1/calendar/events/{event_id}/start-meeting`
//! - `POST /api/v1/calendar/tables/{table_id}/project`

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::SpaceId;
use crate::dto::calendar::{CalendarEventSummary, CalendarSummary};

const fn default_projection_enabled() -> bool {
    true
}

/// Request payload for `POST /api/v1/calendar/events/{event_id}/start-meeting`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StartMeetingFromEventRequest {
    /// Optional space ID cross-check (authoritative space is always resolved from the event).
    #[serde(default)]
    pub space_id: Option<SpaceId>,
}

/// Response payload for `POST /api/v1/calendar/events/{event_id}/start-meeting`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StartMeetingFromEventResponse {
    pub meeting_id: String,
    pub meeting_uri: String,
    pub event: CalendarEventSummary,
}

/// Request payload for `POST /api/v1/calendar/tables/{table_id}/project`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProjectTableToCalendarRequest {
    pub space_id: SpaceId,
    pub date_field_key: String,
    #[serde(default)]
    pub title_field_key: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default = "default_projection_enabled")]
    pub enabled: bool,
}

/// Response payload for `POST /api/v1/calendar/tables/{table_id}/project`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProjectTableToCalendarResponse {
    pub calendar: CalendarSummary,
    pub projected_count: usize,
    pub removed_count: usize,
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use serde_json::json;

    use super::*;
    use crate::dto::calendar::{CalendarEventTransparency, CalendarSourceKind, CalendarSyncStatus};
    use crate::{CalendarEventId, CalendarEventStatus, CalendarId, OrgId};

    #[test]
    fn start_meeting_dtos_roundtrip_and_default_space_id() -> Result<(), Box<dyn std::error::Error>>
    {
        let empty: StartMeetingFromEventRequest = serde_json::from_value(json!({}))?;
        assert_eq!(empty.space_id, None);

        let space_id = SpaceId::new();
        let with_space: StartMeetingFromEventRequest =
            serde_json::from_value(json!({ "space_id": space_id }))?;
        assert_eq!(with_space.space_id, Some(space_id));

        let now = Utc::now();
        let meeting_id = uuid::Uuid::new_v4().to_string();
        let meeting_uri = format!("fdb://{space_id}/meetings/meeting/{meeting_id}");
        let resp = StartMeetingFromEventResponse {
            meeting_id: meeting_id.clone(),
            meeting_uri: meeting_uri.clone(),
            event: CalendarEventSummary {
                id: CalendarEventId::new(),
                calendar_id: CalendarId::new(),
                org_id: OrgId::new(),
                space_id,
                title: "Architecture Review".into(),
                description: String::new(),
                location: "Room 301".into(),
                starts_at: now,
                ends_at: now,
                all_day: false,
                timezone: "UTC".into(),
                rrule: None,
                status: CalendarEventStatus::Confirmed,
                transparency: CalendarEventTransparency::Opaque,
                exdates: Vec::new(),
                attendees: Vec::new(),
                linked_uris: vec![meeting_uri],
                external_uid: None,
                recurrence_id: None,
                remote_etag: None,
                sync_origin: None,
                created_by: None,
                created_at: now,
                updated_at: now,
            },
        };
        let encoded = serde_json::to_string(&resp)?;
        let decoded: StartMeetingFromEventResponse = serde_json::from_str(&encoded)?;
        assert_eq!(decoded, resp);
        assert_eq!(decoded.meeting_id, meeting_id);
        Ok(())
    }

    #[test]
    fn project_table_dtos_default_enabled_true_and_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let req: ProjectTableToCalendarRequest = serde_json::from_value(json!({
            "space_id": space_id,
            "date_field_key": "due_date"
        }))?;
        assert!(req.enabled);
        assert_eq!(req.title_field_key, None);
        assert_eq!(req.color, None);

        let disabled: ProjectTableToCalendarRequest = serde_json::from_value(json!({
            "space_id": space_id,
            "date_field_key": "due_date",
            "title_field_key": "title",
            "color": "#0066DD",
            "enabled": false
        }))?;
        assert!(!disabled.enabled);
        assert_eq!(disabled.title_field_key.as_deref(), Some("title"));
        assert_eq!(disabled.color.as_deref(), Some("#0066DD"));

        let now = Utc::now();
        let resp = ProjectTableToCalendarResponse {
            calendar: CalendarSummary {
                id: CalendarId::new(),
                org_id: OrgId::new(),
                space_id,
                name: "Roadmap".into(),
                description: String::new(),
                color: "#0066DD".into(),
                timezone: "UTC".into(),
                is_default: false,
                source_kind: CalendarSourceKind::TableProjection,
                read_only: true,
                is_visible: true,
                sync_status: CalendarSyncStatus::Ok,
                sync_interval_secs: 900,
                sync_url: None,
                last_synced_at: Some(now),
                last_sync_error: None,
                created_by: None,
                created_at: now,
                updated_at: now,
            },
            projected_count: 12,
            removed_count: 2,
        };
        let decoded: ProjectTableToCalendarResponse =
            serde_json::from_str(&serde_json::to_string(&resp)?)?;
        assert_eq!(decoded, resp);
        Ok(())
    }
}
