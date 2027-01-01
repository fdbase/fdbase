//! Atomic PG17 lifecycle transactions: approval claim/rejection (`SELECT ... FOR UPDATE`),
//! run cancellation, retry checkpoint reset, and orphaned run recovery.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::workflows::{WorkflowRunDetail, WorkflowStepRunSummary};
use fdbase_proto::{
    AppError, OrgId, WorkflowRunId, WorkflowRunStatus, WorkflowStepRunId, WorkflowStepStatus,
};
use serde_json::json;
use uuid::Uuid;

use super::{
    ClaimedApprovalStep, RUN_COLS, STEP_RUN_COLS, WorkflowRepo, WorkflowRunRecord, col, db_err,
    row_to_run_record, row_to_step_run,
};

impl WorkflowRepo {
    /// Atomically locks a `waiting_approval` run (`SELECT ... FOR UPDATE`), verifies its status
    /// and target step, and transitions both the run and step to `running` so concurrent resume
    /// requests cannot execute the approved side effect twice.
    pub(crate) async fn claim_waiting_approval_for_approve(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        step_run_id: Option<WorkflowStepRunId>,
    ) -> Result<ClaimedApprovalStep, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting claim approval tx", e))?;

        let run_sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs WHERE org_id = $1 AND id = $2 FOR UPDATE"
        );
        let run_row = sqlx::query(&run_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow run for approval", e))?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let run_rec = row_to_run_record(&run_row)?;

        if run_rec.summary.status != WorkflowRunStatus::WaitingApproval {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' is in status '{}' and cannot be resumed",
                run_rec.summary.status
            )));
        }

        let steps_sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY step_order ASC, step_key ASC \
             FOR UPDATE"
        );
        let step_rows = sqlx::query(&steps_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow step runs for approval", e))?;
        let all_steps: Vec<WorkflowStepRunSummary> = step_rows
            .iter()
            .map(row_to_step_run)
            .collect::<Result<_, _>>()?;

        let waiting_step = all_steps
            .iter()
            .find(|s| {
                s.status == WorkflowStepStatus::WaitingApproval
                    && step_run_id.is_none_or(|target| s.id == target)
            })
            .cloned()
            .ok_or_else(|| {
                AppError::Conflict(format!(
                    "no waiting_approval step found for workflow run '{run_id}'"
                ))
            })?;

        let run_update = sqlx::query(
            "UPDATE workflow_runs \
             SET status = 'running', \
                 waiting_approval_id = NULL \
             WHERE org_id = $1 AND id = $2 AND status = 'waiting_approval'",
        )
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("transitioning run from waiting_approval to running", e))?;
        if run_update.rows_affected() != 1 {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' was concurrently resumed"
            )));
        }

        let step_update = sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'running' \
             WHERE org_id = $1 AND id = $2 AND status = 'waiting_approval'",
        )
        .bind(org_id.as_uuid())
        .bind(waiting_step.id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("transitioning step from waiting_approval to running", e))?;
        if step_update.rows_affected() != 1 {
            return Err(AppError::Conflict(format!(
                "workflow step '{}' was concurrently resumed",
                waiting_step.step_key
            )));
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing claim approval tx", e))?;

        Ok(ClaimedApprovalStep {
            run: run_rec,
            waiting_step,
            all_steps,
        })
    }

    /// Atomically locks a `waiting_approval` run, marks the waiting step `failed`, marks
    /// remaining `pending` steps `skipped`, and transitions the run to `cancelled`.
    pub(crate) async fn reject_waiting_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        step_run_id: Option<WorkflowStepRunId>,
        reason: &str,
    ) -> Result<WorkflowRunDetail, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting reject approval tx", e))?;

        let run_sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs WHERE org_id = $1 AND id = $2 FOR UPDATE"
        );
        let run_row = sqlx::query(&run_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow run for rejection", e))?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let run_rec = row_to_run_record(&run_row)?;

        if run_rec.summary.status != WorkflowRunStatus::WaitingApproval {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' is in status '{}' and cannot be resumed",
                run_rec.summary.status
            )));
        }

        let steps_sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY step_order ASC, step_key ASC \
             FOR UPDATE"
        );
        let step_rows = sqlx::query(&steps_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow step runs for rejection", e))?;
        let all_steps: Vec<WorkflowStepRunSummary> = step_rows
            .iter()
            .map(row_to_step_run)
            .collect::<Result<_, _>>()?;

        let waiting_step = all_steps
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

        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'failed', \
                 error_message = $1, \
                 started_at = COALESCE(started_at, now()), \
                 finished_at = now() \
             WHERE org_id = $2 AND id = $3 AND status = 'waiting_approval'",
        )
        .bind(reason)
        .bind(org_id.as_uuid())
        .bind(waiting_step.id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("marking rejected step failed", e))?;

        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'skipped', \
                 finished_at = now() \
             WHERE org_id = $1 AND run_id = $2 AND status = 'pending'",
        )
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("marking pending steps skipped on rejection", e))?;

        let checkpoint = json!({
            "cancelled_at_step": waiting_step.step_key,
            "reason": reason,
        });
        let output = json!({ "cancelled": true, "reason": reason });
        let updated_run_sql = format!(
            "UPDATE workflow_runs \
             SET status = 'cancelled', \
                 output_json = $1, \
                 checkpoint_json = $2, \
                 current_step_key = NULL, \
                 waiting_approval_id = NULL, \
                 error_message = $3, \
                 finished_at = now() \
             WHERE org_id = $4 AND id = $5 AND status = 'waiting_approval' \
             RETURNING {RUN_COLS}"
        );
        let updated_run_row = sqlx::query(&updated_run_sql)
            .bind(&output)
            .bind(&checkpoint)
            .bind(reason)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("cancelling rejected workflow run", e))?
            .ok_or_else(|| {
                AppError::Conflict(format!("workflow run '{run_id}' was concurrently updated"))
            })?;
        let run = row_to_run_record(&updated_run_row)?.summary;

        let final_steps_sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY step_order ASC, step_key ASC"
        );
        let final_step_rows = sqlx::query(&final_steps_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("loading step runs after rejection", e))?;
        let steps: Vec<WorkflowStepRunSummary> = final_step_rows
            .iter()
            .map(row_to_step_run)
            .collect::<Result<_, _>>()?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing reject approval tx", e))?;

        Ok(WorkflowRunDetail { run, steps })
    }

    /// Atomically cancels a non-terminal (`pending`, `running`, `waiting_approval`) workflow run.
    pub(crate) async fn cancel_run_atomic(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        reason: &str,
    ) -> Result<WorkflowRunDetail, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting cancel run tx", e))?;

        let run_sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs WHERE org_id = $1 AND id = $2 FOR UPDATE"
        );
        let run_row = sqlx::query(&run_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow run for cancellation", e))?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let run_rec = row_to_run_record(&run_row)?;

        if matches!(
            run_rec.summary.status,
            WorkflowRunStatus::Succeeded | WorkflowRunStatus::Failed | WorkflowRunStatus::Cancelled
        ) {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' is already in terminal status '{}'",
                run_rec.summary.status
            )));
        }

        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'failed', \
                 error_message = $1, \
                 finished_at = now() \
             WHERE org_id = $2 AND run_id = $3 AND status IN ('running', 'waiting_approval')",
        )
        .bind(reason)
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("failing active steps on cancel", e))?;

        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'skipped', \
                 finished_at = now() \
             WHERE org_id = $1 AND run_id = $2 AND status = 'pending'",
        )
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("skipping pending steps on cancel", e))?;

        let checkpoint = json!({
            "cancelled": true,
            "cancelled_at_step": run_rec.summary.current_step_key,
            "reason": reason,
        });
        let output = json!({ "cancelled": true, "reason": reason });
        let updated_run_sql = format!(
            "UPDATE workflow_runs \
             SET status = 'cancelled', \
                 output_json = $1, \
                 checkpoint_json = $2, \
                 current_step_key = NULL, \
                 waiting_approval_id = NULL, \
                 error_message = $3, \
                 finished_at = now() \
             WHERE org_id = $4 AND id = $5 \
             RETURNING {RUN_COLS}"
        );
        let updated_row = sqlx::query(&updated_run_sql)
            .bind(&output)
            .bind(&checkpoint)
            .bind(reason)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("marking workflow run cancelled", e))?;
        let run = row_to_run_record(&updated_row)?.summary;

        let final_steps_sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY step_order ASC, step_key ASC"
        );
        let step_rows = sqlx::query(&final_steps_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("loading step runs after cancel", e))?;
        let steps: Vec<WorkflowStepRunSummary> = step_rows
            .iter()
            .map(row_to_step_run)
            .collect::<Result<_, _>>()?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing cancel run tx", e))?;

        Ok(WorkflowRunDetail { run, steps })
    }

    /// Atomically resets a `failed` or `cancelled` run so it can be retried from the failed
    /// checkpoint (`from_scratch = false`) or from step 0 (`from_scratch = true`).
    pub(crate) async fn reset_run_for_retry(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        from_scratch: bool,
    ) -> Result<WorkflowRunRecord, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting retry reset tx", e))?;

        let run_sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs WHERE org_id = $1 AND id = $2 FOR UPDATE"
        );
        let run_row = sqlx::query(&run_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("locking workflow run for retry", e))?
            .ok_or_else(|| AppError::NotFound(format!("workflow run '{run_id}' not found")))?;
        let run_rec = row_to_run_record(&run_row)?;

        if !matches!(
            run_rec.summary.status,
            WorkflowRunStatus::Failed | WorkflowRunStatus::Cancelled
        ) {
            return Err(AppError::Conflict(format!(
                "workflow run '{run_id}' in status '{}' cannot be retried (must be failed or cancelled)",
                run_rec.summary.status
            )));
        }

        if from_scratch {
            sqlx::query(
                "UPDATE workflow_step_runs \
                 SET status = 'pending', \
                     output_json = '{}'::jsonb, \
                     error_message = NULL, \
                     approval_id = NULL, \
                     started_at = NULL, \
                     finished_at = NULL \
                 WHERE org_id = $1 AND run_id = $2",
            )
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("resetting all step runs for retry", e))?;
        } else {
            sqlx::query(
                "UPDATE workflow_step_runs \
                 SET status = 'pending', \
                     output_json = '{}'::jsonb, \
                     error_message = NULL, \
                     approval_id = NULL, \
                     finished_at = NULL \
                 WHERE org_id = $1 AND run_id = $2 AND status <> 'succeeded'",
            )
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("resetting non-succeeded step runs for retry", e))?;
        }

        let updated_run_sql = format!(
            "UPDATE workflow_runs \
             SET status = 'pending', \
                 output_json = '{{}}'::jsonb, \
                 current_step_key = NULL, \
                 waiting_approval_id = NULL, \
                 error_message = NULL, \
                 finished_at = NULL \
             WHERE org_id = $1 AND id = $2 \
             RETURNING {RUN_COLS}"
        );
        let updated_row = sqlx::query(&updated_run_sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("resetting workflow run for retry", e))?;
        let updated = row_to_run_record(&updated_row)?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing retry reset tx", e))?;
        Ok(updated)
    }

    /// Marks stale `running`/`pending` workflow runs whose last activity is older than `cutoff`
    /// as `failed` so server restarts never leave runs permanently stuck.
    pub(crate) async fn recover_orphaned_runs(
        &self,
        cutoff: DateTime<Utc>,
    ) -> Result<usize, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting orphan recovery tx", e))?;

        let stale_rows = sqlx::query(
            "SELECT id, org_id FROM workflow_runs \
             WHERE status IN ('running', 'pending') \
               AND COALESCE( \
                   (SELECT MAX(COALESCE(s.finished_at, s.started_at)) \
                    FROM workflow_step_runs s \
                    WHERE s.run_id = workflow_runs.id), \
                   workflow_runs.started_at \
               ) < $1 \
             FOR UPDATE SKIP LOCKED",
        )
        .bind(cutoff)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_err("querying orphaned workflow runs", e))?;

        let reason = "recovered orphaned run after server restart or execution timeout";
        let mut recovered = 0usize;
        for row in &stale_rows {
            let run_uuid: Uuid = col(row, "workflow_runs", "id")?;
            let org_uuid: Uuid = col(row, "workflow_runs", "org_id")?;

            sqlx::query(
                "UPDATE workflow_step_runs \
                 SET status = 'failed', \
                     error_message = $1, \
                     finished_at = now() \
                 WHERE org_id = $2 AND run_id = $3 AND status = 'running'",
            )
            .bind(reason)
            .bind(org_uuid)
            .bind(run_uuid)
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("failing orphaned running steps", e))?;

            sqlx::query(
                "UPDATE workflow_step_runs \
                 SET status = 'skipped', \
                     finished_at = now() \
                 WHERE org_id = $1 AND run_id = $2 AND status = 'pending'",
            )
            .bind(org_uuid)
            .bind(run_uuid)
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("skipping orphaned pending steps", e))?;

            sqlx::query(
                "UPDATE workflow_runs \
                 SET status = 'failed', \
                     current_step_key = NULL, \
                     waiting_approval_id = NULL, \
                     error_message = $1, \
                     finished_at = now() \
                 WHERE org_id = $2 AND id = $3",
            )
            .bind(reason)
            .bind(org_uuid)
            .bind(run_uuid)
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("marking orphaned workflow run failed", e))?;

            recovered += 1;
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing orphan recovery tx", e))?;
        Ok(recovered)
    }
}
