//! Record CRUD, SQL/computed view queries, grouping, aggregation, batch mutations, and exports.

use std::collections::HashSet;

use fdbase_proto::dto::tables::{
    AggregateMode, BatchDeleteRecordsRequest, BatchDeleteRecordsResponse,
    BatchUpdateRecordsRequest, BatchUpdateRecordsResponse, BulkImportRecordsRequest,
    BulkImportRecordsResponse, CreateRecordRequest, QueryRecordsRequest, QueryRecordsResponse,
    RecordMarkdownProjection, TableAggregateRequest, TableAggregateResponse,
    TableObsidianExportResponse, TableRecordView, UpdateRecordRequest,
};
use fdbase_proto::{AppError, Principal, RecordId, TableId};
use serde_json::Value;
use uuid::Uuid;

use crate::domain::{
    DEFAULT_QUERY_LIMIT, MAX_BULK_IMPORT_ROWS, MAX_QUERY_LIMIT, csv_export_filename, render_csv,
    validate_bulk_records, validate_record_data, validate_record_query,
};
use crate::fields::StrongFieldType;
use crate::projection::render_record_obsidian_markdown;
use crate::query_eval::{
    FilterCondition, FilterGroup, FilterLogicOp, FilterNode, FilterOperator, GroupByConfig,
    MAX_COMPUTED_SCAN_ROWS, RecordGroup, SortDir, SortRule, apply_view_query,
    filter_group_referenced_fields, group_records, resolve_saved_view_query,
    sort_rules_referenced_fields, validate_filter_group, validate_sort_rules,
};
use crate::repo::{ParentUpdate, ValidatedBatchUpdateItem};

use super::TablesService;

impl TablesService {
    // ========================================================================
    // Records CRUD, Query, Bulk Import & CSV Export
    // ========================================================================

