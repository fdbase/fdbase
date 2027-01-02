//! HTTP routes for multi-source calendar subscriptions and manual sync triggers,
//! plus multi-calendar `calendar_ids` query parsing helper.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_proto::dto::calendar::{
    CalendarSummary, CreateIcsSubscriptionRequest, TriggerCalendarSyncResponse,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{AppError, CalendarId, ErrorBody, SpaceRole};
use serde_json::json;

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
