//! PostgreSQL 17 repository for Ontology schema definitions (`ontology_object_types`,
//! `ontology_link_types`, `ontology_action_types`) and space access/role lookups.
//!
//! Only touches `ontology_*` tables plus read-only kernel `spaces` / `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::{
    AppError, ApprovalRiskLevel, OntologyActionTypeId, OntologyActionTypeSummary,
    OntologyLinkTypeId, OntologyLinkTypeSummary, OntologyObjectTypeId, OntologyObjectTypeSummary,
    OntologyOspRule, OntologyPropertySpec, OrgId, SpaceId, SpaceRole, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};

#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertObjectTypeParams {
    pub(crate) id: OntologyObjectTypeId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) api_name: String,
    pub(crate) display_name: String,
    pub(crate) description: String,
    pub(crate) primary_key_field: String,
    pub(crate) properties: Vec<OntologyPropertySpec>,
    pub(crate) osp_policy: OntologyOspRule,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateObjectTypeParams {
    pub(crate) org_id: OrgId,
    pub(crate) object_type_id: OntologyObjectTypeId,
    pub(crate) display_name: String,
    pub(crate) description: String,
    pub(crate) properties: Vec<OntologyPropertySpec>,
    pub(crate) osp_policy: OntologyOspRule,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertLinkTypeParams {
    pub(crate) id: OntologyLinkTypeId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) api_name: String,
    pub(crate) display_name: String,
    pub(crate) source_type_id: OntologyObjectTypeId,
    pub(crate) target_type_id: OntologyObjectTypeId,
    pub(crate) cardinality: String,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertActionTypeParams {
    pub(crate) id: OntologyActionTypeId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) api_name: String,
    pub(crate) display_name: String,
    pub(crate) description: String,
    pub(crate) target_type_id: OntologyObjectTypeId,
    pub(crate) requires_approval: bool,
    pub(crate) risk_level: ApprovalRiskLevel,
    pub(crate) allowed_roles: Vec<String>,
    pub(crate) allowed_patch_fields: Vec<String>,
}

/// PostgreSQL 17 repository for all `ontology_*` tables.
#[derive(Debug, Clone)]
pub(crate) struct OntologyRepo {
    db: DbPool,
}

