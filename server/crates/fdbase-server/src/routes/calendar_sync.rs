//! HTTP routes for multi-source calendar subscriptions and manual sync triggers,
//! plus multi-calendar `calendar_ids` query parsing helper.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_calendar_sync::{
    CalDavConnector, CalDavCredentials, CalendarConnector, ConnectorCtx, SyncError,
    sanitize_url_for_display, validate_caldav_url,
};
use fdbase_proto::dto::calendar::{
    CalDavConnectRequest, CalDavDiscoverRequest, CalDavDiscoverResponse, CalDavDiscoveredCalendar,
    CalendarSummary, CreateIcsSubscriptionRequest, TriggerCalendarSyncResponse,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{AppError, CalendarId, ErrorBody, SecretScopeType, SpaceRole};
use serde_json::json;
use uuid::Uuid;
use zeroize::Zeroize as _;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Maximum number of explicit `calendar_ids` accepted in a single multi-calendar query.
pub const MAX_CALENDAR_IDS_FILTER: usize = 50;

/// Parses a comma-separated list of calendar UUIDs (`?calendar_ids=id1,id2,...`).
pub fn parse_calendar_ids(raw: Option<&str>) -> Result<Option<Vec<CalendarId>>, AppError> {
    let Some(raw_str) = raw else {
        return Ok(None);
    };
    let trimmed = raw_str.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let mut ids = Vec::new();
    for part in trimmed.split(',') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if ids.len() >= MAX_CALENDAR_IDS_FILTER {
            return Err(AppError::BadRequest(format!(
                "calendar_ids cannot exceed {MAX_CALENDAR_IDS_FILTER} entries"
            )));
        }
        let cal_id = CalendarId::from_str(token).map_err(|err| {
            AppError::BadRequest(format!(
                "invalid calendar_id '{token}' in calendar_ids: {err}"
            ))
        })?;
        if !ids.contains(&cal_id) {
            ids.push(cal_id);
        }
    }
    if ids.is_empty() {
        Ok(None)
    } else {
        Ok(Some(ids))
    }
}

/// Subscribes a space to an external HTTP(S) or WebCal `.ics` calendar URL.
///
/// Validates primary and fallback URLs against SSRF policy before persisting, marks the
/// resulting calendar as `read_only = true`, and immediately enqueues a PG17 sync job.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/subscriptions",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    request_body = CreateIcsSubscriptionRequest,
    responses(
        (status = 201, description = "ICS subscription calendar created", body = CalendarSummary),
        (status = 400, description = "Invalid subscription input", body = ErrorBody),
        (status = 403, description = "Forbidden or URL blocked by SSRF policy", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Subscription already exists in space", body = ErrorBody)
    )
)]
pub async fn create_ics_subscription(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateIcsSubscriptionRequest>,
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

    let calendar = services
        .calendar
        .create_ics_subscription(&principal, req)
        .await?;

    let target_id = calendar.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(calendar.space_id),
            Some(principal.user_id),
            "calendar.subscription.create",
            "calendar",
            Some(&target_id),
            json!({
                "name": calendar.name,
                "source_kind": calendar.source_kind,
                "sync_url": calendar.sync_url,
                "sync_interval_secs": calendar.sync_interval_secs,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(calendar)))
}

/// Manually triggers an immediate background sync for a subscribed or external calendar
/// with 5-second debounce folding.
#[utoipa::path(
    post,
    path = "/api/v1/calendar/calendars/{id}/sync",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(("id" = CalendarId, Path, description = "Calendar ID")),
    responses(
        (status = 202, description = "Calendar sync queued or folded", body = TriggerCalendarSyncResponse),
        (status = 400, description = "Calendar does not support external sync", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Calendar not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn trigger_calendar_sync(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CalendarId>,
) -> ApiResult<(StatusCode, Json<TriggerCalendarSyncResponse>)> {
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

    let resp = services.calendar.trigger_sync(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "calendar.sync.trigger",
            "calendar",
            Some(&target_id),
            json!({
                "queued": resp.queued,
                "run_after": resp.run_after,
            }),
            None,
        )
        .await;

    Ok((StatusCode::ACCEPTED, Json(resp)))
}

fn map_caldav_sync_error(err: SyncError) -> AppError {
    match err {
        SyncError::SecurityBlocked(m) => AppError::Forbidden(m),
        SyncError::AuthRevoked(m) => AppError::Unauthorized(m),
        SyncError::RateLimited(d) => {
            AppError::RateLimited(format!("CalDAV retry after {}s", d.as_secs()))
        }
        SyncError::Conflict { .. } => AppError::Conflict(err.to_string()),
        SyncError::Parse(m) => AppError::BadRequest(m),
        SyncError::Network(m) => AppError::ServiceUnavailable(m),
        other => AppError::Internal(other.to_string()),
    }
}

async fn require_cal_editor<'a>(
    state: &'a AppState,
    principal: &fdbase_proto::Principal,
    space_id: fdbase_proto::SpaceId,
) -> Result<&'a crate::state::RuntimeServices, AppError> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CALENDAR)
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, space_id, SpaceRole::Editor)
        .await?;
    Ok(services)
}

