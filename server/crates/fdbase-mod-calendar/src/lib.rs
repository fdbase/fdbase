//! L3 Calendar module (`fdbase-mod-calendar`): team calendars, recurring events,
//! free/busy conflict detection, and RFC 5545 ICS import/export.
//!
//! `fdbase-mod-calendar` depends strictly on `fdbase-proto` and `fdbase-platform`.

pub mod domain;
pub mod ics;
mod repo;
pub mod rrule;
pub mod service;

pub use fdbase_proto::dto::calendar::{
    CalendarConflict, CalendarEventOccurrence, CalendarEventSummary, CalendarSummary,
    CreateCalendarEventRequest, CreateCalendarRequest, FreeBusyResponse, ImportIcsRequest,
    ImportIcsResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
pub use ics::{ParsedIcsEvent, escape_ics_text, export_calendar_ics, parse_ics_events};
pub use rrule::{
    ParsedRrule, RruleFreq, detect_conflicts, expand_event_occurrences, parse_rrule, validate_rrule,
};
pub use service::CalendarService;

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
                },
            )
            .await?;
        assert_eq!(updated_cal.name, "Engineering & Release");
        assert_eq!(updated_cal.timezone, "Asia/Shanghai");

        let cals_in_a = service.list_calendars(&principal_a, space_a).await?;
        assert_eq!(cals_in_a.len(), 1);
        let cals_in_b = service.list_calendars(&principal_a, space_b).await?;
        assert!(cals_in_b.is_empty());

        // Cross-org isolation on calendar read/update/delete
        assert!(matches!(
            service.get_calendar(&principal_other_org, cal_a.id).await,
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
                    attendees: Some(vec!["alice@fdbase.local".to_string()]),
                    linked_uris: Some(vec!["fdb://kb/doc/architecture".to_string()]),
                },
            )
            .await?;
        assert_eq!(
            standup.rrule.as_deref(),
            Some("FREQ=WEEKLY;COUNT=3;BYDAY=MO,WE,FR")
        );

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
        // 3 recurring standup occurrences + 1 Customer Demo = 4 occurrences
        assert_eq!(fb.occurrences.len(), 4);
        assert_eq!(fb.conflicts.len(), 1);
        assert_eq!(fb.conflicts[0].overlap_start, utc(2026, 6, 3, 9, 15)?);
        assert_eq!(fb.conflicts[0].overlap_end, utc(2026, 6, 3, 9, 30)?);

        // 4. Full-text + CJK search & cross-space isolation
        let cjk_hits = service
            .search_events(&principal_a, Some(space_a), "每日站会", 10)
            .await?;
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].id, standup.id);

        let space_b_hits = service
            .search_events(&principal_a, Some(space_b), "每日站会", 10)
            .await?;
        assert!(space_b_hits.is_empty());

        let other_org_hits = service
            .search_events(&principal_other_org, None, "Standup", 10)
            .await?;
        assert!(other_org_hits.is_empty());

        // 5. Export ICS -> Import into a second calendar -> Idempotent re-import
        let (_cal_meta, exported_ics) = service.export_ics(&principal_a, cal_a.id).await?;
        assert!(exported_ics.contains("BEGIN:VCALENDAR"));
        assert!(exported_ics.contains("Customer Demo"));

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

        // Update and delete event
        let cancelled_demo = service
            .update_event(
                &principal_a,
                overlap_event.id,
                UpdateCalendarEventRequest {
                    title: None,
                    description: None,
                    location: None,
                    starts_at: None,
                    ends_at: None,
                    all_day: None,
                    timezone: None,
                    rrule: None,
                    status: Some(CalendarEventStatus::Cancelled),
                    attendees: None,
                    linked_uris: None,
                },
            )
            .await?;
        assert_eq!(cancelled_demo.status, CalendarEventStatus::Cancelled);

        // Cancelled event must no longer trigger a conflict
        let fb_after_cancel = service
            .freebusy_and_conflicts(
                &principal_a,
                space_a,
                Some(cal_a.id),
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
