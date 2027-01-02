//! L1 cross-module calendar bridge coordinators (ADR-0011 P4):
//! - `POST /api/v1/calendar/events/{event_id}/start-meeting` (`core.calendar` <-> `core.meetings`)
//! - `POST /api/v1/calendar/tables/{table_id}/project` (`core.calendar` <-> `core.tables`)
//!
//! Strictly enforces `no-cross-mod-dep`: all cross-module orchestration lives in L1
//! `fdbase-server`, calling `services.calendar`, `services.meetings`, and `services.tables`
//! through their public service boundaries and `fdbase_calendar_sync::compute_sync_plan`.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, TimeZone, Utc};
use fdbase_calendar_sync::{
    CanonicalEvent, DeltaBatch, DeltaMode, SyncStateStore, compute_sync_plan,
};
use fdbase_mod_calendar::domain::{
    DEFAULT_CALENDAR_COLOR, DEFAULT_TIMEZONE, MAX_EVENT_DESC_LEN, MAX_EVENT_TITLE_LEN,
    MAX_LINKED_URIS, validate_calendar_description, validate_calendar_name, validate_color,
};
use fdbase_proto::dto::calendar::{
    CalendarEventTransparency, CalendarSourceKind, UpdateCalendarEventRequest,
};
use fdbase_proto::dto::calendar_bridge::{
    ProjectTableToCalendarRequest, ProjectTableToCalendarResponse, StartMeetingFromEventRequest,
    StartMeetingFromEventResponse,
};
use fdbase_proto::dto::meetings::CreateMeetingRequest;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::{QueryRecordsRequest, TableFieldView, TableRecordView};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, ErrorBody, FieldType,
    MeetingStatus, OrgId, SpaceId, SpaceRole, TableId, UserId,
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const TABLE_PROJECTION_PAGE_SIZE: i64 = 500;
const TABLE_PROJECTION_MAX_ROWS: usize = 2_000;

/// Starts a new meeting record from a calendar event and idempotently back-links
/// `fdb://<space_id>/meetings/meeting/<meeting_id>` onto the event when its calendar is writable.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/events/{event_id}/start-meeting",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("event_id" = CalendarEventId, Path, description = "Calendar event ID")),
    request_body = StartMeetingFromEventRequest,
    responses(
        (status = 200, description = "Meeting created and linked to event", body = StartMeetingFromEventResponse),
        (status = 400, description = "Invalid input or space mismatch", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Event not found or calendar/meetings plugin disabled", body = ErrorBody)
    )
)]
pub async fn start_meeting_from_event(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(event_id): Path<CalendarEventId>,
    Json(req): Json<StartMeetingFromEventRequest>,
) -> ApiResult<(StatusCode, Json<StartMeetingFromEventResponse>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;

    let event = services.calendar.get_event(&principal, event_id).await?;
    if let Some(requested_space) = req.space_id
        && requested_space != event.space_id
    {
        return Err(
            AppError::BadRequest("event does not belong to the specified space".into()).into(),
        );
    }

    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(event.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(event.space_id), CORE_PLUGIN_MEETINGS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, event.space_id, SpaceRole::Editor)
        .await?;

    let event_uri = format!("fdb://{}/calendar/event/{}", event.space_id, event.id);
    let meeting_detail = services
        .meetings
        .create_meeting(
            &principal,
            CreateMeetingRequest {
                space_id: event.space_id,
                title: event.title.clone(),
                status: Some(MeetingStatus::InProgress),
                started_at: Some(event.starts_at),
                ended_at: Some(event.ends_at),
                location: (!event.location.is_empty()).then(|| event.location.clone()),
                participants: (!event.attendees.is_empty()).then(|| event.attendees.clone()),
                summary_md: None,
                transcript_md: None,
                notes_md: None,
                linked_uris: Some(vec![event_uri]),
                audio_duration_ms: None,
                consent_mode: None,
                transcription_status: None,
                summary_status: None,
                calendar_event_id: Some(event.id.as_uuid()),
            },
        )
        .await?;

    let meeting_id = meeting_detail.meeting.id.to_string();
    let meeting_uri = format!("fdb://{}/meetings/meeting/{meeting_id}", event.space_id);

    let calendar = services
        .calendar
        .get_calendar(&principal, event.calendar_id)
        .await?;
    let final_event = if !calendar.read_only
        && !event.linked_uris.iter().any(|u| u == &meeting_uri)
        && event.linked_uris.len() < MAX_LINKED_URIS
    {
        let mut linked_uris = event.linked_uris.clone();
        linked_uris.push(meeting_uri.clone());
        services
            .calendar
            .update_event(
                &principal,
                event.id,
                UpdateCalendarEventRequest {
                    calendar_id: None,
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
                    linked_uris: Some(linked_uris),
                },
            )
            .await?
    } else {
        event
    };

    let target_id = final_event.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(final_event.space_id),
            Some(principal.user_id),
            "calendar.event.start_meeting",
            "calendar_event",
            Some(&target_id),
            json!({
                "meeting_id": meeting_id,
                "meeting_uri": meeting_uri,
                "calendar_read_only": calendar.read_only,
            }),
            None,
        )
        .await;

    Ok((
        StatusCode::OK,
        Json(StartMeetingFromEventResponse {
            meeting_id,
            meeting_uri,
            event: final_event,
        }),
    ))
}

