//! PostgreSQL 17 repository methods for Ontology instances (`ontology_objects`,
//! `ontology_links`, `ontology_action_runs`).

use chrono::{DateTime, Utc};
use fdbase_proto::{
    AppError, ApprovalId, OntologyActionRunId, OntologyActionRunSummary, OntologyActionStatus,
    OntologyActionTypeId, OntologyLinkId, OntologyLinkSummary, OntologyLinkTypeId,
    OntologyObjectId, OntologyObjectTypeId, OrgId, SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::repo::{OntologyRepo, col, db_err, map_unique_conflict};

/// Raw unprojected database row for an ontology object instance.
#[derive(Debug, Clone)]
pub(crate) struct RawOntologyObject {
    pub(crate) id: OntologyObjectId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) object_type_id: OntologyObjectTypeId,
    pub(crate) external_key: String,
    pub(crate) title: String,
    pub(crate) owner_user_id: Option<UserId>,
    pub(crate) properties_json: serde_json::Value,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertObjectParams {
    pub(crate) id: OntologyObjectId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) object_type_id: OntologyObjectTypeId,
    pub(crate) external_key: String,
    pub(crate) title: String,
    pub(crate) owner_user_id: Option<UserId>,
    pub(crate) properties_json: serde_json::Value,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateObjectParams {
    pub(crate) org_id: OrgId,
    pub(crate) object_id: OntologyObjectId,
    pub(crate) title: String,
    pub(crate) owner_user_id: Option<UserId>,
    pub(crate) properties_json: serde_json::Value,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertLinkParams {
    pub(crate) id: OntologyLinkId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) link_type_id: OntologyLinkTypeId,
    pub(crate) source_object_id: OntologyObjectId,
    pub(crate) target_object_id: OntologyObjectId,
    pub(crate) metadata_json: serde_json::Value,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertActionRunParams {
    pub(crate) id: OntologyActionRunId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) action_type_id: OntologyActionTypeId,
    pub(crate) target_object_id: OntologyObjectId,
    pub(crate) status: OntologyActionStatus,
    pub(crate) params_json: serde_json::Value,
    pub(crate) result_json: serde_json::Value,
    pub(crate) requested_by: UserId,
    pub(crate) error_message: Option<String>,
    pub(crate) executed_at: Option<DateTime<Utc>>,
}

const OBJECT_COLS: &str = "id, org_id, space_id, object_type_id, external_key, title, \
    owner_user_id, properties_json, created_at, updated_at";

const ACTION_RUN_COLS: &str = "id, org_id, space_id, action_type_id, target_object_id, status, \
    params_json, result_json, approval_id, requested_by, error_message, created_at, executed_at";

impl OntologyRepo {
    // ---- Objects ----

    pub(crate) async fn insert_object(
        &self,
        p: InsertObjectParams,
    ) -> Result<RawOntologyObject, AppError> {
        let sql = format!(
            "INSERT INTO ontology_objects \
             (id, org_id, space_id, object_type_id, external_key, title, owner_user_id, \
              properties_json, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
             RETURNING {OBJECT_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.object_type_id.as_uuid())
            .bind(&p.external_key)
            .bind(&p.title)
            .bind(p.owner_user_id.map(|id| id.as_uuid()))
            .bind(&p.properties_json)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| {
                map_unique_conflict(
                    e,
                    "ontology object external_key already exists for this object type",
                )
            })?;
        row_to_raw_object(&row)
    }

    pub(crate) async fn get_raw_object(
        &self,
        org_id: OrgId,
        object_id: OntologyObjectId,
    ) -> Result<RawOntologyObject, AppError> {
        let sql =
            format!("SELECT {OBJECT_COLS} FROM ontology_objects WHERE id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(object_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("fetching ontology object", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology object '{object_id}' not found"
                )))
            },
            row_to_raw_object,
        )
    }

    pub(crate) async fn list_raw_objects_in_space(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        object_type_id: Option<OntologyObjectTypeId>,
    ) -> Result<Vec<RawOntologyObject>, AppError> {
        let sql = format!(
            "SELECT {OBJECT_COLS} FROM ontology_objects \
             WHERE org_id = $1 AND space_id = $2 \
               AND ($3::UUID IS NULL OR object_type_id = $3) \
             ORDER BY updated_at DESC, created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(object_type_id.map(|id| id.as_uuid()))
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| db_err("listing ontology objects", e))?;
        rows.iter().map(row_to_raw_object).collect()
    }

    pub(crate) async fn update_object(
        &self,
        p: UpdateObjectParams,
    ) -> Result<RawOntologyObject, AppError> {
        let sql = format!(
            "UPDATE ontology_objects \
             SET title = $1, owner_user_id = $2, properties_json = $3, updated_at = now() \
             WHERE id = $4 AND org_id = $5 \
             RETURNING {OBJECT_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(&p.title)
            .bind(p.owner_user_id.map(|id| id.as_uuid()))
            .bind(&p.properties_json)
            .bind(p.object_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("updating ontology object", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology object '{}' not found",
                    p.object_id
                )))
            },
            row_to_raw_object,
        )
    }

    pub(crate) async fn delete_object(
        &self,
        org_id: OrgId,
        object_id: OntologyObjectId,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM ontology_objects WHERE id = $1 AND org_id = $2")
            .bind(object_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db().pool())
            .await
            .map_err(|e| db_err("deleting ontology object", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "ontology object '{object_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Links ----

    pub(crate) async fn list_links(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        object_id: Option<OntologyObjectId>,
    ) -> Result<Vec<OntologyLinkSummary>, AppError> {
        let sql = "SELECT id, org_id, space_id, link_type_id, source_object_id, \
                   target_object_id, metadata_json, created_at \
                   FROM ontology_links \
                   WHERE org_id = $1 AND space_id = $2 \
                     AND ($3::UUID IS NULL OR source_object_id = $3 OR target_object_id = $3) \
                   ORDER BY created_at DESC LIMIT 200";
        let rows = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(object_id.map(|id| id.as_uuid()))
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| db_err("listing ontology links", e))?;
        rows.iter().map(row_to_link).collect()
    }

    pub(crate) async fn get_link_by_id(
        &self,
        org_id: OrgId,
        link_id: OntologyLinkId,
    ) -> Result<OntologyLinkSummary, AppError> {
        let sql = "SELECT id, org_id, space_id, link_type_id, source_object_id, \
                   target_object_id, metadata_json, created_at \
                   FROM ontology_links WHERE id = $1 AND org_id = $2";
        let row = sqlx::query(sql)
            .bind(link_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("fetching ontology link", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology link '{link_id}' not found"
                )))
            },
            row_to_link,
        )
    }

    pub(crate) async fn insert_link(
        &self,
        p: InsertLinkParams,
    ) -> Result<OntologyLinkSummary, AppError> {
        let sql = "INSERT INTO ontology_links \
                   (id, org_id, space_id, link_type_id, source_object_id, target_object_id, metadata_json) \
                   VALUES ($1, $2, $3, $4, $5, $6, $7) \
                   RETURNING id, org_id, space_id, link_type_id, source_object_id, \
                   target_object_id, metadata_json, created_at";
        let row = sqlx::query(sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.link_type_id.as_uuid())
            .bind(p.source_object_id.as_uuid())
            .bind(p.target_object_id.as_uuid())
            .bind(&p.metadata_json)
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| db_err("inserting ontology link", e))?;
        row_to_link(&row)
    }

    pub(crate) async fn delete_link(
        &self,
        org_id: OrgId,
        link_id: OntologyLinkId,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM ontology_links WHERE id = $1 AND org_id = $2")
            .bind(link_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db().pool())
            .await
            .map_err(|e| db_err("deleting ontology link", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "ontology link '{link_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Action Runs ----

    pub(crate) async fn insert_action_run(
        &self,
        p: InsertActionRunParams,
    ) -> Result<OntologyActionRunSummary, AppError> {
        let sql = format!(
            "INSERT INTO ontology_action_runs \
             (id, org_id, space_id, action_type_id, target_object_id, status, params_json, \
              result_json, requested_by, error_message, executed_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
             RETURNING {ACTION_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.action_type_id.as_uuid())
            .bind(p.target_object_id.as_uuid())
            .bind(p.status.as_str())
            .bind(&p.params_json)
            .bind(&p.result_json)
            .bind(p.requested_by.as_uuid())
            .bind(&p.error_message)
            .bind(p.executed_at)
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| db_err("inserting ontology action run", e))?;
        row_to_action_run(&row)
    }

    pub(crate) async fn get_action_run(
        &self,
        org_id: OrgId,
        action_run_id: OntologyActionRunId,
    ) -> Result<OntologyActionRunSummary, AppError> {
        let sql = format!(
            "SELECT {ACTION_RUN_COLS} FROM ontology_action_runs WHERE id = $1 AND org_id = $2"
        );
        let row = sqlx::query(&sql)
            .bind(action_run_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("fetching ontology action run", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology action run '{action_run_id}' not found"
                )))
            },
            row_to_action_run,
        )
    }

    pub(crate) async fn attach_action_approval(
        &self,
        org_id: OrgId,
        action_run_id: OntologyActionRunId,
        approval_id: ApprovalId,
    ) -> Result<OntologyActionRunSummary, AppError> {
        let sql = format!(
            "UPDATE ontology_action_runs SET approval_id = $1 \
             WHERE id = $2 AND org_id = $3 \
             RETURNING {ACTION_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(approval_id.as_uuid())
            .bind(action_run_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("attaching approval to action run", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology action run '{action_run_id}' not found"
                )))
            },
            row_to_action_run,
        )
    }

    pub(crate) async fn finish_action_run(
        &self,
        org_id: OrgId,
        action_run_id: OntologyActionRunId,
        status: OntologyActionStatus,
        result_json: serde_json::Value,
        error_message: Option<String>,
    ) -> Result<OntologyActionRunSummary, AppError> {
        let sql = format!(
            "UPDATE ontology_action_runs \
             SET status = $1, result_json = $2, error_message = $3, executed_at = now() \
             WHERE id = $4 AND org_id = $5 \
             RETURNING {ACTION_RUN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(status.as_str())
            .bind(&result_json)
            .bind(&error_message)
            .bind(action_run_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| db_err("updating ontology action run", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology action run '{action_run_id}' not found"
                )))
            },
            row_to_action_run,
        )
    }

    pub(crate) async fn list_action_runs(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<OntologyActionRunSummary>, AppError> {
        let sql = format!(
            "SELECT {ACTION_RUN_COLS} FROM ontology_action_runs \
             WHERE org_id = $1 AND space_id = $2 \
             ORDER BY created_at DESC LIMIT $3"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(limit)
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| db_err("listing ontology action runs", e))?;
        rows.iter().map(row_to_action_run).collect()
    }
}

