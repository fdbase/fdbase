use chrono::TimeZone;

use super::*;

#[test]
fn helpers_parse_filters_windows_colors_and_identities() {
    assert_eq!(parse_calendar_ids_filter(None).expect("none"), None);
    assert_eq!(
        parse_calendar_ids_filter(Some(r#"["a","b","a"]"#)).expect("json"),
        Some(vec!["a".into(), "b".into()])
    );
    assert_eq!(
        parse_calendar_ids_filter(Some(" a , b ")).expect("csv"),
        Some(vec!["a".into(), "b".into()])
    );
    assert!(parse_calendar_ids_filter(Some("[bad")).is_err());

    let (s, e) = parse_window_bounds("2026-06-01T00:00:00Z", "2026-07-01T00:00:00Z").expect("ok");
    assert!(e > s);
    assert!(parse_window_bounds("2026-07-01T00:00:00Z", "2026-06-01T00:00:00Z").is_err());
    assert!(parse_window_bounds("2020-01-01T00:00:00Z", "2027-01-01T00:00:00Z").is_err());

    assert_eq!(
        rgba_components_to_hex(&[0.231, 0.510, 0.965, 1.0]).as_deref(),
        Some("#3b82f6")
    );
    assert_eq!(
        rgba_components_to_hex(&[0.5, 1.0]).as_deref(),
        Some("#808080")
    );
    assert_eq!(rgba_components_to_hex(&[]), None);

    assert_eq!(
        resolve_event_identity(
            Some("EXT-1"),
            "LOC-1",
            "2026-06-03T10:00:00Z",
            Some("2026-06-03T09:00:00Z"),
            true,
        ),
        ("EXT-1".into(), Some("2026-06-03T09:00:00Z".into()))
    );
    assert_eq!(
        resolve_event_identity(
            Some("EXT-2"),
            "LOC-2",
            "2026-06-03T09:00:00Z",
            Some("2026-06-03T09:00:00Z"),
            false,
        ),
        ("EXT-2".into(), None)
    );
    assert_eq!(
        resolve_event_identity(Some(" "), "LOC-3", "2026-06-03T09:00:00Z", None, false).0,
        "LOC-3"
    );
    assert_eq!(
        normalize_attendee_value(Some("mailto:alice@example.com"), Some("Alice")).as_deref(),
        Some("alice@example.com")
    );
    let t = Utc
        .with_ymd_and_hms(2026, 6, 1, 0, 0, 0)
        .single()
        .expect("date");
    assert_eq!(normalize_event_bounds(t, t, true).1 - t, Duration::days(1));
    assert_eq!(
        normalize_event_bounds(t, t, false).1 - t,
        Duration::minutes(1)
    );
}

#[test]
fn disambiguate_duplicate_identities_prevents_same_uid_collisions() {
    let mk = |start: &str| EventKitEventInfo {
        calendar_identifier: "cal-1".into(),
        external_uid: "series-uid".into(),
        recurrence_id: None,
        title: "Standup".into(),
        description: String::new(),
        location: String::new(),
        starts_at: start.into(),
        ends_at: start.into(),
        all_day: false,
        timezone: "UTC".into(),
        status: "confirmed".into(),
        transparency: "opaque".into(),
        attendees: Vec::new(),
        url: None,
        last_modified_at: None,
    };
    let mut list = vec![mk("2026-06-01T09:00:00Z"), mk("2026-06-02T09:00:00Z")];
    disambiguate_duplicate_identities(&mut list);
    assert_eq!(
        list[0].recurrence_id.as_deref(),
        Some("2026-06-01T09:00:00Z")
    );
    assert_eq!(
        list[1].recurrence_id.as_deref(),
        Some("2026-06-02T09:00:00Z")
    );
}

#[tokio::test]
async fn status_and_macos_notification_observer_lifecycle_work() {
    let parsed: EventKitStatusResponse =
        serde_json::from_str(&status_json().await.expect("status")).expect("json");
    #[cfg(target_os = "macos")]
    {
        use objc2_event_kit::EKEventStoreChangedNotification;
        use objc2_foundation::NSNotificationCenter;

        assert!(parsed.supported);
        let (tx, mut rx) = broadcast::channel(16);
        let replay = Arc::new(EdgeEventReplayRing::default());
        let guard = observe_store_changes(tx.clone(), replay);
        let center = NSNotificationCenter::defaultCenter();
        unsafe { center.postNotificationName_object(EKEventStoreChangedNotification, None) };
        let ev = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv())
            .await
            .expect("recv timeout")
            .expect("event");
        assert_eq!(ev.kind, "calendar_external_changed");
        assert_eq!(ev.payload["source"], "eventkit");
        drop(guard);
        unsafe { center.postNotificationName_object(EKEventStoreChangedNotification, None) };
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(80), rx.recv())
                .await
                .is_err()
        );
        drop(tx);
    }
    #[cfg(not(target_os = "macos"))]
    {
        assert!(!parsed.supported);
        assert_eq!(parsed.status, EventKitAuthStatus::Unsupported);
    }
}
