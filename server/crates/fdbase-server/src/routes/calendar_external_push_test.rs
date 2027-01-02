use chrono::TimeZone;

use super::*;

fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
    Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
        .single()
        .ok_or_else(|| "bad date".into())
}

#[test]
fn validates_push_request_and_converts_canonical_events() -> Result<(), Box<dyn std::error::Error>>
{
    let mut req = ExternalCalendarPushRequest {
        space_id: SpaceId::new(),
        source_kind: CalendarSourceKind::EventkitLocal,
        window_start: utc(2026, 6, 1, 0, 0)?,
        window_end: utc(2026, 7, 1, 0, 0)?,
        calendars: vec![ExternalCalendarPushCalendar {
            external_calendar_id: "ek-1".into(),
            name: "Work".into(),
            description: Some("iCloud".into()),
            color: Some("#3b82f6".into()),
            timezone: Some("Asia/Shanghai".into()),
            events: Vec::new(),
        }],
    };
    validate_push_request(&req)?;
    req.source_kind = CalendarSourceKind::Native;
    assert!(matches!(
        validate_push_request(&req),
        Err(AppError::BadRequest(_))
    ));
    req.source_kind = CalendarSourceKind::EventkitLocal;
    req.window_end = req.window_start;
    assert!(matches!(
        validate_push_request(&req),
        Err(AppError::BadRequest(_))
    ));

    let ev = to_canonical_event(
        &ExternalCalendarPushEvent {
            external_uid: " EXT-42 ".into(),
            recurrence_id: Some(" 2026-06-05T09:00:00Z ".into()),
            title: "Weekly Sync".into(),
            description: Some("Agenda".into()),
            location: Some("Room A".into()),
            starts_at: utc(2026, 6, 5, 10, 0)?,
            ends_at: utc(2026, 6, 5, 11, 0)?,
            all_day: false,
            timezone: Some("Asia/Shanghai".into()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            transparency: Some(CalendarEventTransparency::Opaque),
            attendees: vec!["alice@example.com".into(), "alice@example.com".into()],
            linked_uris: vec![
                "https://meet.example.com/1".into(),
                "javascript:alert(1)".into(),
            ],
            remote_etag: Some("etag-1".into()),
            sync_origin: None,
        },
        "UTC",
    );
    assert_eq!(ev.external_uid, "EXT-42");
    assert_eq!(ev.recurrence_id.as_deref(), Some("2026-06-05T09:00:00Z"));
    assert_eq!(ev.attendees, vec!["alice@example.com".to_string()]);
    assert_eq!(
        ev.linked_uris,
        vec!["https://meet.example.com/1".to_string()]
    );
    assert_eq!(ev.sync_origin.as_deref(), Some("eventkit_local"));
    Ok(())
}
