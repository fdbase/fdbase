//! L3 Workflows orchestration service (`WorkflowService`).
//!
//! Coordinates workflow definitions, Vault-encrypted webhook secrets, checkpointed DAG
//! execution, and crash-resumable HITL approval suspension/resumption.

use std::collections::HashMap;

use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, UpdateWorkflowRequest, WorkflowDefinitionSummary, WorkflowRunDetail,
    WorkflowRunSummary, WorkflowStepRunSummary,
};
use fdbase_proto::{
    AppError, ApprovalId, OrgId, Principal, Role, SecretScopeType, SpaceId, WorkflowId,
    WorkflowRunId, WorkflowRunStatus, WorkflowStepRunId, WorkflowStepStatus, WorkflowTriggerKind,
};
use serde_json::{Value, json};

use crate::domain::{
    StepEvalOutput, WorkflowRuntimeContext, constant_time_eq, evaluate_step,
    resolve_template_value, topological_order, validate_steps, validate_workflow_name,
};
use crate::repo::{
    AccessScope, InsertDefinitionParams, MAX_LIST_LIMIT, UpdateDefinitionParams, WorkflowRepo,
};

const DEFAULT_RUNS_LIMIT: i64 = 50;

/// Metadata emitted when a workflow step pauses for HITL approval so L4 orchestration can
/// create a kernel `approvals` record and link it via [`WorkflowService::attach_step_approval`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowPendingApproval {
    pub run_id: WorkflowRunId,
    pub step_run_id: WorkflowStepRunId,
    pub space_id: SpaceId,
    pub workflow_id: WorkflowId,
    pub step_key: String,
    pub title: String,
    pub summary: String,
    pub payload_json: Value,
}

/// Outcome of triggering or resuming a workflow run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowExecutionResult {
    pub detail: WorkflowRunDetail,
    pub pending_approval: Option<WorkflowPendingApproval>,
}

/// L3 Workflows service backed strictly by PG17 (`workflow_*` tables) and `SecretStore`.
#[derive(Debug, Clone)]
pub struct WorkflowService {
    repo: WorkflowRepo,
    secrets: SecretStore,
}

impl WorkflowService {
    #[must_use]
    pub const fn new(db: DbPool, secrets: SecretStore) -> Self {
        Self {
            repo: WorkflowRepo::new(db),
            secrets,
        }
    }

    fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    fn webhook_secret_name(workflow_id: WorkflowId) -> String {
        format!("workflow_webhook_{workflow_id}")
    }

    /// Lists workflow definitions in a space (bounded to `<= 200`).
    pub async fn list_workflows(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        self.repo
            .list_definitions(principal.org_id, space_id, MAX_LIST_LIMIT)
            .await
    }

