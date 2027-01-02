//! PostgreSQL 17 backed Calendar service: calendar CRUD, event CRUD, RRULE expansion,
//! free/busy conflict detection, free-slot finder, transactional RFC 5545 ICS import/export,
//! and full-text search with defense-in-depth Space RBAC.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::calendar::{
    CalendarDensityGranularity, CalendarDensityResponse, CalendarEventOccurrence,
    CalendarEventSummary, CalendarEventTransparency, CalendarSummary, CreateCalendarEventRequest,
    CreateCalendarRequest, FindFreeSlotsResponse, FreeBusyResponse, ImportIcsRequest,
    ImportIcsResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, Principal, Role, SpaceId,
};

use crate::density::{compute_density_buckets, validate_density_window};
use crate::domain::{
    DEFAULT_CALENDAR_COLOR, DEFAULT_TIMEZONE, MAX_OCCURRENCES_PER_EVENT, MAX_TOTAL_OCCURRENCES,
    normalize_search_limit, normalize_search_query, parse_timezone, validate_attendees,
    validate_calendar_description, validate_calendar_name, validate_color,
    validate_event_description, validate_event_location, validate_event_title, validate_exdates,
    validate_linked_uris, validate_time_range, validate_timezone,
};
use crate::ics::{export_calendar_ics, parse_ics_events, prepare_import_events_for_persistence};
use crate::repo::{
    CalendarRepo, InsertCalendarParams, InsertEventParams, ListEventsParams,
    ListExpansionCandidatesParams, SearchEventsParams, UpdateCalendarParams, UpdateEventParams,
};
use crate::repo_events::{insert_event_with_executor, upsert_event_by_external_uid_with_executor};
use crate::rrule::{
    compute_free_slots, detect_conflicts, expand_event_occurrences_bounded, validate_rrule,
};

struct ValidatedImportEvent {
    title: String,
    description: String,
    location: String,
    starts_at: DateTime<Utc>,
    ends_at: DateTime<Utc>,
    all_day: bool,
    timezone: String,
    rrule: Option<String>,
    status: CalendarEventStatus,
    transparency: CalendarEventTransparency,
    exdates: Vec<String>,
    attendees: Vec<String>,
    linked_uris: Vec<String>,
    external_uid: Option<String>,
}

/// PostgreSQL 17 Calendar service enforcing strict `org_id` + `space_id` tenant & RBAC isolation.
#[derive(Debug, Clone)]
pub struct CalendarService {
    repo: CalendarRepo,
}

impl CalendarService {
    /// Creates a new `CalendarService` backed by PostgreSQL 17.
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: CalendarRepo::new(db),
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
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

    /// Partially updates a calendar's metadata.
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

        let is_org_admin = is_org_admin(principal);
        self.repo
            .update_calendar(UpdateCalendarParams {
                org_id: principal.org_id,
                calendar_id,
                name: &name,
                description: &description,
                color: &color,
                timezone: &timezone,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await
    }

    /// Deletes a non-default calendar and cascades deletion to its events.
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
        if let (Some(start), Some(end)) = (range_start, range_end) {
            validate_time_range(start, end)?;
        }
        let is_org_admin = is_org_admin(principal);
        self.repo
            .list_events(ListEventsParams {
                org_id: principal.org_id,
                space_id,
                calendar_id,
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

    /// Creates a new calendar event after validating time range, RRULE, exdates, transparency,
    /// attendees, and linked URIs.
    pub async fn create_event(
        &self,
        principal: &Principal,
        req: CreateCalendarEventRequest,
    ) -> Result<CalendarEventSummary, AppError> {
        let calendar = self.get_calendar(principal, req.calendar_id).await?;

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
            created_by: principal.user_id,
        };

        self.repo.insert_event(&params).await
    }

    /// Partially updates a calendar event, supporting moving `calendar_id` within the same space
    /// and validating all modified fields.
    pub async fn update_event(
        &self,
        principal: &Principal,
        event_id: CalendarEventId,
        req: UpdateCalendarEventRequest,
    ) -> Result<CalendarEventSummary, AppError> {
        let existing = self.get_event(principal, event_id).await?;

        let calendar_id = match req.calendar_id {
            Some(target_cal_id) if target_cal_id != existing.calendar_id => {
                let target_cal = self.get_calendar(principal, target_cal_id).await?;
                if target_cal.org_id != existing.org_id || target_cal.space_id != existing.space_id
                {
                    return Err(AppError::BadRequest(
                        "target calendar must belong to the same space".into(),
                    ));
                }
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

    /// Deletes a calendar event strictly scoped to `principal.org_id` and space membership.
    pub async fn delete_event(
        &self,
        principal: &Principal,
        event_id: CalendarEventId,
    ) -> Result<(), AppError> {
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
        validate_time_range(range_start, range_end)?;

        let is_org_admin = is_org_admin(principal);
        let (candidates, mut truncated) = self
            .repo
            .list_candidate_events_for_expansion(ListExpansionCandidatesParams {
                org_id: principal.org_id,
                space_id,
                calendar_id,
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
                // Check if this remaining event would produce at least one occurrence.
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

        let resolved_tz_name = if let Some(tz_raw) = timezone.filter(|s| !s.trim().is_empty()) {
            validate_timezone(Some(tz_raw))?
        } else if let Some(cal_id) = calendar_id {
            let cal = self.get_calendar(principal, cal_id).await?;
            if cal.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "calendar '{cal_id}' does not belong to space '{space_id}'"
                )));
            }
            cal.timezone
        } else {
            let cals = self.list_calendars(principal, space_id).await?;
            cals.first()
                .map(|c| c.timezone.clone())
                .unwrap_or_else(|| DEFAULT_TIMEZONE.to_string())
        };
        let tz = parse_timezone(&resolved_tz_name)?;

        let fb = self
            .freebusy_and_conflicts(principal, space_id, calendar_id, range_start, range_end)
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

    /// Aggregates expanded event density into sparse daily or hourly buckets for heatmaps
    /// and external schedule-rhythm consumers.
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
        validate_density_window(range_start, range_end, granularity)?;

        let resolved_tz_name = if let Some(tz_raw) = timezone.filter(|s| !s.trim().is_empty()) {
            validate_timezone(Some(tz_raw))?
        } else if let Some(cal_id) = calendar_id {
            let cal = self.get_calendar(principal, cal_id).await?;
            if cal.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "calendar '{cal_id}' does not belong to space '{space_id}'"
                )));
            }
            cal.timezone
        } else {
            let cals = self.list_calendars(principal, space_id).await?;
            cals.first()
                .map(|c| c.timezone.clone())
                .unwrap_or_else(|| DEFAULT_TIMEZONE.to_string())
        };
        let tz = parse_timezone(&resolved_tz_name)?;

