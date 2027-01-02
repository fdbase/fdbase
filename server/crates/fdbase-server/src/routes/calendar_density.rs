//! HTTP route for `GET /api/v1/calendar/density` (daily/hourly schedule heatmap aggregation).

use axum::Json;
use axum::extract::{Query, State};
use chrono::{DateTime, Utc};
use fdbase_proto::dto::calendar::{CalendarDensityGranularity, CalendarDensityResponse};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{CalendarId, ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::calendar_sync::parse_calendar_ids;
use crate::state::AppState;
use fdbase_mod_calendar::CalendarScope;

/// Query parameters for `GET /api/v1/calendar/density`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct CalendarDensityQuery {
    /// Target space ID.
    pub space_id: SpaceId,
    /// Inclusive window start timestamp (RFC 3339).
    pub start: DateTime<Utc>,
    /// Exclusive window end timestamp (RFC 3339).
    pub end: DateTime<Utc>,
    /// Aggregation granularity (`day` or `hour`, default `day`).
    pub granularity: Option<CalendarDensityGranularity>,
    /// Optional single calendar ID filter.
    pub calendar_id: Option<CalendarId>,
    /// Optional comma-separated list of calendar UUIDs for multi-calendar filtering.
    pub calendar_ids: Option<String>,
    /// Include calendars marked `is_visible = false` when no explicit calendar filter is set.
    pub include_hidden: Option<bool>,
    /// Optional IANA timezone or fixed UTC offset (e.g. `Asia/Shanghai`, `+08:00`).
    pub timezone: Option<String>,
}

/// Aggregates expanded event density into sparse daily or hourly buckets for heatmaps
/// and external schedule-rhythm consumers.
#[utoipa::path(
    get,
    path = "/api/v1/calendar/density",
    tag = "Calendar",
    security(("bearer_auth" = [])),
    params(CalendarDensityQuery),
    responses(
        (status = 200, description = "Aggregated daily or hourly schedule density buckets", body = CalendarDensityResponse),
        (status = 400, description = "Invalid time window or parameters", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_density(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<CalendarDensityQuery>,
) -> ApiResult<Json<CalendarDensityResponse>> {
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
    let density = services
        .calendar
        .compute_density_scoped(
            &principal,
            query.space_id,
            scope,
            query.start,
            query.end,
            query.granularity.unwrap_or_default(),
            query.timezone.as_deref(),
        )
        .await?;
    Ok(Json(density))
}
