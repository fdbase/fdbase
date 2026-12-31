//! Built-in Workflows (`core.workflows`) agent tools wired in `fdbase-server`.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_workflows::WorkflowService;
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel, WorkflowId,
    WorkflowTriggerKind,
};
use serde_json::{Value, json};

// ============================================================================
// 18. workflow_trigger (WriteRequiresApproval)
// ============================================================================

pub(super) struct WorkflowTriggerTool {
    workflows: Arc<WorkflowService>,
}

impl WorkflowTriggerTool {
    pub(super) const fn new(workflows: Arc<WorkflowService>) -> Self {
        Self { workflows }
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
                    "input_json": { "type": "object", "description": "Optional JSON input payload for the workflow run" }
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
        let workflows = Arc::clone(&self.workflows);
        Box::pin(async move {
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

            let exec = workflows
                .trigger_workflow(
                    principal,
                    workflow_id,
                    WorkflowTriggerKind::Manual,
                    input_json,
                )
                .await?;
            let uri = FdbUri::new(
                exec.detail.run.space_id,
                "workflows",
                "run",
                exec.detail.run.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "workflow_trigger".to_string(),
                ok: true,
                summary: format!(
                    "Triggered workflow '{}' (run {}, status {:?})",
                    wf.name, exec.detail.run.id, exec.detail.run.status
                ),
                result_json: json!({
                    "uri": uri,
                    "run": exec.detail.run,
                    "steps": exec.detail.steps,
                    "pending_approval": exec.pending_approval.is_some(),
                }),
            })
        })
    }
}