impl OntologyRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    /// Verifies space exists in `scope.org_id` and caller has access, returning caller's `SpaceRole`
    /// (if a `space_members` row exists). Org admins pass even without an explicit `space_members` row.
    pub(crate) async fn resolve_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<Option<SpaceRole>, AppError> {
        let sql = "SELECT s.id, sm.role AS space_role \
                   FROM spaces s \
                   LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $3 \
                   WHERE s.id = $1 AND s.org_id = $2";
        let row = sqlx::query(sql)
            .bind(space_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("checking space access", e))?;
        let Some(row) = row else {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        };
        let raw_role: Option<String> = col(&row, "space_members", "space_role")?;
        let parsed_role = match raw_role {
            Some(r) => Some(r.parse::<SpaceRole>()?),
            None => None,
        };
        if !scope.is_org_admin && parsed_role.is_none() {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(parsed_role)
    }

    /// Lists `(SpaceId, Option<SpaceRole>)` pairs accessible to `scope` within `scope.org_id`.
    pub(crate) async fn list_accessible_spaces(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<(SpaceId, Option<SpaceRole>)>, AppError> {
        let sql = "SELECT s.id, sm.role AS space_role \
                   FROM spaces s \
                   LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $3 \
                   WHERE s.org_id = $1 \
                     AND ($2::UUID IS NULL OR s.id = $2) \
                     AND ($4::BOOLEAN OR sm.user_id IS NOT NULL) \
                   ORDER BY s.created_at ASC LIMIT 200";
        let rows = sqlx::query(sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.map(|id| id.as_uuid()))
            .bind(scope.user_id.as_uuid())
            .bind(scope.is_org_admin)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing accessible spaces", e))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let sid = SpaceId::from_uuid(col(row, "spaces", "id")?);
            let raw_role: Option<String> = col(row, "space_members", "space_role")?;
            let role = match raw_role {
                Some(r) => Some(r.parse::<SpaceRole>()?),
                None => None,
            };
            out.push((sid, role));
        }
        Ok(out)
    }

    /// Explicit `SpaceDeleteHook` cleanup deleting all ontology tables scoped to `(org_id, space_id)`.
    pub(crate) async fn delete_space_ontology(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting delete_space_ontology tx", e))?;
        for sql in [
            "DELETE FROM ontology_action_runs WHERE org_id = $1 AND space_id = $2",
            "DELETE FROM ontology_links WHERE org_id = $1 AND space_id = $2",
            "DELETE FROM ontology_objects WHERE org_id = $1 AND space_id = $2",
            "DELETE FROM ontology_action_types WHERE org_id = $1 AND space_id = $2",
            "DELETE FROM ontology_link_types WHERE org_id = $1 AND space_id = $2",
            "DELETE FROM ontology_object_types WHERE org_id = $1 AND space_id = $2",
        ] {
            sqlx::query(sql)
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(|e| db_err("cleaning up space ontology", e))?;
        }
        tx.commit()
            .await
            .map_err(|e| db_err("committing delete_space_ontology", e))?;
        Ok(())
    }

    // ---- Object Types ----

    pub(crate) async fn list_object_types(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyObjectTypeSummary>, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, description, \
                   primary_key_field, properties_json, osp_policy_json, created_at, updated_at \
                   FROM ontology_object_types \
                   WHERE org_id = $1 AND space_id = $2 \
                   ORDER BY created_at DESC LIMIT 200";
        let rows = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing ontology object types", e))?;
        rows.iter().map(row_to_object_type).collect()
    }

    pub(crate) async fn get_object_type_by_id(
        &self,
        org_id: OrgId,
        object_type_id: OntologyObjectTypeId,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, description, \
                   primary_key_field, properties_json, osp_policy_json, created_at, updated_at \
                   FROM ontology_object_types \
                   WHERE id = $1 AND org_id = $2";
        let row = sqlx::query(sql)
            .bind(object_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching ontology object type", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology object type '{object_type_id}' not found"
                )))
            },
            row_to_object_type,
        )
    }

    pub(crate) async fn get_object_type_by_api_name(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        api_name: &str,
    ) -> Result<Option<OntologyObjectTypeSummary>, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, description, \
                   primary_key_field, properties_json, osp_policy_json, created_at, updated_at \
                   FROM ontology_object_types \
                   WHERE org_id = $1 AND space_id = $2 AND api_name = $3";
        let row = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(api_name)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching ontology object type by api_name", e))?;
        row.as_ref().map(row_to_object_type).transpose()
    }

    pub(crate) async fn insert_object_type(
        &self,
        p: InsertObjectTypeParams,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let props_json = encode_json(&p.properties, "properties_json")?;
        let osp_json = encode_json(&p.osp_policy, "osp_policy_json")?;
        let sql = "INSERT INTO ontology_object_types \
                   (id, org_id, space_id, api_name, display_name, description, primary_key_field, \
                    properties_json, osp_policy_json) \
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
                   RETURNING id, org_id, space_id, api_name, display_name, description, \
                   primary_key_field, properties_json, osp_policy_json, created_at, updated_at";
        let row = sqlx::query(sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.api_name)
            .bind(&p.display_name)
            .bind(&p.description)
            .bind(&p.primary_key_field)
            .bind(props_json)
            .bind(osp_json)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| {
                map_unique_conflict(e, "ontology object type api_name already exists in space")
            })?;
        row_to_object_type(&row)
    }

    pub(crate) async fn update_object_type(
        &self,
        p: UpdateObjectTypeParams,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let props_json = encode_json(&p.properties, "properties_json")?;
        let osp_json = encode_json(&p.osp_policy, "osp_policy_json")?;
        let sql = "UPDATE ontology_object_types \
                   SET display_name = $1, description = $2, properties_json = $3, \
                       osp_policy_json = $4, updated_at = now() \
                   WHERE id = $5 AND org_id = $6 \
                   RETURNING id, org_id, space_id, api_name, display_name, description, \
                   primary_key_field, properties_json, osp_policy_json, created_at, updated_at";
        let row = sqlx::query(sql)
            .bind(&p.display_name)
            .bind(&p.description)
            .bind(props_json)
            .bind(osp_json)
            .bind(p.object_type_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating ontology object type", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology object type '{}' not found",
                    p.object_type_id
                )))
            },
            row_to_object_type,
        )
    }

    pub(crate) async fn delete_object_type(
        &self,
        org_id: OrgId,
        object_type_id: OntologyObjectTypeId,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM ontology_object_types WHERE id = $1 AND org_id = $2")
            .bind(object_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting ontology object type", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "ontology object type '{object_type_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Link Types ----

    pub(crate) async fn list_link_types(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyLinkTypeSummary>, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, source_type_id, \
                   target_type_id, cardinality, created_at \
                   FROM ontology_link_types \
                   WHERE org_id = $1 AND space_id = $2 \
                   ORDER BY created_at DESC LIMIT 200";
        let rows = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing ontology link types", e))?;
        rows.iter().map(row_to_link_type).collect()
    }

    pub(crate) async fn get_link_type_by_id(
        &self,
        org_id: OrgId,
        link_type_id: OntologyLinkTypeId,
    ) -> Result<OntologyLinkTypeSummary, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, source_type_id, \
                   target_type_id, cardinality, created_at \
                   FROM ontology_link_types \
                   WHERE id = $1 AND org_id = $2";
        let row = sqlx::query(sql)
            .bind(link_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching ontology link type", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology link type '{link_type_id}' not found"
                )))
            },
            row_to_link_type,
        )
    }

    pub(crate) async fn insert_link_type(
        &self,
        p: InsertLinkTypeParams,
    ) -> Result<OntologyLinkTypeSummary, AppError> {
        let sql = "INSERT INTO ontology_link_types \
                   (id, org_id, space_id, api_name, display_name, source_type_id, target_type_id, cardinality) \
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                   RETURNING id, org_id, space_id, api_name, display_name, source_type_id, \
                   target_type_id, cardinality, created_at";
        let row = sqlx::query(sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.api_name)
            .bind(&p.display_name)
            .bind(p.source_type_id.as_uuid())
            .bind(p.target_type_id.as_uuid())
            .bind(&p.cardinality)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| {
                map_unique_conflict(e, "ontology link type api_name already exists in space")
            })?;
        row_to_link_type(&row)
    }

    pub(crate) async fn delete_link_type(
        &self,
        org_id: OrgId,
        link_type_id: OntologyLinkTypeId,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM ontology_link_types WHERE id = $1 AND org_id = $2")
            .bind(link_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting ontology link type", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "ontology link type '{link_type_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Action Types ----

    pub(crate) async fn list_action_types(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyActionTypeSummary>, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, description, \
                   target_type_id, requires_approval, risk_level, allowed_roles_json, \
                   allowed_patch_fields_json, created_at \
                   FROM ontology_action_types \
                   WHERE org_id = $1 AND space_id = $2 \
                   ORDER BY created_at DESC LIMIT 200";
        let rows = sqlx::query(sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing ontology action types", e))?;
        rows.iter().map(row_to_action_type).collect()
    }

    pub(crate) async fn get_action_type_by_id(
        &self,
        org_id: OrgId,
        action_type_id: OntologyActionTypeId,
    ) -> Result<OntologyActionTypeSummary, AppError> {
        let sql = "SELECT id, org_id, space_id, api_name, display_name, description, \
                   target_type_id, requires_approval, risk_level, allowed_roles_json, \
                   allowed_patch_fields_json, created_at \
                   FROM ontology_action_types \
                   WHERE id = $1 AND org_id = $2";
        let row = sqlx::query(sql)
            .bind(action_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching ontology action type", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "ontology action type '{action_type_id}' not found"
                )))
            },
            row_to_action_type,
        )
    }

    pub(crate) async fn insert_action_type(
        &self,
        p: InsertActionTypeParams,
    ) -> Result<OntologyActionTypeSummary, AppError> {
        let roles_json = encode_json(&p.allowed_roles, "allowed_roles_json")?;
        let patch_json = encode_json(&p.allowed_patch_fields, "allowed_patch_fields_json")?;
        let sql = "INSERT INTO ontology_action_types \
                   (id, org_id, space_id, api_name, display_name, description, target_type_id, \
                    requires_approval, risk_level, allowed_roles_json, allowed_patch_fields_json) \
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
                   RETURNING id, org_id, space_id, api_name, display_name, description, \
                   target_type_id, requires_approval, risk_level, allowed_roles_json, \
                   allowed_patch_fields_json, created_at";
        let row = sqlx::query(sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.api_name)
            .bind(&p.display_name)
            .bind(&p.description)
            .bind(p.target_type_id.as_uuid())
            .bind(p.requires_approval)
            .bind(p.risk_level.as_str())
            .bind(roles_json)
            .bind(patch_json)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| {
                map_unique_conflict(e, "ontology action type api_name already exists in space")
            })?;
        row_to_action_type(&row)
    }

    pub(crate) async fn delete_action_type(
        &self,
        org_id: OrgId,
        action_type_id: OntologyActionTypeId,
    ) -> Result<(), AppError> {
        let res = sqlx::query("DELETE FROM ontology_action_types WHERE id = $1 AND org_id = $2")
            .bind(action_type_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting ontology action type", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "ontology action type '{action_type_id}' not found"
            )));
        }
        Ok(())
    }
}

