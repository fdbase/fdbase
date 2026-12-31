//! PostgreSQL 17 persistence layer for `devstudio_probes`.
//!
//! Strictly touches only `devstudio_*` tables plus read-only kernel `spaces` / `space_members`
//! access checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::devstudio::DevStudioProbeSummary;
use fdbase_proto::{AppError, DevStudioProbeId, OrgId, SpaceId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

const PROBE_COLS: &str = "id, org_id, space_id, probe_kind, ok, summary, diagnostics_json, \
    created_by, created_at";

/// Maximum rows returned by bounded probe list queries.
pub(crate) const MAX_LIST_LIMIT: i64 = 100;

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Parameters for inserting a new `devstudio_probes` row.
pub(crate) struct InsertProbeParams<'a> {
    pub(crate) id: DevStudioProbeId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) probe_kind: &'a str,
    pub(crate) ok: bool,
    pub(crate) summary: &'a str,
    pub(crate) diagnostics_json: &'a Value,
    pub(crate) created_by: Option<UserId>,
}

/// PostgreSQL 17 repository for `devstudio_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct DevStudioRepo {
    db: DbPool,
}

impl DevStudioRepo {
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

    pub(crate) async fn list_probes(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<DevStudioProbeSummary>, AppError> {
        let bounded = limit.clamp(1, MAX_LIST_LIMIT);
        let sql = format!(
            "SELECT {PROBE_COLS} FROM devstudio_probes \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY created_at DESC \
             LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(bounded)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing devstudio probes", e))?;
        rows.iter().map(row_to_probe).collect()
    }

    pub(crate) async fn insert_probe(
        &self,
        params: InsertProbeParams<'_>,
    ) -> Result<DevStudioProbeSummary, AppError> {
        let sql = format!(
            "INSERT INTO devstudio_probes \
             (id, org_id, space_id, probe_kind, ok, summary, diagnostics_json, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             RETURNING {PROBE_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(params.id.as_uuid())
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.as_uuid())
            .bind(params.probe_kind)
            .bind(params.ok)
            .bind(params.summary)
            .bind(params.diagnostics_json)
            .bind(params.created_by.map(|u| u.as_uuid()))
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("inserting devstudio probe", e))?;
        row_to_probe(&row)
    }

    pub(crate) async fn delete_space_devstudio(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let res = sqlx::query("DELETE FROM devstudio_probes WHERE org_id = $1 AND space_id = $2")
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting space devstudio probes", e))?;
        Ok(res.rows_affected())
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

fn row_to_probe(row: &PgRow) -> Result<DevStudioProbeSummary, AppError> {
    let id: Uuid = col(row, "id")?;
    let org_id: Uuid = col(row, "org_id")?;
    let space_id: Uuid = col(row, "space_id")?;
    let created_by: Option<Uuid> = col(row, "created_by")?;
    let created_at: DateTime<Utc> = col(row, "created_at")?;
    let diagnostics_json: Value = col(row, "diagnostics_json")?;
    let diagnostics: Vec<String> = serde_json::from_value(diagnostics_json)
        .map_err(|e| AppError::Internal(format!("invalid diagnostics_json in probe row: {e}")))?;
    Ok(DevStudioProbeSummary {
        id: DevStudioProbeId::from_uuid(id),
        org_id: OrgId::from_uuid(org_id),
        space_id: SpaceId::from_uuid(space_id),
        probe_kind: col(row, "probe_kind")?,
        ok: col(row, "ok")?,
        summary: col(row, "summary")?,
        diagnostics,
        created_by: created_by.map(UserId::from_uuid),
        created_at,
    })
}
