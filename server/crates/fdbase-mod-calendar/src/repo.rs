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
use uuid::Uuid;

use crate::domain::{
    DEFAULT_LIST_LIMIT, MAX_EXPANSION_CANDIDATES, MAX_EXPORT_LIMIT, escape_ilike_pattern,
};
use crate::repo_events::{
    CALENDAR_SELECT_COLS, EVENT_SELECT_COLS, EVENT_SELECT_COLS_ALIASED, col,
    insert_event_with_executor, row_to_calendar_summary, row_to_event_summary,
};

/// Multi-calendar visibility scope for read queries (`events`, `freebusy`, `free-slots`, `density`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CalendarScope {
    /// Explicit single calendar ID filter (forces return even if `is_visible = FALSE`).
    Single(CalendarId),
    /// Explicit multi-calendar ID filter (forces return for listed IDs).
    Multiple(Vec<CalendarId>),
    /// Default space aggregation: only calendars with `is_visible = TRUE`.
    VisibleOnly,
    /// Space aggregation including hidden calendars (`include_hidden = true`).
    AllInSpace,
}

impl CalendarScope {
    /// Resolves query parameters `(calendar_id, calendar_ids, include_hidden)` into a
    /// canonical [`CalendarScope`]. Explicit `calendar_id` always takes precedence to preserve
    /// 100% backwards compatibility with legacy callers.
    #[must_use]
    pub fn resolve(
        calendar_id: Option<CalendarId>,
        calendar_ids: Option<Vec<CalendarId>>,
        include_hidden: bool,
    ) -> Self {
        if let Some(id) = calendar_id {
            return Self::Single(id);
        }
        if let Some(ids) = calendar_ids
            && !ids.is_empty()
        {
            return Self::Multiple(ids);
        }
        if include_hidden {
            Self::AllInSpace
        } else {
            Self::VisibleOnly
        }
    }

