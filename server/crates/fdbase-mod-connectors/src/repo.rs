//! PostgreSQL 17 persistence layer for `connector_instances`, `connector_sync_runs`,
//! and `connector_antiloop_seen`.
//!
//! Strictly touches only `connector_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::connectors::{ConnectorSummary, ConnectorSyncRunSummary};
use fdbase_proto::{
    AppError, ApprovalId, ConnectorDirection, ConnectorId, ConnectorStatus, ConnectorSyncRunId,
    ConnectorSyncStatus, OrgId, SpaceId, UserId,
};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

const CONNECTOR_COLS: &str = "id, org_id, space_id, name, connector_kind, plugin_id, status, \
    rate_limit_rpm, require_writeback_approval, cursor_json, last_sync_status, last_synced_at, \
    created_at, updated_at";

const RUN_COLS: &str = "id, connector_id, space_id, direction, status, idempotency_key, \
    origin_echo, records_processed, cursor_after_json, approval_id, message, created_at";

/// Maximum rows returned by bounded list queries.
pub(crate) const MAX_LIST_LIMIT: i64 = 200;

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Parameters for inserting a new `connector_instances` row.
pub(crate) struct InsertConnectorParams<'a> {
    pub(crate) id: ConnectorId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) name: &'a str,
    pub(crate) connector_kind: &'a str,
    pub(crate) plugin_id: &'a str,
    pub(crate) rate_limit_rpm: i32,
    pub(crate) require_writeback_approval: bool,
    pub(crate) config_json: &'a Value,
    pub(crate) created_by: Option<UserId>,
}

/// Parameters for updating an existing `connector_instances` row.
pub(crate) struct UpdateConnectorParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) id: ConnectorId,
    pub(crate) name: &'a str,
    pub(crate) status: ConnectorStatus,
    pub(crate) rate_limit_rpm: i32,
    pub(crate) require_writeback_approval: bool,
    pub(crate) cursor_json: &'a Value,
}

/// Parameters for inserting a new `connector_sync_runs` row.
pub(crate) struct InsertSyncRunParams<'a> {
    pub(crate) id: ConnectorSyncRunId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) connector_id: ConnectorId,
    pub(crate) direction: ConnectorDirection,
    pub(crate) status: ConnectorSyncStatus,
    pub(crate) idempotency_key: &'a str,
    pub(crate) origin_echo: Option<&'a str>,
    pub(crate) records_processed: i32,
    pub(crate) cursor_after_json: &'a Value,
    pub(crate) approval_id: Option<ApprovalId>,
    pub(crate) message: Option<&'a str>,
}

/// PostgreSQL 17 repository for `connector_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct ConnectorsRepo {
    db: DbPool,
}

impl ConnectorsRepo {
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

    pub(crate) async fn list_connectors(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<ConnectorSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {CONNECTOR_COLS} FROM connector_instances \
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
            .map_err(|e| db_err("listing connectors", e))?;
        rows.iter().map(row_to_connector).collect()
    }

    pub(crate) async fn get_connector(
        &self,
        org_id: OrgId,
        id: ConnectorId,
    ) -> Result<Option<ConnectorSummary>, AppError> {
        let sql = format!(
            "SELECT {CONNECTOR_COLS} FROM connector_instances WHERE id = $1 AND org_id = $2"
        );
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching connector", e))?;
        row.as_ref().map(row_to_connector).transpose()
    }

