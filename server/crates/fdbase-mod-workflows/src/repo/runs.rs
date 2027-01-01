//! Run & step-run creation, queries, and per-step state transitions in PG17.

use fdbase_proto::dto::workflows::{WorkflowRunDetail, WorkflowRunSummary, WorkflowStepRunSummary};
use fdbase_proto::{
    AppError, ApprovalId, OrgId, SpaceId, WorkflowId, WorkflowRunId, WorkflowRunStatus,
    WorkflowStepRunId,
};
use serde_json::{Value, json};

use super::{
    CreateRunOutcome, CreateRunParams, MAX_LIST_LIMIT, RUN_COLS, STEP_RUN_COLS, WorkflowRepo,
    WorkflowRunRecord, db_err, is_unique_violation, row_to_run_record, row_to_step_run,
};

impl WorkflowRepo {
    pub(crate) async fn list_runs(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        workflow_id: Option<WorkflowId>,
        limit: i64,
    ) -> Result<Vec<WorkflowRunSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs \
             WHERE org_id = $1 AND space_id = $2 \
               AND ($3::UUID IS NULL OR workflow_id = $3) \
             ORDER BY started_at DESC \
             LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(workflow_id.map(|w| w.as_uuid()))
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing workflow runs", e))?;
        rows.iter()
            .map(|r| Ok(row_to_run_record(r)?.summary))
            .collect()
    }

    pub(crate) async fn get_run(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<Option<WorkflowRunRecord>, AppError> {
        let sql = format!("SELECT {RUN_COLS} FROM workflow_runs WHERE org_id = $1 AND id = $2");
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching workflow run", e))?;
        row.as_ref().map(row_to_run_record).transpose()
    }

    pub(crate) async fn get_run_status(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<Option<WorkflowRunStatus>, AppError> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT status FROM workflow_runs WHERE org_id = $1 AND id = $2")
                .bind(org_id.as_uuid())
                .bind(run_id.as_uuid())
                .fetch_optional(self.db.pool())
                .await
                .map_err(|e| db_err("checking workflow run status", e))?;
        raw.map(|s| s.parse::<WorkflowRunStatus>()).transpose()
    }

    pub(crate) async fn get_run_by_idempotency_key(
        &self,
        org_id: OrgId,
        workflow_id: WorkflowId,
        idempotency_key: &str,
    ) -> Result<Option<WorkflowRunDetail>, AppError> {
        let sql = format!(
            "SELECT {RUN_COLS} FROM workflow_runs \
             WHERE org_id = $1 AND workflow_id = $2 AND idempotency_key = $3"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(workflow_id.as_uuid())
            .bind(idempotency_key)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("looking up run by idempotency_key", e))?;
        let Some(run_row) = row else {
            return Ok(None);
        };
        let run = row_to_run_record(&run_row)?.summary;
        let steps = self.list_step_runs(org_id, run.id).await?;
        Ok(Some(WorkflowRunDetail { run, steps }))
    }

    pub(crate) async fn list_step_runs(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<Vec<WorkflowStepRunSummary>, AppError> {
        let sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY step_order ASC, step_key ASC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(run_id.as_uuid())
            .bind(MAX_LIST_LIMIT)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing workflow step runs", e))?;
        rows.iter().map(row_to_step_run).collect()
    }

    pub(crate) async fn create_run_with_steps(
        &self,
        p: CreateRunParams<'_>,
    ) -> Result<CreateRunOutcome, AppError> {
        if let Some(key) = p.idempotency_key
            && let Some(existing) = self
                .get_run_by_idempotency_key(p.org_id, p.workflow_id, key)
                .await?
        {
            return Ok(CreateRunOutcome::Existing(existing));
        }

        let steps_snapshot_json = serde_json::to_value(p.ordered_steps).map_err(|e| {
            AppError::Internal(format!("failed serializing steps_snapshot_json: {e}"))
        })?;

        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting workflow run tx", e))?;

        let run_sql = format!(
            "INSERT INTO workflow_runs ( \
                id, org_id, space_id, workflow_id, workflow_version, trigger_kind, status, \
                input_json, steps_snapshot_json, idempotency_key, triggered_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10) \
             RETURNING {RUN_COLS}"
        );
        let run_row_res = sqlx::query(&run_sql)
            .bind(p.run_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.workflow_id.as_uuid())
            .bind(p.workflow_version)
            .bind(p.trigger_kind.as_str())
            .bind(p.input_json)
            .bind(&steps_snapshot_json)
            .bind(p.idempotency_key)
            .bind(p.triggered_by.map(|u| u.as_uuid()))
            .fetch_one(&mut *tx)
            .await;

        let run_row = match run_row_res {
            Ok(row) => row,
            Err(err) => {
                if let Some(key) = p.idempotency_key
                    && is_unique_violation(&err)
                {
                    let _ = tx.rollback().await;
                    if let Some(existing) = self
                        .get_run_by_idempotency_key(p.org_id, p.workflow_id, key)
                        .await?
                    {
                        return Ok(CreateRunOutcome::Existing(existing));
                    }
                }
                return Err(db_err("inserting workflow run", err));
            }
        };
        let run = row_to_run_record(&run_row)?.summary;

        let step_sql = format!(
            "INSERT INTO workflow_step_runs ( \
                id, org_id, space_id, run_id, step_key, step_name, kind, step_order, \
                status, attempt_count \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', 0) \
             RETURNING {STEP_RUN_COLS}"
        );
        let mut steps = Vec::with_capacity(p.ordered_steps.len());
        for (idx, spec) in p.ordered_steps.iter().enumerate() {
            let step_order = i32::try_from(idx).unwrap_or(i32::MAX);
            let srow = sqlx::query(&step_sql)
                .bind(WorkflowStepRunId::new().as_uuid())
                .bind(p.org_id.as_uuid())
                .bind(p.space_id.as_uuid())
                .bind(p.run_id.as_uuid())
                .bind(&spec.step_key)
                .bind(&spec.name)
                .bind(spec.kind.as_str())
                .bind(step_order)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| db_err("inserting workflow step run", e))?;
            steps.push(row_to_step_run(&srow)?);
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing workflow run tx", e))?;

        Ok(CreateRunOutcome::Created(WorkflowRunDetail { run, steps }))
    }

    pub(crate) async fn mark_run_running(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        current_step_key: Option<&str>,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_runs \
             SET status = 'running', \
                 current_step_key = $1, \
                 waiting_approval_id = NULL \
             WHERE org_id = $2 AND id = $3 AND status <> 'cancelled'",
        )
        .bind(current_step_key)
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking workflow run running", e))?;
        Ok(())
    }

    pub(crate) async fn mark_step_running(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        input_json: &Value,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'running', \
                 input_json = $1, \
                 started_at = COALESCE(started_at, now()) \
             WHERE org_id = $2 AND id = $3",
        )
        .bind(input_json)
        .bind(org_id.as_uuid())
        .bind(step_run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking step running", e))?;
        Ok(())
    }

    pub(crate) async fn mark_step_succeeded(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        input_json: &Value,
        output_json: &Value,
        attempt_delta: i32,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let sql = format!(
            "UPDATE workflow_step_runs \
             SET status = 'succeeded', \
                 attempt_count = attempt_count + $1, \
                 input_json = $2, \
                 output_json = $3, \
                 error_message = NULL, \
                 started_at = COALESCE(started_at, now()), \
                 finished_at = now() \
             WHERE org_id = $4 AND id = $5 \
             RETURNING {STEP_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(attempt_delta)
            .bind(input_json)
            .bind(output_json)
            .bind(org_id.as_uuid())
            .bind(step_run_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("marking step succeeded", e))?
            .ok_or_else(|| {
                AppError::NotFound(format!("workflow step run '{step_run_id}' not found"))
            })?;
        row_to_step_run(&row)
    }

    pub(crate) async fn mark_step_skipped(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        reason: &str,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let output = json!({ "skipped": true, "reason": reason });
        let sql = format!(
            "UPDATE workflow_step_runs \
             SET status = 'skipped', \
                 output_json = $1, \
                 error_message = NULL, \
                 started_at = COALESCE(started_at, now()), \
                 finished_at = now() \
             WHERE org_id = $2 AND id = $3 \
             RETURNING {STEP_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(&output)
            .bind(org_id.as_uuid())
            .bind(step_run_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("marking step skipped", e))?
            .ok_or_else(|| {
                AppError::NotFound(format!("workflow step run '{step_run_id}' not found"))
            })?;
        row_to_step_run(&row)
    }

    pub(crate) async fn mark_step_waiting_approval(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        input_json: &Value,
        output_json: &Value,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let sql = format!(
            "UPDATE workflow_step_runs \
             SET status = 'waiting_approval', \
                 attempt_count = attempt_count + 1, \
                 input_json = $1, \
                 output_json = $2, \
                 error_message = NULL, \
                 started_at = COALESCE(started_at, now()) \
             WHERE org_id = $3 AND id = $4 \
             RETURNING {STEP_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(input_json)
            .bind(output_json)
            .bind(org_id.as_uuid())
            .bind(step_run_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("marking step waiting_approval", e))?
            .ok_or_else(|| {
                AppError::NotFound(format!("workflow step run '{step_run_id}' not found"))
            })?;
        row_to_step_run(&row)
    }

    pub(crate) async fn mark_step_failed(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        input_json: Option<&Value>,
        error_message: &str,
        attempt_delta: i32,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let sql = format!(
            "UPDATE workflow_step_runs \
             SET status = 'failed', \
                 attempt_count = attempt_count + $1, \
                 input_json = COALESCE($2, input_json), \
                 error_message = $3, \
                 started_at = COALESCE(started_at, now()), \
                 finished_at = now() \
             WHERE org_id = $4 AND id = $5 \
             RETURNING {STEP_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(attempt_delta)
            .bind(input_json)
            .bind(error_message)
            .bind(org_id.as_uuid())
            .bind(step_run_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("marking step failed", e))?
            .ok_or_else(|| {
                AppError::NotFound(format!("workflow step run '{step_run_id}' not found"))
            })?;
        row_to_step_run(&row)
    }

    pub(crate) async fn mark_pending_steps_skipped(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_step_runs \
             SET status = 'skipped', \
                 finished_at = now() \
             WHERE org_id = $1 AND run_id = $2 AND status = 'pending'",
        )
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking pending steps skipped", e))?;
        Ok(())
    }

    pub(crate) async fn update_run_waiting_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        current_step_key: &str,
        checkpoint_json: &Value,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_runs \
             SET status = 'waiting_approval', \
                 current_step_key = $1, \
                 checkpoint_json = $2 \
             WHERE org_id = $3 AND id = $4",
        )
        .bind(current_step_key)
        .bind(checkpoint_json)
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("updating run waiting_approval", e))?;
        Ok(())
    }

    pub(crate) async fn update_run_finished(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        status: WorkflowRunStatus,
        output_json: &Value,
        checkpoint_json: &Value,
        error_message: Option<&str>,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_runs \
             SET status = $1, \
                 output_json = $2, \
                 checkpoint_json = $3, \
                 current_step_key = NULL, \
                 waiting_approval_id = NULL, \
                 error_message = $4, \
                 finished_at = now() \
             WHERE org_id = $5 AND id = $6",
        )
        .bind(status.as_str())
        .bind(output_json)
        .bind(checkpoint_json)
        .bind(error_message)
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("updating finished workflow run", e))?;
        Ok(())
    }

    pub(crate) async fn attach_step_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
        step_run_id: WorkflowStepRunId,
        approval_id: ApprovalId,
    ) -> Result<(), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting attach approval tx", e))?;

        let step_res = sqlx::query(
            "UPDATE workflow_step_runs \
             SET approval_id = $1 \
             WHERE org_id = $2 AND run_id = $3 AND id = $4",
        )
        .bind(approval_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .bind(step_run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("attaching approval to step run", e))?;

        if step_res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "workflow step run '{step_run_id}' not found in run '{run_id}'"
            )));
        }

        sqlx::query(
            "UPDATE workflow_runs \
             SET waiting_approval_id = $1 \
             WHERE org_id = $2 AND id = $3",
        )
        .bind(approval_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|e| db_err("attaching waiting_approval_id to run", e))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing attach approval tx", e))?;
        Ok(())
    }
}