pub(crate) fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

pub(crate) fn map_unique_conflict(err: sqlx::Error, message: &str) -> AppError {
    if let sqlx::Error::Database(ref db_err) = err
        && db_err.code().as_deref() == Some("23505")
    {
        return AppError::Conflict(message.to_string());
    }
    AppError::Internal(format!("database error: {err}"))
}

pub(crate) fn encode_json<T: serde::Serialize>(
    value: &T,
    field: &str,
) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(value)
        .map_err(|e| AppError::Internal(format!("failed serializing {field}: {e}")))
}

pub(crate) fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_object_type(row: &PgRow) -> Result<OntologyObjectTypeSummary, AppError> {
    let props_val: serde_json::Value = col(row, "ontology_object_types", "properties_json")?;
    let osp_val: serde_json::Value = col(row, "ontology_object_types", "osp_policy_json")?;
    let properties: Vec<OntologyPropertySpec> = serde_json::from_value(props_val).map_err(|e| {
        AppError::Internal(format!(
            "invalid ontology_object_types.properties_json: {e}"
        ))
    })?;
    let osp_policy: OntologyOspRule = serde_json::from_value(osp_val).map_err(|e| {
        AppError::Internal(format!(
            "invalid ontology_object_types.osp_policy_json: {e}"
        ))
    })?;
    Ok(OntologyObjectTypeSummary {
        id: OntologyObjectTypeId::from_uuid(col(row, "ontology_object_types", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_object_types", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_object_types", "space_id")?),
        api_name: col(row, "ontology_object_types", "api_name")?,
        display_name: col(row, "ontology_object_types", "display_name")?,
        description: col(row, "ontology_object_types", "description")?,
        primary_key_field: col(row, "ontology_object_types", "primary_key_field")?,
        properties,
        osp_policy,
        created_at: col::<DateTime<Utc>>(row, "ontology_object_types", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "ontology_object_types", "updated_at")?,
    })
}