    pub(crate) async fn insert_connector(
        &self,
        params: InsertConnectorParams<'_>,
    ) -> Result<ConnectorSummary, AppError> {
        let sql = format!(
            "INSERT INTO connector_instances \
             (id, org_id, space_id, name, connector_kind, plugin_id, status, \
              rate_limit_rpm, require_writeback_approval, config_json, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10) \
             RETURNING {CONNECTOR_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.name)
            .bind(params.connector_kind)
            .bind(params.plugin_id)
            .bind(params.rate_limit_rpm)
            .bind(params.require_writeback_approval)
            .bind(params.config_json)
            .bind(params.created_by.map(|u| u.as_uuid()))
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting connector", e))?;
        row_to_connector(&row)
    }

    pub(crate) async fn update_connector(
        &self,
        params: UpdateConnectorParams<'_>,
    ) -> Result<Option<ConnectorSummary>, AppError> {
        let sql = format!(
            "UPDATE connector_instances \
             SET name = $3, status = $4, rate_limit_rpm = $5, \
                 require_writeback_approval = $6, cursor_json = $7, updated_at = now() \
             WHERE id = $1 AND org_id = $2 \
             RETURNING {CONNECTOR_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.name)
            .bind(params.status.as_str())
            .bind(params.rate_limit_rpm)
            .bind(params.require_writeback_approval)
            .bind(params.cursor_json)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating connector", e))?;
        row.as_ref().map(row_to_connector).transpose()
    }

    pub(crate) async fn update_connector_sync_state(
        &self,
        org_id: OrgId,
        id: ConnectorId,
        cursor_json: Option<&Value>,
        last_sync_status: ConnectorSyncStatus,
    ) -> Result<ConnectorSummary, AppError> {
        let sql = format!(
            "UPDATE connector_instances \
             SET cursor_json = COALESCE($3, cursor_json), \
                 last_sync_status = $4, \
                 last_synced_at = now(), \
                 updated_at = now() \
             WHERE id = $1 AND org_id = $2 \
             RETURNING {CONNECTOR_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(cursor_json)
            .bind(last_sync_status.as_str())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("updating connector sync state", e))?;
        row_to_connector(&row)
    }

    pub(crate) async fn delete_connector(
        &self,
        org_id: OrgId,
        id: ConnectorId,
    ) -> Result<bool, AppError> {
        let res = sqlx::query("DELETE FROM connector_instances WHERE id = $1 AND org_id = $2")
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting connector", e))?;
        Ok(res.rows_affected() > 0)
    }

    pub(crate) async fn delete_space_connectors(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let res =
            sqlx::query("DELETE FROM connector_instances WHERE org_id = $1 AND space_id = $2")
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(self.db.pool())
                .await
                .map_err(|e| db_err("deleting space connectors", e))?;
        Ok(res.rows_affected())
    }

    pub(crate) async fn count_recent_runs(
        &self,
        connector_id: ConnectorId,
    ) -> Result<i64, AppError> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM connector_sync_runs \
             WHERE connector_id = $1 AND created_at >= now() - interval '60 seconds'",
        )
        .bind(connector_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("counting recent connector sync runs", e))
    }

    pub(crate) async fn insert_sync_run(
        &self,
        params: InsertSyncRunParams<'_>,
    ) -> Result<ConnectorSyncRunSummary, AppError> {
        let sql = format!(
            "INSERT INTO connector_sync_runs \
             (id, org_id, space_id, connector_id, direction, status, idempotency_key, \
              origin_echo, records_processed, cursor_after_json, approval_id, message) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             RETURNING {RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.connector_id.as_uuid())
            .bind(params.direction.as_str())
            .bind(params.status.as_str())
            .bind(params.idempotency_key)
            .bind(params.origin_echo)
            .bind(params.records_processed)
            .bind(params.cursor_after_json)
            .bind(params.approval_id.map(|a| a.as_uuid()))
            .bind(params.message)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting connector sync run", e))?;
        row_to_sync_run(&row)
    }

    pub(crate) async fn list_sync_runs(
        &self,
        org_id: OrgId,
        connector_id: ConnectorId,
        limit: i64,
    ) -> Result<Vec<ConnectorSyncRunSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {RUN_COLS} FROM connector_sync_runs \
             WHERE org_id = $1 AND connector_id = $2 \
             ORDER BY created_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(connector_id.as_uuid())
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing connector sync runs", e))?;
        rows.iter().map(row_to_sync_run).collect()
    }

