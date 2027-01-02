use serde_json::json;

use super::*;

#[test]
fn external_push_request_defaults_source_kind_to_eventkit_local()
-> Result<(), Box<dyn std::error::Error>> {
    let req: ExternalCalendarPushRequest = serde_json::from_value(json!({
        "space_id": SpaceId::new(),
        "window_start": "2026-06-01T00:00:00Z",
        "window_end": "2026-07-01T00:00:00Z",
        "calendars": [{
            "external_calendar_id": "ek-cal-1",
            "name": "Work",
            "events": [{
                "external_uid": "ext-uid-1",
                "recurrence_id": "2026-06-02T09:00:00Z",
                "title": "Standup",
                "starts_at": "2026-06-02T09:00:00Z",
                "ends_at": "2026-06-02T09:30:00Z"
            }]
        }]
    }))?;
    assert_eq!(req.source_kind, CalendarSourceKind::EventkitLocal);
    let decoded: ExternalCalendarPushRequest = serde_json::from_str(&serde_json::to_string(&req)?)?;
    assert_eq!(req, decoded);
    Ok(())
}