/// Idempotently projects a structured table's dated rows into a read-only calendar
/// (`source_kind = 'table_projection'`), or soft-deletes & hides the projection when `enabled = false`.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/tables/{table_id}/project",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("table_id" = TableId, Path, description = "Structured table ID")),
    request_body = ProjectTableToCalendarRequest,
    responses(
        (status = 200, description = "Table rows projected to read-only calendar", body = ProjectTableToCalendarResponse),
        (status = 400, description = "Invalid projection config or missing field", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Table not found or calendar/tables plugin disabled", body = ErrorBody)
    )
)]
pub async fn project_table_to_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(table_id): Path<TableId>,
    Json(req): Json<ProjectTableToCalendarRequest>,
) -> ApiResult<(StatusCode, Json<ProjectTableToCalendarResponse>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_TABLES)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let detail = services.tables.get_table(&principal, table_id).await?;
    if detail.table.space_id != req.space_id {
        return Err(
            AppError::BadRequest("table does not belong to the specified space".into()).into(),
        );
    }

    let date_field_key = req.date_field_key.trim();
    if req.enabled {
        if date_field_key.is_empty() {
            return Err(AppError::BadRequest("date_field_key cannot be empty".into()).into());
        }
        if !detail.fields.iter().any(|f| f.key == date_field_key) {
            return Err(AppError::BadRequest(format!(
                "date_field_key '{date_field_key}' does not exist on table '{table_id}'"
            ))
            .into());
        }
    }

    let explicit_color = match req
        .color
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        Some(raw) => Some(validate_color(Some(raw))?),
        None => None,
    };

    let cal_name =
        validate_calendar_name(&detail.table.name).unwrap_or_else(|_| format!("Table {table_id}"));
    let cal_desc = validate_calendar_description(&detail.table.description).unwrap_or_default();

    let pool = services.calendar.db().pool();
    let calendar_id = upsert_table_projection_calendar(
        pool,
        principal.org_id,
        req.space_id,
        principal.user_id,
        table_id,
        &cal_name,
        &cal_desc,
        explicit_color.as_deref(),
        req.enabled,
    )
    .await?;

    let upserts = if req.enabled {
        let mut rows = Vec::new();
        let mut offset: i64 = 0;
        while rows.len() < TABLE_PROJECTION_MAX_ROWS {
            let page = services
                .tables
                .query_records(
                    &principal,
                    table_id,
                    QueryRecordsRequest {
                        limit: Some(TABLE_PROJECTION_PAGE_SIZE),
                        offset: Some(offset),
                        ..Default::default()
                    },
                )
                .await?;
            let fetched = page.records.len();
            rows.extend(page.records);
            offset += i64::try_from(fetched).unwrap_or(TABLE_PROJECTION_PAGE_SIZE);
            if fetched == 0
                || i64::try_from(rows.len()).unwrap_or(i64::MAX) >= page.total
                || fetched < usize::try_from(TABLE_PROJECTION_PAGE_SIZE).unwrap_or(500)
            {
                break;
            }
        }
        rows.truncate(TABLE_PROJECTION_MAX_ROWS);

        let title_key = resolve_title_field_key(
            &detail.fields,
            req.title_field_key.as_deref(),
            date_field_key,
        );
        rows.iter()
            .filter_map(|row| {
                row_to_canonical_event(
                    req.space_id,
                    table_id,
                    &detail.table.name,
                    row,
                    date_field_key,
                    title_key.as_deref(),
                )
            })
            .collect()
    } else {
        Vec::new()
    };

    let sync_store = services.calendar.sync_store();
    let existing = sync_store
        .load_existing_fingerprints(calendar_id)
        .await
        .map_err(|e| AppError::Internal(format!("failed loading projection fingerprints: {e}")))?;

    let batch = DeltaBatch {
        mode: DeltaMode::FullSnapshot,
        not_modified: false,
        upserts,
        deletions: Vec::new(),
        item_errors: Vec::new(),
        next_cursor: None,
        used_url: None,
    };
    let synced_at = Utc::now();
    let plan = compute_sync_plan(&existing, &batch);
    let stats = sync_store
        .apply_sync_plan(calendar_id, &plan, None, synced_at)
        .await
        .map_err(|e| AppError::Internal(format!("failed applying table projection sync: {e}")))?;

    let calendar = services
        .calendar
        .get_calendar(&principal, calendar_id)
        .await?;
    let projected_count = stats.upserted + stats.unchanged;
    let removed_count = stats.soft_deleted;

    let target_id = table_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(req.space_id),
            Some(principal.user_id),
            "calendar.table.project",
            "table",
            Some(&target_id),
            json!({
                "calendar_id": calendar.id,
                "enabled": req.enabled,
                "date_field_key": date_field_key,
                "projected_count": projected_count,
                "removed_count": removed_count,
            }),
            None,
        )
        .await;

    Ok((
        StatusCode::OK,
        Json(ProjectTableToCalendarResponse {
            calendar,
            projected_count,
            removed_count,
        }),
    ))
}