    /// Fetches a single record by ID with computed `rollup`/`formula` cells enriched.
    pub async fn get_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<TableRecordView, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let mut records = vec![
            self.repo
                .get_record(principal.org_id, table_id, record_id)
                .await?,
        ];
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut records,
        )
        .await;
        records.into_iter().next().ok_or_else(|| {
            AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            ))
        })
    }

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
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut response.records,
        )
        .await;
        Ok(response)
    }

    /// Queries records with optional W21 recursive `filter_group`, multi-level `sorts`, or saved
    /// `view_id`.
    ///
    /// Compiles filters and multi-level sorts directly into parameterized PostgreSQL SQL
    /// (`COUNT(*)` + `LIMIT`/`OFFSET`) whenever no computed (`formula`/`rollup`) column is
    /// referenced by the filter or sort clauses. Falls back to bounded in-memory evaluation
    /// (capped at [`MAX_COMPUTED_SCAN_ROWS`]) only when filtering/sorting on computed fields.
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

        let effective_sorts = match sorts {
            Some(explicit) => explicit,
            None => {
                if let Some(ref view) = saved_view
                    && !view.sorts.is_empty()
                {
                    view.sorts.clone()
                } else if let Some(sf) = query
                    .sort_field
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let dir = match query.sort_dir.as_deref().map(str::trim) {
                        None | Some("") => SortDir::Desc,
                        Some(d) if d.eq_ignore_ascii_case("asc") => SortDir::Asc,
                        Some(d) if d.eq_ignore_ascii_case("desc") => SortDir::Desc,
                        Some(other) => {
                            return Err(AppError::BadRequest(format!(
                                "invalid sort_dir '{other}' (expected 'asc' or 'desc')"
                            )));
                        }
                    };
                    if sf != "created_at"
                        && sf != "updated_at"
                        && !detail.fields.iter().any(|f| f.key == sf)
                    {
                        return Err(AppError::BadRequest(format!("unknown sort_field '{sf}'")));
                    }
                    vec![SortRule {
                        field: sf.to_string(),
                        dir,
                    }]
                } else {
                    Vec::new()
                }
            }
        };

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
            if !detail.fields.iter().any(|f| f.key == f_key) {
                return Err(AppError::BadRequest(format!(
                    "unknown filter_field '{f_key}'"
                )));
            }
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

        let search_q = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let limit = query
            .limit
            .unwrap_or(DEFAULT_QUERY_LIMIT)
            .clamp(1, MAX_QUERY_LIMIT);
        let offset = query.offset.unwrap_or(0).max(0);

        let computed_keys: HashSet<&str> = detail
            .fields
            .iter()
            .filter(|f| StrongFieldType::from_field(f).requires_memory_eval())
            .map(|f| f.key.as_str())
            .collect();

        let filter_uses_computed = effective_filter.as_ref().is_some_and(|fg| {
            filter_group_referenced_fields(fg)
                .iter()
                .any(|k| computed_keys.contains(k.as_str()))
        });
        let sort_uses_computed = sort_rules_referenced_fields(&effective_sorts)
            .iter()
            .any(|k| computed_keys.contains(k.as_str()));

        if !filter_uses_computed && !sort_uses_computed {
            let mut response = self
                .repo
                .query_records_with_view_sql(
                    principal.org_id,
                    table_id,
                    &detail.fields,
                    search_q,
                    effective_filter.as_ref(),
                    &effective_sorts,
                    limit,
                    offset,
                )
                .await?;
            self.enrich_records_with_computed(
                principal.org_id,
                detail.table.space_id,
                &detail.fields,
                &mut response.records,
            )
            .await;
            return Ok(response);
        }

        let (mut records, truncated) = self
            .repo
            .list_records_for_computed_scan(principal.org_id, table_id, MAX_COMPUTED_SCAN_ROWS)
            .await?;

        if truncated {
            tracing::warn!(
                table_id = %table_id,
                space_id = %detail.table.space_id,
                cap = MAX_COMPUTED_SCAN_ROWS,
                "computed-field view query exceeded scan cap and returned truncated results"
            );
        }

        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut records,
        )
        .await;

        if let Some(q) = search_q {
            let needle = q.to_lowercase();
            records.retain(|rec| {
                rec.data.to_string().to_lowercase().contains(&needle)
                    || rec.body_markdown.to_lowercase().contains(&needle)
            });
        }

        let filtered = apply_view_query(&records, effective_filter.as_ref(), &effective_sorts);
        let total = filtered.len() as i64;
        let page = filtered
            .into_iter()
            .skip(offset as usize)
            .take(limit as usize)
            .collect();

        Ok(QueryRecordsResponse {
            records: page,
            total,
            truncated,
        })
    }

    /// Queries records for a view and groups them using [`group_records`].
    // reason: mirrors query_records_with_view parameters plus optional group_by override
    #[allow(clippy::too_many_arguments)]
    pub async fn query_grouped_records(
        &self,
        principal: &Principal,
        table_id: TableId,
        query: QueryRecordsRequest,
        filter_group: Option<FilterGroup>,
        sorts: Option<Vec<SortRule>>,
        group_by: Option<GroupByConfig>,
        view_id: Option<&str>,
    ) -> Result<Vec<RecordGroup>, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let effective_group_by = group_by
            .or_else(|| {
                view_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|vid| resolve_saved_view_query(&detail.table.views_json, vid))
                    .and_then(|resolved| resolved.group_by)
            })
            .ok_or_else(|| {
                AppError::BadRequest(
                    "group_by is required when view does not define a saved group_by".into(),
                )
            })?;

        let response = self
            .query_records_with_view(principal, table_id, query, filter_group, sorts, view_id)
            .await?;
        Ok(group_records(&response.records, &effective_group_by))
    }

    /// Executes a schema-whitelisted multi-dimensional aggregation query on a table
    /// (supports `grouped`, `scatter`, and `wordcloud` BI modes plus `multi_select` unnest).
    pub async fn aggregate_table(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: TableAggregateRequest,
    ) -> Result<TableAggregateResponse, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        match req.mode.unwrap_or_default() {
            AggregateMode::Grouped => {
                let validated = crate::aggregate::validate_aggregate_request(&detail.fields, req)?;
                crate::aggregate::run_aggregate_query(
                    self.repo.db(),
                    principal.org_id,
                    table_id,
                    &validated,
                )
                .await
            }
            AggregateMode::Scatter => {
                let validated = crate::aggregate_bi::validate_scatter_request(&detail.fields, req)?;
                crate::aggregate_bi::run_scatter_query(
                    self.repo.db(),
                    principal.org_id,
                    table_id,
                    &validated,
                )
                .await
            }
            AggregateMode::Wordcloud => {
                let validated =
                    crate::aggregate_bi::validate_wordcloud_request(&detail.fields, req)?;
                crate::aggregate_bi::run_wordcloud_query(
                    self.repo.db(),
                    principal.org_id,
                    table_id,
                    &validated,
                )
                .await
            }
        }
    }

    /// Creates a new validated record in a table (allocating atomic `row_seq`, validating
    /// optional `parent_record_id`, and syncing `bi_relation` targets).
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

        if let Some(parent_id) = req.parent_record_id {
            self.validate_parent_record_link(
                principal.org_id,
                detail.table.space_id,
                table_id,
                None,
                parent_id,
            )
            .await?;
        }

        let created = self
            .repo
            .create_record(
                principal.org_id,
                detail.table.space_id,
                detail.table.id,
                principal.user_id,
                &validated_json,
                &body_markdown,
                req.parent_record_id,
            )
            .await?;

        self.sync_bi_relations_for_record(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            created.id,
            None,
            Some(&created.data),
        )
        .await?;

        let mut created_vec = vec![created];
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut created_vec,
        )
        .await;

        created_vec.into_iter().next().ok_or_else(|| {
            AppError::Internal("create_record unexpectedly produced empty result".into())
        })
    }

    /// Atomically patch-merges validated cell updates onto an existing record using row-level
    /// locking (`SELECT ... FOR UPDATE`), optional optimistic concurrency (`expected_version`),
    /// optional `parent_record_id` / `clear_parent` hierarchy update, and `bi_relation` sync.
    pub async fn update_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
        req: UpdateRecordRequest,
    ) -> Result<TableRecordView, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let patch_map = validate_record_data(&detail.fields, &req.data, false)?;

        let parent_update = if req.clear_parent.unwrap_or(false) {
            ParentUpdate::Clear
        } else if let Some(parent_id) = req.parent_record_id {
            self.validate_parent_record_link(
                principal.org_id,
                detail.table.space_id,
                table_id,
                Some(record_id),
                parent_id,
            )
            .await?;
            ParentUpdate::Set(parent_id)
        } else {
            ParentUpdate::Keep
        };

        let (old_data, updated) = self
            .repo
            .update_record_atomic(
                principal.org_id,
                table_id,
                record_id,
                principal.user_id,
                &detail.fields,
                patch_map,
                req.body_markdown,
                req.expected_version,
                parent_update,
            )
            .await?;

        self.sync_bi_relations_for_record(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            updated.id,
            Some(&old_data),
            Some(&updated.data),
        )
        .await?;

        let mut updated_vec = vec![updated];
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut updated_vec,
        )
        .await;

        updated_vec.into_iter().next().ok_or_else(|| {
            AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            ))
        })
    }

    /// Atomically updates up to [`MAX_BULK_IMPORT_ROWS`] records in a single PG17 transaction,
    /// enforcing per-row validation and optional optimistic `expected_version` checks.
    pub async fn update_records_batch(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: BatchUpdateRecordsRequest,
    ) -> Result<BatchUpdateRecordsResponse, AppError> {
        if req.records.len() > MAX_BULK_IMPORT_ROWS {
            return Err(AppError::BadRequest(format!(
                "batch update limit is {MAX_BULK_IMPORT_ROWS} rows per batch (received {})",
                req.records.len()
            )));
        }
        let detail = self.get_table(principal, table_id).await?;
        if req.records.is_empty() {
            return Ok(BatchUpdateRecordsResponse {
                records: Vec::new(),
            });
        }

        let mut validated_items = Vec::with_capacity(req.records.len());
        for (idx, item) in req.records.into_iter().enumerate() {
            let patch_map =
                validate_record_data(&detail.fields, &item.data, false).map_err(|err| {
                    AppError::BadRequest(format!("item {} validation failed: {err}", idx + 1))
                })?;
            validated_items.push(ValidatedBatchUpdateItem {
                record_id: item.record_id,
                patch_map,
                body_markdown: item.body_markdown,
                expected_version: item.expected_version,
            });
        }

        let updated_pairs = self
            .repo
            .update_records_batch_atomic(
                principal.org_id,
                table_id,
                principal.user_id,
                &detail.fields,
                validated_items,
            )
            .await?;

        let mut updated = Vec::with_capacity(updated_pairs.len());
        for (old_data, rec) in updated_pairs {
            self.sync_bi_relations_for_record(
                principal.org_id,
                detail.table.space_id,
                &detail.fields,
                rec.id,
                Some(&old_data),
                Some(&rec.data),
            )
            .await?;
            updated.push(rec);
        }

        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut updated,
        )
        .await;

        Ok(BatchUpdateRecordsResponse { records: updated })
    }

    /// Atomically deletes up to [`MAX_BULK_IMPORT_ROWS`] records by ID in a single transaction.
    pub async fn delete_records_batch(
        &self,
        principal: &Principal,
        table_id: TableId,
        req: BatchDeleteRecordsRequest,
    ) -> Result<BatchDeleteRecordsResponse, AppError> {
        if req.record_ids.len() > MAX_BULK_IMPORT_ROWS {
            return Err(AppError::BadRequest(format!(
                "batch delete limit is {MAX_BULK_IMPORT_ROWS} rows per batch (received {})",
                req.record_ids.len()
            )));
        }
        let detail = self.get_table(principal, table_id).await?;
        if req.record_ids.is_empty() {
            return Ok(BatchDeleteRecordsResponse { deleted: 0 });
        }

        let ids: Vec<Uuid> = req.record_ids.iter().map(RecordId::as_uuid).collect();
        let has_bi_rel = detail
            .fields
            .iter()
            .any(|f| StrongFieldType::from_field(f) == StrongFieldType::BiRelation);
        let existing_rows = if has_bi_rel {
            self.repo
                .list_records_by_ids(principal.org_id, detail.table.space_id, table_id, &ids)
                .await?
        } else {
            Vec::new()
        };

        let deleted = self
            .repo
            .delete_records_batch(principal.org_id, table_id, &ids)
            .await?;

        for old_rec in existing_rows {
            self.sync_bi_relations_for_record(
                principal.org_id,
                detail.table.space_id,
                &detail.fields,
                old_rec.id,
                Some(&old_rec.data),
                None,
            )
            .await?;
        }

        Ok(BatchDeleteRecordsResponse { deleted })
    }

    /// Deletes a single record from a table (also unlinking any `bi_relation` targets).
    pub async fn delete_record(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<(), AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let has_bi_rel = detail
            .fields
            .iter()
            .any(|f| StrongFieldType::from_field(f) == StrongFieldType::BiRelation);
        let existing_data = if has_bi_rel {
            Some(
                self.repo
                    .get_record(principal.org_id, table_id, record_id)
                    .await?
                    .data,
            )
        } else {
            None
        };

        self.repo
            .delete_record(principal.org_id, table_id, record_id)
            .await?;

        if let Some(old_data) = existing_data {
            self.sync_bi_relations_for_record(
                principal.org_id,
                detail.table.space_id,
                &detail.fields,
                record_id,
                Some(&old_data),
                None,
            )
            .await?;
        }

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
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut records,
        )
        .await;

        let csv = render_csv(&detail.fields, &records);
        let filename = csv_export_filename(&detail.table.slug);
        Ok((filename, csv))
    }

    /// Exports all records in a table as lossless Obsidian Markdown + YAML Frontmatter files
    /// (with computed `rollup`/`formula` cells enriched in parity with CSV export).
    pub async fn export_obsidian_markdown(
        &self,
        principal: &Principal,
        table_id: TableId,
    ) -> Result<TableObsidianExportResponse, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let mut records = self
            .repo
            .list_all_records_for_export(principal.org_id, table_id)
            .await?;
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut records,
        )
        .await;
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

    /// Projects a single table record as an Obsidian-compatible Markdown + YAML Frontmatter
    /// document (with computed `rollup`/`formula` cells enriched).
    pub async fn export_record_markdown(
        &self,
        principal: &Principal,
        table_id: TableId,
        record_id: RecordId,
    ) -> Result<RecordMarkdownProjection, AppError> {
        let detail = self.get_table(principal, table_id).await?;
        let mut records = vec![
            self.repo
                .get_record(principal.org_id, table_id, record_id)
                .await?,
        ];
        self.enrich_records_with_computed(
            principal.org_id,
            detail.table.space_id,
            &detail.fields,
            &mut records,
        )
        .await;
        let record = records.into_iter().next().ok_or_else(|| {
            AppError::NotFound(format!(
                "record '{record_id}' not found in table '{table_id}'"
            ))
        })?;
        Ok(render_record_obsidian_markdown(
            &detail.table,
            &detail.fields,
            &record,
        ))
    }
}
