//! Built-in Workflows (`core.workflows`) agent tools wired in `fdbase-server`.
//!
//! Enforces strict `(principal.org_id, space_id)` isolation and `core.workflows` plugin checks.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_workflows::WorkflowService;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel, WorkflowId,
    WorkflowRunId, WorkflowTriggerKind,
};
use serde_json::{Value, json};

use crate::routes::workflows::{
    handle_workflow_pending_approval_with, publish_workflow_run_event_with,
};

// ============================================================================
// 1. workflow_trigger (WriteRequiresApproval)
// ============================================================================

pub(super) struct WorkflowTriggerTool {
    core: Arc<CoreServices>,
    workflows: Arc<WorkflowService>,
}

impl WorkflowTriggerTool {
    pub(super) const fn new(core: Arc<CoreServices>, workflows: Arc<WorkflowService>) -> Self {
        Self { core, workflows }
    }
}

impl ToolHandler for WorkflowTriggerTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workflow_trigger".to_string(),
            module_id: "workflows".to_string(),
            description: "Trigger a persisted DAG workflow within the current space (requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["workflow_id"],
                "properties": {
                    "workflow_id": { "type": "string", "format": "uuid" },
                    "input_json": { "type": "object", "description": "Optional JSON input payload for the workflow run" },
                    "idempotency_key": { "type": "string", "description": "Optional deduplication key for idempotent triggering" }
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
        let workflows = Arc::clone(&self.workflows);
        Box::pin(async move {
            core.plugins
                .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
                .await?;

            let wf_id_raw = args
                .get("workflow_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "workflow_trigger requires a 'workflow_id' UUID string".into(),
                    )
                })?;
            let workflow_id = WorkflowId::from_str(wf_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid workflow_id: {err}")))?;

            let wf = workflows.get_workflow(principal, workflow_id).await?;
            if wf.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "workflow '{workflow_id}' does not belong to space '{space_id}'"
                )));
            }

            let input_json = args.get("input_json").cloned().unwrap_or_else(|| json!({}));
            let idempotency_key = args
                .get("idempotency_key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let exec = workflows
                .trigger_workflow_with_idempotency(
                    principal,
                    workflow_id,
                    WorkflowTriggerKind::Manual,
                    input_json,
                    idempotency_key,
                )
                .await?;
            let detail =
                handle_workflow_pending_approval_with(&core.approvals, &workflows, principal, exec)
                    .await?;
            publish_workflow_run_event_with(&core.events, &detail);

            let uri = FdbUri::new(
                detail.run.space_id,
                "workflows",
                "run",
                detail.run.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "workflow_trigger".to_string(),
                ok: true,
                summary: format!(
                    "Triggered workflow '{}' (run {}, status {:?})",
                    wf.name, detail.run.id, detail.run.status
                ),
                result_json: json!({
                    "uri": uri,
                    "run": detail.run,
                    "steps": detail.steps,
                    "pending_approval": detail.run.waiting_approval_id.is_some(),
                    "waiting_approval_id": detail.run.waiting_approval_id,
                }),
            })
        })
    }
}

// ============================================================================
// 2. workflow_list (ReadOnly)
// ============================================================================

pub(super) struct WorkflowListTool {
    core: Arc<CoreServices>,
    workflows: Arc<WorkflowService>,
}

impl WorkflowListTool {
    pub(super) const fn new(core: Arc<CoreServices>, workflows: Arc<WorkflowService>) -> Self {
        Self { core, workflows }
    }
}

