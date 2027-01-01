//! Built-in Team Calendar agent tools wired in `fdbase-server`.

use std::str::FromStr;
use std::sync::Arc;

use chrono::{Duration, Utc};
use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_calendar::CalendarService;
use fdbase_proto::dto::calendar::{
    CalendarEventTransparency, CreateCalendarEventRequest, UpdateCalendarEventRequest,
};
use fdbase_proto::{
    AppError, CalendarEventId, CalendarEventStatus, CalendarId, Principal, SpaceId, ToolDescriptor,
    ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

use super::DEFAULT_TOOL_LIMIT;
use super::calendar_meetings::{parse_rfc3339_arg, parse_string_vec_arg};

fn parse_transparency_arg(
    args: &Value,
    key: &str,
) -> Result<Option<CalendarEventTransparency>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val.as_str().ok_or_else(|| {
        AppError::BadRequest(format!("'{key}' must be 'opaque' or 'transparent'"))
    })?;
    Ok(Some(raw.parse::<CalendarEventTransparency>()?))
}

fn parse_event_status_arg(
    args: &Value,
    key: &str,
) -> Result<Option<CalendarEventStatus>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val.as_str().ok_or_else(|| {
        AppError::BadRequest(format!(
            "'{key}' must be 'confirmed', 'tentative', or 'cancelled'"
        ))
    })?;
    Ok(Some(raw.parse::<CalendarEventStatus>()?))
}

// ============================================================================
// 1. calendar_list_events (ReadOnly)
// ============================================================================

pub(super) struct CalendarListEventsTool {
    calendar: Arc<CalendarService>,
}

impl CalendarListEventsTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarListEventsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_list_events".to_string(),
            module_id: "calendar".to_string(),
            description: "List expanded calendar event occurrences and scheduling conflicts within a time window in the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "start": { "type": "string", "format": "date-time", "description": "Window start (RFC 3339, defaults to now)" },
                    "end": { "type": "string", "format": "date-time", "description": "Window end (RFC 3339, defaults to start + 7 days)" },
                    "calendar_id": { "type": "string", "format": "uuid", "description": "Optional calendar ID filter" }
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
            let range_end =
                parse_rfc3339_arg(&args, "end")?.unwrap_or_else(|| range_start + Duration::days(7));
            if range_end <= range_start {
                return Err(AppError::BadRequest(
                    "calendar_list_events requires 'end' to be after 'start'".into(),
                ));
            }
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

            let report = calendar
                .freebusy_and_conflicts(principal, space_id, calendar_id, range_start, range_end)
                .await?;
            let mut occurrences = Vec::with_capacity(report.occurrences.len());
            for occ in &report.occurrences {
                let uri = FdbUri::new(
                    occ.space_id,
                    "calendar",
                    "event",
                    occ.event_id.to_string(),
                    None,
                )?
                .to_string();
                occurrences.push(json!({
                    "uri": uri,
                    "event_id": occ.event_id,
                    "calendar_id": occ.calendar_id,
                    "title": occ.title,
                    "location": occ.location,
                    "starts_at": occ.starts_at,
                    "ends_at": occ.ends_at,
                    "all_day": occ.all_day,
                    "status": occ.status,
                    "transparency": occ.transparency,
                    "is_recurring": occ.is_recurring,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "calendar_list_events".to_string(),
                ok: true,
                summary: format!(
                    "Found {} occurrence(s) and {} conflict(s)",
                    occurrences.len(),
                    report.conflicts.len()
                ),
                result_json: json!({
                    "space_id": space_id,
                    "range_start": report.range_start,
                    "range_end": report.range_end,
                    "occurrences": occurrences,
                    "conflicts": report.conflicts,
                    "truncated": report.truncated,
                }),
            })
        })
    }
}

// ============================================================================
// 2. calendar_list_calendars (ReadOnly)
// ============================================================================

pub(super) struct CalendarListCalendarsTool {
    calendar: Arc<CalendarService>,
}

