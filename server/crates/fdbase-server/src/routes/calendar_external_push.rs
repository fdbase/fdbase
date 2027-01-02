//! HTTP route for controlled batch push of locally bridged external calendars
//! (`POST /api/v1/calendar/external/push`), powering macOS EventKit zero-IPC sync.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use fdbase_calendar_sync::{
    CanonicalEvent, DeltaBatch, DeltaMode, ExistingEventFingerprint, SyncStateStore,
    compute_sync_plan,
};
use fdbase_mod_calendar::domain::{
    DEFAULT_CALENDAR_COLOR, DEFAULT_TIMEZONE, MAX_ATTENDEE_LEN, MAX_ATTENDEES, MAX_EVENT_DESC_LEN,
    MAX_EVENT_LOCATION_LEN, MAX_LINKED_URIS, MAX_URI_LEN, validate_calendar_description,
    validate_calendar_name, validate_color, validate_timezone,
};
use fdbase_proto::dto::calendar::{CalendarEventTransparency, CalendarSourceKind, CalendarSummary};
use fdbase_proto::dto::calendar_external::{
    ExternalCalendarPushCalendar, ExternalCalendarPushCalendarResult, ExternalCalendarPushEvent,
    ExternalCalendarPushRequest, ExternalCalendarPushResponse,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{
    AppError, CalendarEventStatus, CalendarId, ErrorBody, OrgId, SpaceId, SpaceRole, UserId,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

pub const MAX_EXTERNAL_PUSH_CALENDARS: usize = 100;
pub const MAX_EXTERNAL_PUSH_EVENTS: usize = 5_000;
pub const MAX_EXTERNAL_PUSH_WINDOW_DAYS: i64 = 4 * 366;
const MAX_EXTERNAL_CALENDAR_ID_LEN: usize = 256;

fn validate_push_request(req: &ExternalCalendarPushRequest) -> Result<(), AppError> {
    if req.source_kind != CalendarSourceKind::EventkitLocal {
        return Err(AppError::BadRequest(format!(
            "unsupported source_kind '{}'",
            req.source_kind
        )));
    }
    if req.window_end <= req.window_start
        || req.window_end - req.window_start > Duration::days(MAX_EXTERNAL_PUSH_WINDOW_DAYS)
    {
        return Err(AppError::BadRequest("invalid push time window".into()));
    }
    if req.calendars.len() > MAX_EXTERNAL_PUSH_CALENDARS
        || req.calendars.iter().map(|c| c.events.len()).sum::<usize>() > MAX_EXTERNAL_PUSH_EVENTS
    {
        return Err(AppError::BadRequest(
            "push batch exceeds calendar or event limits".into(),
        ));
    }
    if req.calendars.iter().any(|c| {
        let id = c.external_calendar_id.trim();
        id.is_empty() || id.len() > MAX_EXTERNAL_CALENDAR_ID_LEN
    }) {
        return Err(AppError::BadRequest("invalid external_calendar_id".into()));
    }
    Ok(())
}

fn sanitize_tz(raw: Option<&str>, fallback: &str) -> String {
    raw.and_then(|s| validate_timezone(Some(s.trim())).ok())
        .or_else(|| validate_timezone(Some(fallback)).ok())
        .unwrap_or_else(|| DEFAULT_TIMEZONE.into())
}

fn opt_trim(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Into::into)
}

pub(crate) fn to_canonical_event(
    ev: &ExternalCalendarPushEvent,
    default_tz: &str,
) -> CanonicalEvent {
    let mut attendees = Vec::new();
    for raw in &ev.attendees {
        let c: String = raw.trim().chars().take(MAX_ATTENDEE_LEN).collect();
        if !c.is_empty() && attendees.len() < MAX_ATTENDEES && !attendees.contains(&c) {
            attendees.push(c);
        }
    }
    let mut linked_uris = Vec::new();
    for raw in &ev.linked_uris {
        let t = raw.trim();
        let low = t.to_ascii_lowercase();
        let ok = low.starts_with("https://")
            || low.starts_with("http://")
            || low.starts_with("fdb://")
            || low.starts_with("mailto:");
        if ok
            && t.len() <= MAX_URI_LEN
            && linked_uris.len() < MAX_LINKED_URIS
            && !linked_uris.iter().any(|u| u == t)
        {
            linked_uris.push(t.into());
        }
    }
    let desc = ev
        .description
        .as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .take(MAX_EVENT_DESC_LEN)
        .collect();
    let loc = ev
        .location
        .as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .take(MAX_EVENT_LOCATION_LEN)
        .collect();
    CanonicalEvent {
        external_uid: ev.external_uid.trim().into(),
        recurrence_id: opt_trim(&ev.recurrence_id),
        title: ev.title.clone(),
        description: desc,
        location: loc,
        starts_at: ev.starts_at,
        ends_at: ev.ends_at,
        all_day: ev.all_day,
        timezone: sanitize_tz(ev.timezone.as_deref(), default_tz),
        rrule: opt_trim(&ev.rrule),
        status: ev.status.unwrap_or(CalendarEventStatus::Confirmed),
        transparency: ev.transparency.unwrap_or(CalendarEventTransparency::Opaque),
        exdates: Vec::new(),
        attendees,
        linked_uris,
        remote_etag: opt_trim(&ev.remote_etag),
        remote_href: None,
        sync_origin: Some(
            opt_trim(&ev.sync_origin)
                .unwrap_or_else(|| CalendarSourceKind::EventkitLocal.as_str().into()),
        ),
        sequence: Some(0),
    }
}

async fn upsert_eventkit_calendar(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    user_id: UserId,
    cal: &ExternalCalendarPushCalendar,
) -> Result<(CalendarId, bool, String), AppError> {
    let name = validate_calendar_name(match cal.name.trim() {
        "" => "Apple Calendar",
        s => s,
    })?;
    let desc = validate_calendar_description(cal.description.as_deref().unwrap_or("").trim())
        .unwrap_or_default();
    let color = cal
        .color
        .as_deref()
        .and_then(|c| validate_color(Some(c.trim())).ok())
        .unwrap_or_else(|| DEFAULT_CALENDAR_COLOR.into());
    let timezone = sanitize_tz(cal.timezone.as_deref(), DEFAULT_TIMEZONE);

    let row = sqlx::query(
        "INSERT INTO calendar_calendars (
             org_id, space_id, name, description, color, timezone, is_default,
             source_kind, read_only, is_visible, external_calendar_id,
             sync_status, sync_interval_secs, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, 'eventkit_local', TRUE, TRUE, $7, 'ok', 900, $8)
         ON CONFLICT (space_id, source_kind, external_calendar_id) WHERE external_calendar_id IS NOT NULL
         DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
             color = EXCLUDED.color, timezone = EXCLUDED.timezone, read_only = TRUE, updated_at = now()
         RETURNING id, (xmax = 0) AS created_calendar",
    )
    .bind(org_id.as_uuid()).bind(space_id.as_uuid()).bind(&name).bind(&desc)
    .bind(&color).bind(&timezone).bind(cal.external_calendar_id.trim()).bind(user_id.as_uuid())
    .fetch_one(pool)
    .await
    .map_err(|e| AppError::Internal(format!("failed upserting eventkit_local calendar: {e}")))?;

    let id: Uuid = row
        .try_get("id")
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let created: bool = row
        .try_get("created_calendar")
        .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok((CalendarId::from_uuid(id), created, timezone))
}

