//! PostgreSQL 17 backed Structured Multi-Dimensional Tables service:
//! thin orchestrator combining access control, [`crate::domain`], and [`crate::repo`].

use std::collections::{HashMap, HashSet};

use chrono::Utc;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateTableRequest, TableDetail, TableFieldView, TableRecordView,
    TableSummary, UpdateFieldRequest, UpdateTableRequest, UpdateTableViewsResponse,
};
use fdbase_proto::{AppError, FieldId, OrgId, Principal, Role, SpaceId, TableId};
use serde_json::Value;
use uuid::Uuid;

pub use crate::domain::{MAX_BULK_IMPORT_ROWS, escape_csv_cell, render_csv, validate_record_data};
use crate::domain::{
    disambiguate_slug, merge_table_views_non_destructively, normalize_description, normalize_icon,
    normalize_table_name, prepare_new_field, prepare_seed_fields, prepare_updated_field, slugify,
    validate_views, validate_views_json,
};
use crate::fields::{
    StrongFieldType, enrich_records_all_computed_fields, extract_relation_ids,
    parse_relation_options, parse_rollup_options, topological_sort_formula_fields,
};
use crate::fields_feishu::parse_lookup_options;
use crate::repo::TablesRepo;
use crate::views_policy::{enforce_view_lock_and_merge_personal, filter_personal_views_on_summary};

mod bi_relation;
mod records;

/// PostgreSQL 17 Structured Tables service enforcing strict `(org_id, space_id)` isolation
/// and typed cell validation against `table_fields`.
#[derive(Debug, Clone)]
pub struct TablesService {
    repo: TablesRepo,
}

impl TablesService {
    /// Creates a new `TablesService` backed by PostgreSQL 17.
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: TablesRepo::new(db),
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    // ========================================================================
    // Tables CRUD
    // ========================================================================

