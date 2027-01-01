//! Event write executors and PostgreSQL row mappers for `fdbase-mod-calendar`.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarEventTransparency, CalendarSummary,
};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, OrgId, SpaceId, UserId,
};
use serde_json::Value as JsonValue;
use sqlx::postgres::PgRow;
use sqlx::{Decode, PgExecutor, Postgres, Row, Type};
use uuid::Uuid;

use crate::repo::InsertEventParams;

pub(crate) async fn insert_event_with_executor<'e, E>(
    executor: E,
    params: &InsertEventParams<'_>,
) -> Result<CalendarEventSummary, AppError>
where
    E: PgExecutor<'e>,
{
    let exdates_json = serde_json::to_value(params.exdates)
        .map_err(|err| AppError::Internal(format!("failed serializing exdates: {err}")))?;
    let attendees_json = serde_json::to_value(params.attendees)
        .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
    let linked_uris_json = serde_json::to_value(params.linked_uris)
        .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

    let row = sqlx::query(
        "INSERT INTO calendar_events (
             calendar_id, org_id, space_id, title, description, location,
             starts_at, ends_at, all_day, timezone, rrule, status,
             transparency, exdates_json,
             attendees_json, linked_uris_json, external_uid, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         RETURNING id, calendar_id, org_id, space_id, title, description, location,
                   starts_at, ends_at, all_day, timezone, rrule, status,
                   transparency, exdates_json,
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
    .bind(params.transparency.as_str())
    .bind(exdates_json)
    .bind(attendees_json)
    .bind(linked_uris_json)
    .bind(params.external_uid)
    .bind(params.created_by.as_uuid())
    .fetch_one(executor)
    .await
    .map_err(|err| AppError::Internal(format!("failed creating calendar event: {err}")))?;

    row_to_event_summary(&row)
}

pub(crate) async fn upsert_event_by_external_uid_with_executor<'e, E>(
    executor: E,
    params: &InsertEventParams<'_>,
) -> Result<(CalendarEventSummary, bool), AppError>
where
    E: PgExecutor<'e>,
{
    let exdates_json = serde_json::to_value(params.exdates)
        .map_err(|err| AppError::Internal(format!("failed serializing exdates: {err}")))?;
    let attendees_json = serde_json::to_value(params.attendees)
        .map_err(|err| AppError::Internal(format!("failed serializing attendees: {err}")))?;
    let linked_uris_json = serde_json::to_value(params.linked_uris)
        .map_err(|err| AppError::Internal(format!("failed serializing linked_uris: {err}")))?;

    let row = sqlx::query(
        "INSERT INTO calendar_events (
             calendar_id, org_id, space_id, title, description, location,
             starts_at, ends_at, all_day, timezone, rrule, status,
             transparency, exdates_json,
             attendees_json, linked_uris_json, external_uid, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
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
             transparency = EXCLUDED.transparency,
             exdates_json = EXCLUDED.exdates_json,
             attendees_json = EXCLUDED.attendees_json,
             linked_uris_json = EXCLUDED.linked_uris_json,
             updated_at = now()
         RETURNING id, calendar_id, org_id, space_id, title, description, location,
                   starts_at, ends_at, all_day, timezone, rrule, status,
                   transparency, exdates_json,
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
    .bind(params.transparency.as_str())
    .bind(exdates_json)
    .bind(attendees_json)
    .bind(linked_uris_json)
    .bind(params.external_uid)
    .bind(params.created_by.as_uuid())
    .fetch_one(executor)
    .await
    .map_err(|err| AppError::Internal(format!("failed upserting ICS event: {err}")))?;

    let inserted: bool = col(&row, "calendar_events", "inserted")?;
    Ok((row_to_event_summary(&row)?, inserted))
}

pub(crate) fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|err| AppError::Internal(format!("invalid {table}.{name}: {err}")))
}

pub(crate) fn row_to_calendar_summary(row: &PgRow) -> Result<CalendarSummary, AppError> {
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

pub(crate) fn row_to_event_summary(row: &PgRow) -> Result<CalendarEventSummary, AppError> {
    let status_raw: String = col(row, "calendar_events", "status")?;
    let transparency_raw: String = col(row, "calendar_events", "transparency")?;
    let exdates_json: JsonValue = col(row, "calendar_events", "exdates_json")?;
    let attendees_json: JsonValue = col(row, "calendar_events", "attendees_json")?;
    let linked_uris_json: JsonValue = col(row, "calendar_events", "linked_uris_json")?;

    let exdates: Vec<String> = serde_json::from_value(exdates_json).map_err(|err| {
        AppError::Internal(format!("invalid calendar_events.exdates_json: {err}"))
    })?;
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
        transparency: transparency_raw.parse::<CalendarEventTransparency>()?,
        exdates,
        attendees,
        linked_uris,
        external_uid: col(row, "calendar_events", "external_uid")?,
        created_by: col::<Option<Uuid>>(row, "calendar_events", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "calendar_events", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "calendar_events", "updated_at")?,
    })
}
