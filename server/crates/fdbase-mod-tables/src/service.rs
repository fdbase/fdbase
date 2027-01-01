//! PostgreSQL 17 backed Structured Multi-Dimensional Tables service:
//! thin orchestrator combining access control, [`crate::domain`], and [`crate::repo`].

use std::collections::{HashMap, HashSet};

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsRequest, QueryRecordsResponse, RecordMarkdownProjection,
    TableAggregateRequest, TableAggregateResponse, TableDetail, TableFieldView,
    TableObsidianExportResponse, TableRecordView, TableSummary, UpdateFieldRequest,
    UpdateRecordRequest, UpdateTableRequest, UpdateTableViewsResponse,
};
use fdbase_proto::{AppError, FieldId, OrgId, Principal, RecordId, Role, SpaceId, TableId};
use serde_json::Value;
use uuid::Uuid;

use crate::domain::{
    DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT, csv_export_filename, disambiguate_slug,
    merge_and_validate_record, normalize_description, normalize_icon, normalize_table_name,
    prepare_new_field, prepare_seed_fields, prepare_updated_field, slugify, validate_bulk_records,
    validate_record_query, validate_views, validate_views_json,
};
pub use crate::domain::{MAX_BULK_IMPORT_ROWS, escape_csv_cell, render_csv, validate_record_data};
use crate::fields::{
    StrongFieldType, enrich_records_computed_fields, extract_relation_ids, parse_relation_options,
    parse_rollup_options,
};
use crate::projection::render_record_obsidian_markdown;
use crate::query_eval::{
    FilterCondition, FilterGroup, FilterLogicOp, FilterNode, FilterOperator, SortRule,
    apply_view_query, resolve_saved_view_query, validate_filter_group, validate_sort_rules,
};
use crate::repo::TablesRepo;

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
        self.repo
            .list_tables(principal.org_id, space_id, is_org_admin, principal.user_id)
            .await
    }

    /// Fetches a single structured table summary scoped to `principal.org_id`.
    pub async fn get_table_summary(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<TableSummary, AppError> {
        self.repo
            .get_table_summary(principal.org_id, table_id)
            .await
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
            Some(views) => {
                let validated = validate_views(views)?;
                serde_json::to_value(&validated).map_err(|err| {
                    AppError::Internal(format!("failed serializing table views: {err}"))
                })?
            }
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

    /// Replaces a table's persisted saved views JSON array (`data_tables.views_json`).
    pub async fn update_table_views(
        &self,
        principal: &Principal,
        table_id: TableId,
        views: Value,
    ) -> Result<UpdateTableViewsResponse, AppError> {
        let validated = validate_views_json(views)?;
        let saved = self
            .repo
            .update_table_views(principal.org_id, table_id, &validated)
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

        let created = self
            .repo
            .create_field(principal.org_id, table.space_id, table.id, &params)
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
        let params = prepare_updated_field(existing, req)?;

        let updated = self
            .repo
            .update_field(principal.org_id, table_id, field_id, &params)
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;

        Ok(updated)
    }

    /// Deletes a field from a table.
    pub async fn delete_field(
        &self,
        principal: &Principal,
        table_id: TableId,
        field_id: FieldId,
    ) -> Result<(), AppError> {
        self.repo
            .delete_field(principal.org_id, table_id, field_id)
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;
        Ok(())
    }

    // ========================================================================
    // Records CRUD, Query, Bulk Import & CSV Export
    // ========================================================================

    /// Queries records in a table with full-row text search (`q`), exact field filter,
    /// schema-whitelisted sorting, pagination, and dynamic enrichment of `rollup`/`formula` cells.
    pub async fn query_records(
        &self,
        principal: &Principal,
        table_id: TableId,
        query: QueryRecordsRequest,
    ) -> Result<QueryRecordsResponse, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let validated = validate_record_query(&detail.fields, query)?;
        let mut response = self
            .repo
            .query_records(principal.org_id, table_id, &validated)
            .await?;
        self.enrich_records_with_computed(principal.org_id, &detail.fields, &mut response.records)
            .await;
        Ok(response)
    }

    /// Queries records with optional W21 recursive `filter_group`, multi-level `sorts`, or saved
    /// `view_id` (falling back to the fast SQL path in [`Self::query_records`] when omitted).
    pub async fn query_records_with_view(
        &self,
        principal: &Principal,
        table_id: TableId,
        query: QueryRecordsRequest,
        filter_group: Option<FilterGroup>,
        sorts: Option<Vec<SortRule>>,
        view_id: Option<&str>,
    ) -> Result<QueryRecordsResponse, AppError> {
        if filter_group.is_none() && sorts.is_none() && view_id.is_none() {
            return self.query_records(principal, table_id, query).await;
        }

        let detail = self.get_table(principal, table_id).await?;
        let saved_view = view_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|vid| resolve_saved_view_query(&detail.table.views_json, vid));

        let mut effective_filter =
            filter_group.or_else(|| saved_view.as_ref()?.filter_group.clone());
        let effective_sorts = sorts
            .or_else(|| saved_view.map(|v| v.sorts))
            .unwrap_or_default();

        if let Some(ref fg) = effective_filter {
            validate_filter_group(fg)?;
        }
        validate_sort_rules(&effective_sorts)?;

        if let (Some(f_key), Some(f_val)) = (
            query
                .filter_field
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            query.filter_value.as_deref(),
        ) {
            let legacy_node = FilterNode::Condition(FilterCondition {
                field: f_key.to_string(),
                op: FilterOperator::Eq,
                value: Some(Value::String(f_val.to_string())),
            });
            effective_filter = Some(match effective_filter {
                Some(existing) => FilterGroup {
                    op: FilterLogicOp::And,
                    conditions: vec![FilterNode::Group(existing), legacy_node],
                },
                None => FilterGroup {
                    op: FilterLogicOp::And,
                    conditions: vec![legacy_node],
                },
            });
        }

        let mut records = self
            .repo
            .list_all_records_for_export(principal.org_id, table_id)
            .await?;

        self.enrich_records_with_computed(principal.org_id, &detail.fields, &mut records)
            .await;

        if let Some(search_q) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let needle = search_q.to_lowercase();
            records.retain(|rec| {
                rec.data.to_string().to_lowercase().contains(&needle)
                    || rec.body_markdown.to_lowercase().contains(&needle)
            });
        }

        let filtered = apply_view_query(&records, effective_filter.as_ref(), &effective_sorts);
        let total = filtered.len() as i64;
        let limit = query
            .limit
            .unwrap_or(DEFAULT_QUERY_LIMIT)
            .clamp(1, MAX_QUERY_LIMIT) as usize;
        let offset = query.offset.unwrap_or(0).max(0) as usize;
        let page = filtered.into_iter().skip(offset).take(limit).collect();

        Ok(QueryRecordsResponse {
            records: page,
            total,
        })
    }

    /// Executes a schema-whitelisted multi-dimensional aggregation query on a table.
    pub async fn aggregate_table(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: TableAggregateRequest,
    ) -> Result<TableAggregateResponse, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let validated = crate::aggregate::validate_aggregate_request(&detail.fields, req)?;
        crate::aggregate::run_aggregate_query(
            self.repo.db(),
            principal.org_id,
            table_id,
            &validated,
        )
        .await
    }

    /// Creates a new validated record in a table.
    pub async fn create_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: CreateRecordRequest,
    ) -> Result<TableRecordView, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let validated_map = validate_record_data(&detail.fields, &req.data, true)?;
        let validated_json = Value::Object(validated_map);
        let body_markdown = req.body_markdown.unwrap_or_default();

        let created = self
            .repo
            .create_record(
                principal.org_id,
                detail.table.space_id,
                detail.table.id,
                principal.user_id,
                &validated_json,
                &body_markdown,
            )
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;

        Ok(created)
    }

    /// Patch-merges validated cell updates onto an existing record.
    pub async fn update_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
        req: UpdateRecordRequest,
    ) -> Result<TableRecordView, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let patch_map = validate_record_data(&detail.fields, &req.data, false)?;

        let existing = self
            .repo
            .get_record(principal.org_id, table_id, record_id)
            .await?;
        let merged_json = merge_and_validate_record(&detail.fields, existing.data, patch_map)?;
        let body_markdown = req.body_markdown.unwrap_or(existing.body_markdown);

        let updated = self
            .repo
            .update_record(
                principal.org_id,
                table_id,
                record_id,
                principal.user_id,
                &merged_json,
                &body_markdown,
            )
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;

        Ok(updated)
    }

    /// Deletes a single record from a table.
    pub async fn delete_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<(), AppError> {
        self.repo
            .delete_record(principal.org_id, table_id, record_id)
            .await?;

        self.repo
            .touch_table_updated_at(table_id, principal.org_id)
            .await;
        Ok(())
    }

    /// Atomically validates and inserts up to 500 records in a single PG17 transaction.
    pub async fn bulk_import_records(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: BulkImportRecordsRequest,
    ) -> Result<BulkImportRecordsResponse, AppError> {
        if req.records.len() > MAX_BULK_IMPORT_ROWS {
            return Err(AppError::BadRequest(format!(
                "bulk import limit is {MAX_BULK_IMPORT_ROWS} rows per batch (received {})",
                req.records.len()
            )));
        }

        let detail = self.get_table(principal, table_id).await?;
        if req.records.is_empty() {
            return Ok(BulkImportRecordsResponse { inserted: 0 });
        }

        let validated_rows = validate_bulk_records(&detail.fields, &req.records)?;
        let inserted = self
            .repo
            .bulk_insert_records(
                principal.org_id,
                detail.table.space_id,
                detail.table.id,
                principal.user_id,
                &validated_rows,
            )
            .await?;

        Ok(BulkImportRecordsResponse { inserted })
    }

    /// Exports all records in a table as an RFC 4180 CSV string, returning `(filename, csv)`.
    pub async fn export_csv(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<(String, String), AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let mut records = self
            .repo
            .list_all_records_for_export(principal.org_id, table_id)
            .await?;
        self.enrich_records_with_computed(principal.org_id, &detail.fields, &mut records)
            .await;

        let csv = render_csv(&detail.fields, &records);
        let filename = csv_export_filename(&detail.table.slug);
        Ok((filename, csv))
    }

    /// Exports all records in a table as lossless Obsidian Markdown + YAML Frontmatter files.
    pub async fn export_obsidian_markdown(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<TableObsidianExportResponse, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let records = self
            .repo
            .list_all_records_for_export(principal.org_id, table_id)
            .await?;
        let files = records
            .iter()
            .map(|record| render_record_obsidian_markdown(&detail.table, &detail.fields, record))
            .collect();
        Ok(TableObsidianExportResponse {
            table_id: detail.table.id,
            table_slug: detail.table.slug,
            table_name: detail.table.name,
            files,
        })
    }

    /// Projects a single table record as an Obsidian-compatible Markdown + YAML Frontmatter document.
    pub async fn export_record_markdown(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<RecordMarkdownProjection, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let record = self
            .repo
            .get_record(principal.org_id, table_id, record_id)
            .await?;
        Ok(render_record_obsidian_markdown(
            &detail.table,
            &detail.fields,
            &record,
        ))
    }

    // ========================================================================
    // Internal Helpers
    // ========================================================================

    async fn enrich_records_with_computed(
        &self,
        org_id: OrgId,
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
            .load_rollup_linked_context(org_id, fields, records)
            .await;
        enrich_records_computed_fields(fields, records, &linked_context);
    }

    async fn load_rollup_linked_context(
        &self,
        org_id: OrgId,
        fields: &[TableFieldView],
        records: &[TableRecordView],
    ) -> HashMap<String, HashMap<String, Value>> {
        let fields_by_key: HashMap<&str, &TableFieldView> =
            fields.iter().map(|f| (f.key.as_str(), f)).collect();

        let mut target_record_ids: HashMap<String, HashSet<Uuid>> = HashMap::new();
        for field in fields {
            if StrongFieldType::from_field(field) != StrongFieldType::Rollup {
                continue;
            }
            let Ok(rollup_opts) = parse_rollup_options(&field.options_json) else {
                continue;
            };
            let Some(rel_field) = fields_by_key.get(rollup_opts.relation_field.as_str()) else {
                continue;
            };
            let Some(rel_opts) = parse_relation_options(&rel_field.options_json) else {
                continue;
            };

            let entry = target_record_ids
                .entry(rel_opts.target_table_id.clone())
                .or_default();
            for rec in records {
                if let Some(cell) = rec.data.get(&rollup_opts.relation_field) {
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
                .list_records_by_ids(org_id, TableId::from_uuid(target_uuid), &ids)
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