impl CalendarListCalendarsTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarListCalendarsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_list_calendars".to_string(),
            module_id: "calendar".to_string(),
            description: "List all calendars configured within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {}
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        _args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let calendar = Arc::clone(&self.calendar);
        Box::pin(async move {
            let calendars = calendar.list_calendars(principal, space_id).await?;
            Ok(ToolExecutionOutput {
                tool_name: "calendar_list_calendars".to_string(),
                ok: true,
                summary: format!("Found {} calendar(s) in space", calendars.len()),
                result_json: json!({
                    "space_id": space_id,
                    "calendars": calendars,
                }),
            })
        })
    }
}

// ============================================================================
// 3. calendar_search_events (ReadOnly)
// ============================================================================

pub(super) struct CalendarSearchEventsTool {
    calendar: Arc<CalendarService>,
}

impl CalendarSearchEventsTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarSearchEventsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_search_events".to_string(),
            module_id: "calendar".to_string(),
            description:
                "Search calendar events by title, description, or location within the current space."
                    .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search query string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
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
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "calendar_search_events requires a non-empty 'query' string".into(),
                    )
                })?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(DEFAULT_TOOL_LIMIT)
                .clamp(1, 100);

            let hits = calendar
                .search_events(principal, Some(space_id), query, limit)
                .await?;
            let mut items = Vec::with_capacity(hits.len());
            for ev in &hits {
                let uri = FdbUri::new(ev.space_id, "calendar", "event", ev.id.to_string(), None)?
                    .to_string();
                items.push(json!({
                    "uri": uri,
                    "event": ev,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "calendar_search_events".to_string(),
                ok: true,
                summary: format!("Found {} matching calendar event(s)", items.len()),
                result_json: json!({
                    "space_id": space_id,
                    "query": query,
                    "hits": items,
                }),
            })
        })
    }
}

// ============================================================================
// 4. calendar_find_free_slots (ReadOnly)
// ============================================================================

pub(super) struct CalendarFindFreeSlotsTool {
    calendar: Arc<CalendarService>,
}

impl CalendarFindFreeSlotsTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarFindFreeSlotsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_find_free_slots".to_string(),
            module_id: "calendar".to_string(),
            description: "Find available working-hour meeting slots in the current space."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "start": { "type": "string", "format": "date-time", "description": "Search window start (RFC 3339, defaults to now)" },
                    "end": { "type": "string", "format": "date-time", "description": "Search window end (RFC 3339, defaults to start + 7 days)" },
                    "duration_minutes": { "type": "integer", "minimum": 1, "maximum": 1440, "default": 30 },
                    "calendar_id": { "type": "string", "format": "uuid" },
                    "timezone": { "type": "string" },
                    "work_start_hour": { "type": "integer", "minimum": 0, "maximum": 23, "default": 9 },
                    "work_end_hour": { "type": "integer", "minimum": 1, "maximum": 24, "default": 18 },
                    "max_results": { "type": "integer", "minimum": 1, "maximum": 100, "default": 12 }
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
            let range_end =
                parse_rfc3339_arg(&args, "end")?.unwrap_or_else(|| range_start + Duration::days(7));
            let duration_minutes = args
                .get("duration_minutes")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(30);
            let work_start_hour = args
                .get("work_start_hour")
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok())
                .unwrap_or(9);
            let work_end_hour = args
                .get("work_end_hour")
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok())
                .unwrap_or(18);
            let max_results = args
                .get("max_results")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(12);
            let timezone = args.get("timezone").and_then(Value::as_str);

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

            let resp = calendar
                .find_free_slots(
                    principal,
                    space_id,
                    calendar_id,
                    range_start,
                    range_end,
                    duration_minutes,
                    timezone,
                    work_start_hour,
                    work_end_hour,
                    max_results,
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "calendar_find_free_slots".to_string(),
                ok: true,
                summary: format!(
                    "Found {} available {}-minute slot(s) in {}",
                    resp.slots.len(),
                    resp.duration_minutes,
                    resp.timezone
                ),
                result_json: serde_json::to_value(&resp).map_err(|err| {
                    AppError::Internal(format!("failed serializing free slots: {err}"))
                })?,
            })
        })
    }
}

