//! PostgreSQL 17 backed Calendar service: calendar CRUD, event CRUD, RRULE expansion,
//! free/busy conflict detection, free-slot finder, transactional RFC 5545 ICS import/export,
//! read-only guards, multi-calendar visibility filtering, and full-text search with Space RBAC.

use chrono::{DateTime, Utc};
use fdbase_calendar_sync::{SyncError, sanitize_url_for_display, validate_caldav_url};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::calendar::{
    CalDavConnectRequest, CalendarDensityGranularity, CalendarDensityResponse,
    CalendarEventOccurrence, CalendarEventSummary, CalendarEventTransparency, CalendarSourceKind,
    CalendarSummary, CreateCalendarEventRequest, CreateCalendarRequest, FindFreeSlotsResponse,
    FreeBusyResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, Principal, Role, SecretId, SpaceId,
};

use crate::density::{compute_density_buckets, validate_density_window};
use crate::domain::{
    DEFAULT_CALENDAR_COLOR, DEFAULT_TIMEZONE, MAX_OCCURRENCES_PER_EVENT, MAX_TOTAL_OCCURRENCES,
    normalize_search_limit, normalize_search_query, parse_timezone, validate_attendees,
    validate_calendar_description, validate_calendar_name, validate_color,
    validate_event_description, validate_event_location, validate_event_title, validate_exdates,
    validate_linked_uris, validate_time_range, validate_timezone,
};
use crate::repo::{
    CalendarRepo, CalendarScope, InsertCalendarParams, InsertEventParams, ListEventsParams,
    ListExpansionCandidatesParams, SearchEventsParams, UpdateCalendarParams, UpdateEventParams,
};
use crate::rrule::{
    compute_free_slots, detect_conflicts, expand_event_occurrences_bounded, validate_rrule,
};
use crate::sync_store::{InsertSyncedCalendarParams, PgCalendarSyncStore};

/// Minimum allowed background sync interval in seconds (matches PG17 CHECK constraint).
pub const MIN_SYNC_INTERVAL_SECS: i32 = 60;
/// Maximum allowed background sync interval in seconds (7 days).
pub const MAX_SYNC_INTERVAL_SECS: i32 = 7 * 86_400;

/// PostgreSQL 17 Calendar service enforcing strict `org_id` + `space_id` tenant & RBAC isolation.
#[derive(Debug, Clone)]
pub struct CalendarService {
    pub(crate) repo: CalendarRepo,
    pub(crate) sync_store: PgCalendarSyncStore,
}