fn row_to_raw_object(row: &PgRow) -> Result<RawOntologyObject, AppError> {
    Ok(RawOntologyObject {
        id: OntologyObjectId::from_uuid(col(row, "ontology_objects", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_objects", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_objects", "space_id")?),
        object_type_id: OntologyObjectTypeId::from_uuid(col(
            row,
            "ontology_objects",
            "object_type_id",
        )?),
        external_key: col(row, "ontology_objects", "external_key")?,
        title: col(row, "ontology_objects", "title")?,
        owner_user_id: col::<Option<Uuid>>(row, "ontology_objects", "owner_user_id")?
            .map(UserId::from_uuid),
        properties_json: col(row, "ontology_objects", "properties_json")?,
        created_at: col::<DateTime<Utc>>(row, "ontology_objects", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "ontology_objects", "updated_at")?,
    })
}

fn row_to_link(row: &PgRow) -> Result<OntologyLinkSummary, AppError> {
    Ok(OntologyLinkSummary {
        id: OntologyLinkId::from_uuid(col(row, "ontology_links", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_links", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_links", "space_id")?),
        link_type_id: OntologyLinkTypeId::from_uuid(col(row, "ontology_links", "link_type_id")?),
        source_object_id: OntologyObjectId::from_uuid(col(
            row,
            "ontology_links",
            "source_object_id",
        )?),
        target_object_id: OntologyObjectId::from_uuid(col(
            row,
            "ontology_links",
            "target_object_id",
        )?),
        metadata_json: col(row, "ontology_links", "metadata_json")?,
        created_at: col::<DateTime<Utc>>(row, "ontology_links", "created_at")?,
    })
}

