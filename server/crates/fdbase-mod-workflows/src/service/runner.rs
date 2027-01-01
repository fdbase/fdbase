//! DAG execution driver, HITL approval resumption with real side-effect execution,
//! conditional branching, retries, and per-step timeouts.

use std::collections::HashMap;
use std::time::Duration;

use fdbase_proto::dto::workflows::{WorkflowRunDetail, WorkflowStepRunSummary, WorkflowStepSpec};
use fdbase_proto::{
    AppError, OrgId, Principal, UserId, WorkflowRunId, WorkflowRunStatus, WorkflowStepRunId,
    WorkflowStepStatus,
};
use serde_json::{Value, json};

use crate::domain::{
    DEFAULT_STEP_TIMEOUT_SECS, MAX_STEP_RETRIES, MAX_STEP_TIMEOUT_SECS, StepEvalOutput,
    WorkflowRuntimeContext, build_approval_metadata, check_step_skip_reason, evaluate_pure_step,
    is_side_effecting_step, resolve_template_value, topological_order,
};
use crate::executor::WorkflowStepExecContext;
use crate::repo::WorkflowRunRecord;

use super::{WorkflowExecutionResult, WorkflowPendingApproval, WorkflowService};

impl WorkflowService {
    /// Drives an already-created workflow run to completion, failure, or HITL suspension.
    pub async fn drive_run_by_id(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        actor: Option<&Principal>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        self.drive_run(org_id, run_id, actor).await
    }

    /// Resumes a suspended `WaitingApproval` workflow run atomically from PG17 state.
    ///
    /// Uses `SELECT ... FOR UPDATE` + status guard to prevent double-resume races.
    /// When `approved == true`, executes the approved step via `WorkflowStepExecutor` (for
    /// side-effecting kinds) or `evaluate_pure_step` (for pure kinds), persists its real output,
    /// and drives all remaining DAG steps.
    pub async fn resume_after_approval(
        &self,
        principal: &Principal,
        run_id: WorkflowRunId,
        step_run_id: Option<WorkflowStepRunId>,
        approved: bool,
        note: Option<&str>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let pre_run = self
            .repo
            .get_run(principal.org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), pre_run.summary.space_id)
            .await?;

        if !approved {
            let reason = note.unwrap_or("approval rejected");
            let detail = self
                .repo
                .reject_waiting_approval(principal.org_id, run_id, step_run_id, reason)
                .await?;
            return Ok(WorkflowExecutionResult {
                detail,
                pending_approval: None,
            });
        }

        let claimed = self
            .repo
            .claim_waiting_approval_for_approve(principal.org_id, run_id, step_run_id)
            .await?;

        let ordered_steps = self.resolve_run_steps(&claimed.run).await?;
        let step_spec = ordered_steps
            .iter()
            .find(|s| s.step_key == claimed.waiting_step.step_key)
            .cloned()
            .ok_or_else(|| {
                AppError::Internal(format!(
                    "step spec '{}' missing from run snapshot for run '{run_id}'",
                    claimed.waiting_step.step_key
                ))
            })?;

        let ctx = WorkflowRuntimeContext::from_persisted(
            claimed.run.summary.input_json.clone(),
            &claimed.all_steps,
        );
        let resolved_config =
            resolve_template_value(&step_spec.config_json, &ctx.run_input, &ctx.prior_outputs);

        let exec_result = if is_side_effecting_step(step_spec.kind) {
            let exec_ctx = WorkflowStepExecContext {
                org_id: principal.org_id,
                space_id: claimed.run.summary.space_id,
                workflow_id: claimed.run.summary.workflow_id,
                run_id,
                step_run_id: claimed.waiting_step.id,
                step: step_spec.clone(),
                resolved_config: resolved_config.clone(),
                run_input: ctx.run_input.clone(),
                prior_outputs: ctx.prior_outputs.clone(),
                principal: Some(principal.clone()),
                approved_by: Some(principal.user_id),
                approval_note: note.map(str::to_string),
                cancel: self.cancel.clone(),
            };
            self.execute_side_effect_with_retries(&step_spec, exec_ctx)
                .await
        } else {
            evaluate_pure_step(&step_spec, &ctx.run_input, &ctx.prior_outputs)
                .map(|out| {
                    let val = match out {
                        StepEvalOutput::Completed(v) => v,
                        StepEvalOutput::NeedsApproval { payload_json, .. } => payload_json,
                    };
                    (val, 1)
                })
                .map_err(|err| (err, 1))
        };

