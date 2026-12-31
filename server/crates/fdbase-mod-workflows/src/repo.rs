//! PostgreSQL 17 persistence layer for `workflow_definitions`, `workflow_runs`, and
//! `workflow_step_runs`.
//!
//! Strictly touches only `workflow_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::workflows::{
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary, WorkflowStepRunSummary,
    WorkflowStepSpec,
};
use fdbase_proto::{
    AppError, ApprovalId, OrgId, SecretId, SpaceId, UserId, WorkflowId, WorkflowRunId,
    WorkflowRunStatus, WorkflowStepKind, WorkflowStepRunId, WorkflowStepStatus,
    WorkflowTriggerKind,
};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

const DEF_COLS: &str = "id, org_id, space_id, name, description, trigger_kind, \
    trigger_config_json, steps_json, enabled, webhook_secret_id, version, created_by, \
    created_at, updated_at";

const RUN_COLS: &str = "id, org_id, space_id, workflow_id, trigger_kind, status, input_json, \
    output_json, current_step_key, waiting_approval_id, error_message, \
    triggered_by, started_at, finished_at";

const STEP_RUN_COLS: &str = "id, run_id, step_key, step_name, kind, status, attempt_count, \
    input_json, output_json, error_message, approval_id, started_at, finished_at";

/// Maximum rows returned by bounded list queries.
pub(crate) const MAX_LIST_LIMIT: i64 = 200;

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Internal definition record including the optional Vault secret reference.
#[derive(Debug, Clone)]
pub(crate) struct WorkflowDefRecord {
    pub(crate) summary: WorkflowDefinitionSummary,
    pub(crate) webhook_secret_id: Option<SecretId>,
}

/// Internal run record returned by `workflow_runs` queries.
#[derive(Debug, Clone)]
pub(crate) struct WorkflowRunRecord {
    pub(crate) summary: WorkflowRunSummary,
}

/// Parameters for inserting a new `workflow_definitions` row.
pub(crate) struct InsertDefinitionParams<'a> {
    pub(crate) id: WorkflowId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) name: &'a str,
    pub(crate) description: &'a str,
    pub(crate) trigger_kind: WorkflowTriggerKind,
    pub(crate) trigger_config_json: &'a Value,
    pub(crate) steps: &'a [WorkflowStepSpec],
    pub(crate) enabled: bool,
    pub(crate) webhook_secret_id: Option<SecretId>,
    pub(crate) created_by: Option<UserId>,
}

/// Parameters for updating an existing `workflow_definitions` row.
pub(crate) struct UpdateDefinitionParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) id: WorkflowId,
    pub(crate) name: &'a str,
    pub(crate) description: &'a str,
    pub(crate) trigger_kind: WorkflowTriggerKind,
    pub(crate) trigger_config_json: &'a Value,
    pub(crate) steps: &'a [WorkflowStepSpec],
    pub(crate) enabled: bool,
    pub(crate) webhook_secret_id: Option<SecretId>,
}

/// PostgreSQL 17 repository for `workflow_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct WorkflowRepo {
    db: DbPool,
}