impl ToolHandler for WorkflowListTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workflow_list".to_string(),
            module_id: "workflows".to_string(),
            description: "List persisted DAG workflows within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "enabled_only": { "type": "boolean", "description": "When true, only return enabled workflows" }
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
        let workflows = Arc::clone(&self.workflows);
        Box::pin(async move {
            core.plugins
                .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
                .await?;
            let enabled_only = args
                .get("enabled_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let mut list = workflows.list_workflows(principal, space_id).await?;
            if enabled_only {
                list.retain(|w| w.enabled);
            }

            let mut items = Vec::with_capacity(list.len());
            for wf in &list {
                let uri = FdbUri::new(
                    wf.space_id,
                    "workflows",
                    "workflow",
                    wf.id.to_string(),
                    None,
                )?
                .to_string();
                items.push(json!({
                    "uri": uri,
                    "workflow_id": wf.id,
                    "name": wf.name,
                    "description": wf.description,
                    "trigger_kind": wf.trigger_kind,
                    "enabled": wf.enabled,
                    "version": wf.version,
                    "step_count": wf.steps.len(),
                    "next_run_at": wf.next_run_at,
                    "last_run_at": wf.last_run_at,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "workflow_list".to_string(),
                ok: true,
                summary: format!("Found {} workflow(s) in space", items.len()),
                result_json: json!({ "workflows": items }),
            })
        })
    }
}

// ============================================================================
// 3. workflow_get (ReadOnly)
// ============================================================================

pub(super) struct WorkflowGetTool {
    core: Arc<CoreServices>,
    workflows: Arc<WorkflowService>,
}

impl WorkflowGetTool {
    pub(super) const fn new(core: Arc<CoreServices>, workflows: Arc<WorkflowService>) -> Self {
        Self { core, workflows }
    }
}

impl ToolHandler for WorkflowGetTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workflow_get".to_string(),
            module_id: "workflows".to_string(),
            description: "Inspect a persisted workflow definition and its DAG steps within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["workflow_id"],
                "properties": {
                    "workflow_id": { "type": "string", "format": "uuid" }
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
        let workflows = Arc::clone(&self.workflows);
        Box::pin(async move {
            core.plugins
                .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
                .await?;
            let wf_id_raw = args
                .get("workflow_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest("workflow_get requires a 'workflow_id' UUID string".into())
                })?;
            let workflow_id = WorkflowId::from_str(wf_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid workflow_id: {err}")))?;

            let wf = workflows.get_workflow(principal, workflow_id).await?;
            if wf.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "workflow '{workflow_id}' does not belong to space '{space_id}'"
                )));
            }
            let uri = FdbUri::new(
                wf.space_id,
                "workflows",
                "workflow",
                wf.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "workflow_get".to_string(),
                ok: true,
                summary: format!(
                    "Loaded workflow '{}' (v{}, {} step(s))",
                    wf.name,
                    wf.version,
                    wf.steps.len()
                ),
                result_json: json!({
                    "uri": uri,
                    "workflow": wf,
                }),
            })
        })
    }
}

// ============================================================================
// 4. workflow_run_status (ReadOnly)
// ============================================================================

pub(super) struct WorkflowRunStatusTool {
    core: Arc<CoreServices>,
    workflows: Arc<WorkflowService>,
}

impl WorkflowRunStatusTool {
    pub(super) const fn new(core: Arc<CoreServices>, workflows: Arc<WorkflowService>) -> Self {
        Self { core, workflows }
    }
}

impl ToolHandler for WorkflowRunStatusTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "workflow_run_status".to_string(),
            module_id: "workflows".to_string(),
            description: "Inspect a workflow run's execution status and step checkpoints (or list recent runs in the current space)."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "run_id": { "type": "string", "format": "uuid", "description": "Specific workflow run ID to inspect" },
                    "workflow_id": { "type": "string", "format": "uuid", "description": "Optional workflow ID filter when listing recent runs" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Max recent runs to return when run_id is omitted" }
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
        let workflows = Arc::clone(&self.workflows);
        Box::pin(async move {
            core.plugins
                .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
                .await?;

            if let Some(run_id_raw) = args
                .get("run_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let run_id = WorkflowRunId::from_str(run_id_raw)
                    .map_err(|err| AppError::BadRequest(format!("invalid run_id: {err}")))?;
                let detail = workflows.get_run_detail(principal, run_id).await?;
                if detail.run.space_id != space_id {
                    return Err(AppError::Forbidden(format!(
                        "workflow run '{run_id}' does not belong to space '{space_id}'"
                    )));
                }
                let uri = FdbUri::new(
                    detail.run.space_id,
                    "workflows",
                    "run",
                    detail.run.id.to_string(),
                    None,
                )?
                .to_string();

                return Ok(ToolExecutionOutput {
                    tool_name: "workflow_run_status".to_string(),
                    ok: true,
                    summary: format!(
                        "Workflow run {} is {:?} ({} step(s))",
                        detail.run.id,
                        detail.run.status,
                        detail.steps.len()
                    ),
                    result_json: json!({
                        "uri": uri,
                        "run": detail.run,
                        "steps": detail.steps,
                    }),
                });
            }

            let workflow_id =
                match args
                    .get("workflow_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw) => Some(WorkflowId::from_str(raw).map_err(|err| {
                        AppError::BadRequest(format!("invalid workflow_id: {err}"))
                    })?),
                    None => None,
                };
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .map(|v| v.clamp(1, 50))
                .or(Some(20));

            let runs = workflows
                .list_runs(principal, space_id, workflow_id, limit)
                .await?;
            Ok(ToolExecutionOutput {
                tool_name: "workflow_run_status".to_string(),
                ok: true,
                summary: format!("Found {} workflow run(s) in space", runs.len()),
                result_json: json!({ "runs": runs }),
            })
        })
    }
}