        match exec_result {
            Ok((raw_output, extra_retries)) => {
                let attempt_delta = extra_retries.saturating_sub(1);
                let approved_output = attach_approval_metadata(raw_output, principal.user_id, note);
                let _ = self
                    .repo
                    .mark_step_succeeded(
                        principal.org_id,
                        claimed.waiting_step.id,
                        &resolved_config,
                        &approved_output,
                        attempt_delta,
                    )
                    .await?;
                self.drive_run(principal.org_id, run_id, Some(principal))
                    .await
            }
            Err((err, extra_retries)) => {
                let err_msg = err.to_string();
                let attempt_delta = extra_retries.saturating_sub(1);
                let _ = self
                    .repo
                    .mark_step_failed(
                        principal.org_id,
                        claimed.waiting_step.id,
                        Some(&resolved_config),
                        &err_msg,
                        attempt_delta,
                    )
                    .await?;
                if step_spec.continue_on_error {
                    return self
                        .drive_run(principal.org_id, run_id, Some(principal))
                        .await;
                }
                let completed_keys: Vec<String> = claimed
                    .all_steps
                    .iter()
                    .filter(|s| s.status == WorkflowStepStatus::Succeeded)
                    .map(|s| s.step_key.clone())
                    .collect();
                self.finish_run_failed(
                    principal.org_id,
                    run_id,
                    &step_spec.step_key,
                    &completed_keys,
                    &ctx.prior_outputs,
                    &err_msg,
                )
                .await
            }
        }
    }

    pub(super) async fn load_run_detail_internal(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<WorkflowRunDetail, AppError> {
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

    async fn resolve_run_steps(
        &self,
        run_rec: &WorkflowRunRecord,
    ) -> Result<Vec<WorkflowStepSpec>, AppError> {
        if let Some(snapshot) = &run_rec.steps_snapshot {
            return Ok(snapshot.clone());
        }
        let def = self
            .repo
            .get_definition(run_rec.summary.org_id, run_rec.summary.workflow_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "workflow '{}' not found",
                    run_rec.summary.workflow_id
                ))
            })?;
        topological_order(&def.summary.steps)
    }

    pub(super) async fn drive_run(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        actor: Option<&Principal>,
    ) -> Result<WorkflowExecutionResult, AppError> {
        let run_rec = self
            .repo
            .get_run(org_id, run_id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;

        let ordered_steps = self.resolve_run_steps(&run_rec).await?;
        let persisted_steps = self.repo.list_step_runs(org_id, run_id).await?;
        let step_map: HashMap<String, WorkflowStepRunSummary> = persisted_steps
            .iter()
            .cloned()
            .map(|s| (s.step_key.clone(), s))
            .collect();

        let mut ctx = WorkflowRuntimeContext::from_persisted(
            run_rec.summary.input_json.clone(),
            &persisted_steps,
        );
        let mut completed_keys: Vec<String> = persisted_steps
            .iter()
            .filter(|s| s.status == WorkflowStepStatus::Succeeded)
            .map(|s| s.step_key.clone())
            .collect();

        self.repo.mark_run_running(org_id, run_id, None).await?;

        let mut last_output = Value::Null;
        for step in &ordered_steps {
            if self.repo.get_run_status(org_id, run_id).await? == Some(WorkflowRunStatus::Cancelled)
            {
                let detail = self.load_run_detail_internal(org_id, run_id).await?;
                return Ok(WorkflowExecutionResult {
                    detail,
                    pending_approval: None,
                });
            }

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
                    let detail = self.load_run_detail_internal(org_id, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: None,
                    });
                }
                WorkflowStepStatus::Failed => {
                    if step.continue_on_error {
                        continue;
                    }
                    let detail = self.load_run_detail_internal(org_id, run_id).await?;
                    return Ok(WorkflowExecutionResult {
                        detail,
                        pending_approval: None,
                    });
                }
                WorkflowStepStatus::Pending | WorkflowStepStatus::Running => {}
            }

            match check_step_skip_reason(
                step,
                &ctx.run_input,
                &ctx.prior_outputs,
                &ctx.step_statuses,
            ) {
                Ok(Some(skip_reason)) => {
                    let _ = self
                        .repo
                        .mark_step_skipped(org_id, step_run.id, &skip_reason)
                        .await?;
                    ctx.record_step_status(step.step_key.clone(), WorkflowStepStatus::Skipped);
                    continue;
                }
                Ok(None) => {}
                Err(err) => {
                    let err_msg = err.to_string();
                    let _ = self
                        .repo
                        .mark_step_failed(org_id, step_run.id, None, &err_msg, 1)
                        .await?;
                    ctx.record_step_status(step.step_key.clone(), WorkflowStepStatus::Failed);
                    if step.continue_on_error {
                        continue;
                    }
                    return self
                        .finish_run_failed(
                            org_id,
                            run_id,
                            &step.step_key,
                            &completed_keys,
                            &ctx.prior_outputs,
                            &err_msg,
                        )
                        .await;
                }
            }

            self.repo
                .mark_run_running(org_id, run_id, Some(&step.step_key))
                .await?;

            let resolved_config =
                resolve_template_value(&step.config_json, &ctx.run_input, &ctx.prior_outputs);

            if step.requires_approval {
                let (title, summary, payload_json) = build_approval_metadata(
                    step,
                    &resolved_config,
                    &ctx.run_input,
                    &ctx.prior_outputs,
                );
                let pending_output = json!({
                    "title": title,
                    "summary": summary,
                    "pending_payload": payload_json,
                });
                let _ = self
                    .repo
                    .mark_step_waiting_approval(
                        org_id,
                        step_run.id,
                        &resolved_config,
                        &pending_output,
                    )
                    .await?;
                let checkpoint = json!({
                    "completed_steps": completed_keys,
                    "waiting_step_key": step.step_key,
                    "waiting_step_run_id": step_run.id,
                });
                self.repo
                    .update_run_waiting_approval(org_id, run_id, &step.step_key, &checkpoint)
                    .await?;
                let detail = self.load_run_detail_internal(org_id, run_id).await?;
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

            self.repo
                .mark_step_running(org_id, step_run.id, &resolved_config)
                .await?;

            let step_exec_result = if is_side_effecting_step(step.kind) {
                let exec_ctx = WorkflowStepExecContext {
                    org_id,
                    space_id: run_rec.summary.space_id,
                    workflow_id: run_rec.summary.workflow_id,
                    run_id,
                    step_run_id: step_run.id,
                    step: step.clone(),
                    resolved_config: resolved_config.clone(),
                    run_input: ctx.run_input.clone(),
                    prior_outputs: ctx.prior_outputs.clone(),
                    principal: actor.cloned(),
                    approved_by: None,
                    approval_note: None,
                    cancel: self.cancel.clone(),
                };
                self.execute_side_effect_with_retries(step, exec_ctx).await
            } else {
                evaluate_pure_step(step, &ctx.run_input, &ctx.prior_outputs)
                    .map(|out| {
                        let val = match out {
                            StepEvalOutput::Completed(v) => v,
                            StepEvalOutput::NeedsApproval { payload_json, .. } => payload_json,
                        };
                        (val, 1)
                    })
                    .map_err(|err| (err, 1))
            };

            match step_exec_result {
                Ok((output_json, attempts)) => {
                    let _ = self
                        .repo
                        .mark_step_succeeded(
                            org_id,
                            step_run.id,
                            &resolved_config,
                            &output_json,
                            attempts,
                        )
                        .await?;
                    ctx.record_step_output(step.step_key.clone(), output_json.clone());
                    completed_keys.push(step.step_key.clone());
                    last_output = output_json;
                }
                Err((err, attempts)) => {
                    let err_msg = err.to_string();
                    let _ = self
                        .repo
                        .mark_step_failed(
                            org_id,
                            step_run.id,
                            Some(&resolved_config),
                            &err_msg,
                            attempts,
                        )
                        .await?;
                    ctx.record_step_status(step.step_key.clone(), WorkflowStepStatus::Failed);
                    if step.continue_on_error {
                        continue;
                    }
                    return self
                        .finish_run_failed(
                            org_id,
                            run_id,
                            &step.step_key,
                            &completed_keys,
                            &ctx.prior_outputs,
                            &err_msg,
                        )
                        .await;
                }
            }
        }

        let final_output = json!({
            "steps": ctx.prior_outputs,
            "last_output": last_output,
        });
        let final_checkpoint = json!({ "completed_steps": completed_keys });
        self.repo
            .update_run_finished(
                org_id,
                run_id,
                WorkflowRunStatus::Succeeded,
                &final_output,
                &final_checkpoint,
                None,
            )
            .await?;

        let detail = self.load_run_detail_internal(org_id, run_id).await?;
        Ok(WorkflowExecutionResult {
            detail,
            pending_approval: None,
        })
    }

    async fn finish_run_failed(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        failed_step_key: &str,
        completed_keys: &[String],
        prior_outputs: &HashMap<String, Value>,
        err_msg: &str,
    ) -> Result<WorkflowExecutionResult, AppError> {
        self.repo.mark_pending_steps_skipped(org_id, run_id).await?;
        let checkpoint = json!({
            "completed_steps": completed_keys,
            "failed_step_key": failed_step_key,
        });
        self.repo
            .update_run_finished(
                org_id,
                run_id,
                WorkflowRunStatus::Failed,
                &json!({ "steps": prior_outputs }),
                &checkpoint,
                Some(err_msg),
            )
            .await?;
        let detail = self.load_run_detail_internal(org_id, run_id).await?;
        Ok(WorkflowExecutionResult {
            detail,
            pending_approval: None,
        })
    }

    async fn execute_side_effect_with_retries(
        &self,
        step: &WorkflowStepSpec,
        exec_ctx: WorkflowStepExecContext,
    ) -> Result<(Value, i32), (AppError, i32)> {
        let timeout_secs = step
            .timeout_secs
            .unwrap_or(DEFAULT_STEP_TIMEOUT_SECS)
            .clamp(1, MAX_STEP_TIMEOUT_SECS);
        let max_retries = step.max_retries.unwrap_or(0).min(MAX_STEP_RETRIES);
        let timeout_dur = Duration::from_secs(timeout_secs);

        let mut attempts: i32 = 0;
        loop {
            attempts += 1;
            let attempt_res = tokio::select! {
                () = exec_ctx.cancel.cancelled() => {
                    Err(AppError::Conflict("workflow step cancelled during execution".into()))
                }
                timed = tokio::time::timeout(timeout_dur, self.executor.execute_step(exec_ctx.clone())) => {
                    match timed {
                        Ok(inner) => inner,
                        Err(_) => Err(AppError::Internal(format!(
                            "workflow step '{}' timed out after {timeout_secs}s",
                            step.step_key
                        ))),
                    }
                }
            };

            match attempt_res {
                Ok(val) => return Ok((val, attempts)),
                Err(err) => {
                    let retry_idx = u32::try_from(attempts - 1).unwrap_or(u32::MAX);
                    let can_retry = retry_idx < max_retries && is_retryable_step_error(&err);
                    if !can_retry {
                        return Err((err, attempts));
                    }
                    let backoff_ms = 50u64.saturating_mul(1u64 << retry_idx.min(4)).min(1_000);
                    tokio::select! {
                        () = exec_ctx.cancel.cancelled() => {
                            return Err((AppError::Conflict("workflow step cancelled during retry backoff".into()), attempts));
                        }
                        () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                    }
                }
            }
        }
    }
}

fn is_retryable_step_error(err: &AppError) -> bool {
    matches!(err, AppError::Internal(_) | AppError::RateLimited(_))
}

fn attach_approval_metadata(mut output: Value, approved_by: UserId, note: Option<&str>) -> Value {
    if let Value::Object(ref mut map) = output {
        map.entry("approved".to_string())
            .or_insert_with(|| json!(true));
        map.entry("executed".to_string())
            .or_insert_with(|| json!(true));
        map.entry("approved_by".to_string())
            .or_insert_with(|| json!(approved_by));
        if let Some(note_text) = note {
            map.entry("note".to_string())
                .or_insert_with(|| json!(note_text));
        }
        output
    } else {
        json!({
            "approved": true,
            "executed": true,
            "approved_by": approved_by,
            "note": note,
            "result": output,
        })
    }
}