// ============================================================================
// 5. calendar_create_event (WriteRequiresApproval)
// ============================================================================

pub(super) struct CalendarCreateEventTool {
    calendar: Arc<CalendarService>,
}

impl CalendarCreateEventTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarCreateEventTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_create_event".to_string(),
            module_id: "calendar".to_string(),
            description:
                "Create a new calendar event in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["title", "starts_at", "ends_at"],
                "properties": {
                    "calendar_id": { "type": "string", "format": "uuid", "description": "Optional target calendar ID (defaults to space default calendar)" },
                    "title": { "type": "string", "description": "Event title" },
                    "starts_at": { "type": "string", "format": "date-time", "description": "Event start timestamp (RFC 3339)" },
                    "ends_at": { "type": "string", "format": "date-time", "description": "Event end timestamp (RFC 3339)" },
                    "description": { "type": "string" },
                    "location": { "type": "string" },
                    "all_day": { "type": "boolean" },
                    "timezone": { "type": "string" },
                    "rrule": { "type": "string" },
                    "status": { "type": "string", "enum": ["confirmed", "tentative", "cancelled"] },
                    "transparency": { "type": "string", "enum": ["opaque", "transparent"] },
                    "exdates": { "type": "array", "items": { "type": "string" } },
                    "attendees": { "type": "array", "items": { "type": "string" } },
                    "linked_uris": { "type": "array", "items": { "type": "string" } }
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
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "calendar_create_event requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();
            let starts_at = parse_rfc3339_arg(&args, "starts_at")?.ok_or_else(|| {
                AppError::BadRequest("calendar_create_event requires 'starts_at'".into())
            })?;
            let ends_at = parse_rfc3339_arg(&args, "ends_at")?.ok_or_else(|| {
                AppError::BadRequest("calendar_create_event requires 'ends_at'".into())
            })?;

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
                    cal_id
                }
                None => {
                    calendar
                        .ensure_default_calendar(principal, space_id)
                        .await?
                        .id
                }
            };

            let req = CreateCalendarEventRequest {
                calendar_id,
                title,
                description: args
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                location: args
                    .get("location")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                starts_at,
                ends_at,
                all_day: args.get("all_day").and_then(Value::as_bool),
                timezone: args
                    .get("timezone")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                rrule: args
                    .get("rrule")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                status: parse_event_status_arg(&args, "status")?,
                transparency: parse_transparency_arg(&args, "transparency")?,
                exdates: parse_string_vec_arg(&args, "exdates")?,
                attendees: parse_string_vec_arg(&args, "attendees")?,
                linked_uris: parse_string_vec_arg(&args, "linked_uris")?,
            };

            let event = calendar.create_event(principal, req).await?;
            let uri = FdbUri::new(
                event.space_id,
                "calendar",
                "event",
                event.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "calendar_create_event".to_string(),
                ok: true,
                summary: format!("Created calendar event '{}'", event.title),
                result_json: json!({
                    "uri": uri,
                    "event": event,
                }),
            })
        })
    }
}

// ============================================================================
// 6. calendar_update_event (WriteRequiresApproval)
// ============================================================================

pub(super) struct CalendarUpdateEventTool {
    calendar: Arc<CalendarService>,
}

