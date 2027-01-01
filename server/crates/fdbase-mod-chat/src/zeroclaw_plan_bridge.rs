//! Read-only `/plan` mode tool descriptor pruning and [`PlanReadOnlyToolBridge`] decorator.

use std::sync::{Arc, Mutex};

use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation, ToolRiskLevel};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, Principal, SpaceId};
use serde_json::{Value, json};

use crate::bridge::{BoxFuture, ChatToolBridge};
use crate::service::plan_work::{
    PLAN_TOOL_PROPOSE_START_WORK, PLAN_TOOL_SAVE_PLAN, PlanVersionLedger, ProposedWorkTask,
};

/// Returns the built-in plan-thread tool descriptors (`save_plan` and `propose_start_work`).
#[must_use]
pub fn plan_builtin_tool_descriptors() -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: PLAN_TOOL_SAVE_PLAN.to_string(),
            module_id: "chat.plan".to_string(),
            description: "Save a versioned Markdown plan (<= 64 KiB). Automatically invalidates any older pending start-work proposal.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "Full Markdown plan content (<= 64 KiB)" }
                },
                "required": ["content"]
            }),
        },
        ToolDescriptor {
            name: PLAN_TOOL_PROPOSE_START_WORK.to_string(),
            module_id: "chat.plan".to_string(),
            description: "Propose starting 1-6 acyclic execution work tasks from the latest saved plan via an L1 HITL confirmation card.".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 6,
                        "items": {
                            "type": "object",
                            "properties": {
                                "task_key": { "type": "string" },
                                "title": { "type": "string" },
                                "after_task_key": { "type": "string" },
                                "worktree_branch": { "type": "string" }
                            },
                            "required": ["task_key", "title"]
                        }
                    }
                },
                "required": ["tasks"]
            }),
        },
    ]
}

/// Physically removes all write tools from `descriptors` for read-only `/plan` threads while
/// retaining read-only tools plus `save_plan` and `propose_start_work`.
#[must_use]
pub fn prune_descriptors_for_plan_mode(descriptors: &[ToolDescriptor]) -> Vec<ToolDescriptor> {
    let mut out: Vec<ToolDescriptor> = descriptors
        .iter()
        .filter(|d| {
            d.risk_level == ToolRiskLevel::ReadOnly
                && d.name != PLAN_TOOL_SAVE_PLAN
                && d.name != PLAN_TOOL_PROPOSE_START_WORK
        })
        .cloned()
        .collect();
    out.extend(plan_builtin_tool_descriptors());
    out
}

/// `ChatToolBridge` decorator enforcing hard read-only isolation in `/plan` threads:
/// - `list_tools*` physically strips every `WriteRequiresApproval` tool from the underlying bridge.
/// - `invoke_tool` deterministically rejects any non-read-only tool call (even hallucinated or
///   explicit `/tool <write_tool>` calls) before reaching the inner bridge.
/// - Executes `save_plan` / `propose_start_work` directly against the thread's [`PlanVersionLedger`].
pub struct PlanReadOnlyToolBridge {
    inner: Option<Arc<dyn ChatToolBridge>>,
    ledger: Arc<Mutex<PlanVersionLedger>>,
}

impl PlanReadOnlyToolBridge {
    #[must_use]
    pub fn new(
        inner: Option<Arc<dyn ChatToolBridge>>,
        ledger: Arc<Mutex<PlanVersionLedger>>,
    ) -> Self {
        Self { inner, ledger }
    }

    #[must_use]
    pub fn ledger(&self) -> Arc<Mutex<PlanVersionLedger>> {
        Arc::clone(&self.ledger)
    }
}

impl ChatToolBridge for PlanReadOnlyToolBridge {
    fn list_tools(&self) -> Vec<ToolDescriptor> {
        let base = self
            .inner
            .as_ref()
            .map(|b| b.list_tools())
            .unwrap_or_default();
        prune_descriptors_for_plan_mode(&base)
    }

    fn list_tools_for_space<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
    ) -> BoxFuture<'a, Result<Vec<ToolDescriptor>, AppError>> {
        Box::pin(async move {
            let base = match self.inner.as_ref() {
                Some(bridge) => bridge.list_tools_for_space(principal, space_id).await?,
                None => Vec::new(),
            };
            Ok(prune_descriptors_for_plan_mode(&base))
        })
    }

    fn invoke_tool<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        invocation: ToolInvocation,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let ledger = Arc::clone(&self.ledger);
        let inner = self.inner.clone();
        Box::pin(async move {
            if invocation.tool_name == PLAN_TOOL_SAVE_PLAN {
                let content = invocation
                    .arguments
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest("save_plan requires string field 'content'".into())
                    })?;
                let saved = ledger
                    .locked()
                    .save_plan(content.to_string(), Some(principal.user_id))?;
                return Ok(ToolExecutionOutput {
                    tool_name: PLAN_TOOL_SAVE_PLAN.to_string(),
                    ok: true,
                    summary: format!("Saved plan v{}", saved.version),
                    result_json: json!({
                        "plan_id": saved.id,
                        "version": saved.version,
                        "plan_open": saved.plan_open,
                    }),
                });
            }

            if invocation.tool_name == PLAN_TOOL_PROPOSE_START_WORK {
                let tasks_val = invocation.arguments.get("tasks").cloned().ok_or_else(|| {
                    AppError::BadRequest("propose_start_work requires array field 'tasks'".into())
                })?;
                let tasks: Vec<ProposedWorkTask> =
                    serde_json::from_value(tasks_val).map_err(|err| {
                        AppError::BadRequest(format!("invalid proposed tasks payload: {err}"))
                    })?;
                let (proposal_id, plan) = ledger.locked().propose_start_work(tasks)?;
                return Ok(ToolExecutionOutput {
                    tool_name: PLAN_TOOL_PROPOSE_START_WORK.to_string(),
                    ok: true,
                    summary: format!(
                        "Proposed start work for plan v{} ({} tasks)",
                        plan.version,
                        plan.proposed_tasks.len()
                    ),
                    result_json: json!({
                        "proposal_id": proposal_id,
                        "plan_id": plan.id,
                        "plan_version": plan.version,
                        "task_count": plan.proposed_tasks.len(),
                        "proposal_status": plan.proposal_status,
                    }),
                });
            }

            let Some(bridge) = inner else {
                return Err(AppError::Forbidden(format!(
                    "write or unknown tool '{}' is deterministically rejected in read-only /plan mode",
                    invocation.tool_name
                )));
            };
            let allowed_read_only = bridge
                .list_tools_for_space(principal, space_id)
                .await?
                .into_iter()
                .any(|d| d.name == invocation.tool_name && d.risk_level == ToolRiskLevel::ReadOnly);
            if !allowed_read_only {
                return Err(AppError::Forbidden(format!(
                    "tool '{}' is deterministically rejected in read-only /plan mode",
                    invocation.tool_name
                )));
            }
            bridge.invoke_tool(principal, space_id, invocation).await
        })
    }
}