    /// Lists all structured tables scoped to `principal.org_id`, optionally filtered by `space_id`.
    pub async fn list_tables(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<TableSummary>, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);
        let mut tables = self
            .repo
            .list_tables(principal.org_id, space_id, is_org_admin, principal.user_id)
            .await?;
        for summary in &mut tables {
            filter_personal_views_on_summary(summary, principal.user_id);
        }
        Ok(tables)
    }

    /// Fetches a single structured table summary scoped to `principal.org_id`,
    /// filtering out other users' personal views (`owner_user_id != principal.user_id`).
    pub async fn get_table_summary(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<TableSummary, AppError> {
        let mut summary = self
            .repo
            .get_table_summary(principal.org_id, table_id)
            .await?;
        filter_personal_views_on_summary(&mut summary, principal.user_id);
        Ok(summary)
    }

    /// Fetches a structured table along with its ordered field schema.
    pub async fn get_table(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<TableDetail, AppError> {
        let table = self.get_table_summary(principal, table_id).await?;
        let fields = self.list_fields(principal, table_id).await?;
        Ok(TableDetail { table, fields })
    }

    /// Fetches a structured table along with all unfiltered views (for public form resolution).
    pub async fn get_table_unfiltered(
        &self,
        org_id: OrgId,
        table_id: TableId,
    ) -> Result<TableDetail, AppError> {
        let table = self.repo.get_table_summary(org_id, table_id).await?;
        let fields = self.repo.list_fields(org_id, table_id).await?;
        Ok(TableDetail { table, fields })
    }

    /// Creates a new structured table in `req.space_id` along with its initial fields
    /// (seeding a starter `title: text` field when `req.fields` is omitted or empty).
    pub async fn create_table(
        &self,
        principal: &Principal,
        req: CreateTableRequest,
    ) -> Result<TableDetail, AppError> {
        let name = normalize_table_name(&req.name)?;
        self.repo
            .ensure_space_in_org(principal.org_id, req.space_id)
            .await?;

        let description = normalize_description(req.description);
        let icon = normalize_icon(req.icon.as_deref());
        let views = validate_views(req.views.unwrap_or_default())?;
        let views_json = serde_json::to_value(&views)
            .map_err(|err| AppError::Internal(format!("failed serializing table views: {err}")))?;
        let prepared_fields = prepare_seed_fields(req.fields)?;

        let prospective_fields: Vec<TableFieldView> = prepared_fields
            .iter()
            .map(|p| TableFieldView {
                id: FieldId::new(),
                table_id: TableId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                key: p.key.clone(),
                name: p.name.clone(),
                field_type: p.field_type,
                required: p.required,
                options_json: p.options_json.clone(),
                position: p.position,
                width_px: p.width_px,
                created_at: Utc::now(),
            })
            .collect();
        self.validate_schema_integrity(principal.org_id, req.space_id, &prospective_fields)
            .await?;

        let slug = self.generate_unique_table_slug(req.space_id, &name).await?;

        self.repo
            .create_table_with_fields(
                principal.org_id,
                req.space_id,
                principal.user_id,
                &slug,
                &name,
                &description,
                &icon,
                &views_json,
                &prepared_fields,
            )
            .await
    }

    /// Updates a table's name, description, icon, or multi-view configuration.
    pub async fn update_table(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: UpdateTableRequest,
    ) -> Result<TableSummary, AppError> {
        let existing = self.get_table_summary(principal, table_id).await?;

        let new_name = match req.name {
            Some(raw) => normalize_table_name(&raw)?,
            None => existing.name,
        };
        let new_description = match req.description {
            Some(raw) => normalize_description(Some(raw)),
            None => existing.description,
        };
        let new_icon = match req.icon {
            Some(raw) => normalize_icon(Some(&raw)),
            None => existing.icon,
        };
        let views_json = match req.views {
            Some(views) => merge_table_views_non_destructively(&existing.views_json, views)?,
            None => existing.views_json,
        };

        self.repo
            .update_table(
                principal.org_id,
                table_id,
                &new_name,
                &new_description,
                &new_icon,
                &views_json,
                existing.record_count,
                existing.field_count,
            )
            .await
    }

    /// Replaces a table's persisted saved views JSON array (`data_tables.views_json`),
    /// enforcing locked-view protection and preserving hidden personal views owned by other users.
    pub async fn update_table_views(
        &self,
        principal: &Principal,
        table_id: TableId,
        views: Value,
    ) -> Result<UpdateTableViewsResponse, AppError> {
        let validated = validate_views_json(views)?;
        let raw_existing = self
            .repo
            .get_table_summary(principal.org_id, table_id)
            .await?;
        let is_admin_or_owner = matches!(principal.role, Role::Owner | Role::Admin);
        let merged = enforce_view_lock_and_merge_personal(
            &raw_existing.views_json,
            validated,
            principal.user_id,
            is_admin_or_owner,
        )?;
        let saved = self
            .repo
            .update_table_views(principal.org_id, table_id, &merged)
            .await?;
        Ok(UpdateTableViewsResponse {
            table_id,
            views: saved,
        })
    }

    /// Deletes a structured table and cascades to its fields and records.
    pub async fn delete_table(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<(), AppError> {
        self.repo.delete_table(principal.org_id, table_id).await
    }

    // ========================================================================
    // Fields CRUD
    // ========================================================================

    /// Lists ordered field definitions for a table scoped to `principal.org_id`.
    pub async fn list_fields(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<Vec<TableFieldView>, AppError> {
        self.repo.list_fields(principal.org_id, table_id).await
    }

    /// Adds a new typed field to a table, auto-generating a clean `fld_<slug>` key if omitted.
    pub async fn create_field(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: CreateFieldRequest,
    ) -> Result<TableFieldView, AppError> {
        let table = self.get_table_summary(principal, table_id).await?;
        let existing_fields = self.list_fields(principal, table_id).await?;

        let used_keys: HashSet<String> = existing_fields.iter().map(|f| f.key.clone()).collect();
        let next_pos = existing_fields
            .iter()
            .map(|f| f.position)
            .max()
            .map_or(0, |m| m + 1);
        let params = prepare_new_field(req, &used_keys, next_pos)?;

        let mut prospective_fields = existing_fields;
        prospective_fields.push(TableFieldView {
            id: FieldId::new(),
            table_id: table.id,
            org_id: principal.org_id,
            space_id: table.space_id,
            key: params.key.clone(),
            name: params.name.clone(),
            field_type: params.field_type,
            required: params.required,
            options_json: params.options_json.clone(),
            position: params.position,
            width_px: params.width_px,
            created_at: Utc::now(),
        });
        self.validate_schema_integrity(principal.org_id, table.space_id, &prospective_fields)
            .await?;

        let created = self
            .repo
            .create_field(principal.org_id, table.space_id, table.id, &params)
            .await?;

        let created = self
            .maybe_create_bi_relation_reverse_field(principal, &table, created)
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;

        Ok(created)
    }

    /// Updates a field's name, type, required flag, options, position, or column width.
    pub async fn update_field(
        &self,
        principal: &Principal,
        table_id: TableId,
        field_id: FieldId,
        req: UpdateFieldRequest,
    ) -> Result<TableFieldView, AppError> {
        let existing = self
            .repo
            .get_field(principal.org_id, table_id, field_id)
            .await?;
        let params = prepare_updated_field(existing.clone(), req)?;

        let existing_fields = self.list_fields(principal, table_id).await?;
        let prospective_fields: Vec<TableFieldView> = existing_fields
            .into_iter()
            .map(|mut f| {
                if f.id == existing.id {
                    f.name.clone_from(&params.name);
                    f.field_type = params.field_type;
                    f.required = params.required;
                    f.options_json.clone_from(&params.options_json);
                    f.position = params.position;
                    f.width_px = params.width_px;
                }
                f
            })
            .collect();
        self.validate_schema_integrity(principal.org_id, existing.space_id, &prospective_fields)
            .await?;

        self.repo
            .update_field(principal.org_id, table_id, &existing, &params)
            .await
    }

    /// Deletes a field from a table, atomically stripping its key from all `table_records`
    /// and pruning dangling references in `data_tables.views_json`.
    pub async fn delete_field(
        &self,
        principal: &Principal,
        table_id: TableId,
        field_id: FieldId,
    ) -> Result<(), AppError> {
        let _deleted_key = self
            .repo
            .delete_field(principal.org_id, table_id, field_id)
            .await?;
        Ok(())
    }

    // ========================================================================
    // Internal Helpers
    // ========================================================================

    /// Validates cross-field invariants on a prospective table schema:
    /// 1. Every `relation` field's `target_table_id` exists in the SAME `(org_id, space_id)`.
    /// 2. Formula dependency graph is acyclic (no direct or indirect cycles).
    async fn validate_schema_integrity(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        fields: &[TableFieldView],
    ) -> Result<(), AppError> {
        for field in fields {
            if StrongFieldType::from_field(field).is_relation_like()
                && let Some(rel_opts) = parse_relation_options(&field.options_json)
            {
                let target_uuid = Uuid::parse_str(&rel_opts.target_table_id).map_err(|_| {
                    AppError::BadRequest(format!(
                        "relation field '{}' target_table_id '{}' must be a valid table UUID",
                        field.key, rel_opts.target_table_id
                    ))
                })?;
                let exists = self
                    .repo
                    .table_exists_in_space(org_id, space_id, TableId::from_uuid(target_uuid))
                    .await?;
                if !exists {
                    return Err(AppError::BadRequest(format!(
                        "relation target table '{}' not found in this space",
                        rel_opts.target_table_id
                    )));
                }
            }
        }

        let _ = topological_sort_formula_fields(fields)?;
        Ok(())
    }

    async fn enrich_records_with_computed(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        fields: &[TableFieldView],
        records: &mut [TableRecordView],
    ) {
        if records.is_empty()
            || !fields
                .iter()
                .any(|f| StrongFieldType::from_field(f).is_computed())
        {
            return;
        }

        let linked_context = self
            .load_rollup_linked_context(org_id, space_id, fields, records)
            .await;
        let user_names = self
            .load_system_user_display_names(org_id, fields, records)
            .await;
        enrich_records_all_computed_fields(fields, records, &linked_context, &user_names);
    }

    async fn load_system_user_display_names(
        &self,
        org_id: OrgId,
        fields: &[TableFieldView],
        records: &[TableRecordView],
    ) -> HashMap<Uuid, String> {
        let needs_users = fields.iter().any(|f| {
            matches!(
                StrongFieldType::from_field(f),
                StrongFieldType::CreatedBy | StrongFieldType::UpdatedBy
            )
        });
        if !needs_users {
            return HashMap::new();
        }
        let mut user_ids = HashSet::new();
        for rec in records {
            if let Some(u) = rec.created_by {
                user_ids.insert(u.as_uuid());
            }
            if let Some(u) = rec.updated_by {
                user_ids.insert(u.as_uuid());
            }
        }
        let ids: Vec<Uuid> = user_ids.into_iter().collect();
        match self.repo.list_user_display_names(org_id, &ids).await {
            Ok(map) => map,
            Err(err) => {
                tracing::warn!(
                    org_id = %org_id,
                    error = %err,
                    "failed batch-loading user names for created_by/updated_by enrichment"
                );
                HashMap::new()
            }
        }
    }

    async fn load_rollup_linked_context(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        fields: &[TableFieldView],
        records: &[TableRecordView],
    ) -> HashMap<String, HashMap<String, Value>> {
        let fields_by_key: HashMap<&str, &TableFieldView> =
            fields.iter().map(|f| (f.key.as_str(), f)).collect();

        let mut target_record_ids: HashMap<String, HashSet<Uuid>> = HashMap::new();
        for field in fields {
            let relation_field = match StrongFieldType::from_field(field) {
                StrongFieldType::Rollup => match parse_rollup_options(&field.options_json) {
                    Ok(opts) => opts.relation_field,
                    Err(_) => continue,
                },
                StrongFieldType::Lookup => match parse_lookup_options(&field.options_json) {
                    Ok(opts) => opts.relation_field,
                    Err(_) => continue,
                },
                _ => continue,
            };
            let Some(rel_field) = fields_by_key.get(relation_field.as_str()) else {
                continue;
            };
            let Some(rel_opts) = parse_relation_options(&rel_field.options_json) else {
                continue;
            };

            let entry = target_record_ids
                .entry(rel_opts.target_table_id.clone())
                .or_default();
            for rec in records {
                if let Some(cell) = rec.data.get(&relation_field) {
                    for raw_id in extract_relation_ids(cell) {
                        if let Ok(uuid) = Uuid::parse_str(&raw_id) {
                            entry.insert(uuid);
                        }
                    }
                }
            }
        }

        let mut context: HashMap<String, HashMap<String, Value>> = HashMap::new();
        for (target_table_raw, id_set) in target_record_ids {
            if id_set.is_empty() {
                continue;
            }
            let Ok(target_uuid) = Uuid::parse_str(&target_table_raw) else {
                continue;
            };
            let ids: Vec<Uuid> = id_set.into_iter().collect();
            match self
                .repo
                .list_records_by_ids(org_id, space_id, TableId::from_uuid(target_uuid), &ids)
                .await
            {
                Ok(rows) => {
                    let row_map = rows
                        .into_iter()
                        .map(|r| (r.id.to_string(), r.data))
                        .collect();
                    context.insert(target_table_raw, row_map);
                }
                Err(err) => {
                    tracing::warn!(
                        space_id = %space_id,
                        target_table_id = %target_table_raw,
                        error = %err,
                        "skipping unavailable relation target during rollup enrichment"
                    );
                }
            }
        }
        context
    }

    async fn generate_unique_table_slug(
        &self,
        space_id: SpaceId,
        name: &str,
    ) -> Result<String, AppError> {
        let base = slugify(name, "table");
        if !self.repo.table_slug_exists(space_id, &base).await? {
            return Ok(base);
        }
        Ok(disambiguate_slug(&base))
    }
}