async fn load_window_fingerprints(
    pool: &PgPool,
    calendar_id: CalendarId,
    window_start: DateTime<Utc>,
    window_end: DateTime<Utc>,
) -> Result<Vec<ExistingEventFingerprint>, AppError> {
    let rows = sqlx::query(
        "SELECT external_uid, recurrence_id, sync_hash, remote_etag, (source_deleted_at IS NOT NULL) AS is_deleted
         FROM calendar_events
         WHERE calendar_id = $1 AND external_uid IS NOT NULL AND starts_at < $2 AND ends_at > $3",
    )
    .bind(calendar_id.as_uuid()).bind(window_end).bind(window_start)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Internal(format!("failed loading window fingerprints: {e}")))?;

    let db_err = |e: sqlx::Error| AppError::Internal(e.to_string());
    rows.iter()
        .map(|r| {
            Ok(ExistingEventFingerprint {
                external_uid: r.try_get("external_uid").map_err(db_err)?,
                recurrence_id: r.try_get("recurrence_id").map_err(db_err)?,
                sync_hash: r.try_get("sync_hash").map_err(db_err)?,
                remote_etag: r.try_get("remote_etag").map_err(db_err)?,
                is_deleted: r.try_get("is_deleted").map_err(db_err)?,
            })
        })
        .collect()
}