#[allow(clippy::too_many_arguments)]
// reason: binds PG17 upsert parameters for table_projection calendar metadata
async fn upsert_table_projection_calendar(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    user_id: UserId,
    table_id: TableId,
    name: &str,
    description: &str,
    explicit_color: Option<&str>,
    enabled: bool,
) -> Result<CalendarId, AppError> {
    let insert_color = explicit_color.unwrap_or(DEFAULT_CALENDAR_COLOR);
    let external_id = table_id.to_string();
    let row = sqlx::query(
        "INSERT INTO calendar_calendars (
             org_id, space_id, name, description, color, timezone, is_default,
             source_kind, read_only, is_visible, external_calendar_id,
             sync_status, sync_interval_secs, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, 'table_projection', TRUE, $7, $8, 'ok', 900, $9)
         ON CONFLICT (space_id, source_kind, external_calendar_id) WHERE external_calendar_id IS NOT NULL
         DO UPDATE SET
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             color = COALESCE($10, calendar_calendars.color),
             is_visible = EXCLUDED.is_visible,
             read_only = TRUE,
             updated_at = now()
         RETURNING id",
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(name)
    .bind(description)
    .bind(insert_color)
    .bind(DEFAULT_TIMEZONE)
    .bind(enabled)
    .bind(&external_id)
    .bind(user_id.as_uuid())
    .bind(explicit_color)
    .fetch_one(pool)
    .await
    .map_err(|e| AppError::Internal(format!("failed upserting table_projection calendar: {e}")))?;

    let id: Uuid = row
        .try_get("id")
        .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(CalendarId::from_uuid(id))
}

