//! PostgreSQL 17 repository queries for `calendar_calendars` and `calendar_events`.
//!
//! Strictly owns `calendar_*` tables plus read-only kernel `spaces` / `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarEventTransparency, CalendarSummary,
};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, OrgId, SpaceId, UserId,
};

use crate::domain::{
    DEFAULT_LIST_LIMIT, MAX_EXPANSION_CANDIDATES, MAX_EXPORT_LIMIT, escape_ilike_pattern,
};
use crate::repo_events::{
    col, insert_event_with_executor, row_to_calendar_summary, row_to_event_summary,
};

#[derive(Debug, Clone, Copy)]
pub(crate) struct InsertCalendarParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) name: &'a str,
    pub(crate) description: &'a str,
    pub(crate) color: &'a str,
    pub(crate) timezone: &'a str,
    pub(crate) is_default: bool,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct UpdateCalendarParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) calendar_id: CalendarId,
    pub(crate) name: &'a str,
    pub(crate) description: &'a str,
    pub(crate) color: &'a str,
    pub(crate) timezone: &'a str,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ListEventsParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) calendar_id: Option<CalendarId>,
    pub(crate) range_start: Option<DateTime<Utc>>,
    pub(crate) range_end: Option<DateTime<Utc>>,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ListExpansionCandidatesParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) calendar_id: Option<CalendarId>,
    pub(crate) range_start: DateTime<Utc>,
    pub(crate) range_end: DateTime<Utc>,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertEventParams<'a> {
    pub(crate) calendar_id: CalendarId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) title: &'a str,
    pub(crate) description: &'a str,
    pub(crate) location: &'a str,
    pub(crate) starts_at: DateTime<Utc>,
    pub(crate) ends_at: DateTime<Utc>,
    pub(crate) all_day: bool,
    pub(crate) timezone: &'a str,
    pub(crate) rrule: Option<&'a str>,
    pub(crate) status: CalendarEventStatus,
    pub(crate) transparency: CalendarEventTransparency,
    pub(crate) exdates: &'a [String],
    pub(crate) attendees: &'a [String],
    pub(crate) linked_uris: &'a [String],
    pub(crate) external_uid: Option<&'a str>,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateEventParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) event_id: CalendarEventId,
    pub(crate) calendar_id: CalendarId,
    pub(crate) title: &'a str,
    pub(crate) description: &'a str,
    pub(crate) location: &'a str,
    pub(crate) starts_at: DateTime<Utc>,
    pub(crate) ends_at: DateTime<Utc>,
    pub(crate) all_day: bool,
    pub(crate) timezone: &'a str,
    pub(crate) rrule: Option<&'a str>,
    pub(crate) status: CalendarEventStatus,
    pub(crate) transparency: CalendarEventTransparency,
    pub(crate) exdates: &'a [String],
    pub(crate) attendees: &'a [String],
    pub(crate) linked_uris: &'a [String],
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct SearchEventsParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

/// PostgreSQL 17 repository for `calendar_calendars` and `calendar_events`.
#[derive(Debug, Clone)]
pub(crate) struct CalendarRepo {
    db: DbPool,
}

