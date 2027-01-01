//! Extended Meetings built-in agent tools: `meetings_get` (ReadOnly), `meetings_create`,
//! and `meetings_generate_minutes` (WriteRequiresApproval).

use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, FdbUri, MemoryHub, ToolHandler};
use fdbase_mod_meetings::MeetingsService;
use fdbase_proto::dto::meetings::{CreateMeetingRequest, GenerateMeetingMinutesRequest};
use fdbase_proto::{
    AppError, MeetingId, MeetingStatus, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput,
    ToolRiskLevel,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::routes::meetings_v2::generate_minutes_core;

fn parse_optional_rfc3339(args: &Value, key: &str) -> Result<Option<DateTime<Utc>>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val.as_str().ok_or_else(|| {
        AppError::BadRequest(format!("'{key}' must be an RFC 3339 timestamp string"))
    })?;
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| Some(dt.with_timezone(&Utc)))
        .map_err(|err| AppError::BadRequest(format!("invalid RFC 3339 '{key}': {err}")))
}

fn parse_optional_string_vec(args: &Value, key: &str) -> Result<Option<Vec<String>>, AppError> {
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
// meetings_get (ReadOnly)
// ============================================================================

pub(super) struct MeetingsGetTool {
    meetings: Arc<MeetingsService>,
}

impl MeetingsGetTool {
    pub(super) const fn new(meetings: Arc<MeetingsService>) -> Self {
        Self { meetings }
    }
}

impl ToolHandler for MeetingsGetTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "meetings_get".to_string(),
            module_id: "meetings".to_string(),
            description: "Read a full meeting record including summary, notes, transcript, structured segments, and action items within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string", "format": "uuid", "description": "Target meeting ID" }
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
                            "meetings_get requires a 'meeting_id' UUID string".into(),
                        )
                    })?;
            let meeting_id = MeetingId::from_str(meeting_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid meeting_id: {err}")))?;

            let detail = meetings.get_meeting(principal, meeting_id).await?;
            if detail.meeting.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "meeting '{meeting_id}' does not belong to space '{space_id}'"
                )));
            }

            let uri = FdbUri::new(
                detail.meeting.space_id,
                "meetings",
                "meeting",
                detail.meeting.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "meetings_get".to_string(),
                ok: true,
                summary: format!(
                    "Loaded meeting '{}' ({} segment(s), {} action item(s))",
                    detail.meeting.title,
                    detail.segments.len(),
                    detail.action_items.len()
                ),
                result_json: json!({
                    "uri": uri,
                    "meeting": detail.meeting,
                    "summary_md": detail.meeting.summary_md,
                    "notes_md": detail.notes_md,
                    "transcript_md": detail.transcript_md,
                    "segments": detail.segments,
                    "action_items": detail.action_items,
                }),
            })
        })
    }
}

// ============================================================================
// meetings_create (WriteRequiresApproval)
// ============================================================================

pub(super) struct MeetingsCreateTool {
    meetings: Arc<MeetingsService>,
}

impl MeetingsCreateTool {
    pub(super) const fn new(meetings: Arc<MeetingsService>) -> Self {
        Self { meetings }
    }
}