impl CalendarService {
    /// Creates a new `CalendarService` backed by PostgreSQL 17.
    #[must_use]
    pub fn new(db: DbPool) -> Self {
        let sync_store = PgCalendarSyncStore::new(db.clone());
        Self {
            repo: CalendarRepo::new(db),
            sync_store,
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    /// Returns a reference to the PG17 [`PgCalendarSyncStore`].
    #[must_use]
    pub const fn sync_store(&self) -> &PgCalendarSyncStore {
        &self.sync_store
    }

    // ========================================================================
    // Calendars
    // ========================================================================

    /// Lists calendars within `(principal.org_id, space_id)` (bounded to 500).
    pub async fn list_calendars(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<CalendarSummary>, AppError> {
        let is_org_admin = is_org_admin(principal);
        self.repo
            .list_calendars(principal.org_id, space_id, is_org_admin, principal.user_id)
            .await
    }

    /// Race-safely ensures the space has a default `"Team Calendar"` using the partial unique
    /// index `(space_id) WHERE is_default = TRUE`.
    pub async fn ensure_default_calendar(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<CalendarSummary, AppError> {
        let is_org_admin = is_org_admin(principal);
        self.repo
            .ensure_space_accessible(principal.org_id, space_id, is_org_admin, principal.user_id)
            .await?;

        self.repo
            .ensure_default_calendar(
                InsertCalendarParams {
                    org_id: principal.org_id,
                    space_id,
                    name: "Team Calendar",
                    description: "",
                    color: DEFAULT_CALENDAR_COLOR,
                    timezone: DEFAULT_TIMEZONE,
                    is_default: true,
                    created_by: principal.user_id,
                },
                is_org_admin,
                principal.user_id,
            )
            .await
    }

    /// Fetches a single calendar strictly scoped to `principal.org_id` and space membership.
    pub async fn get_calendar(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
    ) -> Result<CalendarSummary, AppError> {
        let is_org_admin = is_org_admin(principal);
        self.repo
            .get_calendar(
                principal.org_id,
                calendar_id,
                is_org_admin,
                principal.user_id,
            )
            .await
    }

    /// Creates a new calendar in `req.space_id`.
    pub async fn create_calendar(
        &self,
        principal: &Principal,
        req: CreateCalendarRequest,
    ) -> Result<CalendarSummary, AppError> {
        let name = validate_calendar_name(&req.name)?;
        let description = validate_calendar_description(req.description.as_deref().unwrap_or(""))?;
        let color = validate_color(req.color.as_deref())?;
        let timezone = validate_timezone(req.timezone.as_deref())?;
        let is_org_admin = is_org_admin(principal);

        self.repo
            .ensure_space_accessible(
                principal.org_id,
                req.space_id,
                is_org_admin,
                principal.user_id,
            )
            .await?;

        self.repo
            .insert_calendar(InsertCalendarParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                name: &name,
                description: &description,
                color: &color,
                timezone: &timezone,
                is_default: false,
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates a calendar's metadata (including `is_visible` and `sync_interval_secs`).
    pub async fn update_calendar(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
        req: UpdateCalendarRequest,
    ) -> Result<CalendarSummary, AppError> {
        let existing = self.get_calendar(principal, calendar_id).await?;

        let name = match req.name {
            Some(raw) => validate_calendar_name(&raw)?,
            None => existing.name,
        };
        let description = match req.description {
            Some(raw) => validate_calendar_description(&raw)?,
            None => existing.description,
        };
        let color = match req.color {
            Some(raw) => validate_color(Some(&raw))?,
            None => existing.color,
        };
        let timezone = match req.timezone {
            Some(raw) => validate_timezone(Some(&raw))?,
            None => existing.timezone,
        };
        let is_visible = req.is_visible.unwrap_or(existing.is_visible);
        let sync_interval_secs = match req.sync_interval_secs {
            Some(secs) => validate_sync_interval_secs(secs)?,
            None => existing.sync_interval_secs,
        };

        let is_org_admin = is_org_admin(principal);
        self.repo
            .update_calendar(UpdateCalendarParams {
                org_id: principal.org_id,
                calendar_id,
                name: &name,
                description: &description,
                color: &color,
                timezone: &timezone,
                is_visible,
                sync_interval_secs,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await
    }

    /// Connects a CalDAV calendar bound to a Vault-encrypted `sync_secret_id` and enqueues sync.
    pub async fn connect_caldav_calendar(
        &self,
        principal: &Principal,
        req: &CalDavConnectRequest,
        sync_secret_id: SecretId,
    ) -> Result<CalendarSummary, AppError> {
        let name = validate_calendar_name(&req.name)?;
        let description = validate_calendar_description(req.description.as_deref().unwrap_or(""))?;
        let color = validate_color(req.color.as_deref())?;
        let timezone = validate_timezone(req.timezone.as_deref())?;
        let interval = validate_sync_interval_secs(req.sync_interval_secs.unwrap_or(900))?;
        let parsed_url = validate_caldav_url(&req.calendar_url, false).map_err(|e| match e {
            SyncError::SecurityBlocked(m) => AppError::Forbidden(m),
            other => AppError::BadRequest(other.to_string()),
        })?;
        self.repo
            .ensure_space_accessible(
                principal.org_id,
                req.space_id,
                is_org_admin(principal),
                principal.user_id,
            )
            .await?;
        let external_id = sanitize_url_for_display(parsed_url.as_str());
        self.sync_store
            .insert_synced_calendar_and_enqueue(InsertSyncedCalendarParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                source_kind: CalendarSourceKind::Caldav,
                read_only: !req.allow_write,
                name: &name,
                description: &description,
                color: &color,
                timezone: &timezone,
                sync_url: parsed_url.as_str(),
                fallback_urls: &[],
                sync_secret_id: Some(sync_secret_id),
                external_calendar_id: &external_id,
                sync_interval_secs: interval,
                created_by: principal.user_id,
            })
            .await
    }

    /// Deletes a non-default calendar and cascades deletion to its events and sync jobs.
    pub async fn delete_calendar(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
    ) -> Result<(), AppError> {
        let existing = self.get_calendar(principal, calendar_id).await?;
        if existing.is_default {
            return Err(AppError::BadRequest(
                "cannot delete the default calendar of a space".into(),
            ));
        }
        let is_org_admin = is_org_admin(principal);
        self.repo
            .delete_calendar(
                principal.org_id,
                calendar_id,
                is_org_admin,
                principal.user_id,
            )
            .await
    }

    // ========================================================================
    // Events
    // ========================================================================

    /// Lists raw persisted events in `(principal.org_id, space_id)` optionally filtered by
    /// `calendar_id` and `[range_start, range_end)` (bounded to 500).
    pub async fn list_events(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        calendar_id: Option<CalendarId>,
        range_start: Option<DateTime<Utc>>,
        range_end: Option<DateTime<Utc>>,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let scope = CalendarScope::resolve(calendar_id, None, false);
        self.list_events_scoped(principal, space_id, scope, range_start, range_end)
            .await
    }

    /// Lists raw persisted events with multi-calendar visibility [`CalendarScope`].
    pub async fn list_events_scoped(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope: CalendarScope,
        range_start: Option<DateTime<Utc>>,
        range_end: Option<DateTime<Utc>>,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        if let (Some(start), Some(end)) = (range_start, range_end) {
            validate_time_range(start, end)?;
        }
        let is_org_admin = is_org_admin(principal);
        self.repo
            .list_events(ListEventsParams {
                org_id: principal.org_id,
                space_id,
                scope,
                range_start,
                range_end,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await
    }

    /// Fetches a single event strictly scoped to `principal.org_id` and space membership.
    pub async fn get_event(
        &self,
        principal: &Principal,
        event_id: CalendarEventId,
    ) -> Result<CalendarEventSummary, AppError> {
        let is_org_admin = is_org_admin(principal);
        self.repo
            .get_event(principal.org_id, event_id, is_org_admin, principal.user_id)
            .await
    }

    /// Creates a new calendar event after enforcing read-only calendar guards and validating fields.
    pub async fn create_event(
        &self,
        principal: &Principal,
        req: CreateCalendarEventRequest,
    ) -> Result<CalendarEventSummary, AppError> {
        let calendar = self.get_calendar(principal, req.calendar_id).await?;
        ensure_calendar_writable(&calendar)?;

        let title = validate_event_title(&req.title)?;
        let description = validate_event_description(req.description.as_deref().unwrap_or(""))?;
        let location = validate_event_location(req.location.as_deref().unwrap_or(""))?;
        validate_time_range(req.starts_at, req.ends_at)?;
        let timezone = validate_timezone(req.timezone.as_deref().or(Some(&calendar.timezone)))?;

        let rrule = match req.rrule.as_deref() {
            Some(raw) if !raw.trim().is_empty() => Some(validate_rrule(raw)?),
            _ => None,
        };
        let status = req.status.unwrap_or(CalendarEventStatus::Confirmed);
        let transparency = req
            .transparency
            .unwrap_or(CalendarEventTransparency::Opaque);
        let exdates = validate_exdates(req.exdates.unwrap_or_default())?;
        let attendees = validate_attendees(req.attendees.unwrap_or_default())?;
        let linked_uris = validate_linked_uris(req.linked_uris.unwrap_or_default())?;

        let params = InsertEventParams {
            calendar_id: calendar.id,
            org_id: principal.org_id,
            space_id: calendar.space_id,
            title: &title,
            description: &description,
            location: &location,
            starts_at: req.starts_at,
            ends_at: req.ends_at,
            all_day: req.all_day.unwrap_or(false),
            timezone: &timezone,
            rrule: rrule.as_deref(),
            status,
            transparency,
            exdates: &exdates,
            attendees: &attendees,
            linked_uris: &linked_uris,
            external_uid: None,
            recurrence_id: None,
            created_by: principal.user_id,
        };

        self.repo.insert_event(&params).await
    }

    /// Partially updates a calendar event, enforcing read-only guards on both source and target calendars.
    pub async fn update_event(
        &self,
        principal: &Principal,
        event_id: CalendarEventId,
        req: UpdateCalendarEventRequest,
    ) -> Result<CalendarEventSummary, AppError> {
        let existing = self.get_event(principal, event_id).await?;
        let source_cal = self.get_calendar(principal, existing.calendar_id).await?;
        ensure_calendar_writable(&source_cal)?;

        let calendar_id = match req.calendar_id {
            Some(target_cal_id) if target_cal_id != existing.calendar_id => {
                let target_cal = self.get_calendar(principal, target_cal_id).await?;
                if target_cal.org_id != existing.org_id || target_cal.space_id != existing.space_id
                {
                    return Err(AppError::BadRequest(
                        "target calendar must belong to the same space".into(),
                    ));
                }
                ensure_calendar_writable(&target_cal)?;
                target_cal.id
            }
            _ => existing.calendar_id,
        };

        let title = match req.title {
            Some(raw) => validate_event_title(&raw)?,
            None => existing.title,
        };
        let description = match req.description {
            Some(raw) => validate_event_description(&raw)?,
            None => existing.description,
        };
        let location = match req.location {
            Some(raw) => validate_event_location(&raw)?,
            None => existing.location,
        };
        let starts_at = req.starts_at.unwrap_or(existing.starts_at);
        let ends_at = req.ends_at.unwrap_or(existing.ends_at);
        validate_time_range(starts_at, ends_at)?;

        let all_day = req.all_day.unwrap_or(existing.all_day);
        let timezone = match req.timezone {
            Some(raw) => validate_timezone(Some(&raw))?,
            None => existing.timezone,
        };
        let rrule = match req.rrule {
            Some(Some(raw)) if !raw.trim().is_empty() => Some(validate_rrule(&raw)?),
            Some(Some(_)) | Some(None) => None,
            None => existing.rrule,
        };
        let status = req.status.unwrap_or(existing.status);
        let transparency = req.transparency.unwrap_or(existing.transparency);
        let exdates = match req.exdates {
            Some(list) => validate_exdates(list)?,
            None => existing.exdates,
        };
        let attendees = match req.attendees {
            Some(list) => validate_attendees(list)?,
            None => existing.attendees,
        };
        let linked_uris = match req.linked_uris {
            Some(list) => validate_linked_uris(list)?,
            None => existing.linked_uris,
        };

        let is_org_admin = is_org_admin(principal);
        let params = UpdateEventParams {
            org_id: principal.org_id,
            event_id,
            calendar_id,
            title: &title,
            description: &description,
            location: &location,
            starts_at,
            ends_at,
            all_day,
            timezone: &timezone,
            rrule: rrule.as_deref(),
            status,
            transparency,
            exdates: &exdates,
            attendees: &attendees,
            linked_uris: &linked_uris,
            is_org_admin,
            user_id: principal.user_id,
        };

        self.repo.update_event(&params).await
    }

    /// Deletes a calendar event after verifying its owning calendar is writable.
    pub async fn delete_event(
        &self,
        principal: &Principal,
        event_id: CalendarEventId,
    ) -> Result<(), AppError> {
        let existing = self.get_event(principal, event_id).await?;
        let calendar = self.get_calendar(principal, existing.calendar_id).await?;
        ensure_calendar_writable(&calendar)?;

        let is_org_admin = is_org_admin(principal);
        self.repo
            .delete_event(principal.org_id, event_id, is_org_admin, principal.user_id)
            .await
    }

    // ========================================================================
    // Free/Busy, Conflict Detection & Free-Slot Finder
    // ========================================================================

    /// Expands recurring and single events in `[range_start, range_end)` and detects overlapping conflicts.
    pub async fn freebusy_and_conflicts(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        calendar_id: Option<CalendarId>,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
    ) -> Result<FreeBusyResponse, AppError> {
        let scope = CalendarScope::resolve(calendar_id, None, false);
        self.freebusy_and_conflicts_scoped(principal, space_id, scope, range_start, range_end)
            .await
    }

    /// Expands recurring and single events with multi-calendar visibility [`CalendarScope`].
    pub async fn freebusy_and_conflicts_scoped(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope: CalendarScope,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
    ) -> Result<FreeBusyResponse, AppError> {
        validate_time_range(range_start, range_end)?;

        let is_org_admin = is_org_admin(principal);
        let (candidates, mut truncated) = self
            .repo
            .list_candidate_events_for_expansion(ListExpansionCandidatesParams {
                org_id: principal.org_id,
                space_id,
                scope,
                range_start,
                range_end,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await?;

        let mut occurrences: Vec<CalendarEventOccurrence> = Vec::new();
        for event in &candidates {
            let remaining = MAX_TOTAL_OCCURRENCES.saturating_sub(occurrences.len());
            if remaining == 0 {
                let (probe, _) =
                    expand_event_occurrences_bounded(event, range_start, range_end, 1)?;
                if !probe.is_empty() {
                    truncated = true;
                    break;
                }
                continue;
            }
            let per_event_cap = remaining.min(MAX_OCCURRENCES_PER_EVENT);
            let (expanded, event_truncated) =
                expand_event_occurrences_bounded(event, range_start, range_end, per_event_cap)?;
            if event_truncated {
                truncated = true;
            }
            occurrences.extend(expanded);
        }

        occurrences.sort_by(|a, b| {
            a.starts_at
                .cmp(&b.starts_at)
                .then_with(|| a.ends_at.cmp(&b.ends_at))
                .then_with(|| a.event_id.as_uuid().cmp(&b.event_id.as_uuid()))
        });

        let conflicts = detect_conflicts(&occurrences);

        Ok(FreeBusyResponse {
            space_id,
            range_start,
            range_end,
            occurrences,
            conflicts,
            truncated,
        })
    }

    /// Finds available working-hour free slots of `duration_minutes` within `[range_start, range_end)`.
    #[allow(clippy::too_many_arguments)]
    // reason: mirrors HTTP / tool free-slot scheduling parameters
    pub async fn find_free_slots(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        calendar_id: Option<CalendarId>,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
        duration_minutes: u32,
        timezone: Option<&str>,
        work_start_hour: u8,
        work_end_hour: u8,
        max_results: usize,
    ) -> Result<FindFreeSlotsResponse, AppError> {
        let scope = CalendarScope::resolve(calendar_id, None, false);
        self.find_free_slots_scoped(
            principal,
            space_id,
            scope,
            range_start,
            range_end,
            duration_minutes,
            timezone,
            work_start_hour,
            work_end_hour,
            max_results,
        )
        .await
    }

    /// Finds available working-hour free slots with multi-calendar visibility [`CalendarScope`].
    #[allow(clippy::too_many_arguments)]
    // reason: mirrors HTTP / tool free-slot scheduling parameters with multi-calendar scope
    pub async fn find_free_slots_scoped(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope: CalendarScope,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
        duration_minutes: u32,
        timezone: Option<&str>,
        work_start_hour: u8,
        work_end_hour: u8,
        max_results: usize,
    ) -> Result<FindFreeSlotsResponse, AppError> {
        validate_time_range(range_start, range_end)?;
        if !(1..=1_440).contains(&duration_minutes) {
            return Err(AppError::BadRequest(
                "duration_minutes must be between 1 and 1440".into(),
            ));
        }
        if work_start_hour >= work_end_hour || work_end_hour > 24 {
            return Err(AppError::BadRequest(
                "work_start_hour must be less than work_end_hour and work_end_hour <= 24".into(),
            ));
        }
        if !(1..=100).contains(&max_results) {
            return Err(AppError::BadRequest(
                "max_results must be between 1 and 100".into(),
            ));
        }

        let resolved_tz_name = self
            .resolve_query_timezone(principal, space_id, &scope, timezone)
            .await?;
        let tz = parse_timezone(&resolved_tz_name)?;

        let fb = self
            .freebusy_and_conflicts_scoped(principal, space_id, scope, range_start, range_end)
            .await?;
        let slots = compute_free_slots(
            &fb.occurrences,
            range_start,
            range_end,
            tz,
            duration_minutes,
            work_start_hour,
            work_end_hour,
            max_results,
        );

        Ok(FindFreeSlotsResponse {
            space_id,
            timezone: resolved_tz_name,
            duration_minutes,
            slots,
        })
    }

    /// Aggregates expanded event density into sparse daily or hourly buckets.
    #[allow(clippy::too_many_arguments)]
    // reason: mirrors HTTP / tool calendar density query parameters
    pub async fn compute_density(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        calendar_id: Option<CalendarId>,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
        granularity: CalendarDensityGranularity,
        timezone: Option<&str>,
    ) -> Result<CalendarDensityResponse, AppError> {
        let scope = CalendarScope::resolve(calendar_id, None, false);
        self.compute_density_scoped(
            principal,
            space_id,
            scope,
            range_start,
            range_end,
            granularity,
            timezone,
        )
        .await
    }

    /// Aggregates expanded event density with multi-calendar visibility [`CalendarScope`].
    #[allow(clippy::too_many_arguments)]
    // reason: mirrors HTTP / tool calendar density query parameters with multi-calendar scope
    pub async fn compute_density_scoped(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope: CalendarScope,
        range_start: DateTime<Utc>,
        range_end: DateTime<Utc>,
        granularity: CalendarDensityGranularity,
        timezone: Option<&str>,
    ) -> Result<CalendarDensityResponse, AppError> {
        validate_density_window(range_start, range_end, granularity)?;

        let resolved_tz_name = self
            .resolve_query_timezone(principal, space_id, &scope, timezone)
            .await?;
        let tz = parse_timezone(&resolved_tz_name)?;

        let fb = self
            .freebusy_and_conflicts_scoped(principal, space_id, scope, range_start, range_end)
            .await?;
        let computed =
            compute_density_buckets(&fb.occurrences, range_start, range_end, tz, granularity);

        Ok(CalendarDensityResponse {
            space_id,
            timezone: resolved_tz_name,
            granularity,
            range_start,
            range_end,
            total_occurrences: computed.total_occurrences,
            active_days: computed.active_days,
            buckets: computed.buckets,
            truncated: fb.truncated,
        })
    }

    async fn resolve_query_timezone(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope: &CalendarScope,
        timezone: Option<&str>,
    ) -> Result<String, AppError> {
        if let Some(tz_raw) = timezone.filter(|s| !s.trim().is_empty()) {
            return validate_timezone(Some(tz_raw));
        }
        if let CalendarScope::Single(cal_id) = scope {
            let cal = self.get_calendar(principal, *cal_id).await?;
            if cal.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "calendar '{cal_id}' does not belong to space '{space_id}'"
                )));
            }
            return Ok(cal.timezone);
        }
        let cals = self.list_calendars(principal, space_id).await?;
        Ok(cals
            .first()
            .map(|c| c.timezone.clone())
            .unwrap_or_else(|| DEFAULT_TIMEZONE.to_string()))
    }

    // ========================================================================
    // Search (for Global Search Hub)
    // ========================================================================

    /// Searches calendar events by title, description, or location using PG17 tsvector + escaped ILIKE.
    pub async fn search_events(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let Some(trimmed) = normalize_search_query(query) else {
            return Ok(Vec::new());
        };
        let effective_limit = normalize_search_limit(limit);
        let is_org_admin = is_org_admin(principal);

        self.repo
            .search_events(SearchEventsParams {
                org_id: principal.org_id,
                space_id,
                query: trimmed,
                limit: effective_limit,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await
    }
}

pub(crate) const fn is_org_admin(principal: &Principal) -> bool {
    matches!(principal.role, Role::Owner | Role::Admin)
}

pub(crate) fn validate_sync_interval_secs(secs: i32) -> Result<i32, AppError> {
    if !(MIN_SYNC_INTERVAL_SECS..=MAX_SYNC_INTERVAL_SECS).contains(&secs) {
        return Err(AppError::BadRequest(format!(
            "sync_interval_secs must be between {MIN_SYNC_INTERVAL_SECS} and {MAX_SYNC_INTERVAL_SECS}"
        )));
    }
    Ok(secs)
}

pub(crate) fn ensure_calendar_writable(calendar: &CalendarSummary) -> Result<(), AppError> {
    if calendar.read_only {
        return Err(AppError::Forbidden(format!(
            "calendar '{}' ({}) is read-only and cannot be modified directly",
            calendar.name, calendar.source_kind
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::dto::calendar::{CalendarSourceKind, CalendarSyncStatus};
    use fdbase_proto::{CalendarId, OrgId, SpaceId};

    use super::*;

    fn sample_calendar(read_only: bool, source_kind: CalendarSourceKind) -> CalendarSummary {
        let now = Utc::now();
        CalendarSummary {
            id: CalendarId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            name: "Holidays".to_string(),
            description: String::new(),
            color: "accent".to_string(),
            timezone: "UTC".to_string(),
            is_default: false,
            source_kind,
            read_only,
            is_visible: true,
            sync_status: CalendarSyncStatus::Ok,
            sync_interval_secs: 900,
            sync_url: Some("https://example.com/holidays.ics".to_string()),
            last_synced_at: None,
            last_sync_error: None,
            created_by: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn read_only_guard_rejects_mutations_with_forbidden() {
        let ro = sample_calendar(true, CalendarSourceKind::IcsSubscription);
        assert!(matches!(
            ensure_calendar_writable(&ro),
            Err(AppError::Forbidden(_))
        ));

        let rw = sample_calendar(false, CalendarSourceKind::Native);
        assert!(ensure_calendar_writable(&rw).is_ok());
    }

    #[test]
    fn sync_interval_validation_enforces_bounds() {
        assert!(matches!(
            validate_sync_interval_secs(59),
            Err(AppError::BadRequest(_))
        ));
        assert_eq!(validate_sync_interval_secs(60).ok(), Some(60));
        assert_eq!(validate_sync_interval_secs(900).ok(), Some(900));
        assert!(matches!(
            validate_sync_interval_secs(MAX_SYNC_INTERVAL_SECS + 1),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn calendar_scope_resolve_preserves_legacy_calendar_id_precedence() {
        let a = CalendarId::new();
        let b = CalendarId::new();
        assert_eq!(
            CalendarScope::resolve(Some(a), Some(vec![b]), true),
            CalendarScope::Single(a)
        );
        assert_eq!(
            CalendarScope::resolve(None, Some(vec![a, b]), false),
            CalendarScope::Multiple(vec![a, b])
        );
        assert_eq!(
            CalendarScope::resolve(None, None, false),
            CalendarScope::VisibleOnly
        );
        assert_eq!(
            CalendarScope::resolve(None, None, true),
            CalendarScope::AllInSpace
        );
    }
}
