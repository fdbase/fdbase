//! L3 Calendar module (`fdbase-mod-calendar`): team calendars, recurring events,
//! free/busy conflict detection, working-hours free-slot finder, and RFC 5545 ICS import/export.
//!
//! `fdbase-mod-calendar` depends strictly on `fdbase-proto` and `fdbase-platform`.

pub mod density;
pub mod domain;
pub mod ics;
mod ics_parser;
mod repo;
mod repo_events;
pub mod rrule;
mod rrule_expand;
pub mod service;
mod service_ics;
pub mod sync_store;

pub use density::{
    ComputedDensity, MAX_DAY_DENSITY_WINDOW_DAYS, MAX_HOUR_DENSITY_WINDOW_DAYS,
    compute_density_buckets, validate_density_window,
};
pub use fdbase_proto::dto::calendar::{
    CalendarConflict, CalendarDensityBucket, CalendarDensityGranularity, CalendarDensityResponse,
    CalendarEventOccurrence, CalendarEventSummary, CalendarEventTransparency, CalendarFreeSlot,
    CalendarSourceKind, CalendarSummary, CalendarSyncStatus, CreateCalendarEventRequest,
    CreateCalendarRequest, CreateIcsSubscriptionRequest, EnsureDefaultCalendarRequest,
    FindFreeSlotsResponse, FreeBusyResponse, ImportIcsRequest, ImportIcsResponse,
    TriggerCalendarSyncResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
pub use ics::{
    ParsedIcsEvent, escape_ics_text, export_calendar_ics, fold_ics_line, parse_ics_events,
    prepare_import_events_for_persistence, prepare_import_events_with_recurrence_column,
};
pub use repo::CalendarScope;
pub use rrule::{
    ByDaySpec, ParsedRrule, RruleFreq, compute_free_slots, detect_conflicts,
    expand_event_occurrences, expand_event_occurrences_bounded,
    expand_event_occurrences_with_rdates_bounded, parse_rrule, validate_rrule,
};
pub use service::CalendarService;
pub use sync_store::{ClaimedCalendarSyncJob, MANUAL_SYNC_DEBOUNCE_SECS, PgCalendarSyncStore};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Calendar module.
#[derive(Debug, Default, Clone, Copy)]
pub struct CalendarModule;

impl CalendarModule {
    pub const MODULE_ID: &'static str = "calendar";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for CalendarModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Calendar",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::{DateTime, TimeZone, Utc};
    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, CalendarEventStatus, OrgId, Principal, Role, SessionId, SpaceId, UserId,
    };
    use uuid::Uuid;

    use super::*;

    fn test_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: "cal-owner@fdbase.local".to_string(),
            display_name: "Calendar Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("invalid date {y}-{m}-{d} {hh}:{mm}"))
    }

    #[test]
    fn module_metadata_matches_calendar_contract() -> Result<(), Box<dyn std::error::Error>> {
        let module = CalendarModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "calendar");
        assert_eq!(meta.name, "Calendar");
        module.on_shutdown()?;
        Ok(())
    }

    async fn seed_org_user_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("cal-test-org-{suffix}"))
            .bind(format!("Calendar Test Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("cal-owner-{suffix}@fdbase.local"))
        .bind("Calendar Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_a.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("cal-space-a-{suffix}"))
        .bind("Calendar Space A")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_b.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("cal-space-b-{suffix}"))
        .bind("Calendar Space B")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            test_principal(org_id, user_id, Role::Owner),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_calendar_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let service = CalendarService::new(db.clone());
        let (principal_a, space_a, space_b) =
            seed_org_user_spaces(&db, &format!("a-{suffix}")).await?;
        let (principal_other_org, _other_space_a, _other_space_b) =
            seed_org_user_spaces(&db, &format!("b-{suffix}")).await?;

        // 0. Race-safe ensure_default_calendar + default calendar delete protection
        let default_a_1 = service
            .ensure_default_calendar(&principal_a, space_a)
            .await?;
        let default_a_2 = service
            .ensure_default_calendar(&principal_a, space_a)
            .await?;
        assert_eq!(default_a_1.id, default_a_2.id);
        assert!(default_a_1.is_default);
        assert!(matches!(
            service.delete_calendar(&principal_a, default_a_1.id).await,
            Err(AppError::BadRequest(_))
        ));

        // 1. Calendar CRUD
        let cal_a = service
            .create_calendar(
                &principal_a,
                CreateCalendarRequest {
                    space_id: space_a,
                    name: "Engineering Calendar".to_string(),
                    description: Some("Core sprint & release events".to_string()),
                    color: Some("#2563eb".to_string()),
                    timezone: Some("UTC".to_string()),
                },
            )
            .await?;
        assert_eq!(cal_a.name, "Engineering Calendar");
        assert_eq!(cal_a.space_id, space_a);

        let updated_cal = service
            .update_calendar(
                &principal_a,
                cal_a.id,
                UpdateCalendarRequest {
                    name: Some("Engineering & Release".to_string()),
                    description: None,
                    color: None,
                    timezone: Some("Asia/Shanghai".to_string()),
                    is_visible: None,
                    sync_interval_secs: None,
                },
            )
            .await?;
        assert_eq!(updated_cal.name, "Engineering & Release");
        assert_eq!(updated_cal.timezone, "Asia/Shanghai");

        let cals_in_a = service.list_calendars(&principal_a, space_a).await?;
        assert_eq!(cals_in_a.len(), 2);
        let cals_in_b = service.list_calendars(&principal_a, space_b).await?;
        assert!(cals_in_b.is_empty());

        // Cross-org isolation on calendar read/update/delete
        assert!(matches!(
            service.get_calendar(&principal_other_org, cal_a.id).await,
            Err(AppError::NotFound(_))
        ));

        // Defense-in-depth space RBAC: non-member in same org cannot read Space A calendar
        let non_member_id = UserId::new();
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, 'Outsider', 'argon2-placeholder', 'member')",
        )
        .bind(non_member_id.as_uuid())
        .bind(principal_a.org_id.as_uuid())
        .bind(format!("outsider-{suffix}@fdbase.local"))
        .execute(db.pool())
        .await?;
        let outsider = test_principal(principal_a.org_id, non_member_id, Role::Member);
        assert!(matches!(
            service.get_calendar(&outsider, cal_a.id).await,
            Err(AppError::NotFound(_))
        ));

        // 2. Event CRUD + validation
        let bad_uri = service
            .create_event(
                &principal_a,
                CreateCalendarEventRequest {
                    calendar_id: cal_a.id,
                    title: "Invalid URI".to_string(),
                    description: None,
                    location: None,
                    starts_at: utc(2026, 6, 1, 9, 0)?,
                    ends_at: utc(2026, 6, 1, 10, 0)?,
                    all_day: None,
                    timezone: None,
                    rrule: None,
                    status: None,
                    transparency: None,
                    exdates: None,
                    attendees: None,
                    linked_uris: Some(vec!["javascript:alert(1)".to_string()]),
                },
            )
            .await;
        assert!(matches!(bad_uri, Err(AppError::BadRequest(_))));

        // Recurring standup Mon/Wed/Fri 09:00-09:30 UTC
        let standup = service
            .create_event(
                &principal_a,
                CreateCalendarEventRequest {
                    calendar_id: cal_a.id,
                    title: "每日站会 Daily Standup".to_string(),
                    description: Some("Sync sprint tasks".to_string()),
                    location: Some("Room 101".to_string()),
                    starts_at: utc(2026, 6, 1, 9, 0)?,
                    ends_at: utc(2026, 6, 1, 9, 30)?,
                    all_day: Some(false),
                    timezone: Some("UTC".to_string()),
                    rrule: Some("FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=3".to_string()),
                    status: Some(CalendarEventStatus::Confirmed),
                    transparency: Some(CalendarEventTransparency::Opaque),
                    exdates: None,
                    attendees: Some(vec!["alice@fdbase.local".to_string()]),
                    linked_uris: Some(vec!["fdb://kb/doc/architecture".to_string()]),
                },
            )
            .await?;
        assert_eq!(
            standup.rrule.as_deref(),
            Some("FREQ=WEEKLY;COUNT=3;BYDAY=MO,WE,FR")
        );

        // Non-member cannot read event directly either
        assert!(matches!(
            service.get_event(&outsider, standup.id).await,
            Err(AppError::NotFound(_))
        ));

        // Overlapping single event on Wednesday 2026-06-03 09:15-10:00 UTC
        let overlap_event = service
            .create_event(
                &principal_a,
                CreateCalendarEventRequest {
                    calendar_id: cal_a.id,
                    title: "Customer Demo".to_string(),
                    description: Some("Overlaps Wednesday standup".to_string()),
                    location: Some("Zoom".to_string()),
                    starts_at: utc(2026, 6, 3, 9, 15)?,
                    ends_at: utc(2026, 6, 3, 10, 0)?,
                    all_day: Some(false),
                    timezone: Some("UTC".to_string()),
                    rrule: None,
                    status: Some(CalendarEventStatus::Confirmed),
                    transparency: None,
                    exdates: None,
                    attendees: None,
                    linked_uris: None,
                },
            )
            .await?;

        // 3. RRULE expansion + conflict detection
        let fb = service
            .freebusy_and_conflicts(
                &principal_a,
                space_a,
                Some(cal_a.id),
                utc(2026, 6, 1, 0, 0)?,
                utc(2026, 6, 8, 0, 0)?,
            )
            .await?;
        assert_eq!(fb.occurrences.len(), 4);
        assert_eq!(fb.conflicts.len(), 1);
        assert!(!fb.truncated);
        assert_eq!(fb.conflicts[0].overlap_start, utc(2026, 6, 3, 9, 15)?);
        assert_eq!(fb.conflicts[0].overlap_end, utc(2026, 6, 3, 9, 30)?);

        // 3b. Free-slot finder skips busy standup 09:00-09:30 on 2026-06-01
        let free = service
            .find_free_slots(
                &principal_a,
                space_a,
                Some(cal_a.id),
                utc(2026, 6, 1, 9, 0)?,
                utc(2026, 6, 1, 11, 0)?,
                30,
                Some("UTC"),
                9,
                18,
                10,
            )
            .await?;
        assert_eq!(free.timezone, "UTC");
        assert_eq!(free.slots.len(), 3);
        assert_eq!(free.slots[0].starts_at, utc(2026, 6, 1, 9, 30)?);
        assert_eq!(free.slots[0].ends_at, utc(2026, 6, 1, 10, 0)?);

        // 4. Full-text + CJK search + ILIKE wildcard escaping & cross-space isolation
        let cjk_hits = service
            .search_events(&principal_a, Some(space_a), "每日站会", 10)
            .await?;
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].id, standup.id);

        // Wildcard '%' must be escaped and NOT match all events!
        let wildcard_hits = service
            .search_events(&principal_a, Some(space_a), "%", 10)
            .await?;
        assert!(wildcard_hits.is_empty());

        let space_b_hits = service
            .search_events(&principal_a, Some(space_b), "每日站会", 10)
            .await?;
        assert!(space_b_hits.is_empty());

        let other_org_hits = service
            .search_events(&principal_other_org, None, "Standup", 10)
            .await?;
        assert!(other_org_hits.is_empty());

        // 5. Export ICS -> Import into a second calendar -> Idempotent re-import (preserving linked_uris)
        let (_cal_meta, exported_ics) = service.export_ics(&principal_a, cal_a.id).await?;
        assert!(exported_ics.contains("BEGIN:VCALENDAR"));
        assert!(exported_ics.contains("Customer Demo"));
        assert!(exported_ics.contains("X-FDBASE-LINKED-URI:fdb://kb/doc/architecture"));

        let cal_b = service
            .create_calendar(
                &principal_a,
                CreateCalendarRequest {
                    space_id: space_b,
                    name: "Imported Target".to_string(),
                    description: None,
                    color: None,
                    timezone: None,
                },
            )
            .await?;

        // Transactional ICS import: if 2nd event has invalid linked URI, 0 events are inserted!
        let bad_tx_ics = "BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VEVENT\r\n\
UID:valid-tx-1@example.com\r\n\
SUMMARY:Valid First Event\r\n\
DTSTART:20260701T090000Z\r\n\
DTEND:20260701T100000Z\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:invalid-tx-2@example.com\r\n\
SUMMARY:Bad Second Event\r\n\
DTSTART:20260702T090000Z\r\n\
DTEND:20260702T100000Z\r\n\
X-FDBASE-LINKED-URI:javascript:alert(1)\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";
        assert!(matches!(
            service
                .import_ics(
                    &principal_a,
                    ImportIcsRequest {
                        calendar_id: cal_b.id,
                        ics_content: bad_tx_ics.to_string(),
                    },
                )
                .await,
            Err(AppError::BadRequest(_))
        ));
        let cal_b_after_bad = service
            .list_events(&principal_a, space_b, Some(cal_b.id), None, None)
            .await?;
        assert!(
            cal_b_after_bad.is_empty(),
            "transactional ICS import must not write partial events on validation error"
        );

        let first_import = service
            .import_ics(
                &principal_a,
                ImportIcsRequest {
                    calendar_id: cal_b.id,
                    ics_content: exported_ics.clone(),
                },
            )
            .await?;
        assert_eq!(first_import.imported_count, 2);
        assert_eq!(first_import.updated_count, 0);
        assert!(
            first_import
                .events
                .iter()
                .any(|e| e.linked_uris == vec!["fdb://kb/doc/architecture".to_string()])
        );

        let second_import = service
            .import_ics(
                &principal_a,
                ImportIcsRequest {
                    calendar_id: cal_b.id,
                    ics_content: exported_ics,
                },
            )
            .await?;
        assert_eq!(second_import.imported_count, 0);
        assert_eq!(second_import.updated_count, 2);

        // Moving event calendar_id within same space succeeds; cross-space rejected
        let moved = service
            .update_event(
                &principal_a,
                overlap_event.id,
                UpdateCalendarEventRequest {
                    calendar_id: Some(default_a_1.id),
                    title: None,
                    description: None,
                    location: None,
                    starts_at: None,
                    ends_at: None,
                    all_day: None,
                    timezone: None,
                    rrule: None,
                    status: Some(CalendarEventStatus::Cancelled),
                    transparency: Some(CalendarEventTransparency::Transparent),
                    exdates: None,
                    attendees: None,
                    linked_uris: None,
                },
            )
            .await?;
        assert_eq!(moved.calendar_id, default_a_1.id);
        assert_eq!(moved.status, CalendarEventStatus::Cancelled);
        assert_eq!(moved.transparency, CalendarEventTransparency::Transparent);

        assert!(matches!(
            service
                .update_event(
                    &principal_a,
                    overlap_event.id,
                    UpdateCalendarEventRequest {
                        calendar_id: Some(cal_b.id),
                        title: None,
                        description: None,
                        location: None,
                        starts_at: None,
                        ends_at: None,
                        all_day: None,
                        timezone: None,
                        rrule: None,
                        status: None,
                        transparency: None,
                        exdates: None,
                        attendees: None,
                        linked_uris: None,
                    },
                )
                .await,
            Err(AppError::BadRequest(_))
        ));

        // Cancelled event must no longer trigger a conflict
        let fb_after_cancel = service
            .freebusy_and_conflicts(
                &principal_a,
                space_a,
                None,
                utc(2026, 6, 1, 0, 0)?,
                utc(2026, 6, 8, 0, 0)?,
            )
            .await?;
        assert!(fb_after_cancel.conflicts.is_empty());

        service.delete_event(&principal_a, overlap_event.id).await?;
        service.delete_calendar(&principal_a, cal_b.id).await?;
        service.delete_calendar(&principal_a, cal_a.id).await?;

        // Clean up test orgs
        sqlx::query("DELETE FROM orgs WHERE id = ANY($1)")
            .bind(vec![
                principal_a.org_id.as_uuid(),
                principal_other_org.org_id.as_uuid(),
            ])
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
