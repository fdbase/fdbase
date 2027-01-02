//! PostgreSQL 17 persistence layer for `workflow_definitions`, `workflow_runs`, and
//! `workflow_step_runs`.
//!
//! Strictly touches only `workflow_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

mod lifecycle;
mod runs;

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

use crate::cron::compute_next_workflow_run;

pub(super) const DEF_COLS: &str = "id, org_id, space_id, name, description, trigger_kind, \
    trigger_config_json, steps_json, enabled, webhook_secret_id, version, \
    next_run_at, last_run_at, created_by, created_at, updated_at";

pub(super) const RUN_COLS: &str = "id, org_id, space_id, workflow_id, trigger_kind, status, \
    workflow_version, idempotency_key, input_json, output_json, checkpoint_json, \
    steps_snapshot_json, current_step_key, waiting_approval_id, error_message, \
    triggered_by, started_at, finished_at";

pub(super) const STEP_RUN_COLS: &str = "id, run_id, step_key, step_name, kind, step_order, \
    status, attempt_count, input_json, output_json, error_message, approval_id, \
    started_at, finished_at";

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

/// Internal run record returned by `workflow_runs` queries, including the snapshotted steps.
#[derive(Debug, Clone)]
pub(crate) struct WorkflowRunRecord {
    pub(crate) summary: WorkflowRunSummary,
    pub(crate) steps_snapshot: Option<Vec<WorkflowStepSpec>>,
}

/// Outcome of atomically creating a run with an optional `idempotency_key`.
pub(crate) enum CreateRunOutcome {
    Created(WorkflowRunDetail),
    Existing(WorkflowRunDetail),
}

/// Atomically claimed approval step returned by `claim_waiting_approval_for_approve`.
pub(crate) struct ClaimedApprovalStep {
    pub(crate) run: WorkflowRunRecord,
    pub(crate) waiting_step: WorkflowStepRunSummary,
    pub(crate) all_steps: Vec<WorkflowStepRunSummary>,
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
    pub(crate) next_run_at: Option<DateTime<Utc>>,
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
    pub(crate) next_run_at: Option<DateTime<Utc>>,
}

/// Parameters for atomically creating a workflow run and all snapshotted step runs.
pub(crate) struct CreateRunParams<'a> {
    pub(crate) run_id: WorkflowRunId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) workflow_id: WorkflowId,
    pub(crate) workflow_version: i32,
    pub(crate) trigger_kind: WorkflowTriggerKind,
    pub(crate) input_json: &'a Value,
    pub(crate) idempotency_key: Option<&'a str>,
    pub(crate) triggered_by: Option<UserId>,
    pub(crate) ordered_steps: &'a [WorkflowStepSpec],
}

/// PostgreSQL 17 repository for `workflow_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct WorkflowRepo {
    pub(super) db: DbPool,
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

    pub(crate) async fn get_definition_by_id_public(
        &self,
        id: WorkflowId,
    ) -> Result<Option<WorkflowDefRecord>, AppError> {
        let sql = format!("SELECT {DEF_COLS} FROM workflow_definitions WHERE id = $1");
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching public workflow definition", e))?;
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
                steps_json, enabled, webhook_secret_id, version, next_run_at, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12) \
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
            .bind(p.next_run_at)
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
                 next_run_at = $8, \
                 version = version + 1, \
                 updated_at = now() \
             WHERE org_id = $9 AND id = $10 \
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
            .bind(p.next_run_at)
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

    pub(crate) async fn list_enabled_event_definitions(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let sql = format!(
            "SELECT {DEF_COLS} FROM workflow_definitions \
             WHERE org_id = $1 AND space_id = $2 \
               AND enabled = TRUE AND trigger_kind = 'event' \
             ORDER BY updated_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(MAX_LIST_LIMIT)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing enabled event workflows", e))?;
        rows.iter()
            .map(|r| Ok(row_to_def_record(r)?.summary))
            .collect()
    }

    pub(crate) async fn list_all_enabled_event_definitions(
        &self,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let sql = format!(
            "SELECT {DEF_COLS} FROM workflow_definitions \
             WHERE enabled = TRUE AND trigger_kind = 'event' \
             ORDER BY updated_at DESC \
             LIMIT $1"
        );
        let rows = sqlx::query(&sql)
            .bind(MAX_LIST_LIMIT)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing all enabled event workflows", e))?;
        rows.iter()
            .map(|r| Ok(row_to_def_record(r)?.summary))
            .collect()
    }

    pub(crate) async fn claim_due_scheduled_definitions(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<WorkflowDefinitionSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting schedule poll tx", e))?;

        let select_sql = format!(
            "SELECT {DEF_COLS} FROM workflow_definitions \
             WHERE enabled = TRUE \
               AND trigger_kind = 'schedule' \
               AND next_run_at IS NOT NULL \
               AND next_run_at <= $1 \
             ORDER BY next_run_at ASC \
             LIMIT $2 \
             FOR UPDATE SKIP LOCKED"
        );
        let rows = sqlx::query(&select_sql)
            .bind(now)
            .bind(bounded)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("polling due scheduled workflows", e))?;

        let mut claimed = Vec::with_capacity(rows.len());
        let update_sql = format!(
            "UPDATE workflow_definitions \
             SET last_run_at = $1, \
                 next_run_at = $2 \
             WHERE id = $3 \
             RETURNING {DEF_COLS}"
        );
        for row in &rows {
            let rec = row_to_def_record(row)?;
            let next_run_at = compute_next_workflow_run(&rec.summary.trigger_config_json, now)
                .ok()
                .flatten();
            let updated_row = sqlx::query(&update_sql)
                .bind(now)
                .bind(next_run_at)
                .bind(rec.summary.id.as_uuid())
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| db_err("advancing workflow next_run_at", e))?;
            claimed.push(row_to_def_record(&updated_row)?.summary);
        }

        tx.commit()
            .await
            .map_err(|e| db_err("committing schedule poll tx", e))?;
        Ok(claimed)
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