impl ToolHandler for MeetingsCreateTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "meetings_create".to_string(),
            module_id: "meetings".to_string(),
            description:
                "Create a new meeting record in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string", "description": "Meeting title" },
                    "status": { "type": "string", "enum": ["scheduled", "in_progress", "completed", "cancelled"] },
                    "started_at": { "type": "string", "format": "date-time" },
                    "ended_at": { "type": "string", "format": "date-time" },
                    "location": { "type": "string" },
                    "participants": { "type": "array", "items": { "type": "string" } },
                    "summary_md": { "type": "string" },
                    "transcript_md": { "type": "string" },
                    "notes_md": { "type": "string" },
                    "linked_uris": { "type": "array", "items": { "type": "string" } },
                    "consent_mode": { "type": "string", "enum": ["explicit_banner", "announced_notice", "local_private"] },
                    "calendar_event_id": { "type": "string", "format": "uuid" }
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
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "meetings_create requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();
            let status = match args.get("status").and_then(Value::as_str) {
                Some(raw) => Some(raw.parse::<MeetingStatus>()?),
                None => None,
            };
            let calendar_event_id = match args.get("calendar_event_id").and_then(Value::as_str) {
                Some(raw) => Some(Uuid::parse_str(raw).map_err(|err| {
                    AppError::BadRequest(format!("invalid calendar_event_id: {err}"))
                })?),
                None => None,
            };

            let detail = meetings
                .create_meeting(
                    principal,
                    CreateMeetingRequest {
                        space_id,
                        title,
                        status,
                        started_at: parse_optional_rfc3339(&args, "started_at")?,
                        ended_at: parse_optional_rfc3339(&args, "ended_at")?,
                        location: args
                            .get("location")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        participants: parse_optional_string_vec(&args, "participants")?,
                        summary_md: args
                            .get("summary_md")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        transcript_md: args
                            .get("transcript_md")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        notes_md: args
                            .get("notes_md")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        linked_uris: parse_optional_string_vec(&args, "linked_uris")?,
                        audio_duration_ms: args.get("audio_duration_ms").and_then(Value::as_i64),
                        consent_mode: args
                            .get("consent_mode")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        transcription_status: None,
                        summary_status: None,
                        calendar_event_id,
                    },
                )
                .await?;
            let uri = FdbUri::new(
                detail.meeting.space_id,
                "meetings",
                "meeting",
                detail.meeting.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "meetings_create".to_string(),
                ok: true,
                summary: format!("Created meeting '{}'", detail.meeting.title),
                result_json: json!({
                    "uri": uri,
                    "detail": detail,
                }),
            })
        })
    }
}

// ============================================================================
// meetings_generate_minutes (WriteRequiresApproval)
// ============================================================================

pub(super) struct MeetingsGenerateMinutesTool {
    core: Arc<CoreServices>,
    meetings: Arc<MeetingsService>,
    memory: Arc<MemoryHub>,
}

impl MeetingsGenerateMinutesTool {
    pub(super) const fn new(
        core: Arc<CoreServices>,
        meetings: Arc<MeetingsService>,
        memory: Arc<MemoryHub>,
    ) -> Self {
        Self {
            core,
            meetings,
            memory,
        }
    }
}

impl ToolHandler for MeetingsGenerateMinutesTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "meetings_generate_minutes".to_string(),
            module_id: "meetings".to_string(),
            description: "Generate structured meeting minutes, extract action items, and optionally sync decisions into MemoryHub (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string", "format": "uuid", "description": "Target meeting ID" },
                    "template": { "type": "string", "enum": ["general", "standup", "review", "interview", "one_on_one"] },
                    "create_action_items": { "type": "boolean" },
                    "sync_memory": { "type": "boolean" }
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
        let core = Arc::clone(&self.core);
        let meetings = Arc::clone(&self.meetings);
        let memory = Arc::clone(&self.memory);
        Box::pin(async move {
            let meeting_id_raw =
                args.get("meeting_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest(
                            "meetings_generate_minutes requires a 'meeting_id' UUID string".into(),
                        )
                    })?;
            let meeting_id = MeetingId::from_str(meeting_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid meeting_id: {err}")))?;

            let existing = meetings.get_meeting(principal, meeting_id).await?;
            if existing.meeting.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "meeting '{meeting_id}' does not belong to space '{space_id}'"
                )));
            }

            let req = GenerateMeetingMinutesRequest {
                template: args
                    .get("template")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                create_action_items: args.get("create_action_items").and_then(Value::as_bool),
                sync_memory: args.get("sync_memory").and_then(Value::as_bool),
            };

            let resp = generate_minutes_core(
                &core,
                &meetings,
                &memory,
                principal,
                meeting_id,
                req,
                CancellationToken::new(),
            )
            .await?;

            Ok(ToolExecutionOutput {
                tool_name: "meetings_generate_minutes".to_string(),
                ok: true,
                summary: format!(
                    "Generated minutes ({}) for '{}': {} decision(s), {} new action item(s), {} memory synced",
                    resp.generation_mode,
                    resp.detail.meeting.title,
                    resp.decisions.len(),
                    resp.created_action_items.len(),
                    resp.synced_memory_count
                ),
                result_json: serde_json::to_value(&resp).map_err(|err| {
                    AppError::Internal(format!(
                        "failed serializing meetings_generate_minutes output: {err}"
                    ))
                })?,
            })
        })
    }
}