    /// Fetches a single workflow definition by ID after enforcing space membership.
    pub async fn get_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        let rec = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), rec.summary.space_id)
            .await?;
        Ok(rec.summary)
    }

    /// Creates a new workflow definition, encrypting any provided `webhook_secret` in Vault.
    pub async fn create_workflow(
        &self,
        principal: &Principal,
        req: CreateWorkflowRequest,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let name = validate_workflow_name(&req.name)?;
        let steps = validate_steps(&req.steps)?;
        let description = req.description.unwrap_or_default().trim().to_string();
        let trigger_kind = req.trigger_kind.unwrap_or(WorkflowTriggerKind::Manual);
        let trigger_config_json = req.trigger_config_json.unwrap_or_else(|| json!({}));
        let enabled = req.enabled.unwrap_or(true);

        let workflow_id = WorkflowId::new();
        let webhook_secret_id = if let Some(raw_secret) = req.webhook_secret.as_deref() {
            let trimmed = raw_secret.trim();
            if trimmed.is_empty() {
                None
            } else {
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(req.space_id.as_uuid()),
                        &Self::webhook_secret_name(workflow_id),
                        trimmed.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                Some(secret_id)
            }
        } else {
            None
        };

        let rec = self
            .repo
            .insert_definition(InsertDefinitionParams {
                id: workflow_id,
                org_id: principal.org_id,
                space_id: req.space_id,
                name: &name,
                description: &description,
                trigger_kind,
                trigger_config_json: &trigger_config_json,
                steps: &steps,
                enabled,
                webhook_secret_id,
                created_by: Some(principal.user_id),
            })
            .await?;
        Ok(rec.summary)
    }

    /// Updates an existing workflow definition and increments its `version`.
    pub async fn update_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
        req: UpdateWorkflowRequest,
    ) -> Result<WorkflowDefinitionSummary, AppError> {
        let existing = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), existing.summary.space_id)
            .await?;

        let name = match req.name.as_deref() {
            Some(n) => validate_workflow_name(n)?,
            None => existing.summary.name.clone(),
        };
        let description = req
            .description
            .map(|d| d.trim().to_string())
            .unwrap_or_else(|| existing.summary.description.clone());
        let trigger_kind = req.trigger_kind.unwrap_or(existing.summary.trigger_kind);
        let trigger_config_json = req
            .trigger_config_json
            .unwrap_or_else(|| existing.summary.trigger_config_json.clone());
        let steps = match req.steps.as_deref() {
            Some(s) => validate_steps(s)?,
            None => existing.summary.steps.clone(),
        };
        let enabled = req.enabled.unwrap_or(existing.summary.enabled);

        let mut webhook_secret_id = existing.webhook_secret_id;
        if let Some(raw_secret) = req.webhook_secret.as_deref() {
            let trimmed = raw_secret.trim();
            if trimmed.is_empty() {
                if let Some(old_id) = webhook_secret_id.take() {
                    let _ = self.secrets.delete_secret(principal.org_id, old_id).await?;
                }
            } else {
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(existing.summary.space_id.as_uuid()),
                        &Self::webhook_secret_name(id),
                        trimmed.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                webhook_secret_id = Some(secret_id);
            }
        }

        let rec = self
            .repo
            .update_definition(UpdateDefinitionParams {
                org_id: principal.org_id,
                id,
                name: &name,
                description: &description,
                trigger_kind,
                trigger_config_json: &trigger_config_json,
                steps: &steps,
                enabled,
                webhook_secret_id,
            })
            .await?;
        Ok(rec.summary)
    }

    /// Deletes a workflow definition, its cascading runs, and its Vault webhook secret.
    pub async fn delete_workflow(
        &self,
        principal: &Principal,
        id: WorkflowId,
    ) -> Result<SpaceId, AppError> {
        let existing = self
            .repo
            .get_definition(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), existing.summary.space_id)
            .await?;

        let deleted = self.repo.delete_definition(principal.org_id, id).await?;
        if let Some(rec) = deleted
            && let Some(secret_id) = rec.webhook_secret_id
        {
            let _ = self
                .secrets
                .delete_secret(principal.org_id, secret_id)
                .await;
        }
        Ok(existing.summary.space_id)
    }

    /// Verifies a caller-supplied webhook secret using constant-time byte comparison against
    /// the decrypted Vault secret.
    pub async fn verify_webhook_secret(
        &self,
        org_id: OrgId,
        workflow_id: WorkflowId,
        provided_secret: &str,
    ) -> Result<bool, AppError> {
        let rec = self
            .repo
            .get_definition(org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        let Some(secret_id) = rec.webhook_secret_id else {
            return Ok(false);
        };
        let expected = self.secrets.get_secret_plaintext(org_id, secret_id).await?;
        Ok(constant_time_eq(&expected, provided_secret.as_bytes()))
    }

    /// Lists workflow runs in a space, optionally filtered by `workflow_id` (bounded to `<= 200`).
    pub async fn list_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        workflow_id: Option<WorkflowId>,
        limit: Option<usize>,
    ) -> Result<Vec<WorkflowRunSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let bounded = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_RUNS_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        self.repo
            .list_runs(principal.org_id, space_id, workflow_id, bounded)
            .await
    }

    /// Loads a workflow run along with all of its per-step checkpoint rows.
    pub async fn get_run_detail(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
    ) -> Result<WorkflowRunDetail, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), run_rec.summary.space_id)
            .await?;
        let steps = self.repo.list_step_runs(principal.org_id, run_id).await?;
        Ok(WorkflowRunDetail {
            run: run_rec.summary,
            steps,
        })
    }

    /// Triggers a new workflow run, pre-seeding all step runs in topological order and driving
    /// execution until completion, failure, or HITL approval suspension.
    pub async fn trigger_workflow(
        &self,
        principal: &Principal,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: Value,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let def = self
            .repo
            .get_definition(principal.org_id, workflow_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{workflow_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), def.summary.space_id)
            .await?;
        if !def.summary.enabled {
            return Err(AppError::BadRequest(format!(
                "workflow '{workflow_id}' is disabled"
            )));
        }

        let ordered_steps = topological_order(&def.summary.steps)?;
        let run_id = WorkflowRunId::new();
        let _ = self
            .repo
            .create_run_with_steps(
                run_id,
                principal.org_id,
                def.summary.space_id,
                workflow_id,
                trigger_kind,
                &input_json,
                Some(principal.user_id),
                &ordered_steps,
            )
            .await?;

        self.drive_run(principal, run_id).await
    }

    /// Persists a kernel HITL `approval_id` onto the suspended step run and parent run.
    pub async fn attach_step_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        step_run_id: WorkflowStepRunId,
        approval_id: ApprovalId,
    ) -> Result<WorkflowRunDetail, AppError> {
        self.repo
            .attach_step_approval(org_id, run_id, step_run_id, approval_id)
            .await?;
        let run_rec = self
            .repo
            .get_run(org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let steps = self.repo.list_step_runs(org_id, run_id).await?;
        Ok(WorkflowRunDetail {
            run: run_rec.summary,
            steps,
        })
    }

    /// Resumes a suspended `WaitingApproval` workflow run cleanly from PG17 state.
    ///
    /// Reloads the workflow definition, run row, and all step runs fresh from PG17 so this
    /// works identically after a full process restart on a brand-new `WorkflowService`.
    pub async fn resume_after_approval(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
        step_run_id: Option<WorkflowStepRunId>,
        approved: bool,
        note: Option<&str>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), run_rec.summary.space_id)
            .await?;

        if run_rec.summary.status != WorkflowRunStatus::WaitingApproval {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' is in status '{}' and cannot be resumed",
                run_rec.summary.status
            )));
        }

        let step_runs = self.repo.list_step_runs(principal.org_id, run_id).await?;
        let waiting_step = step_runs
            .iter()
            .find(|s| {
                s.status == WorkflowStepStatus::WaitingApproval
                    && step_run_id.is_none_or(|target| s.id == target)
            })
            .ok_or_else(|| {
                AppError::Conflict(format!(
                    "no waiting_approval step found for workflow run '{run_id}'"
                ))
            })?;

        if approved {
            let pending_payload = waiting_step
                .output_json
                .get("pending_payload")
                .cloned()
                .unwrap_or_else(|| waiting_step.output_json.clone());
            let approved_output = json!({
                "approved": true,
                "executed": true,
                "approved_by": principal.user_id,
                "note": note,
                "payload": pending_payload,
            });
            // Keep attempt_count intact (already incremented when the step entered WaitingApproval).
            let _ = self
                .repo
                .mark_step_succeeded(
                    principal.org_id,
                    waiting_step.id,
                    &waiting_step.input_json,
                    &approved_output,
                    false,
                )
                .await?;
            self.repo
                .clear_run_waiting_approval(principal.org_id, run_id)
                .await?;
            self.drive_run(principal, run_id).await
        } else {
            let reason = note.unwrap_or("approval rejected");
            let _ = self
                .repo
                .mark_step_failed(principal.org_id, waiting_step.id, reason, false)
                .await?;
            self.repo
                .mark_pending_steps_skipped(principal.org_id, run_id)
                .await?;
            let checkpoint = json!({
                "cancelled_at_step": waiting_step.step_key,
                "reason": reason,
            });
            self.repo
                .update_run_finished(
                    principal.org_id,
                    run_id,
                    WorkflowRunStatus::Cancelled,
                    &json!({ "cancelled": true, "reason": reason }),
                    &checkpoint,
                    Some(reason),
                )
                .await?;
            let detail = self.get_run_detail(principal, run_id).await?;
            Ok(WorkflowExecutionResult {
                detail,
                pending_approval: None,
            })
        }
    }

    /// `SpaceDeleteHook`: removes all `workflow_*` rows and Vault webhook secrets for a space.
    pub async fn delete_space_workflows(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let secret_ids = self.repo.delete_space_definitions(org_id, space_id).await?;
        for secret_id in secret_ids {
            let _ = self.secrets.delete_secret(org_id, secret_id).await;
        }
        Ok(())
    }

    async fn drive_run(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let run_rec = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let def = self
            .repo
            .get_definition(principal.org_id, run_rec.summary.workflow_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "workflow '{}' not found",
                    run_rec.summary.workflow_id
                ))
            })?;

        let ordered_steps = topological_order(&def.summary.steps)?;
        let persisted_steps = self.repo.list_step_runs(principal.org_id, run_id).await?;
        let step_map: HashMap<String, WorkflowStepRunSummary> = persisted_steps
            .iter()
            .cloned()
            .map(|s| (s.step_key.clone(), s))
            .collect();

        // Reconstruct runtime context strictly from PG17 state.
        let mut ctx = WorkflowRuntimeContext::from_persisted(
            run_rec.summary.input_json.clone(),
            &persisted_steps,
        );
        let mut completed_keys: Vec<String> = persisted_steps
            .iter()
            .filter(|s| s.status == WorkflowStepStatus::Succeeded)
            .map(|s| s.step_key.clone())
            .collect();

        self.repo
            .mark_run_running(principal.org_id, run_id, None)
            .await?;

        let mut last_output = Value::Null;
        for step in &ordered_steps {
            let step_run = step_map.get(&step.step_key).ok_or_else(|| {
                AppError::Internal(format!(
                    "missing persisted step_run '{}' for run '{run_id}'",
                    step.step_key
                ))
            })?;

            match step_run.status {
                WorkflowStepStatus::Succeeded => {
                    last_output = step_run.output_json.clone();
                    continue;
                }
                WorkflowStepStatus::Skipped => continue,
                WorkflowStepStatus::WaitingApproval => {
                    let detail = self.get_run_detail(principal, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: None,
                    });
                }
                WorkflowStepStatus::Failed => {
                    let detail = self.get_run_detail(principal, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: None,
                    });
                }
                WorkflowStepStatus::Pending | WorkflowStepStatus::Running => {}
            }

            self.repo
                .mark_run_running(principal.org_id, run_id, Some(&step.step_key))
                .await?;

            let step_input =
                resolve_template_value(&step.config_json, &ctx.run_input, &ctx.prior_outputs);

            match evaluate_step(step, &ctx.run_input, &ctx.prior_outputs) {
                Ok(StepEvalOutput::Completed(output_json)) => {
                    let _ = self
                        .repo
                        .mark_step_succeeded(
                            principal.org_id,
                            step_run.id,
                            &step_input,
                            &output_json,
                            true,
                        )
                        .await?;
                    ctx.record_step_output(step.step_key.clone(), output_json.clone());
                    completed_keys.push(step.step_key.clone());
                    last_output = output_json;
                }
                Ok(StepEvalOutput::NeedsApproval {
                    title,
                    summary,
                    payload_json,
                }) => {
                    let pending_output = json!({
                        "title": title,
                        "summary": summary,
                        "pending_payload": payload_json,
                    });
                    let _ = self
                        .repo
                        .mark_step_waiting_approval(
                            principal.org_id,
                            step_run.id,
                            &step_input,
                            &pending_output,
                        )
                        .await?;
                    let checkpoint = json!({
                        "completed_steps": completed_keys,
                        "waiting_step_key": step.step_key,
                        "waiting_step_run_id": step_run.id,
                    });
                    self.repo
                        .update_run_waiting_approval(
                            principal.org_id,
                            run_id,
                            &step.step_key,
                            &checkpoint,
                        )
                        .await?;
                    let detail = self.get_run_detail(principal, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: Some(WorkflowPendingApproval {
                            run_id,
                            step_run_id: step_run.id,
                            space_id: run_rec.summary.space_id,
                            workflow_id: run_rec.summary.workflow_id,
                            step_key: step.step_key.clone(),
                            title,
                            summary,
                            payload_json,
                        }),
                    });
                }
                Err(err) => {
                    let err_msg = err.to_string();
                    let _ = self
                        .repo
                        .mark_step_failed(principal.org_id, step_run.id, &err_msg, true)
                        .await?;
                    self.repo
                        .mark_pending_steps_skipped(principal.org_id, run_id)
                        .await?;
                    let checkpoint = json!({
                        "completed_steps": completed_keys,
                        "failed_step_key": step.step_key,
                    });
                    self.repo
                        .update_run_finished(
                            principal.org_id,
                            run_id,
                            WorkflowRunStatus::Failed,
                            &json!({ "steps": ctx.prior_outputs }),
                            &checkpoint,
                            Some(&err_msg),
                        )
                        .await?;
                    let detail = self.get_run_detail(principal, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: None,
                    });
                }
            }
        }

        let final_output = json!({
            "steps": ctx.prior_outputs,
            "last_output": last_output,
        });
        let final_checkpoint = json!({
            "completed_steps": completed_keys,
        });
        self.repo
            .update_run_finished(
                principal.org_id,
                run_id,
                WorkflowRunStatus::Succeeded,
                &final_output,
                &final_checkpoint,
                None,
            )
            .await?;

        let detail = self.get_run_detail(principal, run_id).await?;
        Ok(WorkflowExecutionResult {
            detail,
            pending_approval: None,
        })
    }
}