impl CalendarUpdateEventTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarUpdateEventTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_update_event".to_string(),
            module_id: "calendar".to_string(),
            description:
                "Update an existing calendar event in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["event_id"],
                "properties": {
                    "event_id": { "type": "string", "format": "uuid", "description": "Target calendar event ID" },
                    "calendar_id": { "type": "string", "format": "uuid", "description": "Optional target calendar ID in the same space" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "location": { "type": "string" },
                    "starts_at": { "type": "string", "format": "date-time" },
                    "ends_at": { "type": "string", "format": "date-time" },
                    "all_day": { "type": "boolean" },
                    "timezone": { "type": "string" },
                    "rrule": { "type": ["string", "null"] },
                    "status": { "type": "string", "enum": ["confirmed", "tentative", "cancelled"] },
                    "transparency": { "type": "string", "enum": ["opaque", "transparent"] },
                    "exdates": { "type": "array", "items": { "type": "string" } },
                    "attendees": { "type": "array", "items": { "type": "string" } },
                    "linked_uris": { "type": "array", "items": { "type": "string" } }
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
            let event_id_raw = args
                .get("event_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "calendar_update_event requires an 'event_id' UUID string".into(),
                    )
                })?;
            let event_id = CalendarEventId::from_str(event_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid event_id: {err}")))?;

            let existing = calendar.get_event(principal, event_id).await?;
            if existing.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "calendar event '{event_id}' does not belong to space '{space_id}'"
                )));
            }

            let target_calendar_id = match args.get("calendar_id").and_then(Value::as_str) {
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

            let rrule = match args.get("rrule") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(Value::String(s)) => Some(Some(s.clone())),
                Some(_) => {
                    return Err(AppError::BadRequest(
                        "'rrule' must be a string or null".into(),
                    ));
                }
            };

            let req = UpdateCalendarEventRequest {
                calendar_id: target_calendar_id,
                title: args
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                description: args
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                location: args
                    .get("location")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                starts_at: parse_rfc3339_arg(&args, "starts_at")?,
                ends_at: parse_rfc3339_arg(&args, "ends_at")?,
                all_day: args.get("all_day").and_then(Value::as_bool),
                timezone: args
                    .get("timezone")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                rrule,
                status: parse_event_status_arg(&args, "status")?,
                transparency: parse_transparency_arg(&args, "transparency")?,
                exdates: parse_string_vec_arg(&args, "exdates")?,
                attendees: parse_string_vec_arg(&args, "attendees")?,
                linked_uris: parse_string_vec_arg(&args, "linked_uris")?,
            };

            let updated = calendar.update_event(principal, event_id, req).await?;
            let uri = FdbUri::new(
                updated.space_id,
                "calendar",
                "event",
                updated.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "calendar_update_event".to_string(),
                ok: true,
                summary: format!("Updated calendar event '{}'", updated.title),
                result_json: json!({
                    "uri": uri,
                    "event": updated,
                }),
            })
        })
    }
}

// ============================================================================
// 7. calendar_delete_event (WriteRequiresApproval)
// ============================================================================

pub(super) struct CalendarDeleteEventTool {
    calendar: Arc<CalendarService>,
}

impl CalendarDeleteEventTool {
    pub(super) const fn new(calendar: Arc<CalendarService>) -> Self {
        Self { calendar }
    }
}

impl ToolHandler for CalendarDeleteEventTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "calendar_delete_event".to_string(),
            module_id: "calendar".to_string(),
            description: "Delete a calendar event in the current space (requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["event_id"],
                "properties": {
                    "event_id": { "type": "string", "format": "uuid", "description": "Calendar event ID to delete" }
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
            let event_id_raw = args
                .get("event_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "calendar_delete_event requires an 'event_id' UUID string".into(),
                    )
                })?;
            let event_id = CalendarEventId::from_str(event_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid event_id: {err}")))?;

            let existing = calendar.get_event(principal, event_id).await?;
            if existing.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "calendar event '{event_id}' does not belong to space '{space_id}'"
                )));
            }

            calendar.delete_event(principal, event_id).await?;

            Ok(ToolExecutionOutput {
                tool_name: "calendar_delete_event".to_string(),
                ok: true,
                summary: format!("Deleted calendar event '{}'", existing.title),
                result_json: json!({
                    "deleted": true,
                    "event_id": event_id,
                    "title": existing.title,
                }),
            })
        })
    }
}