impl WorkflowRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
             AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                 WHERE sm.space_id = s.id AND sm.user_id = $4)))",
        )
        .bind(space_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn list_definitions(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {DEF_COLS} FROM workflow_definitions \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY updated_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing workflow definitions", e))?;
        rows.iter()
            .map(|r| Ok(row_to_def_record(r)?.summary))
            .collect()
    }

    pub(crate) async fn get_definition(
        &self,
        org_id: OrgId,
        id: WorkflowId,
    ) -> Result<Option<WorkflowDefRecord>, AppError> {
        let sql =
            format!("SELECT {DEF_COLS} FROM workflow_definitions WHERE org_id = $1 AND id = $2");
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching workflow definition", e))?;
        row.as_ref().map(row_to_def_record).transpose()
    }

    pub(crate) async fn insert_definition(
        &self,
        p: InsertDefinitionParams<'_>,
    ) -> Result<WorkflowDefRecord, AppError> {
        let steps_json = serde_json::to_value(p.steps)
            .map_err(|e| AppError::Internal(format!("failed serializing steps_json: {e}")))?;
        let sql = format!(
            "INSERT INTO workflow_definitions ( \
                id, org_id, space_id, name, description, trigger_kind, trigger_config_json, \
                steps_json, enabled, webhook_secret_id, version, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11) \
             RETURNING {DEF_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.name)
            .bind(p.description)
            .bind(p.trigger_kind.as_str())
            .bind(p.trigger_config_json)
            .bind(steps_json)
            .bind(p.enabled)
            .bind(p.webhook_secret_id.map(|s| s.as_uuid()))
            .bind(p.created_by.map(|u| u.as_uuid()))
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting workflow definition", e))?;
        row_to_def_record(&row)
    }

    pub(crate) async fn update_definition(
        &self,
        p: UpdateDefinitionParams<'_>,
    ) -> Result<WorkflowDefRecord, AppError> {
        let steps_json = serde_json::to_value(p.steps)
            .map_err(|e| AppError::Internal(format!("failed serializing steps_json: {e}")))?;
        let sql = format!(
            "UPDATE workflow_definitions \
             SET name = $1, \
                 description = $2, \
                 trigger_kind = $3, \
                 trigger_config_json = $4, \
                 steps_json = $5, \
                 enabled = $6, \
                 webhook_secret_id = $7, \
                 version = version + 1, \
                 updated_at = now() \
             WHERE org_id = $8 AND id = $9 \
             RETURNING {DEF_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.name)
            .bind(p.description)
            .bind(p.trigger_kind.as_str())
            .bind(p.trigger_config_json)
            .bind(steps_json)
            .bind(p.enabled)
            .bind(p.webhook_secret_id.map(|s| s.as_uuid()))
            .bind(p.org_id.as_uuid())
            .bind(p.id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating workflow definition", e))?
            .ok_or_else(|| AppError::NotFound(format!("workflow '{}' not found", p.id)))?;
        row_to_def_record(&row)
    }

    pub(crate) async fn delete_definition(
        &self,
        org_id: OrgId,
        id: WorkflowId,
    ) -> Result<Option<WorkflowDefRecord>, AppError> {
        let sql = format!(
            "DELETE FROM workflow_definitions WHERE org_id = $1 AND id = $2 RETURNING {DEF_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting workflow definition", e))?;
        row.as_ref().map(row_to_def_record).transpose()
    }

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

    pub(crate) async fn list_step_runs(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<Vec<WorkflowStepRunSummary>, AppError> {
        let sql = format!(
            "SELECT {STEP_RUN_COLS} FROM workflow_step_runs \
             WHERE org_id = $1 AND run_id = $2 \
             ORDER BY started_at ASC NULLS LAST, step_key ASC \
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

    // reason: inserts the run row and all topological step_run rows atomically in one transaction
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn create_run_with_steps(
        &self,
        run_id: WorkflowRunId,
        org_id: OrgId,
        space_id: SpaceId,
        workflow_id: WorkflowId,
        trigger_kind: WorkflowTriggerKind,
        input_json: &Value,
        triggered_by: Option<UserId>,
        ordered_steps: &[WorkflowStepSpec],
    ) -> Result<WorkflowRunDetail, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting workflow run tx", e))?;

        let run_sql = format!(
            "INSERT INTO workflow_runs ( \
                id, org_id, space_id, workflow_id, trigger_kind, status, input_json, triggered_by \
             ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7) \
             RETURNING {RUN_COLS}"
        );
        let run_row = sqlx::query(&run_sql)
            .bind(run_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(workflow_id.as_uuid())
            .bind(trigger_kind.as_str())
            .bind(input_json)
            .bind(triggered_by.map(|u| u.as_uuid()))
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("inserting workflow run", e))?;
        let run = row_to_run_record(&run_row)?.summary;

        let step_sql = format!(
            "INSERT INTO workflow_step_runs ( \
                id, org_id, space_id, run_id, step_key, step_name, kind, status, attempt_count \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0) \
             RETURNING {STEP_RUN_COLS}"
        );
        let mut steps = Vec::with_capacity(ordered_steps.len());
        for spec in ordered_steps {
            let srow = sqlx::query(&step_sql)
                .bind(WorkflowStepRunId::new().as_uuid())
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(run_id.as_uuid())
                .bind(&spec.step_key)
                .bind(&spec.name)
                .bind(spec.kind.as_str())
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| db_err("inserting workflow step run", e))?;
            steps.push(row_to_step_run(&srow)?);
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing workflow run tx", e))?;

        Ok(WorkflowRunDetail { run, steps })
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
             WHERE org_id = $2 AND id = $3",
        )
        .bind(current_step_key)
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking workflow run running", e))?;
        Ok(())
    }

    pub(crate) async fn mark_step_succeeded(
        &self,
        org_id: OrgId,
        step_run_id: WorkflowStepRunId,
        input_json: &Value,
        output_json: &Value,
        increment_attempt: bool,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let delta: i32 = i32::from(increment_attempt);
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
            .bind(delta)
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
        error_message: &str,
        increment_attempt: bool,
    ) -> Result<WorkflowStepRunSummary, AppError> {
        let delta: i32 = i32::from(increment_attempt);
        let sql = format!(
            "UPDATE workflow_step_runs \
             SET status = 'failed', \
                 attempt_count = attempt_count + $1, \
                 error_message = $2, \
                 started_at = COALESCE(started_at, now()), \
                 finished_at = now() \
             WHERE org_id = $3 AND id = $4 \
             RETURNING {STEP_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(delta)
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

    pub(crate) async fn clear_run_waiting_approval(
        &self,
        org_id: OrgId,
        run_id: WorkflowRunId,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE workflow_runs \
             SET waiting_approval_id = NULL \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id.as_uuid())
        .bind(run_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("clearing run waiting_approval_id", e))?;
        Ok(())
    }

    pub(crate) async fn delete_space_definitions(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<SecretId>, AppError> {
        let rows = sqlx::query(
            "DELETE FROM workflow_definitions \
             WHERE org_id = $1 AND space_id = $2 \
             RETURNING webhook_secret_id",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|e| db_err("deleting space workflow definitions", e))?;

        let mut secrets = Vec::new();
        for row in &rows {
            if let Some(secret_uuid) =
                col::<Option<Uuid>>(row, "workflow_definitions", "webhook_secret_id")?
            {
                secrets.push(SecretId::from_uuid(secret_uuid));
            }
        }
        Ok(secrets)
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_def_record(row: &PgRow) -> Result<WorkflowDefRecord, AppError> {
    let trigger_raw: String = col(row, "workflow_definitions", "trigger_kind")?;
    let steps_val: Value = col(row, "workflow_definitions", "steps_json")?;
    let steps: Vec<WorkflowStepSpec> = serde_json::from_value(steps_val)
        .map_err(|e| AppError::Internal(format!("invalid workflow_definitions.steps_json: {e}")))?;
    let secret_uuid: Option<Uuid> = col(row, "workflow_definitions", "webhook_secret_id")?;

    let summary = WorkflowDefinitionSummary {
        id: WorkflowId::from_uuid(col(row, "workflow_definitions", "id")?),
        org_id: OrgId::from_uuid(col(row, "workflow_definitions", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "workflow_definitions", "space_id")?),
        name: col(row, "workflow_definitions", "name")?,
        description: col(row, "workflow_definitions", "description")?,
        trigger_kind: trigger_raw.parse::<WorkflowTriggerKind>()?,
        trigger_config_json: col(row, "workflow_definitions", "trigger_config_json")?,
        steps,
        enabled: col(row, "workflow_definitions", "enabled")?,
        has_webhook_secret: secret_uuid.is_some(),
        version: col(row, "workflow_definitions", "version")?,
        created_by: col::<Option<Uuid>>(row, "workflow_definitions", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "workflow_definitions", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "workflow_definitions", "updated_at")?,
    };

    Ok(WorkflowDefRecord {
        summary,
        webhook_secret_id: secret_uuid.map(SecretId::from_uuid),
    })
}

fn row_to_run_record(row: &PgRow) -> Result<WorkflowRunRecord, AppError> {
    let trigger_raw: String = col(row, "workflow_runs", "trigger_kind")?;
    let status_raw: String = col(row, "workflow_runs", "status")?;
    let summary = WorkflowRunSummary {
        id: WorkflowRunId::from_uuid(col(row, "workflow_runs", "id")?),
        workflow_id: WorkflowId::from_uuid(col(row, "workflow_runs", "workflow_id")?),
        org_id: OrgId::from_uuid(col(row, "workflow_runs", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "workflow_runs", "space_id")?),
        trigger_kind: trigger_raw.parse::<WorkflowTriggerKind>()?,
        status: status_raw.parse::<WorkflowRunStatus>()?,
        input_json: col(row, "workflow_runs", "input_json")?,
        output_json: col(row, "workflow_runs", "output_json")?,
        current_step_key: col(row, "workflow_runs", "current_step_key")?,
        waiting_approval_id: col::<Option<Uuid>>(row, "workflow_runs", "waiting_approval_id")?
            .map(ApprovalId::from_uuid),
        error_message: col(row, "workflow_runs", "error_message")?,
        triggered_by: col::<Option<Uuid>>(row, "workflow_runs", "triggered_by")?
            .map(UserId::from_uuid),
        started_at: col::<DateTime<Utc>>(row, "workflow_runs", "started_at")?,
        finished_at: col::<Option<DateTime<Utc>>>(row, "workflow_runs", "finished_at")?,
    };
    Ok(WorkflowRunRecord { summary })
}

fn row_to_step_run(row: &PgRow) -> Result<WorkflowStepRunSummary, AppError> {
    let kind_raw: String = col(row, "workflow_step_runs", "kind")?;
    let status_raw: String = col(row, "workflow_step_runs", "status")?;
    Ok(WorkflowStepRunSummary {
        id: WorkflowStepRunId::from_uuid(col(row, "workflow_step_runs", "id")?),
        run_id: WorkflowRunId::from_uuid(col(row, "workflow_step_runs", "run_id")?),
        step_key: col(row, "workflow_step_runs", "step_key")?,
        step_name: col(row, "workflow_step_runs", "step_name")?,
        kind: kind_raw.parse::<WorkflowStepKind>()?,
        status: status_raw.parse::<WorkflowStepStatus>()?,
        attempt_count: col(row, "workflow_step_runs", "attempt_count")?,
        input_json: col(row, "workflow_step_runs", "input_json")?,
        output_json: col(row, "workflow_step_runs", "output_json")?,
        error_message: col(row, "workflow_step_runs", "error_message")?,
        approval_id: col::<Option<Uuid>>(row, "workflow_step_runs", "approval_id")?
            .map(ApprovalId::from_uuid),
        started_at: col::<Option<DateTime<Utc>>>(row, "workflow_step_runs", "started_at")?,
        finished_at: col::<Option<DateTime<Utc>>>(row, "workflow_step_runs", "finished_at")?,
    })
}
