//! Team Calendar, recurring events, free/busy conflict detection, and RFC 5545 ICS HTTP routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use chrono::{DateTime, Utc};
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarSummary, CreateCalendarEventRequest, CreateCalendarRequest,
    EnsureDefaultCalendarRequest, FindFreeSlotsResponse, FreeBusyResponse, ImportIcsRequest,
    ImportIcsResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{CalendarEventId, CalendarId, ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::calendar_sync::parse_calendar_ids;
use crate::state::AppState;
use fdbase_mod_calendar::CalendarScope;

/// Query parameters for `GET /api/v1/calendar/calendars`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListCalendarsQuery {
    /// Target space ID whose calendars should be listed.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/calendar/events`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListCalendarEventsQuery {
    /// Target space ID whose events should be listed.
    pub space_id: SpaceId,
    /// Optional single calendar ID filter (takes precedence over `calendar_ids` and `is_visible`).
    pub calendar_id: Option<CalendarId>,
    /// Optional comma-separated list of calendar UUIDs for multi-calendar filtering.
    pub calendar_ids: Option<String>,
    /// Include calendars marked `is_visible = false` when no explicit calendar filter is set.
    pub include_hidden: Option<bool>,
    /// Optional inclusive range start (RFC 3339).
    pub start: Option<DateTime<Utc>>,
    /// Optional exclusive range end (RFC 3339).
    pub end: Option<DateTime<Utc>>,
}

/// Query parameters for `GET /api/v1/calendar/freebusy`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct FreeBusyQuery {
    /// Target space ID.
    pub space_id: SpaceId,
    /// Range start timestamp (RFC 3339).
    pub start: DateTime<Utc>,
    /// Range end timestamp (RFC 3339).
    pub end: DateTime<Utc>,
    /// Optional single calendar ID filter.
    pub calendar_id: Option<CalendarId>,
    /// Optional comma-separated list of calendar UUIDs for multi-calendar filtering.
    pub calendar_ids: Option<String>,
    /// Include calendars marked `is_visible = false` when no explicit calendar filter is set.
    pub include_hidden: Option<bool>,
}

/// Query parameters for `GET /api/v1/calendar/free-slots`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct FindFreeSlotsQuery {
    /// Target space ID.
    pub space_id: SpaceId,
    /// Range start timestamp (RFC 3339).
    pub start: DateTime<Utc>,
    /// Range end timestamp (RFC 3339).
    pub end: DateTime<Utc>,
    /// Desired slot duration in minutes (default 30).
    pub duration_minutes: Option<u32>,
    /// Optional single calendar ID filter.
    pub calendar_id: Option<CalendarId>,
    /// Optional comma-separated list of calendar UUIDs for multi-calendar filtering.
    pub calendar_ids: Option<String>,
    /// Include calendars marked `is_visible = false` when no explicit calendar filter is set.
    pub include_hidden: Option<bool>,
    /// Optional IANA timezone or UTC offset (defaults to target/default calendar timezone).
    pub timezone: Option<String>,
    /// Working day start hour in 0..24 (default 9).
    pub work_start_hour: Option<u8>,
    /// Working day end hour in 1..=24 (default 18).
    pub work_end_hour: Option<u8>,
    /// Maximum number of suggested slots to return (default 12).
    pub max_results: Option<usize>,
}