/// Idempotently synchronizes locally bridged read-only calendars (`source_kind = 'eventkit_local'`)
/// and their window-scoped events into `fdbase-mod-calendar`.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/external/push",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = ExternalCalendarPushRequest,
    responses(
        (status = 200, description = "External calendar batch reconciled", body = ExternalCalendarPushResponse),
        (status = 400, description = "Invalid push payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or calendar plugin disabled", body = ErrorBody)
    )
)]
pub async fn push_external_calendars(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ExternalCalendarPushRequest>,
) -> ApiResult<(StatusCode, Json<ExternalCalendarPushResponse>)> {
    validate_push_request(&req)?;
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let (pool, sync_store, synced_at) = (
        services.calendar.db().pool(),
        services.calendar.sync_store(),
        Utc::now(),
    );
    let mut calendars = Vec::with_capacity(req.calendars.len());
    let (mut total_upserted, mut total_unchanged, mut total_soft_deleted, mut total_item_errors) =
        (0, 0, 0, 0);

    for cal_input in &req.calendars {
        let (calendar_id, created_calendar, cal_tz) = upsert_eventkit_calendar(
            pool,
            principal.org_id,
            req.space_id,
            principal.user_id,
            cal_input,
        )
        .await?;
        let window_fps =
            load_window_fingerprints(pool, calendar_id, req.window_start, req.window_end).await?;
        let batch = DeltaBatch {
            mode: DeltaMode::FullSnapshot,
            not_modified: false,
            upserts: cal_input
                .events
                .iter()
                .map(|e| to_canonical_event(e, &cal_tz))
                .collect(),
            deletions: Vec::new(),
            item_errors: Vec::new(),
            next_cursor: None,
            used_url: None,
        };
        let plan = compute_sync_plan(&window_fps, &batch);
        let stats = sync_store
            .apply_sync_plan(calendar_id, &plan, None, synced_at)
            .await
            .map_err(|e| AppError::Internal(format!("failed applying eventkit push: {e}")))?;
        let calendar: CalendarSummary = services
            .calendar
            .get_calendar(&principal, calendar_id)
            .await?;
        total_upserted += stats.upserted;
        total_unchanged += stats.unchanged;
        total_soft_deleted += stats.soft_deleted;
        total_item_errors += stats.item_errors;
        calendars.push(ExternalCalendarPushCalendarResult {
            calendar,
            external_calendar_id: cal_input.external_calendar_id.trim().to_string(),
            created_calendar,
            upserted: stats.upserted,
            unchanged: stats.unchanged,
            soft_deleted: stats.soft_deleted,
            item_errors: stats.item_errors,
        });
    }

    let _ = services.core.audit.record(
        principal.org_id, Some(req.space_id), Some(principal.user_id),
        "calendar.external.push", "calendar", None,
        json!({ "source_kind": req.source_kind, "calendar_count": calendars.len(), "total_upserted": total_upserted, "total_soft_deleted": total_soft_deleted }),
        None,
    ).await;

    Ok((
        StatusCode::OK,
        Json(ExternalCalendarPushResponse {
            space_id: req.space_id,
            source_kind: req.source_kind,
            window_start: req.window_start,
            window_end: req.window_end,
            calendars,
            total_upserted,
            total_unchanged,
            total_soft_deleted,
            total_item_errors,
            synced_at,
        }),
    ))
}

#[cfg(test)]
#[path = "calendar_external_push_test.rs"]
mod tests;
