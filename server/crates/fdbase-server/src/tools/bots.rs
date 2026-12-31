//! Built-in `team` MCP agent tools (`team_list_bots`, `team_delegate_task`, `team_list_tasks`)
//! backed by `fdbase-mod-bots` (`core.bots`).

use std::sync::Arc;

use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_mod_bots::{BotsService, evaluate_bot_plugin_access};
use fdbase_proto::dto::bots::{BotPluginAccessDecision, CreateBotTeamTaskRequest};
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
                "Delegate a collaborative task to another named bot in the current space (enforces Bot x Plugin RBAC when required_plugin/required_capability are specified; requires HITL approval)."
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
                    "required_plugin": { "type": "string", "description": "Optional plugin ID checked against the target bot's RBAC bindings" },
                    "required_capability": { "type": "string", "description": "Optional plugin capability checked against the target bot's RBAC bindings" },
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

            let rbac_decision: Option<BotPluginAccessDecision> =
                if let Some((plugin_id, capability)) =
                    extract_rbac_requirement(&args, payload.as_ref())?
                {
                    let bindings = bots
                        .list_plugin_bindings(principal, space_id, to_bot_id)
                        .await?;
                    let decision = evaluate_bot_plugin_access(
                        &bindings,
                        principal.role,
                        &plugin_id,
                        &capability,
                    );
                    if !decision.allowed {
                        let details = json!({
                            "code": "bot_plugin_rbac_denied",
                            "bot_id": to_bot_id,
                            "plugin_id": plugin_id,
                            "capability": capability,
                            "principal_role": principal.role.as_str(),
                            "hitl_required": decision.hitl_required,
                            "reason": decision.reason,
                        });
                        return Err(AppError::Forbidden(format!(
                            "bot plugin RBAC denied delegation: {details}"
                        )));
                    }
                    Some(decision)
                } else {
                    None
                };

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

            let mut result_json = serde_json::to_value(&task).map_err(|err| {
                AppError::Internal(format!(
                    "failed serializing team_delegate_task output: {err}"
                ))
            })?;

            let summary = if let Some(decision) = rbac_decision {
                if let Some(obj) = result_json.as_object_mut() {
                    obj.insert("hitl_required".to_string(), json!(decision.hitl_required));
                    obj.insert(
                        "rbac_decision".to_string(),
                        json!({
                            "allowed": decision.allowed,
                            "hitl_required": decision.hitl_required,
                            "reason": decision.reason,
                        }),
                    );
                }
                if decision.hitl_required {
                    format!(
                        "Delegated team task '{}' to bot '{}' (HITL approval required)",
                        task.title, task.to_bot_id
                    )
                } else {
                    format!(
                        "Delegated team task '{}' to bot '{}' (auto-approved)",
                        task.title, task.to_bot_id
                    )
                }
            } else {
                format!(
                    "Delegated team task '{}' to bot '{}'",
                    task.title, task.to_bot_id
                )
            };

            Ok(ToolExecutionOutput {
                tool_name: "team_delegate_task".to_string(),
                ok: true,
                summary,
                result_json,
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

fn extract_optional_non_empty_str(source: Option<&Value>, key: &str) -> Option<String> {
    source
        .and_then(|v| v.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_rbac_requirement(
    args: &Value,
    payload: Option<&Value>,
) -> Result<Option<(String, String)>, AppError> {
    let required_plugin = extract_optional_non_empty_str(Some(args), "required_plugin")
        .or_else(|| extract_optional_non_empty_str(payload, "required_plugin"));
    let required_capability = extract_optional_non_empty_str(Some(args), "required_capability")
        .or_else(|| extract_optional_non_empty_str(payload, "required_capability"));

    match (required_plugin, required_capability) {
        (Some(plugin), Some(cap)) => Ok(Some((plugin, cap))),
        (Some(_), None) => Err(AppError::BadRequest(
            "team_delegate_task requires 'required_capability' when 'required_plugin' is specified"
                .into(),
        )),
        (None, Some(_)) => Err(AppError::BadRequest(
            "team_delegate_task requires 'required_plugin' when 'required_capability' is specified"
                .into(),
        )),
        (None, None) => Ok(None),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_rbac_requirement_reads_args_or_payload_and_validates_pair() {
        let top_level = json!({
            "required_plugin": "core.projects",
            "required_capability": "write"
        });
        assert_eq!(
            extract_rbac_requirement(&top_level, None).ok(),
            Some(Some(("core.projects".to_string(), "write".to_string())))
        );

        let nested_payload = json!({
            "required_plugin": "core.kb",
            "required_capability": "read"
        });
        assert_eq!(
            extract_rbac_requirement(&json!({}), Some(&nested_payload)).ok(),
            Some(Some(("core.kb".to_string(), "read".to_string())))
        );

        assert_eq!(extract_rbac_requirement(&json!({}), None).ok(), Some(None));
        assert!(extract_rbac_requirement(&json!({ "required_plugin": "core.kb" }), None).is_err());
        assert!(extract_rbac_requirement(&json!({ "required_capability": "read" }), None).is_err());
    }
}