        let fb = self
            .freebusy_and_conflicts(principal, space_id, calendar_id, range_start, range_end)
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

    // ========================================================================
    // ICS Import & Export
    // ========================================================================

    /// Transactionally imports an RFC 5545 `.ics` document into `req.calendar_id`,
    /// validating all events up front before writing and upserting by `(calendar_id, external_uid)`.
    pub async fn import_ics(
        &self,
        principal: &Principal,
        req: ImportIcsRequest,
    ) -> Result<ImportIcsResponse, AppError> {
        let calendar = self.get_calendar(principal, req.calendar_id).await?;
        let parsed_events =
            prepare_import_events_for_persistence(parse_ics_events(&req.ics_content)?);

        // Pre-validate every parsed event before starting any SQL write.
        let mut validated = Vec::with_capacity(parsed_events.len());
        for parsed in parsed_events {
            let title = validate_event_title(&parsed.title)?;
            let description = validate_event_description(&parsed.description)?;
            let location = validate_event_location(&parsed.location)?;
            validate_time_range(parsed.starts_at, parsed.ends_at)?;
            let timezone = match validate_timezone(Some(&parsed.timezone)) {
                Ok(tz) => tz,
                Err(_) => {
                    tracing::warn!(
                        raw_timezone = %parsed.timezone,
                        fallback_timezone = %calendar.timezone,
                        "unrecognized imported event timezone, falling back to calendar timezone"
                    );
                    calendar.timezone.clone()
                }
            };
            let rrule = match parsed.rrule.as_deref() {
                Some(raw) if !raw.trim().is_empty() => Some(validate_rrule(raw)?),
                _ => None,
            };
            let exdates = validate_exdates(parsed.exdates)?;
            let attendees = validate_attendees(parsed.attendees)?;
            let linked_uris = validate_linked_uris(parsed.linked_uris)?;

            validated.push(ValidatedImportEvent {
                title,
                description,
                location,
                starts_at: parsed.starts_at,
                ends_at: parsed.ends_at,
                all_day: parsed.all_day,
                timezone,
                rrule,
                status: parsed.status,
                transparency: parsed.transparency,
                exdates,
                attendees,
                linked_uris,
                external_uid: parsed.external_uid,
            });
        }

        let mut tx =
            self.repo.db().pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed starting ICS import tx: {err}"))
            })?;

        let mut imported_count = 0usize;
        let mut updated_count = 0usize;
        let mut events = Vec::with_capacity(validated.len());

        for item in &validated {
            let params = InsertEventParams {
                calendar_id: calendar.id,
                org_id: principal.org_id,
                space_id: calendar.space_id,
                title: &item.title,
                description: &item.description,
                location: &item.location,
                starts_at: item.starts_at,
                ends_at: item.ends_at,
                all_day: item.all_day,
                timezone: &item.timezone,
                rrule: item.rrule.as_deref(),
                status: item.status,
                transparency: item.transparency,
                exdates: &item.exdates,
                attendees: &item.attendees,
                linked_uris: &item.linked_uris,
                external_uid: item.external_uid.as_deref(),
                created_by: principal.user_id,
            };

            if params.external_uid.is_some() {
                let (summary, was_inserted) =
                    upsert_event_by_external_uid_with_executor(&mut *tx, &params).await?;
                if was_inserted {
                    imported_count += 1;
                } else {
                    updated_count += 1;
                }
                events.push(summary);
            } else {
                let summary = insert_event_with_executor(&mut *tx, &params).await?;
                imported_count += 1;
                events.push(summary);
            }
        }

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing ICS import tx: {err}")))?;

        Ok(ImportIcsResponse {
            imported_count,
            updated_count,
            events,
        })
    }

    /// Exports a calendar and its events (bounded to 5,000) as RFC 5545 `.ics` text.
    pub async fn export_ics(
        &self,
        principal: &Principal,
        calendar_id: CalendarId,
    ) -> Result<(CalendarSummary, String), AppError> {
        let calendar = self.get_calendar(principal, calendar_id).await?;
        let is_org_admin = is_org_admin(principal);
        let events = self
            .repo
            .list_events_for_calendar_export(
                principal.org_id,
                calendar_id,
                is_org_admin,
                principal.user_id,
            )
            .await?;
        let ics = export_calendar_ics(&calendar, &events);
        Ok((calendar, ics))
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

const fn is_org_admin(principal: &Principal) -> bool {
    matches!(principal.role, Role::Owner | Role::Admin)
}