fn row_to_link_type(row: &PgRow) -> Result<OntologyLinkTypeSummary, AppError> {
    Ok(OntologyLinkTypeSummary {
        id: OntologyLinkTypeId::from_uuid(col(row, "ontology_link_types", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_link_types", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_link_types", "space_id")?),
        api_name: col(row, "ontology_link_types", "api_name")?,
        display_name: col(row, "ontology_link_types", "display_name")?,
        source_type_id: OntologyObjectTypeId::from_uuid(col(
            row,
            "ontology_link_types",
            "source_type_id",
        )?),
        target_type_id: OntologyObjectTypeId::from_uuid(col(
            row,
            "ontology_link_types",
            "target_type_id",
        )?),
        cardinality: col(row, "ontology_link_types", "cardinality")?,
        created_at: col::<DateTime<Utc>>(row, "ontology_link_types", "created_at")?,
    })
}

fn row_to_action_type(row: &PgRow) -> Result<OntologyActionTypeSummary, AppError> {
    let risk_raw: String = col(row, "ontology_action_types", "risk_level")?;
    let roles_val: serde_json::Value = col(row, "ontology_action_types", "allowed_roles_json")?;
    let patch_val: serde_json::Value =
        col(row, "ontology_action_types", "allowed_patch_fields_json")?;
    let allowed_roles: Vec<String> = serde_json::from_value(roles_val)
        .map_err(|e| AppError::Internal(format!("invalid allowed_roles_json: {e}")))?;
    let allowed_patch_fields: Vec<String> = serde_json::from_value(patch_val)
        .map_err(|e| AppError::Internal(format!("invalid allowed_patch_fields_json: {e}")))?;
    Ok(OntologyActionTypeSummary {
        id: OntologyActionTypeId::from_uuid(col(row, "ontology_action_types", "id")?),
        org_id: OrgId::from_uuid(col(row, "ontology_action_types", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "ontology_action_types", "space_id")?),
        api_name: col(row, "ontology_action_types", "api_name")?,
        display_name: col(row, "ontology_action_types", "display_name")?,
        description: col(row, "ontology_action_types", "description")?,
        target_type_id: OntologyObjectTypeId::from_uuid(col(
            row,
            "ontology_action_types",
            "target_type_id",
        )?),
        requires_approval: col(row, "ontology_action_types", "requires_approval")?,
        risk_level: risk_raw.parse::<ApprovalRiskLevel>()?,
        allowed_roles,
        allowed_patch_fields,
        created_at: col::<DateTime<Utc>>(row, "ontology_action_types", "created_at")?,
    })
}
