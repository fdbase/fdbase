//! Built-in Team Calendar and Meetings agent tools wired in `fdbase-server`.

use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_proto::dto::calendar::CreateCalendarEventRequest;
use fdbase_proto::dto::meetings::CreateMeetingActionItemRequest;
use fdbase_proto::{
    AppError, CalendarId, MeetingActionPriority, MeetingId, Principal, SpaceId, ToolDescriptor,
    ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

use super::DEFAULT_TOOL_LIMIT;

fn parse_rfc3339_arg(args: &Value, key: &str) -> Result<Option<DateTime<Utc>>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val.as_str().ok_or_else(|| {
        AppError::BadRequest(format!("'{key}' must be an RFC 3339 timestamp string"))
    })?;
    let parsed = DateTime::parse_from_rfc3339(raw)
        .map_err(|err| AppError::BadRequest(format!("invalid RFC 3339 '{key}': {err}")))?;
    Ok(Some(parsed.with_timezone(&Utc)))
}

fn parse_string_vec_arg(args: &Value, key: &str) -> Result<Option<Vec<String>>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val
        .as_array()
        .ok_or_else(|| AppError::BadRequest(format!("'{key}' must be an array of strings")))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| AppError::BadRequest(format!("'{key}' items must be strings")))?;
        out.push(s.to_string());
    }
    Ok(Some(out))
}

// ============================================================================
// 6. calendar_list_events (ReadOnly)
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
            let calendar_id =
                match args.get("calendar_id").and_then(Value::as_str) {
                    Some(raw) => Some(CalendarId::from_str(raw).map_err(|err| {
                        AppError::BadRequest(format!("invalid calendar_id: {err}"))
                    })?),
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
                }),
            })
        })
    }
}

// ============================================================================
// 7. calendar_create_event (WriteRequiresApproval)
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
                status: None,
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
// 8. meetings_search (ReadOnly)
// ============================================================================

pub(super) struct MeetingsSearchTool {
    meetings: Arc<MeetingsService>,
}

impl MeetingsSearchTool {
    pub(super) const fn new(meetings: Arc<MeetingsService>) -> Self {
        Self { meetings }
    }
}

impl ToolHandler for MeetingsSearchTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "meetings_search".to_string(),
            module_id: "meetings".to_string(),
            description: "Search meeting records, summaries, transcripts, and notes within the current space.".to_string(),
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
        let meetings = Arc::clone(&self.meetings);
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "meetings_search requires a non-empty 'query' string".into(),
                    )
                })?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(DEFAULT_TOOL_LIMIT)
                .clamp(1, 100);
            let limit_usize = usize::try_from(limit).unwrap_or(20);

            let list = meetings
                .search_meetings(principal, Some(space_id), query, limit_usize)
                .await?;
            let mut items = Vec::with_capacity(list.len());
            for m in &list {
                let uri = FdbUri::new(m.space_id, "meetings", "meeting", m.id.to_string(), None)?
                    .to_string();
                items.push(json!({
                    "uri": uri,
                    "meeting_id": m.id,
                    "title": m.title,
                    "status": m.status,
                    "started_at": m.started_at,
                    "summary_md": m.summary_md,
                    "action_item_count": m.action_item_count,
                    "open_action_count": m.open_action_count,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "meetings_search".to_string(),
                ok: true,
                summary: format!("Found {} meeting(s)", items.len()),
                result_json: json!({
                    "query": query,
                    "hits": items,
                }),
            })
        })
    }
}

// ============================================================================
// 9. meetings_create_action_item (WriteRequiresApproval)
// ============================================================================

pub(super) struct MeetingsCreateActionItemTool {
    meetings: Arc<MeetingsService>,
}

impl MeetingsCreateActionItemTool {
    pub(super) const fn new(meetings: Arc<MeetingsService>) -> Self {
        Self { meetings }
    }
}

impl ToolHandler for MeetingsCreateActionItemTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "meetings_create_action_item".to_string(),
            module_id: "meetings".to_string(),
            description:
                "Create a new action item on a meeting in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["meeting_id", "title"],
                "properties": {
                    "meeting_id": { "type": "string", "format": "uuid", "description": "Target meeting ID" },
                    "title": { "type": "string", "description": "Action item title" },
                    "assignee_name": { "type": "string", "description": "Optional assignee display name" },
                    "due_at": { "type": "string", "format": "date-time", "description": "Optional due timestamp (RFC 3339)" },
                    "priority": { "type": "string", "enum": ["low", "medium", "high", "urgent"] },
                    "linked_uri": { "type": "string", "description": "Optional fdb:// URI link" }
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
        let meetings = Arc::clone(&self.meetings);
        Box::pin(async move {
            let meeting_id_raw =
                args.get("meeting_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest(
                            "meetings_create_action_item requires a 'meeting_id' UUID string"
                                .into(),
                        )
                    })?;
            let meeting_id = MeetingId::from_str(meeting_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid meeting_id: {err}")))?;

            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "meetings_create_action_item requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();

            let detail = meetings.get_meeting(principal, meeting_id).await?;
            if detail.meeting.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "meeting '{meeting_id}' does not belong to space '{space_id}'"
                )));
            }

            let due_at = parse_rfc3339_arg(&args, "due_at")?;
            let priority = match args.get("priority") {
                Some(v) if !v.is_null() => {
                    let parsed: MeetingActionPriority =
                        serde_json::from_value(v.clone()).map_err(|err| {
                            AppError::BadRequest(format!("invalid 'priority': {err}"))
                        })?;
                    Some(parsed)
                }
                _ => None,
            };

            let req = CreateMeetingActionItemRequest {
                title,
                assignee_name: args
                    .get("assignee_name")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                due_at,
                priority,
                linked_uri: args
                    .get("linked_uri")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };

            let item = meetings
                .create_action_item(principal, meeting_id, req)
                .await?;
            let uri = FdbUri::new(
                item.space_id,
                "meetings",
                "action_item",
                item.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "meetings_create_action_item".to_string(),
                ok: true,
                summary: format!(
                    "Created action item '{}' on meeting '{}'",
                    item.title, detail.meeting.title
                ),
                result_json: json!({
                    "uri": uri,
                    "action_item": item,
                }),
            })
        })
    }
}