/// Discovers remote CalDAV calendars via RFC 6764 without persisting credentials.
#[utoipa::path(
    post, path = "/api/v1/calendar/caldav/discover", tag = "Calendar",
    security(("bearer_auth" = [])), request_body = CalDavDiscoverRequest,
    responses(
        (status = 200, description = "Remote CalDAV calendars", body = CalDavDiscoverResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden / SSRF blocked", body = ErrorBody),
        (status = 503, description = "CalDAV server unreachable", body = ErrorBody)
    )
)]
pub async fn discover_caldav_calendars(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CalDavDiscoverRequest>,
) -> ApiResult<Json<CalDavDiscoverResponse>> {
    let services = require_cal_editor(&state, &principal, req.space_id).await?;
    let url = validate_caldav_url(&req.server_url, false).map_err(map_caldav_sync_error)?;
    let connector = CalDavConnector::new(CalDavCredentials::new(req.username.trim(), req.password));
    let ctx = ConnectorCtx {
        calendar_id: CalendarId::new(),
        primary_url: url.to_string(),
        fallback_urls: Vec::new(),
        default_timezone: req.timezone.unwrap_or_else(|| "UTC".into()),
        allow_private_network: false,
    };
    let remote = connector
        .discover_calendars(&ctx)
        .await
        .map_err(map_caldav_sync_error)?;
    let server_url = sanitize_url_for_display(url.as_str());
    let calendars: Vec<_> = remote
        .into_iter()
        .map(|c| CalDavDiscoveredCalendar {
            calendar_url: c.external_calendar_id,
            name: c.name,
            description: c.description,
            color: c.color,
            timezone: c.timezone,
            read_only: c.read_only,
        })
        .collect();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(req.space_id),
            Some(principal.user_id),
            "calendar.caldav.discover",
            "calendar",
            None,
            json!({ "server_url": server_url, "discovered_count": calendars.len() }),
            None,
        )
        .await;
    Ok(Json(CalDavDiscoverResponse {
        server_url,
        calendars,
    }))
}

/// Connects a CalDAV calendar with AES-256-GCM Vault credentials and queues sync.
#[utoipa::path(
    post, path = "/api/v1/calendar/caldav/connect", tag = "Calendar",
    security(("bearer_auth" = [])), request_body = CalDavConnectRequest,
    responses(
        (status = 201, description = "CalDAV calendar connected", body = CalendarSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden / SSRF blocked", body = ErrorBody),
        (status = 409, description = "Calendar already connected", body = ErrorBody)
    )
)]
pub async fn connect_caldav_calendar(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(mut req): Json<CalDavConnectRequest>,
) -> ApiResult<(StatusCode, Json<CalendarSummary>)> {
    let services = require_cal_editor(&state, &principal, req.space_id).await?;
    let url = validate_caldav_url(&req.calendar_url, false).map_err(map_caldav_sync_error)?;
    let user = req.username.trim();
    if user.is_empty() || req.password.is_empty() {
        return Err(AppError::BadRequest("CalDAV username and password required".into()).into());
    }
    let creds = CalDavCredentials::new(user, std::mem::take(&mut req.password));
    let mut bytes = serde_json::to_vec(&creds).map_err(|e| AppError::Internal(e.to_string()))?;
    drop(creds);

    let name = format!("caldav:{}:{}", req.space_id, Uuid::new_v4().simple());
    let secrets = &services.core.secrets;
    let res = secrets
        .upsert_secret(
            principal.org_id,
            SecretScopeType::Space,
            Some(req.space_id.as_uuid()),
            &name,
            &bytes,
            Some(principal.user_id),
        )
        .await;
    bytes.zeroize();
    let secret_id = res?;

    req.calendar_url = url.to_string();
    let cal = match services
        .calendar
        .connect_caldav_calendar(&principal, &req, secret_id)
        .await
    {
        Ok(c) => c,
        Err(err) => {
            let _ = secrets.delete_secret(principal.org_id, secret_id).await;
            return Err(err.into());
        }
    };
    let id = cal.id.to_string();
    let meta = json!({ "name": cal.name, "source_kind": cal.source_kind, "sync_url": cal.sync_url, "read_only": cal.read_only });
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(cal.space_id),
            Some(principal.user_id),
            "calendar.caldav.connect",
            "calendar",
            Some(&id),
            meta,
            None,
        )
        .await;
    Ok((StatusCode::CREATED, Json(cal)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_calendar_ids_handles_empty_dedup_and_invalid_values()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(parse_calendar_ids(None)?, None);
        assert_eq!(parse_calendar_ids(Some("   "))?, None);

        let id_a = CalendarId::new();
        let id_b = CalendarId::new();
        let raw = format!(" {id_a} , {id_b}, {id_a} ");
        let parsed = parse_calendar_ids(Some(&raw))?;
        assert_eq!(parsed, Some(vec![id_a, id_b]));

        assert!(matches!(
            parse_calendar_ids(Some("not-a-uuid")),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }
}

#[cfg(test)]
#[path = "calendar_sync_test.rs"]
mod caldav_tests;