fn resolve_title_field_key(
    fields: &[TableFieldView],
    requested: Option<&str>,
    date_field_key: &str,
) -> Option<String> {
    if let Some(key) = requested.map(str::trim).filter(|k| !k.is_empty()) {
        return Some(key.to_string());
    }
    fields
        .iter()
        .find(|f| f.field_type == FieldType::Text && f.key != date_field_key)
        .or_else(|| fields.iter().find(|f| f.key != date_field_key))
        .map(|f| f.key.clone())
}

fn extract_cell_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Array(items) => {
            let joined = items
                .iter()
                .filter_map(extract_cell_text)
                .collect::<Vec<_>>()
                .join(", ");
            (!joined.is_empty()).then_some(joined)
        }
        Value::Object(map) => map
            .get("label")
            .or_else(|| map.get("name"))
            .or_else(|| map.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Into::into),
        Value::Null => None,
    }
}

fn parse_single_date_str(raw: &str) -> Option<(DateTime<Utc>, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() == 10
        && let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d")
    {
        let start = date.and_hms_opt(0, 0, 0)?;
        return Some((Utc.from_utc_datetime(&start), true));
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some((dt.with_timezone(&Utc), false));
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some((Utc.from_utc_datetime(&ndt), false));
        }
    }
    if trimmed.len() >= 10
        && let Ok(date) = NaiveDate::parse_from_str(&trimmed[..10], "%Y-%m-%d")
    {
        let start = date.and_hms_opt(0, 0, 0)?;
        return Some((Utc.from_utc_datetime(&start), true));
    }
    None
}

pub(crate) fn parse_table_date_cell(value: &Value) -> Option<(DateTime<Utc>, DateTime<Utc>, bool)> {
    if let Some(raw) = value.as_str() {
        let (starts_at, all_day) = parse_single_date_str(raw)?;
        let ends_at = if all_day {
            starts_at + Duration::days(1)
        } else {
            starts_at + Duration::hours(1)
        };
        return Some((starts_at, ends_at, all_day));
    }
    let obj = value.as_object()?;
    let start_raw = obj.get("start")?.as_str()?;
    let (starts_at, start_all_day) = parse_single_date_str(start_raw)?;
    if let Some(end_raw) = obj.get("end").and_then(Value::as_str)
        && let Some((parsed_end, end_all_day)) = parse_single_date_str(end_raw)
    {
        if start_all_day && end_all_day {
            let exclusive_end = if parsed_end >= starts_at {
                parsed_end + Duration::days(1)
            } else {
                starts_at + Duration::days(1)
            };
            return Some((starts_at, exclusive_end, true));
        }
        let ends_at = if parsed_end > starts_at {
            parsed_end
        } else {
            starts_at + Duration::hours(1)
        };
        return Some((starts_at, ends_at, false));
    }
    let ends_at = if start_all_day {
        starts_at + Duration::days(1)
    } else {
        starts_at + Duration::hours(1)
    };
    Some((starts_at, ends_at, start_all_day))
}