    pub(crate) async fn get_sync_run(
        &self,
        org_id: OrgId,
        run_id: ConnectorSyncRunId,
    ) -> Result<Option<ConnectorSyncRunSummary>, AppError> {
        let sql =
            format!("SELECT {RUN_COLS} FROM connector_sync_runs WHERE id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(run_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching connector sync run", e))?;
        row.as_ref().map(row_to_sync_run).transpose()
    }

    pub(crate) async fn attach_run_approval(
        &self,
        org_id: OrgId,
        run_id: ConnectorSyncRunId,
        approval_id: ApprovalId,
    ) -> Result<Option<ConnectorSyncRunSummary>, AppError> {
        let sql = format!(
            "UPDATE connector_sync_runs \
             SET approval_id = $3 \
             WHERE id = $1 AND org_id = $2 \
             RETURNING {RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(run_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(approval_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("attaching approval to connector sync run", e))?;
        row.as_ref().map(row_to_sync_run).transpose()
    }

    pub(crate) async fn complete_run_approval(
        &self,
        org_id: OrgId,
        run_id: ConnectorSyncRunId,
        status: ConnectorSyncStatus,
        records_processed: i32,
        message: Option<&str>,
    ) -> Result<Option<ConnectorSyncRunSummary>, AppError> {
        let sql = format!(
            "UPDATE connector_sync_runs \
             SET status = $3, records_processed = $4, message = COALESCE($5, message) \
             WHERE id = $1 AND org_id = $2 AND status = 'pending_approval' \
             RETURNING {RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(run_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(status.as_str())
            .bind(records_processed)
            .bind(message)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("completing connector writeback approval", e))?;
        row.as_ref().map(row_to_sync_run).transpose()
    }

    pub(crate) async fn record_antiloop_token(
        &self,
        connector_id: ConnectorId,
        org_id: OrgId,
        space_id: SpaceId,
        echo_token: &str,
    ) -> Result<(), AppError> {
        sqlx::query(
            "INSERT INTO connector_antiloop_seen (connector_id, org_id, space_id, echo_token) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (connector_id, echo_token) DO NOTHING",
        )
        .bind(connector_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(echo_token)
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("recording antiloop token", e))?;
        Ok(())
    }

    pub(crate) async fn has_antiloop_token(
        &self,
        connector_id: ConnectorId,
        token: &str,
    ) -> Result<bool, AppError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM connector_antiloop_seen \
             WHERE connector_id = $1 AND echo_token = $2)",
        )
        .bind(connector_id.as_uuid())
        .bind(token)
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("checking antiloop token", e))
    }
}

fn col<'r, T>(row: &'r PgRow, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("failed reading column '{name}': {e}")))
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("database error while {op}: {err}"))
}

fn row_to_connector(row: &PgRow) -> Result<ConnectorSummary, AppError> {
    let status_str: String = col(row, "status")?;
    let status: ConnectorStatus = status_str.parse()?;
    let last_status_str: Option<String> = col(row, "last_sync_status")?;
    let last_sync_status = last_status_str
        .map(|s| s.parse::<ConnectorSyncStatus>())
        .transpose()?;
    let id: Uuid = col(row, "id")?;
    let org_id: Uuid = col(row, "org_id")?;
    let space_id: Uuid = col(row, "space_id")?;
    let last_synced_at: Option<DateTime<Utc>> = col(row, "last_synced_at")?;
    let created_at: DateTime<Utc> = col(row, "created_at")?;
    let updated_at: DateTime<Utc> = col(row, "updated_at")?;
    Ok(ConnectorSummary {
        id: ConnectorId::from_uuid(id),
        org_id: OrgId::from_uuid(org_id),
        space_id: SpaceId::from_uuid(space_id),
        name: col(row, "name")?,
        connector_kind: col(row, "connector_kind")?,
        plugin_id: col(row, "plugin_id")?,
        status,
        rate_limit_rpm: col(row, "rate_limit_rpm")?,
        require_writeback_approval: col(row, "require_writeback_approval")?,
        cursor_json: col(row, "cursor_json")?,
        last_sync_status,
        last_synced_at,
        created_at,
        updated_at,
    })
}

fn row_to_sync_run(row: &PgRow) -> Result<ConnectorSyncRunSummary, AppError> {
    let direction_str: String = col(row, "direction")?;
    let direction: ConnectorDirection = direction_str.parse()?;
    let status_str: String = col(row, "status")?;
    let status: ConnectorSyncStatus = status_str.parse()?;
    let id: Uuid = col(row, "id")?;
    let connector_id: Uuid = col(row, "connector_id")?;
    let space_id: Uuid = col(row, "space_id")?;
    let approval_id: Option<Uuid> = col(row, "approval_id")?;
    let created_at: DateTime<Utc> = col(row, "created_at")?;
    Ok(ConnectorSyncRunSummary {
        id: ConnectorSyncRunId::from_uuid(id),
        connector_id: ConnectorId::from_uuid(connector_id),
        space_id: SpaceId::from_uuid(space_id),
        direction,
        status,
        idempotency_key: col(row, "idempotency_key")?,
        origin_echo: col(row, "origin_echo")?,
        records_processed: col(row, "records_processed")?,
        cursor_after_json: col(row, "cursor_after_json")?,
        approval_id: approval_id.map(ApprovalId::from_uuid),
        message: col(row, "message")?,
        created_at,
    })
}