    fn bind_parts(&self) -> (Option<Vec<Uuid>>, bool) {
        match self {
            Self::Single(id) => (Some(vec![id.as_uuid()]), false),
            Self::Multiple(ids) => (Some(ids.iter().map(CalendarId::as_uuid).collect()), false),
            Self::VisibleOnly => (None, true),
            Self::AllInSpace => (None, false),
        }
    }
}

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
    pub(crate) is_visible: bool,
    pub(crate) sync_interval_secs: i32,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct ListEventsParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) scope: CalendarScope,
    pub(crate) range_start: Option<DateTime<Utc>>,
    pub(crate) range_end: Option<DateTime<Utc>>,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct ListExpansionCandidatesParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) scope: CalendarScope,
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
    pub(crate) recurrence_id: Option<&'a str>,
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
        let sql = format!(
            "SELECT {CALENDAR_SELECT_COLS}
             FROM calendar_calendars
             WHERE org_id = $1
               AND space_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))
             ORDER BY is_default DESC, created_at ASC
             LIMIT $5"
        );
        let rows = sqlx::query(&sql)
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
        let sql = format!(
            "SELECT {CALENDAR_SELECT_COLS}
             FROM calendar_calendars
             WHERE id = $1
               AND org_id = $2
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))"
        );
        let row = sqlx::query(&sql)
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
        let insert_sql = format!(
            "INSERT INTO calendar_calendars (
                 org_id, space_id, name, description, color, timezone, is_default, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)
             ON CONFLICT (space_id) WHERE is_default = TRUE DO NOTHING
             RETURNING {CALENDAR_SELECT_COLS}"
        );
        let inserted = sqlx::query(&insert_sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.name)
            .bind(params.description)
            .bind(params.color)
            .bind(params.timezone)
            .bind(params.created_by.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed ensuring default calendar: {err}"))
            })?;

        if let Some(row) = inserted {
            return row_to_calendar_summary(&row);
        }

        let select_sql = format!(
            "SELECT {CALENDAR_SELECT_COLS}
             FROM calendar_calendars
             WHERE org_id = $1
               AND space_id = $2
               AND is_default = TRUE
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $4
               ))
             ORDER BY created_at ASC
             LIMIT 1"
        );
        let existing = sqlx::query(&select_sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(is_org_admin)
            .bind(user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed fetching default calendar: {err}"))
            })?;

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
        let sql = format!(
            "INSERT INTO calendar_calendars (
                 org_id, space_id, name, description, color, timezone, is_default, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING {CALENDAR_SELECT_COLS}"
        );
        let row = sqlx::query(&sql)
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
        let sql = format!(
            "UPDATE calendar_calendars
             SET name = $1, description = $2, color = $3, timezone = $4,
                 is_visible = $5, sync_interval_secs = $6, updated_at = now()
             WHERE id = $7
               AND org_id = $8
               AND ($9::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_calendars.space_id AND sm.user_id = $10
               ))
             RETURNING {CALENDAR_SELECT_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.name)
            .bind(params.description)
            .bind(params.color)
            .bind(params.timezone)
            .bind(params.is_visible)
            .bind(params.sync_interval_secs)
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
        let (calendar_ids, visible_only) = params.scope.bind_parts();
        let sql = format!(
            "SELECT {EVENT_SELECT_COLS_ALIASED}
             FROM calendar_events e
             JOIN calendar_calendars c ON c.id = e.calendar_id
             WHERE e.org_id = $1
               AND e.space_id = $2
               AND e.source_deleted_at IS NULL
               AND ($3::UUID[] IS NULL OR e.calendar_id = ANY($3))
               AND (NOT $4::BOOLEAN OR c.is_visible = TRUE)
               AND ($5::TIMESTAMPTZ IS NULL OR e.ends_at > $5)
               AND ($6::TIMESTAMPTZ IS NULL OR e.starts_at < $6)
               AND ($7::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = e.space_id AND sm.user_id = $8
               ))
             ORDER BY e.starts_at ASC, e.created_at ASC
             LIMIT $9"
        );
        let rows = sqlx::query(&sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(calendar_ids)
            .bind(visible_only)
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
        let (calendar_ids, visible_only) = params.scope.bind_parts();
        let sql = format!(
            "SELECT {EVENT_SELECT_COLS_ALIASED}
             FROM calendar_events e
             JOIN calendar_calendars c ON c.id = e.calendar_id
             WHERE e.org_id = $1
               AND e.space_id = $2
               AND e.source_deleted_at IS NULL
               AND ($3::UUID[] IS NULL OR e.calendar_id = ANY($3))
               AND (NOT $4::BOOLEAN OR c.is_visible = TRUE)
               AND (
                   (e.rrule IS NOT NULL AND e.starts_at < $6)
                   OR (e.rrule IS NULL AND e.starts_at < $6 AND e.ends_at > $5)
               )
               AND ($7::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = e.space_id AND sm.user_id = $8
               ))
             ORDER BY e.starts_at ASC, e.created_at ASC
             LIMIT $9"
        );
        let rows = sqlx::query(&sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(calendar_ids)
            .bind(visible_only)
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
        let sql = format!(
            "SELECT {EVENT_SELECT_COLS}
             FROM calendar_events
             WHERE org_id = $1
               AND calendar_id = $2
               AND source_deleted_at IS NULL
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $4
               ))
             ORDER BY starts_at ASC, created_at ASC
             LIMIT $5"
        );
        let rows = sqlx::query(&sql)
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
        let sql = format!(
            "SELECT {EVENT_SELECT_COLS}
             FROM calendar_events
             WHERE id = $1
               AND org_id = $2
               AND source_deleted_at IS NULL
               AND ($3::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $4
               ))"
        );
        let row = sqlx::query(&sql)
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

        let sql = format!(
            "UPDATE calendar_events
             SET calendar_id = $1, title = $2, description = $3, location = $4,
                 starts_at = $5, ends_at = $6, all_day = $7,
                 timezone = $8, rrule = $9, status = $10,
                 transparency = $11, exdates_json = $12,
                 attendees_json = $13, linked_uris_json = $14,
                 updated_at = now()
             WHERE id = $15
               AND org_id = $16
               AND source_deleted_at IS NULL
               AND ($17::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = calendar_events.space_id AND sm.user_id = $18
               ))
             RETURNING {EVENT_SELECT_COLS}"
        );
        let row = sqlx::query(&sql)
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
               AND source_deleted_at IS NULL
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
        let sql = format!(
            r"SELECT {EVENT_SELECT_COLS}
              FROM calendar_events
              WHERE org_id = $1
                AND source_deleted_at IS NULL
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
              LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.map(|id| id.as_uuid()))
            .bind(params.query)
            .bind(params.limit)
            .bind(params.is_org_admin)
            .bind(params.user_id.as_uuid())
            .bind(ilike_pattern)
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed searching calendar events: {err}"))
            })?;

        rows.iter().map(row_to_event_summary).collect()
    }
}