impl CalendarRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    // ---- Ownership & Membership Guards ----

    pub(crate) async fn ensure_space_accessible(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<(), AppError> {
        let row = sqlx::query(
            "SELECT
                 TRUE AS space_exists,
                 ($3::BOOLEAN OR EXISTS (
                     SELECT 1 FROM space_members sm
                     WHERE sm.space_id = spaces.id AND sm.user_id = $4
                 )) AS has_access
             FROM spaces
             WHERE id = $1 AND org_id = $2",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking space ownership: {err}")))?;

        let Some(row) = row else {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        };
        let has_access: bool = col(&row, "spaces", "has_access")?;
        if !has_access {
            return Err(AppError::Forbidden(format!(
                "user does not have access to space '{space_id}'"
            )));
        }
        Ok(())
    }

    // ---- Calendars ----

    pub(crate) async fn list_calendars(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<Vec<CalendarSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, org_id, space_id, name, description, color, timezone, is_default,
                    created_by, created_at, updated_at
             FROM calendar_calendars
             WHERE org_id = $1
               AND space_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))
             ORDER BY is_default DESC, created_at ASC
             LIMIT $5",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .bind(DEFAULT_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing calendars: {err}")))?;

        rows.iter().map(row_to_calendar_summary).collect()
    }

    pub(crate) async fn get_calendar(
        &self,
        org_id: OrgId,
        calendar_id: CalendarId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<CalendarSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, org_id, space_id, name, description, color, timezone, is_default,
                    created_by, created_at, updated_at
             FROM calendar_calendars
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))",
        )
        .bind(calendar_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching calendar: {err}")))?;

        match row {
            Some(r) => row_to_calendar_summary(&r),
            None => Err(AppError::NotFound(format!(
                "calendar '{calendar_id}' not found"
            ))),
        }
    }

    pub(crate) async fn ensure_default_calendar(
        &self,
        params: InsertCalendarParams<'_>,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<CalendarSummary, AppError> {
        let inserted = sqlx::query(
            "INSERT INTO calendar_calendars (
                 org_id, space_id, name, description, color, timezone, is_default, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)
             ON CONFLICT (space_id) WHERE is_default = TRUE DO NOTHING
             RETURNING id, org_id, space_id, name, description, color, timezone, is_default,
                       created_by, created_at, updated_at",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.name)
        .bind(params.description)
        .bind(params.color)
        .bind(params.timezone)
        .bind(params.created_by.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed ensuring default calendar: {err}")))?;

        if let Some(row) = inserted {
            return row_to_calendar_summary(&row);
        }

        let existing = sqlx::query(
            "SELECT id, org_id, space_id, name, description, color, timezone, is_default,
                    created_by, created_at, updated_at
             FROM calendar_calendars
             WHERE org_id = $1
               AND space_id = $2
               AND is_default = TRUE
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))
             ORDER BY created_at ASC
             LIMIT 1",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching default calendar: {err}")))?;

        match existing {
            Some(row) => row_to_calendar_summary(&row),
            None => Err(AppError::NotFound(format!(
                "default calendar for space '{}' not found",
                params.space_id
            ))),
        }
    }

    pub(crate) async fn insert_calendar(
        &self,
        params: InsertCalendarParams<'_>,
    ) -> Result<CalendarSummary, AppError> {
        let row = sqlx::query(
            "INSERT INTO calendar_calendars (
                 org_id, space_id, name, description, color, timezone, is_default, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, org_id, space_id, name, description, color, timezone, is_default,
                       created_by, created_at, updated_at",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.name)
        .bind(params.description)
        .bind(params.color)
        .bind(params.timezone)
        .bind(params.is_default)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating calendar: {err}")))?;

        row_to_calendar_summary(&row)
    }

    pub(crate) async fn update_calendar(
        &self,
        params: UpdateCalendarParams<'_>,
    ) -> Result<CalendarSummary, AppError> {
        let row = sqlx::query(
            "UPDATE calendar_calendars
             SET name = $1, description = $2, color = $3, timezone = $4, updated_at = now()
             WHERE id = $5
               AND org_id = $6
               AND ($7::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $8
               ))
             RETURNING id, org_id, space_id, name, description, color, timezone, is_default,
                       created_by, created_at, updated_at",
        )
        .bind(params.name)
        .bind(params.description)
        .bind(params.color)
        .bind(params.timezone)
        .bind(params.calendar_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.is_org_admin)
        .bind(params.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating calendar: {err}")))?;

        match row {
            Some(r) => row_to_calendar_summary(&r),
            None => Err(AppError::NotFound(format!(
                "calendar '{}' not found",
                params.calendar_id
            ))),
        }
    }

    pub(crate) async fn delete_calendar(
        &self,
        org_id: OrgId,
        calendar_id: CalendarId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<(), AppError> {
        let res = sqlx::query(
            "DELETE FROM calendar_calendars
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))",
        )
        .bind(calendar_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed deleting calendar: {err}")))?;

        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "calendar '{calendar_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Events ----

    pub(crate) async fn list_events(
        &self,
        params: ListEventsParams,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    transparency, exdates_json,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE org_id = $1
               AND space_id = $2
               AND ($3::UUID IS NULL OR calendar_id = $3)
               AND ($4::TIMESTAMPTZ IS NULL OR ends_at > $4)
               AND ($5::TIMESTAMPTZ IS NULL OR starts_at < $5)
               AND ($6::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $7
               ))
             ORDER BY starts_at ASC, created_at ASC
             LIMIT $8",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.calendar_id.map(|id| id.as_uuid()))
        .bind(params.range_start)
        .bind(params.range_end)
        .bind(params.is_org_admin)
        .bind(params.user_id.as_uuid())
        .bind(DEFAULT_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing calendar events: {err}")))?;

        rows.iter().map(row_to_event_summary).collect()
    }

    pub(crate) async fn list_candidate_events_for_expansion(
        &self,
        params: ListExpansionCandidatesParams,
    ) -> Result<(Vec<CalendarEventSummary>, bool), AppError> {
        let fetch_limit = MAX_EXPANSION_CANDIDATES + 1;
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    transparency, exdates_json,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE org_id = $1
               AND space_id = $2
               AND ($3::UUID IS NULL OR calendar_id = $3)
               AND (
                   (rrule IS NOT NULL AND starts_at < $5)
                   OR (rrule IS NULL AND starts_at < $5 AND ends_at > $4)
               )
               AND ($6::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $7
               ))
             ORDER BY starts_at ASC, created_at ASC
             LIMIT $8",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.calendar_id.map(|id| id.as_uuid()))
        .bind(params.range_start)
        .bind(params.range_end)
        .bind(params.is_org_admin)
        .bind(params.user_id.as_uuid())
        .bind(fetch_limit)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed listing calendar expansion candidates: {err}"
            ))
        })?;

        let cap = usize::try_from(MAX_EXPANSION_CANDIDATES).unwrap_or(2_000);
        let truncated = rows.len() > cap;
        let events = rows
            .iter()
            .take(cap)
            .map(row_to_event_summary)
            .collect::<Result<Vec<_>, _>>()?;
        Ok((events, truncated))
    }

    pub(crate) async fn list_events_for_calendar_export(
        &self,
        org_id: OrgId,
        calendar_id: CalendarId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    transparency, exdates_json,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE org_id = $1
               AND calendar_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $4
               ))
             ORDER BY starts_at ASC, created_at ASC
             LIMIT $5",
        )
        .bind(org_id.as_uuid())
        .bind(calendar_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .bind(MAX_EXPORT_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed listing events for ICS export: {err}"))
        })?;

        rows.iter().map(row_to_event_summary).collect()
    }

    pub(crate) async fn get_event(
        &self,
        org_id: OrgId,
        event_id: CalendarEventId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<CalendarEventSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    transparency, exdates_json,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $4
               ))",
        )
        .bind(event_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching calendar event: {err}")))?;

        match row {
            Some(r) => row_to_event_summary(&r),
            None => Err(AppError::NotFound(format!(
                "calendar event '{event_id}' not found"
            ))),
        }
    }

    pub(crate) async fn insert_event(
        &self,
        params: &InsertEventParams<'_>,
    ) -> Result<CalendarEventSummary, AppError> {
        insert_event_with_executor(self.db.pool(), params).await
    }

    pub(crate) async fn update_event(
        &self,
        params: &UpdateEventParams<'_>,
    ) -> Result<CalendarEventSummary, AppError> {
        let exdates_json = serde_json::to_value(params.exdates)
            .map_err(|err| AppError::Internal(format!("failed serializing exdates: {err}")))?;
        let attendees_json = serde_json::to_value(params.attendees)
            .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
        let linked_uris_json = serde_json::to_value(params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let row = sqlx::query(
            "UPDATE calendar_events
             SET calendar_id = $1, title = $2, description = $3, location = $4,
                 starts_at = $5, ends_at = $6, all_day = $7,
                 timezone = $8, rrule = $9, status = $10,
                 transparency = $11, exdates_json = $12,
                 attendees_json = $13, linked_uris_json = $14,
                 updated_at = now()
             WHERE id = $15
               AND org_id = $16
               AND ($17::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $18
               ))
             RETURNING id, calendar_id, org_id, space_id, title, description, location,
                       starts_at, ends_at, all_day, timezone, rrule, status,
                       transparency, exdates_json,
                       attendees_json, linked_uris_json, external_uid,
                       created_by, created_at, updated_at",
        )
        .bind(params.calendar_id.as_uuid())
        .bind(params.title)
        .bind(params.description)
        .bind(params.location)
        .bind(params.starts_at)
        .bind(params.ends_at)
        .bind(params.all_day)
        .bind(params.timezone)
        .bind(params.rrule)
        .bind(params.status.as_str())
        .bind(params.transparency.as_str())
        .bind(exdates_json)
        .bind(attendees_json)
        .bind(linked_uris_json)
        .bind(params.event_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.is_org_admin)
        .bind(params.user_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating calendar event: {err}")))?;

        match row {
            Some(r) => row_to_event_summary(&r),
            None => Err(AppError::NotFound(format!(
                "calendar event '{}' not found",
                params.event_id
            ))),
        }
    }

    pub(crate) async fn delete_event(
        &self,
        org_id: OrgId,
        event_id: CalendarEventId,
        is_org_admin: bool,
        user_id: UserId,
    ) -> Result<(), AppError> {
        let res = sqlx::query(
            "DELETE FROM calendar_events
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $4
               ))",
        )
        .bind(event_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(is_org_admin)
        .bind(user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed deleting calendar event: {err}")))?;

        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "calendar event '{event_id}' not found"
            )));
        }
        Ok(())
    }

    pub(crate) async fn search_events(
        &self,
        params: SearchEventsParams<'_>,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let ilike_pattern = format!("%{}%", escape_ilike_pattern(params.query));
        let rows = sqlx::query(
            r"SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    transparency, exdates_json,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE org_id = $1
               AND ($2::UUID IS NULL OR space_id = $2)
               AND ($5::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $6
               ))
               AND (
                   to_tsvector(
                       'simple',
                       coalesce(title, '') || ' ' || coalesce(description, '') || ' ' || coalesce(location, '')
                   ) @@ plainto_tsquery('simple', $3)
                   OR title ILIKE $7 ESCAPE '\'
                   OR description ILIKE $7 ESCAPE '\'
                   OR location ILIKE $7 ESCAPE '\'
               )
             ORDER BY starts_at DESC, updated_at DESC
             LIMIT $4",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.map(|id| id.as_uuid()))
        .bind(params.query)
        .bind(params.limit)
        .bind(params.is_org_admin)
        .bind(params.user_id.as_uuid())
        .bind(ilike_pattern)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed searching calendar events: {err}")))?;

        rows.iter().map(row_to_event_summary).collect()
    }
}