pub(crate) fn row_to_canonical_event(
    space_id: SpaceId,
    table_id: TableId,
    table_name: &str,
    row: &TableRecordView,
    date_field_key: &str,
    title_field_key: Option<&str>,
) -> Option<CanonicalEvent> {
    let date_val = row.data.get(date_field_key)?;
    let (starts_at, ends_at, all_day) = parse_table_date_cell(date_val)?;

    let raw_title = title_field_key
        .and_then(|key| row.data.get(key))
        .and_then(extract_cell_text)
        .unwrap_or_else(|| match row.row_seq {
            Some(seq) => format!("{table_name} #{seq}"),
            None => table_name.to_string(),
        });
    let title: String = raw_title.chars().take(MAX_EVENT_TITLE_LEN).collect();
    let description: String = row
        .body_markdown
        .trim()
        .chars()
        .take(MAX_EVENT_DESC_LEN)
        .collect();

    Some(CanonicalEvent {
        external_uid: format!("table:{table_id}:{}", row.id),
        recurrence_id: None,
        title,
        description,
        location: String::new(),
        starts_at,
        ends_at,
        all_day,
        timezone: DEFAULT_TIMEZONE.to_string(),
        rrule: None,
        status: CalendarEventStatus::Confirmed,
        transparency: CalendarEventTransparency::Opaque,
        exdates: Vec::new(),
        attendees: Vec::new(),
        linked_uris: vec![format!(
            "fdb://{space_id}/tables/table/{table_id}#row-{}",
            row.id
        )],
        remote_etag: None,
        remote_href: None,
        sync_origin: Some(CalendarSourceKind::TableProjection.as_str().to_string()),
        sequence: Some(0),
    })
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::RecordId;
    use serde_json::json;

    use super::*;

    fn utc(y: i32, m: u32, d: u32, hh: u32, mm: u32) -> Result<DateTime<Utc>, String> {
        Utc.with_ymd_and_hms(y, m, d, hh, mm, 0)
            .single()
            .ok_or_else(|| format!("bad date {y}-{m}-{d}"))
    }

    #[test]
    fn parses_date_timestamp_and_date_range_cells() -> Result<(), Box<dyn std::error::Error>> {
        let (s, e, all_day) = parse_table_date_cell(&json!("2026-08-15")).ok_or("date failed")?;
        assert!(all_day);
        assert_eq!(s, utc(2026, 8, 15, 0, 0)?);
        assert_eq!(e, utc(2026, 8, 16, 0, 0)?);

        let (s2, e2, all_day2) =
            parse_table_date_cell(&json!("2026-08-15T14:30:00Z")).ok_or("rfc3339 failed")?;
        assert!(!all_day2);
        assert_eq!(s2, utc(2026, 8, 15, 14, 30)?);
        assert_eq!(e2, utc(2026, 8, 15, 15, 30)?);

        let (s3, e3, all_day3) =
            parse_table_date_cell(&json!({ "start": "2026-08-15", "end": "2026-08-17" }))
                .ok_or("range failed")?;
        assert!(all_day3);
        assert_eq!(s3, utc(2026, 8, 15, 0, 0)?);
        assert_eq!(e3, utc(2026, 8, 18, 0, 0)?);

        assert!(parse_table_date_cell(&json!("")).is_none());
        assert!(parse_table_date_cell(&json!("not-a-date")).is_none());
        assert!(parse_table_date_cell(&json!(null)).is_none());
        Ok(())
    }

    #[test]
    fn converts_table_row_into_idempotent_canonical_event() -> Result<(), Box<dyn std::error::Error>>
    {
        let space_id = SpaceId::new();
        let table_id = TableId::new();
        let row_id = RecordId::new();
        let now = Utc::now();
        let row = TableRecordView {
            id: row_id,
            table_id,
            space_id,
            data: json!({
                "title": "Launch v1.0",
                "due_date": "2026-09-01"
            }),
            body_markdown: "Final release checklist".into(),
            version: 1,
            row_seq: Some(4),
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: now,
            updated_at: now,
        };

        let ev = row_to_canonical_event(
            space_id,
            table_id,
            "Milestones",
            &row,
            "due_date",
            Some("title"),
        )
        .ok_or("expected canonical event")?;

        assert_eq!(ev.external_uid, format!("table:{table_id}:{row_id}"));
        assert_eq!(ev.title, "Launch v1.0");
        assert_eq!(ev.description, "Final release checklist");
        assert!(ev.all_day);
        assert_eq!(
            ev.linked_uris,
            vec![format!(
                "fdb://{space_id}/tables/table/{table_id}#row-{row_id}"
            )]
        );
        assert_eq!(ev.sync_origin.as_deref(), Some("table_projection"));

        // Missing date yields None without error
        let no_date = TableRecordView {
            data: json!({ "title": "Unscheduled" }),
            ..row
        };
        assert!(
            row_to_canonical_event(
                space_id,
                table_id,
                "Milestones",
                &no_date,
                "due_date",
                Some("title"),
            )
            .is_none()
        );
        Ok(())
    }
}