fn row_to_action_run(row: &PgRow) -> Result<OntologyActionRunSummary, AppError> {
    let status_raw: String = col(row, "ontology_action_runs", "status")?;
    Ok(OntologyActionRunSummary {
        id: OntologyActionRunId::from_uuid(col(row, "ontology_action_runs", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_action_runs", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_action_runs", "space_id")?),
        action_type_id: OntologyActionTypeId::from_uuid(col(
            row,
            "ontology_action_runs",
            "action_type_id",
        )?),
        target_object_id: OntologyObjectId::from_uuid(col(
            row,
            "ontology_action_runs",
            "target_object_id",
        )?),
        status: status_raw.parse::<OntologyActionStatus>()?,
        params_json: col(row, "ontology_action_runs", "params_json")?,
        result_json: col(row, "ontology_action_runs", "result_json")?,
        approval_id: col::<Option<Uuid>>(row, "ontology_action_runs", "approval_id")?
            .map(ApprovalId::from_uuid),
        requested_by: UserId::from_uuid(col(row, "ontology_action_runs", "requested_by")?),
        error_message: col(row, "ontology_action_runs", "error_message")?,
        created_at: col::<DateTime<Utc>>(row, "ontology_action_runs", "created_at")?,
        executed_at: col::<Option<DateTime<Utc>>>(row, "ontology_action_runs", "executed_at")?,
    })
}
