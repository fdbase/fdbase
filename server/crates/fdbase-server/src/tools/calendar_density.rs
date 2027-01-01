//! ReadOnly `calendar_get_density` agent tool exposing daily/hourly schedule density.

use std::str::FromStr;
use std::sync::Arc;

use chrono::{Duration, Utc};
use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_mod_calendar::CalendarService;
use fdbase_proto::dto::calendar::CalendarDensityGranularity;
use fdbase_proto::{
    AppError, CalendarId, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

use super::calendar_meetings::parse_rfc3339_arg;

/// ReadOnly tool returning aggregated daily or hourly event density over a window.
pub(super) struct CalendarGetDensityTool {
    calendar: Arc<CalendarService>,
}

impl CalendarGetDensityTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarGetDensityTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_get_density".to_string(),
            module_id: "calendar".to_string(),
            description: "Aggregate daily or hourly calendar event density (counts and busy minutes) over a time window in the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "start": { "type": "string", "format": "date-time", "description": "Window start (RFC 3339, defaults to now)" },
                    "end": { "type": "string", "format": "date-time", "description": "Window end (RFC 3339, defaults to start + 30 days)" },
                    "granularity": { "type": "string", "enum": ["day", "hour"], "description": "Bucket granularity ('day' or 'hour', defaults to 'day')" },
                    "calendar_id": { "type": "string", "format": "uuid", "description": "Optional calendar ID filter" },
                    "timezone": { "type": "string", "description": "Optional IANA timezone or UTC offset (e.g. 'Asia/Shanghai', '+08:00')" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let calendar = Arc::clone(&self.calendar);
        Box::pin(async move {
            let range_start = parse_rfc3339_arg(&args, "start")?.unwrap_or_else(Utc::now);
            let range_end = parse_rfc3339_arg(&args, "end")?
                .unwrap_or_else(|| range_start + Duration::days(30));
            let granularity = match args.get("granularity").and_then(Value::as_str) {
                Some(raw) => raw.parse::<CalendarDensityGranularity>()?,
                None => CalendarDensityGranularity::Day,
            };
            let calendar_id = match args.get("calendar_id").and_then(Value::as_str) {
                Some(raw) => {
                    let cal_id = CalendarId::from_str(raw).map_err(|err| {
                        AppError::BadRequest(format!("invalid calendar_id: {err}"))
                    })?;
                    let cal = calendar.get_calendar(principal, cal_id).await?;
                    if cal.space_id != space_id {
                        return Err(AppError::Forbidden(format!(
                            "calendar '{cal_id}' does not belong to space '{space_id}'"
                        )));
                    }
                    Some(cal_id)
                }
                None => None,
            };
            let timezone = args
                .get("timezone")
                .and_then(Value::as_str)
                .map(str::to_string);

            let density = calendar
                .compute_density(
                    principal,
                    space_id,
                    calendar_id,
                    range_start,
                    range_end,
                    granularity,
                    timezone.as_deref(),
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "calendar_get_density".to_string(),
                ok: true,
                summary: format!(
                    "Aggregated {} occurrence(s) across {} active day(s) ({} bucket(s))",
                    density.total_occurrences,
                    density.active_days,
                    density.buckets.len()
                ),
                result_json: serde_json::to_value(&density).map_err(|err| {
                    AppError::Internal(format!("failed serializing calendar density: {err}"))
                })?,
            })
        })
    }
}
