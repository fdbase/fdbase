//! PostgreSQL 17 repository queries and row mappers for `calendar_calendars` and `calendar_events`.
//!
//! Strictly owns `calendar_*` tables plus read-only kernel `spaces` / `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::calendar::{CalendarEventSummary, CalendarSummary};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, OrgId, SpaceId, UserId,
};
use serde_json::Value as JsonValue;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::DEFAULT_LIST_LIMIT;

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
    pub(crate) attendees: &'a [String],
    pub(crate) linked_uris: &'a [String],
    pub(crate) external_uid: Option<&'a str>,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateEventParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) event_id: CalendarEventId,
    pub(crate) title: &'a str,
    pub(crate) description: &'a str,
    pub(crate) location: &'a str,
    pub(crate) starts_at: DateTime<Utc>,
    pub(crate) ends_at: DateTime<Utc>,
    pub(crate) all_day: bool,
    pub(crate) timezone: &'a str,
    pub(crate) rrule: Option<&'a str>,
    pub(crate) status: CalendarEventStatus,
    pub(crate) attendees: &'a [String],
    pub(crate) linked_uris: &'a [String],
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

    pub(crate) async fn ensure_space_in_org(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed checking space ownership: {err}"))
                })?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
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
    ) -> Result<CalendarSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, org_id, space_id, name, description, color, timezone, is_default,
                    created_by, created_at, updated_at
             FROM calendar_calendars
             WHERE id = $1 AND org_id = $2",
        )
        .bind(calendar_id.as_uuid())
        .bind(org_id.as_uuid())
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
             WHERE id = $5 AND org_id = $6
             RETURNING id, org_id, space_id, name, description, color, timezone, is_default,
                       created_by, created_at, updated_at",
        )
        .bind(params.name)
        .bind(params.description)
        .bind(params.color)
        .bind(params.timezone)
        .bind(params.calendar_id.as_uuid())
        .bind(params.org_id.as_uuid())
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
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM calendar_calendars WHERE id = $1 AND org_id = $2")
            .bind(calendar_id.as_uuid())
            .bind(org_id.as_uuid())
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
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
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
        .bind(DEFAULT_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed listing calendar expansion candidates: {err}"
            ))
        })?;

        rows.iter().map(row_to_event_summary).collect()
    }

    pub(crate) async fn list_events_for_calendar_export(
        &self,
        org_id: OrgId,
        calendar_id: CalendarId,
    ) -> Result<Vec<CalendarEventSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE org_id = $1 AND calendar_id = $2
             ORDER BY starts_at ASC, created_at ASC
             LIMIT $3",
        )
        .bind(org_id.as_uuid())
        .bind(calendar_id.as_uuid())
        .bind(DEFAULT_LIST_LIMIT)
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
    ) -> Result<CalendarEventSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
                    attendees_json, linked_uris_json, external_uid,
                    created_by, created_at, updated_at
             FROM calendar_events
             WHERE id = $1 AND org_id = $2",
        )
        .bind(event_id.as_uuid())
        .bind(org_id.as_uuid())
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
        let attendees_json = serde_json::to_value(params.attendees)
            .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
        let linked_uris_json = serde_json::to_value(params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let row = sqlx::query(
            "INSERT INTO calendar_events (
                 calendar_id, org_id, space_id, title, description, location,
                 starts_at, ends_at, all_day, timezone, rrule, status,
                 attendees_json, linked_uris_json, external_uid, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
             RETURNING id, calendar_id, org_id, space_id, title, description, location,
                       starts_at, ends_at, all_day, timezone, rrule, status,
                       attendees_json, linked_uris_json, external_uid,
                       created_by, created_at, updated_at",
        )
        .bind(params.calendar_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.title)
        .bind(params.description)
        .bind(params.location)
        .bind(params.starts_at)
        .bind(params.ends_at)
        .bind(params.all_day)
        .bind(params.timezone)
        .bind(params.rrule)
        .bind(params.status.as_str())
        .bind(attendees_json)
        .bind(linked_uris_json)
        .bind(params.external_uid)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating calendar event: {err}")))?;

        row_to_event_summary(&row)
    }

    pub(crate) async fn upsert_event_by_external_uid(
        &self,
        params: &InsertEventParams<'_>,
    ) -> Result<(CalendarEventSummary, bool), AppError> {
        let attendees_json = serde_json::to_value(params.attendees)
            .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
        let linked_uris_json = serde_json::to_value(params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let row = sqlx::query(
            "INSERT INTO calendar_events (
                 calendar_id, org_id, space_id, title, description, location,
                 starts_at, ends_at, all_day, timezone, rrule, status,
                 attendees_json, linked_uris_json, external_uid, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
             ON CONFLICT (calendar_id, external_uid) WHERE external_uid IS NOT NULL
             DO UPDATE SET
                 title = EXCLUDED.title,
                 description = EXCLUDED.description,
                 location = EXCLUDED.location,
                 starts_at = EXCLUDED.starts_at,
                 ends_at = EXCLUDED.ends_at,
                 all_day = EXCLUDED.all_day,
                 timezone = EXCLUDED.timezone,
                 rrule = EXCLUDED.rrule,
                 status = EXCLUDED.status,
                 attendees_json = EXCLUDED.attendees_json,
                 updated_at = now()
             RETURNING id, calendar_id, org_id, space_id, title, description, location,
                       starts_at, ends_at, all_day, timezone, rrule, status,
                       attendees_json, linked_uris_json, external_uid,
                       created_by, created_at, updated_at,
                       (xmax = 0) AS inserted",
        )
        .bind(params.calendar_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.title)
        .bind(params.description)
        .bind(params.location)
        .bind(params.starts_at)
        .bind(params.ends_at)
        .bind(params.all_day)
        .bind(params.timezone)
        .bind(params.rrule)
        .bind(params.status.as_str())
        .bind(attendees_json)
        .bind(linked_uris_json)
        .bind(params.external_uid)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed upserting ICS event: {err}")))?;

        let inserted: bool = col(&row, "calendar_events", "inserted")?;
        Ok((row_to_event_summary(&row)?, inserted))
    }

    pub(crate) async fn update_event(
        &self,
        params: &UpdateEventParams<'_>,
    ) -> Result<CalendarEventSummary, AppError> {
        let attendees_json = serde_json::to_value(params.attendees)
            .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
        let linked_uris_json = serde_json::to_value(params.linked_uris)
            .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

        let row = sqlx::query(
            "UPDATE calendar_events
             SET title = $1, description = $2, location = $3,
                 starts_at = $4, ends_at = $5, all_day = $6,
                 timezone = $7, rrule = $8, status = $9,
                 attendees_json = $10, linked_uris_json = $11,
                 updated_at = now()
             WHERE id = $12 AND org_id = $13
             RETURNING id, calendar_id, org_id, space_id, title, description, location,
                       starts_at, ends_at, all_day, timezone, rrule, status,
                       attendees_json, linked_uris_json, external_uid,
                       created_by, created_at, updated_at",
        )
        .bind(params.title)
        .bind(params.description)
        .bind(params.location)
        .bind(params.starts_at)
        .bind(params.ends_at)
        .bind(params.all_day)
        .bind(params.timezone)
        .bind(params.rrule)
        .bind(params.status.as_str())
        .bind(attendees_json)
        .bind(linked_uris_json)
        .bind(params.event_id.as_uuid())
        .bind(params.org_id.as_uuid())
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
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM calendar_events WHERE id = $1 AND org_id = $2")
            .bind(event_id.as_uuid())
            .bind(org_id.as_uuid())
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
        let rows = sqlx::query(
            "SELECT id, calendar_id, org_id, space_id, title, description, location,
                    starts_at, ends_at, all_day, timezone, rrule, status,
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
                   OR title ILIKE '%' || $3 || '%'
                   OR description ILIKE '%' || $3 || '%'
                   OR location ILIKE '%' || $3 || '%'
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
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed searching calendar events: {err}")))?;

        rows.iter().map(row_to_event_summary).collect()
    }
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|err| AppError::Internal(format!("invalid {table}.{name}: {err}")))
}

