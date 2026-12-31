//! Built-in `team` MCP agent tools (`team_list_bots`, `team_delegate_task`, `team_list_tasks`)
//! backed by `fdbase-mod-bots` (`core.bots`).

use std::sync::Arc;

use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_mod_bots::BotsService;
use fdbase_proto::dto::bots::CreateBotTeamTaskRequest;
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

// ============================================================================
// team_list_bots (ReadOnly)
// ============================================================================

pub(super) struct TeamListBotsTool {
    bots: Arc<BotsService>,
}

impl TeamListBotsTool {
    pub(super) const fn new(bots: Arc<BotsService>) -> Self {
        Self { bots }
    }
}

impl ToolHandler for TeamListBotsTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "team_list_bots".to_string(),
            module_id: "bots".to_string(),
            description: "List named bots configured in the current space for team collaboration."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "enabled_only": {
                        "type": "boolean",
                        "description": "When true, only return enabled bots (default true)"
                    }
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
        let bots = Arc::clone(&self.bots);
        Box::pin(async move {
            let enabled_only = args
                .get("enabled_only")
                .and_then(Value::as_bool)
                .unwrap_or(true);

            let items = bots.list_bots(principal, space_id, enabled_only).await?;
            Ok(ToolExecutionOutput {
                tool_name: "team_list_bots".to_string(),
                ok: true,
                summary: format!("Found {} bot(s) in space", items.len()),
                result_json: json!({
                    "bots": items,
                }),
            })
        })
    }
}

// ============================================================================
// team_delegate_task (WriteRequiresApproval)
// ============================================================================

pub(super) struct TeamDelegateTaskTool {
    bots: Arc<BotsService>,
}

impl TeamDelegateTaskTool {
    pub(super) const fn new(bots: Arc<BotsService>) -> Self {
        Self { bots }
    }
}

impl ToolHandler for TeamDelegateTaskTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "team_delegate_task".to_string(),
            module_id: "bots".to_string(),
            description:
                "Delegate a collaborative task to another named bot in the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["to_bot_id", "title"],
                "properties": {
                    "to_bot_id": { "type": "string", "format": "uuid", "description": "Target bot UUID" },
                    "from_bot_id": { "type": "string", "format": "uuid", "description": "Optional delegating bot UUID" },
                    "thread_id": { "type": "string", "format": "uuid", "description": "Optional associated thread UUID" },
                    "title": { "type": "string", "description": "Short task title" },
                    "payload": { "type": "object", "description": "Optional structured task parameters" }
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
        let bots = Arc::clone(&self.bots);
        Box::pin(async move {
            let to_bot_id = parse_required_uuid(&args, "to_bot_id", "team_delegate_task")?;
            let from_bot_id = parse_optional_uuid(&args, "from_bot_id")?;
            let thread_id = parse_optional_uuid(&args, "thread_id")?;
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "team_delegate_task requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();
            let payload = args.get("payload").cloned();

            let task = bots
                .create_team_task(
                    principal,
                    space_id,
                    CreateBotTeamTaskRequest {
                        thread_id,
                        from_bot_id,
                        to_bot_id,
                        title,
                        payload,
                    },
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "team_delegate_task".to_string(),
                ok: true,
                summary: format!(
                    "Delegated team task '{}' to bot '{}'",
                    task.title, task.to_bot_id
                ),
                result_json: serde_json::to_value(&task).map_err(|err| {
                    AppError::Internal(format!(
                        "failed serializing team_delegate_task output: {err}"
                    ))
                })?,
            })
        })
    }
}

// ============================================================================
// team_list_tasks (ReadOnly)
// ============================================================================

pub(super) struct TeamListTasksTool {
    bots: Arc<BotsService>,
}

impl TeamListTasksTool {
    pub(super) const fn new(bots: Arc<BotsService>) -> Self {
        Self { bots }
    }
}

impl ToolHandler for TeamListTasksTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "team_list_tasks".to_string(),
            module_id: "bots".to_string(),
            description: "List collaborative bot team tasks within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["pending", "in_progress", "completed", "failed", "cancelled"]
                    },
                    "to_bot_id": { "type": "string", "format": "uuid" },
                    "thread_id": { "type": "string", "format": "uuid" }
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
        let bots = Arc::clone(&self.bots);
        Box::pin(async move {
            let status = args.get("status").and_then(Value::as_str);
            let to_bot_id = parse_optional_uuid(&args, "to_bot_id")?;
            let thread_id = parse_optional_uuid(&args, "thread_id")?;

            let tasks = bots
                .list_team_tasks(principal, space_id, status, to_bot_id, thread_id)
                .await?;
            Ok(ToolExecutionOutput {
                tool_name: "team_list_tasks".to_string(),
                ok: true,
                summary: format!("Found {} team task(s) in space", tasks.len()),
                result_json: json!({
                    "tasks": tasks,
                }),
            })
        })
    }
}

fn parse_required_uuid(args: &Value, field: &str, tool_name: &str) -> Result<Uuid, AppError> {
    let raw = args.get(field).and_then(Value::as_str).ok_or_else(|| {
        AppError::BadRequest(format!("{tool_name} requires a '{field}' UUID string"))
    })?;
    Uuid::parse_str(raw).map_err(|err| AppError::BadRequest(format!("invalid {field}: {err}")))
}

fn parse_optional_uuid(args: &Value, field: &str) -> Result<Option<Uuid>, AppError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => Uuid::parse_str(raw)
            .map(Some)
            .map_err(|err| AppError::BadRequest(format!("invalid {field}: {err}"))),
        Some(_) => Err(AppError::BadRequest(format!(
            "'{field}' must be a UUID string"
        ))),
    }
}
