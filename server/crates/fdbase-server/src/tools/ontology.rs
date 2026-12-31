//! Built-in Ontology (`core.ontology`) agent tools wired in `fdbase-server`.

use std::str::FromStr;
use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_ontology::{OntologyActionDispatch, OntologyService};
use fdbase_proto::dto::ontology::{ExecuteOntologyActionRequest, QueryOntologyObjectsRequest};
use fdbase_proto::{
    AppError, OntologyActionTypeId, OntologyObjectId, OntologyObjectTypeId, Principal, SpaceId,
    ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

// ============================================================================
// 19. ontology_query (ReadOnly)
// ============================================================================

pub(super) struct OntologyQueryTool {
    ontology: Arc<OntologyService>,
}

impl OntologyQueryTool {
    pub(super) const fn new(ontology: Arc<OntologyService>) -> Self {
        Self { ontology }
    }
}

impl ToolHandler for OntologyQueryTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "ontology_query".to_string(),
            module_id: "ontology".to_string(),
            description: "Query ontology objects within the current space with strict OSP row filtering and PSP property masking."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "object_type_id": { "type": "string", "format": "uuid" },
                    "object_type_api_name": { "type": "string", "description": "Optional object type api_name filter" },
                    "q": { "type": "string", "description": "Optional text search query over visible fields" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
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
        let ontology = Arc::clone(&self.ontology);
        Box::pin(async move {
            let object_type_id = match args.get("object_type_id").and_then(Value::as_str) {
                Some(raw) if !raw.trim().is_empty() => {
                    Some(OntologyObjectTypeId::from_str(raw.trim()).map_err(|err| {
                        AppError::BadRequest(format!("invalid object_type_id: {err}"))
                    })?)
                }
                _ => None,
            };
            let object_type_api_name = args
                .get("object_type_api_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let q = args
                .get("q")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok());

            let res = ontology
                .query_objects(
                    principal,
                    QueryOntologyObjectsRequest {
                        space_id,
                        object_type_id,
                        object_type_api_name,
                        q,
                        limit,
                    },
                )
                .await?;

            let mut items = Vec::with_capacity(res.objects.len());
            for obj in &res.objects {
                let uri =
                    FdbUri::new(obj.space_id, "ontology", "object", obj.id.to_string(), None)?
                        .to_string();
                items.push(json!({
                    "uri": uri,
                    "object": obj,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "ontology_query".to_string(),
                ok: true,
                summary: format!(
                    "Returned {} of {} visible ontology object(s)",
                    items.len(),
                    res.total
                ),
                result_json: json!({
                    "total": res.total,
                    "policy_applied": res.policy_applied,
                    "objects": items,
                }),
            })
        })
    }
}

// ============================================================================
// 20. ontology_execute_action (WriteRequiresApproval)
// ============================================================================

pub(super) struct OntologyExecuteActionTool {
    ontology: Arc<OntologyService>,
}

impl OntologyExecuteActionTool {
    pub(super) const fn new(ontology: Arc<OntologyService>) -> Self {
        Self { ontology }
    }
}

impl ToolHandler for OntologyExecuteActionTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "ontology_execute_action".to_string(),
            module_id: "ontology".to_string(),
            description: "Execute a kinetic ontology action against a target object within the current space (requires HITL approval)."
                .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["action_type_id", "target_object_id", "params_json"],
                "properties": {
                    "action_type_id": { "type": "string", "format": "uuid" },
                    "target_object_id": { "type": "string", "format": "uuid" },
                    "params_json": { "type": "object", "description": "Patch parameters validated against allowed_patch_fields" },
                    "note": { "type": "string", "description": "Optional rationale note for the action run" }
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
        let ontology = Arc::clone(&self.ontology);
        Box::pin(async move {
            let action_type_raw = args
                .get("action_type_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "ontology_execute_action requires an 'action_type_id' UUID string".into(),
                    )
                })?;
            let action_type_id = OntologyActionTypeId::from_str(action_type_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid action_type_id: {err}")))?;

            let target_raw = args
                .get("target_object_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "ontology_execute_action requires a 'target_object_id' UUID string".into(),
                    )
                })?;
            let target_object_id = OntologyObjectId::from_str(target_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid target_object_id: {err}")))?;

            let params_json = args
                .get("params_json")
                .filter(|v| v.is_object())
                .cloned()
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "ontology_execute_action requires a 'params_json' JSON object".into(),
                    )
                })?;
            let note = args
                .get("note")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let target = ontology.get_object(principal, target_object_id).await?;
            if target.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "ontology object '{target_object_id}' does not belong to space '{space_id}'"
                )));
            }

            let dispatch = ontology
                .request_action_execution(
                    principal,
                    action_type_id,
                    ExecuteOntologyActionRequest {
                        target_object_id,
                        params_json,
                        note,
                    },
                )
                .await?;

            let (run, needs_approval) = match dispatch {
                OntologyActionDispatch::Completed(run) => (run, false),
                OntologyActionDispatch::NeedsApproval { run, .. } => (run, true),
            };

            let uri = FdbUri::new(
                run.space_id,
                "ontology",
                "action_run",
                run.id.to_string(),
                None,
            )?
            .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "ontology_execute_action".to_string(),
                ok: true,
                summary: format!(
                    "Ontology action run '{}' finished with status {:?}",
                    run.id, run.status
                ),
                result_json: json!({
                    "uri": uri,
                    "needs_approval": needs_approval,
                    "run": run,
                }),
            })
        })
    }
}