fn row_to_calendar_summary(row: &PgRow) -> Result<CalendarSummary, AppError> {
    Ok(CalendarSummary {
        id: CalendarId::from_uuid(col(row, "calendar_calendars", "id")?),
        org_id: OrgId::from_uuid(col(row, "calendar_calendars", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "calendar_calendars", "space_id")?),
        name: col(row, "calendar_calendars", "name")?,
        description: col(row, "calendar_calendars", "description")?,
        color: col(row, "calendar_calendars", "color")?,
        timezone: col(row, "calendar_calendars", "timezone")?,
        is_default: col(row, "calendar_calendars", "is_default")?,
        created_by: col::<Option<Uuid>>(row, "calendar_calendars", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "calendar_calendars", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "calendar_calendars", "updated_at")?,
    })
}

fn row_to_event_summary(row: &PgRow) -> Result<CalendarEventSummary, AppError> {
    let status_raw: String = col(row, "calendar_events", "status")?;
    let attendees_json: JsonValue = col(row, "calendar_events", "attendees_json")?;
    let linked_uris_json: JsonValue = col(row, "calendar_events", "linked_uris_json")?;

    let attendees: Vec<String> = serde_json::from_value(attendees_json).map_err(|err| {
        AppError::Internal(format!("invalid calendar_events.attendees_json: {err}"))
    })?;
    let linked_uris: Vec<String> = serde_json::from_value(linked_uris_json).map_err(|err| {
        AppError::Internal(format!("invalid calendar_events.linked_uris_json: {err}"))
    })?;

    Ok(CalendarEventSummary {
        id: CalendarEventId::from_uuid(col(row, "calendar_events", "id")?),
        calendar_id: CalendarId::from_uuid(col(row, "calendar_events", "calendar_id")?),
        org_id: OrgId::from_uuid(col(row, "calendar_events", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "calendar_events", "space_id")?),
        title: col(row, "calendar_events", "title")?,
        description: col(row, "calendar_events", "description")?,
        location: col(row, "calendar_events", "location")?,
        starts_at: col::<DateTime<Utc>>(row, "calendar_events", "starts_at")?,
        ends_at: col::<DateTime<Utc>>(row, "calendar_events", "ends_at")?,
        all_day: col(row, "calendar_events", "all_day")?,
        timezone: col(row, "calendar_events", "timezone")?,
        rrule: col(row, "calendar_events", "rrule")?,
        status: status_raw.parse::<CalendarEventStatus>()?,
        attendees,
        linked_uris,
        external_uid: col(row, "calendar_events", "external_uid")?,
        created_by: col::<Option<Uuid>>(row, "calendar_events", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "calendar_events", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "calendar_events", "updated_at")?,
    })
}