pub(super) fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

pub(super) fn is_unique_violation(err: &sqlx::Error) -> bool {
    matches!(
        err,
        sqlx::Error::Database(db_err) if db_err.code().as_deref() == Some("23505")
    )
}

pub(super) fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

pub(super) fn row_to_def_record(row: &PgRow) -> Result<WorkflowDefRecord, AppError> {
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
        next_run_at: col::<Option<DateTime<Utc>>>(row, "workflow_definitions", "next_run_at")?,
        last_run_at: col::<Option<DateTime<Utc>>>(row, "workflow_definitions", "last_run_at")?,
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

pub(super) fn row_to_run_record(row: &PgRow) -> Result<WorkflowRunRecord, AppError> {
    let trigger_raw: String = col(row, "workflow_runs", "trigger_kind")?;
    let status_raw: String = col(row, "workflow_runs", "status")?;
    let snapshot_raw: Option<Value> = col(row, "workflow_runs", "steps_snapshot_json")?;
    let steps_snapshot = match snapshot_raw {
        Some(val) => Some(
            serde_json::from_value::<Vec<WorkflowStepSpec>>(val).map_err(|e| {
                AppError::Internal(format!("invalid workflow_runs.steps_snapshot_json: {e}"))
            })?,
        ),
        None => None,
    };

    let summary = WorkflowRunSummary {
        id: WorkflowRunId::from_uuid(col(row, "workflow_runs", "id")?),
        workflow_id: WorkflowId::from_uuid(col(row, "workflow_runs", "workflow_id")?),
        org_id: OrgId::from_uuid(col(row, "workflow_runs", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "workflow_runs", "space_id")?),
        trigger_kind: trigger_raw.parse::<WorkflowTriggerKind>()?,
        status: status_raw.parse::<WorkflowRunStatus>()?,
        workflow_version: col(row, "workflow_runs", "workflow_version")?,
        idempotency_key: col(row, "workflow_runs", "idempotency_key")?,
        input_json: col(row, "workflow_runs", "input_json")?,
        output_json: col(row, "workflow_runs", "output_json")?,
        checkpoint_json: col(row, "workflow_runs", "checkpoint_json")?,
        current_step_key: col(row, "workflow_runs", "current_step_key")?,
        waiting_approval_id: col::<Option<Uuid>>(row, "workflow_runs", "waiting_approval_id")?
            .map(ApprovalId::from_uuid),
        error_message: col(row, "workflow_runs", "error_message")?,
        triggered_by: col::<Option<Uuid>>(row, "workflow_runs", "triggered_by")?
            .map(UserId::from_uuid),
        started_at: col::<DateTime<Utc>>(row, "workflow_runs", "started_at")?,
        finished_at: col::<Option<DateTime<Utc>>>(row, "workflow_runs", "finished_at")?,
    };
    Ok(WorkflowRunRecord {
        summary,
        steps_snapshot,
    })
}

pub(super) fn row_to_step_run(row: &PgRow) -> Result<WorkflowStepRunSummary, AppError> {
    let kind_raw: String = col(row, "workflow_step_runs", "kind")?;
    let status_raw: String = col(row, "workflow_step_runs", "status")?;
    Ok(WorkflowStepRunSummary {
        id: WorkflowStepRunId::from_uuid(col(row, "workflow_step_runs", "id")?),
        run_id: WorkflowRunId::from_uuid(col(row, "workflow_step_runs", "run_id")?),
        step_key: col(row, "workflow_step_runs", "step_key")?,
        step_name: col(row, "workflow_step_runs", "step_name")?,
        kind: kind_raw.parse::<WorkflowStepKind>()?,
        step_order: col(row, "workflow_step_runs", "step_order")?,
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
