//! Append-only audit log recording and querying for administrative and governance actions.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::audit::AuditLogEntry;
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

/// Append-only audit log service backed by PostgreSQL 17 (`audit_logs` table).
#[derive(Debug, Clone)]
pub struct AuditService {
    db: DbPool,
}

impl AuditService {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }

    /// Appends an immutable audit entry and returns its assigned sequence ID.
    #[allow(clippy::too_many_arguments)]
    pub async fn record(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        actor_user_id: Option<UserId>,
        action: &str,
        target_type: &str,
        target_id: Option<&str>,
        detail_json: serde_json::Value,
        ip_addr: Option<&str>,
    ) -> Result<i64, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO audit_logs (
                org_id, space_id, actor_user_id, action, target_type, target_id, detail_json, ip_addr
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING id
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.map(|s| s.as_uuid()))
        .bind(actor_user_id.map(|u| u.as_uuid()))
        .bind(action)
        .bind(target_type)
        .bind(target_id)
        .bind(detail_json)
        .bind(ip_addr)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to record audit log: {err}")))?;

        row.try_get("id")
            .map_err(|err| AppError::Internal(format!("failed reading audit log id: {err}")))
    }

    /// Appends an immutable audit entry within an active PostgreSQL transaction.
    #[allow(clippy::too_many_arguments)]
    pub async fn record_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        org_id: OrgId,
        space_id: Option<SpaceId>,
        actor_user_id: Option<UserId>,
        action: &str,
        target_type: &str,
        target_id: Option<&str>,
        detail_json: serde_json::Value,
        ip_addr: Option<&str>,
    ) -> Result<i64, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO audit_logs (
                org_id, space_id, actor_user_id, action, target_type, target_id, detail_json, ip_addr
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING id
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.map(|s| s.as_uuid()))
        .bind(actor_user_id.map(|u| u.as_uuid()))
        .bind(action)
        .bind(target_type)
        .bind(target_id)
        .bind(detail_json)
        .bind(ip_addr)
        .fetch_one(&mut **tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed to record audit log in tx: {err}")))?;

        row.try_get("id")
            .map_err(|err| AppError::Internal(format!("failed reading audit log id: {err}")))
    }

    /// Lists audit log entries for `org_id` ordered newest-first with pagination.
    pub async fn list(
        &self,
        org_id: OrgId,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<AuditLogEntry>, AppError> {
        let safe_limit = limit.clamp(1, 500);
        let safe_offset = offset.max(0);

        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, actor_user_id, action, target_type, target_id, detail_json, ip_addr, created_at
            FROM audit_logs
            WHERE org_id = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2 OFFSET $3
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(safe_limit)
        .bind(safe_offset)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list audit logs: {err}")))?;

        rows.into_iter()
            .map(|row| {
                let id: i64 = row.try_get("id").map_err(map_col_err("id"))?;
                let org_uuid: Uuid = row.try_get("org_id").map_err(map_col_err("org_id"))?;
                let space_uuid: Option<Uuid> =
                    row.try_get("space_id").map_err(map_col_err("space_id"))?;
                let actor_uuid: Option<Uuid> = row
                    .try_get("actor_user_id")
                    .map_err(map_col_err("actor_user_id"))?;
                let action: String = row.try_get("action").map_err(map_col_err("action"))?;
                let target_type: String = row
                    .try_get("target_type")
                    .map_err(map_col_err("target_type"))?;
                let target_id: Option<String> =
                    row.try_get("target_id").map_err(map_col_err("target_id"))?;
                let detail_json: serde_json::Value = row
                    .try_get("detail_json")
                    .map_err(map_col_err("detail_json"))?;
                let ip_addr: Option<String> =
                    row.try_get("ip_addr").map_err(map_col_err("ip_addr"))?;
                let created_at: DateTime<Utc> = row
                    .try_get("created_at")
                    .map_err(map_col_err("created_at"))?;

                Ok(AuditLogEntry {
                    id,
                    org_id: OrgId::from_uuid(org_uuid),
                    space_id: space_uuid.map(SpaceId::from_uuid),
                    actor_user_id: actor_uuid.map(UserId::from_uuid),
                    action,
                    target_type,
                    target_id,
                    detail_json,
                    ip_addr,
                    created_at,
                })
            })
            .collect()
    }
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading audit_logs.{col}: {err}"))
}