/// Lists all calendars in a space.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/calendars",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(ListCalendarsQuery),
    responses(
        (status = 200, description = "Calendars in space", body = [CalendarSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_calendars(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListCalendarsQuery>,
) -> ApiResult<Json<Vec<CalendarSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;
    let calendars = services
        .calendar
        .list_calendars(&principal, query.space_id)
        .await?;
    Ok(Json(calendars))
}

/// Creates a new calendar in a space.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/calendars",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = CreateCalendarRequest,
    responses(
        (status = 201, description = "Calendar created", body = CalendarSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateCalendarRequest>,
) -> ApiResult<(StatusCode, Json<CalendarSummary>)> {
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
    let calendar = services.calendar.create_calendar(&principal, req).await?;

    let target_id = calendar.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(calendar.space_id),
            Some(principal.user_id),
            "calendar.create",
            "calendar",
            Some(&target_id),
            json!({
                "name": calendar.name,
                "timezone": calendar.timezone,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(calendar)))
}

/// Race-safely ensures a space has a default calendar, creating `"Team Calendar"` if absent.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/calendars/ensure-default",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = EnsureDefaultCalendarRequest,
    responses(
        (status = 200, description = "Default calendar for space", body = CalendarSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn ensure_default_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<EnsureDefaultCalendarRequest>,
) -> ApiResult<Json<CalendarSummary>> {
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
    let calendar = services
        .calendar
        .ensure_default_calendar(&principal, req.space_id)
        .await?;
    Ok(Json(calendar))
}

/// Updates calendar metadata.
#[utoipa::path(
    patch,
    path = "/api/v1/calendar/calendars/{id}",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarId, Path, description = "Calendar ID")),
    request_body = UpdateCalendarRequest,
    responses(
        (status = 200, description = "Calendar updated", body = CalendarSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarId>,
    Json(req): Json<UpdateCalendarRequest>,
) -> ApiResult<Json<CalendarSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let existing = services.calendar.get_calendar(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    let updated = services
        .calendar
        .update_calendar(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes a calendar and its events.
#[utoipa::path(
    delete,
    path = "/api/v1/calendar/calendars/{id}",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarId, Path, description = "Calendar ID")),
    responses(
        (status = 204, description = "Calendar deleted"),
        (status = 400, description = "Default calendar cannot be deleted", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let existing = services.calendar.get_calendar(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    services.calendar.delete_calendar(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "calendar.delete",
            "calendar",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Exports a calendar and its events as an RFC 5545 `.ics` file.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/calendars/{id}/export.ics",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarId, Path, description = "Calendar ID")),
    responses(
        (status = 200, description = "RFC 5545 ICS calendar export", content_type = "text/calendar; charset=utf-8"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn export_ics(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarId>,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let existing = services.calendar.get_calendar(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Viewer)
        .await?;

    let (calendar, ics_text) = services.calendar.export_ics(&principal, id).await?;
    let safe_name: String = calendar
        .name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let filename = if safe_name.trim_matches('_').is_empty() {
        format!("calendar-{id}.ics")
    } else {
        format!("{safe_name}.ics")
    };

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/calendar; charset=utf-8"),
    );
    let disposition = format!("attachment; filename=\"{filename}\"");
    if let Ok(val) = HeaderValue::from_str(&disposition) {
        headers.insert(header::CONTENT_DISPOSITION, val);
    }

    Ok((headers, ics_text))
}

/// Lists persisted calendar events in a space, optionally filtered by calendar and time range.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/events",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(ListCalendarEventsQuery),
    responses(
        (status = 200, description = "Calendar events", body = [CalendarEventSummary]),
        (status = 400, description = "Invalid range", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_events(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListCalendarEventsQuery>,
) -> ApiResult<Json<Vec<CalendarEventSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;
    let parsed_ids = parse_calendar_ids(query.calendar_ids.as_deref())?;
    let scope = CalendarScope::resolve(
        query.calendar_id,
        parsed_ids,
        query.include_hidden.unwrap_or(false),
    );
    let events = services
        .calendar
        .list_events_scoped(&principal, query.space_id, scope, query.start, query.end)
        .await?;
    Ok(Json(events))
}

/// Creates a new calendar event.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/events",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = CreateCalendarEventRequest,
    responses(
        (status = 201, description = "Calendar event created", body = CalendarEventSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_event(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateCalendarEventRequest>,
) -> ApiResult<(StatusCode, Json<CalendarEventSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let calendar = services
        .calendar
        .get_calendar(&principal, req.calendar_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(calendar.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, calendar.space_id, SpaceRole::Editor)
        .await?;
    let event = services.calendar.create_event(&principal, req).await?;

    let target_id = event.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(event.space_id),
            Some(principal.user_id),
            "calendar.event.create",
            "calendar_event",
            Some(&target_id),
            json!({
                "calendar_id": event.calendar_id,
                "title": event.title,
                "starts_at": event.starts_at,
                "ends_at": event.ends_at,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(event)))
}

/// Fetches a single calendar event by ID.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/events/{id}",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarEventId, Path, description = "Calendar Event ID")),
    responses(
        (status = 200, description = "Calendar event", body = CalendarEventSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Event not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_event(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarEventId>,
) -> ApiResult<Json<CalendarEventSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let event = services.calendar.get_event(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(event.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, event.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(event))
}

/// Partially updates an existing calendar event.
#[utoipa::path(
    patch,
    path = "/api/v1/calendar/events/{id}",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarEventId, Path, description = "Calendar Event ID")),
    request_body = UpdateCalendarEventRequest,
    responses(
        (status = 200, description = "Calendar event updated", body = CalendarEventSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Event not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_event(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarEventId>,
    Json(req): Json<UpdateCalendarEventRequest>,
) -> ApiResult<Json<CalendarEventSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let existing = services.calendar.get_event(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    let updated = services.calendar.update_event(&principal, id, req).await?;
    Ok(Json(updated))
}

/// Deletes a calendar event.
#[utoipa::path(
    delete,
    path = "/api/v1/calendar/events/{id}",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarEventId, Path, description = "Calendar Event ID")),
    responses(
        (status = 204, description = "Calendar event deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Event not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_event(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarEventId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let existing = services.calendar.get_event(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    services.calendar.delete_event(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "calendar.event.delete",
            "calendar_event",
            Some(&target_id),
            json!({ "title": existing.title }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Expands recurring events and computes overlapping free/busy conflicts over a time window.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/freebusy",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(FreeBusyQuery),
    responses(
        (status = 200, description = "Free/busy schedule and conflicts", body = FreeBusyResponse),
        (status = 400, description = "Invalid time window", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn freebusy(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<FreeBusyQuery>,
) -> ApiResult<Json<FreeBusyResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;
    let parsed_ids = parse_calendar_ids(query.calendar_ids.as_deref())?;
    let scope = CalendarScope::resolve(
        query.calendar_id,
        parsed_ids,
        query.include_hidden.unwrap_or(false),
    );
    let report = services
        .calendar
        .freebusy_and_conflicts_scoped(&principal, query.space_id, scope, query.start, query.end)
        .await?;
    Ok(Json(report))
}

/// Finds available working-hour free slots within a space over a time window.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/free-slots",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(FindFreeSlotsQuery),
    responses(
        (status = 200, description = "Suggested free slots", body = FindFreeSlotsResponse),
        (status = 400, description = "Invalid parameters", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn find_free_slots(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<FindFreeSlotsQuery>,
) -> ApiResult<Json<FindFreeSlotsResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;
    let parsed_ids = parse_calendar_ids(query.calendar_ids.as_deref())?;
    let scope = CalendarScope::resolve(
        query.calendar_id,
        parsed_ids,
        query.include_hidden.unwrap_or(false),
    );
    let report = services
        .calendar
        .find_free_slots_scoped(
            &principal,
            query.space_id,
            scope,
            query.start,
            query.end,
            query.duration_minutes.unwrap_or(30),
            query.timezone.as_deref(),
            query.work_start_hour.unwrap_or(9),
            query.work_end_hour.unwrap_or(18),
            query.max_results.unwrap_or(12),
        )
        .await?;
    Ok(Json(report))
}

/// Imports an RFC 5545 `.ics` document idempotently into a calendar.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/import.ics",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = ImportIcsRequest,
    responses(
        (status = 200, description = "ICS import summary", body = ImportIcsResponse),
        (status = 400, description = "Invalid ICS payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn import_ics(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ImportIcsRequest>,
) -> ApiResult<Json<ImportIcsResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CALENDAR)
        .await?;
    let calendar = services
        .calendar
        .get_calendar(&principal, req.calendar_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(calendar.space_id),
            CORE_PLUGIN_CALENDAR,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, calendar.space_id, SpaceRole::Editor)
        .await?;
    let imported = services.calendar.import_ics(&principal, req).await?;

    let target_id = calendar.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(calendar.space_id),
            Some(principal.user_id),
            "calendar.import_ics",
            "calendar",
            Some(&target_id),
            json!({
                "imported_count": imported.imported_count,
                "updated_count": imported.updated_count,
            }),
            None,
        )
        .await;

    Ok(Json(imported))
}
