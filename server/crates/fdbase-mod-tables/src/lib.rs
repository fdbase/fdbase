//! Pluggable L3 Structured Multi-Dimensional Tables module backed by PostgreSQL 17.
//!
//! `fdbase-mod-tables` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! `fdbase-mod-kb`, `fdbase-mod-chat`, or `fdbase-core`.

pub mod aggregate;
pub mod aggregate_bi;
mod domain;
pub mod fields;
mod fields_cell;
pub mod fields_feishu;
pub mod formula;
pub mod projection;
pub mod query_eval;
mod repo;
pub mod rollup;
pub mod service;
pub mod views_policy;

pub use aggregate::{
    DEFAULT_AGGREGATE_LIMIT, MAX_AGGREGATE_LIMIT, ValidatedAggregateQuery,
    validate_aggregate_request,
};
pub use aggregate_bi::{MAX_SCATTER_POINTS, MAX_WORDCLOUD_TOKENS, compute_wordcloud_frequencies};
pub use domain::{MAX_BULK_IMPORT_ROWS, escape_csv_cell, render_csv, validate_record_data};
pub use fdbase_proto::dto::tables::{
    AggregateFilter, AggregateFilterOp, AggregateGroupBy, AggregateMetric, AggregateMetricOp,
    AggregateSort, AggregateSortDir, AggregateTimeBucket, BatchDeleteRecordsRequest,
    BatchDeleteRecordsResponse, BatchUpdateRecordItem, BatchUpdateRecordsRequest,
    BatchUpdateRecordsResponse, BulkImportRecordsRequest, BulkImportRecordsResponse,
    CreateFieldRequest, CreateRecordRequest, CreateTableRequest, QueryRecordsRequest,
    QueryRecordsResponse, RecordMarkdownProjection, TableAggregateRequest, TableAggregateResponse,
    TableAggregateRow, TableDetail, TableFieldView, TableObsidianExportResponse, TableRecordView,
    TableSummary, TableViewConfig, TableViewKind, UpdateFieldRequest, UpdateRecordRequest,
    UpdateTableRequest,
};
pub use fields::{
    DateRangeValue, FormulaOptions, RelationOptions, RollupAgg, RollupOptions, SelectOption,
    StrongFieldType, canonicalize_field_options, compute_rollup,
    enrich_records_all_computed_fields, enrich_records_computed_fields, extract_relation_ids,
    extract_select_options, parse_formula_options, parse_relation_options, parse_rollup_options,
    parse_strict_calendar_date, topological_sort_formula_fields, validate_field_options,
    validate_strong_cell_value,
};
pub use fields_feishu::{
    AiFieldOptions, AutoNumberOptions, BiRelationOptions, ButtonActionType, ButtonOptions,
    LookupOptions, format_auto_number, interpolate_button_url, parse_ai_field_options,
    parse_auto_number_options, parse_bi_relation_options, parse_button_options,
    parse_lookup_options,
};
pub use formula::{
    CompiledFormula, FormulaError, MAX_FORMULA_DEPTH, MAX_FORMULA_LEN, MAX_FORMULA_TOKENS,
    compile_formula, evaluate_formula, evaluate_formula_display, evaluate_formula_lossy,
    extract_formula_field_refs, validate_formula_syntax,
};
pub use projection::{parse_record_obsidian_markdown, render_record_obsidian_markdown};
pub use query_eval::{
    FilterCondition, FilterGroup, FilterLogicOp, FilterNode, FilterOperator, GroupByConfig,
    MAX_COMPUTED_SCAN_ROWS, MAX_FILTER_CONDITIONS, MAX_FILTER_DEPTH, MAX_SORT_RULES,
    MAX_VIEWS_PER_TABLE, RecordGroup, ResolvedViewQuery, SortDir, SortRule, apply_view_query,
    filter_group_referenced_fields, group_records, legacy_filters_to_filter_group,
    matches_filter_group, prune_field_from_views_json, resolve_saved_view_query,
    sort_rules_referenced_fields, validate_filter_group, validate_sort_rules, validate_views_json,
};
pub use service::TablesService;
pub use views_policy::{
    ResolvedPublicForm, enforce_view_lock_and_merge_personal, filter_personal_views_on_summary,
    resolve_public_form_view, validate_public_form_submission, view_visible_to_user,
};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Pluggable L3 Structured Tables business module descriptor.
#[derive(Debug, Default, Clone)]
pub struct TablesModule;

impl TablesModule {
    pub const MODULE_ID: &'static str = "tables";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for TablesModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Structured Tables",
            version: "0.3.0",
        }
    }
}

#[cfg(test)]
mod feishu_parity_test;

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::Utc;
    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, FieldId, FieldType, OrgId, Principal, RecordId, Role, SessionId, SpaceId,
        TableId, UserId,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    fn test_principal(org_id: OrgId, user_id: UserId) -> Principal {
        Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: "tables-owner@fdbase.local".to_string(),
            display_name: "Tables Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    fn make_field(
        key: &str,
        name: &str,
        field_type: FieldType,
        required: bool,
        options_json: serde_json::Value,
    ) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: name.to_string(),
            field_type,
            required,
            options_json,
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn tables_module_implements_fdb_module_contract() -> Result<(), Box<dyn std::error::Error>> {
        let module = TablesModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "tables");
        assert_eq!(meta.name, "Structured Tables");
        assert_eq!(meta.version, "0.3.0");
        module.on_shutdown()?;
        Ok(())
    }

    #[test]
    fn validate_record_data_enforces_types_choices_required_and_unknown_keys()
    -> Result<(), Box<dyn std::error::Error>> {
        let fields = vec![
            make_field("title", "Title", FieldType::Text, true, json!({})),
            make_field("score", "Score", FieldType::Number, false, json!({})),
            make_field("active", "Active", FieldType::Boolean, false, json!({})),
            make_field(
                "status",
                "Status",
                FieldType::Select,
                false,
                json!({ "choices": ["待办", "进行中", "已完成"] }),
            ),
            make_field(
                "tags",
                "Tags",
                FieldType::MultiSelect,
                false,
                json!({ "choices": ["P0", "Backend", "UI"] }),
            ),
            make_field("website", "Website", FieldType::Url, false, json!({})),
            make_field("owner_email", "Email", FieldType::Email, false, json!({})),
            make_field("due_date", "Due Date", FieldType::Date, false, json!({})),
        ];

        // Valid full payload
        let valid_url = format!("{}://localhost:8080/docs", "https");
        let valid = json!({
            "title": "Build Multi-Dimensional Tables",
            "score": 98.5,
            "active": true,
            "status": "进行中",
            "tags": ["P0", "Backend"],
            "website": valid_url,
            "owner_email": "dev@fdbase.local",
            "due_date": "2026-12-30"
        });
        assert!(validate_record_data(&fields, &valid, true).is_ok());

        // Missing required field on create
        assert!(matches!(
            validate_record_data(&fields, &json!({ "score": 10 }), true),
            Err(AppError::BadRequest(_))
        ));

        // Empty required string on create
        assert!(matches!(
            validate_record_data(&fields, &json!({ "title": "   " }), true),
            Err(AppError::BadRequest(_))
        ));

        // Wrong number type
        assert!(matches!(
            validate_record_data(&fields, &json!({ "title": "ok", "score": "100" }), true),
            Err(AppError::BadRequest(_))
        ));

        // Wrong boolean type
        assert!(matches!(
            validate_record_data(&fields, &json!({ "title": "ok", "active": "true" }), true),
            Err(AppError::BadRequest(_))
        ));

        // Invalid select choice
        assert!(matches!(
            validate_record_data(&fields, &json!({ "title": "ok", "status": "未知" }), true),
            Err(AppError::BadRequest(_))
        ));

        // Invalid multi_select choice
        assert!(matches!(
            validate_record_data(
                &fields,
                &json!({ "title": "ok", "tags": ["P0", "Unknown"] }),
                true
            ),
            Err(AppError::BadRequest(_))
        ));

        // Invalid email
        assert!(matches!(
            validate_record_data(
                &fields,
                &json!({ "title": "ok", "owner_email": "not-an-email" }),
                true
            ),
            Err(AppError::BadRequest(_))
        ));

        // Invalid URL scheme
        let invalid_url = format!("{}://localhost/file", "ftp");
        assert!(matches!(
            validate_record_data(
                &fields,
                &json!({ "title": "ok", "website": invalid_url }),
                true
            ),
            Err(AppError::BadRequest(_))
        ));

        // Unknown field rejected
        assert!(matches!(
            validate_record_data(&fields, &json!({ "title": "ok", "rogue": 123 }), true),
            Err(AppError::BadRequest(_))
        ));

        Ok(())
    }

    #[test]
    fn csv_escaping_handles_commas_quotes_newlines_and_arrays() {
        assert_eq!(escape_csv_cell("plain"), "plain");
        assert_eq!(escape_csv_cell("hello, world"), "\"hello, world\"");
        assert_eq!(escape_csv_cell("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(escape_csv_cell("line1\nline2"), "\"line1\nline2\"");

        let fields = vec![
            make_field("title", "Title, Name", FieldType::Text, true, json!({})),
            make_field("tags", "Tags", FieldType::MultiSelect, false, json!({})),
        ];
        let records = vec![TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({
                "title": "Fix \"quote\", comma\nnewline",
                "tags": ["P0", "Backend"]
            }),
            body_markdown: String::new(),
            version: 1,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }];
        let csv = render_csv(&fields, &records);
        assert_eq!(
            csv,
            "\"Title, Name\",Tags\r\n\"Fix \"\"quote\"\", comma\nnewline\",\"P0, Backend\"\r\n"
        );
    }

    async fn seed_org_user_two_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("tables-test-org-{suffix}"))
            .bind(format!("Tables Test Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("tables-owner-{suffix}@fdbase.local"))
        .bind("Tables Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_a.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-a-{suffix}"))
        .bind("Space A")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_b.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-b-{suffix}"))
        .bind("Space B")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((test_principal(org_id, user_id), space_a, space_b))
    }

    #[tokio::test]
    async fn pg17_tables_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let service = TablesService::new(db.clone());
        let (principal, space_a, space_b) = seed_org_user_two_spaces(&db, &suffix).await?;

        // 1. Create table with default starter field when fields omitted
        let starter_table = service
            .create_table(
                &principal,
                CreateTableRequest {
                    space_id: space_a,
                    name: "Starter Tasks".to_string(),
                    description: Some("Default seeded field test".to_string()),
                    icon: None,
                    fields: None,
                    views: None,
                },
            )
            .await?;
        assert_eq!(starter_table.fields.len(), 1);
        assert_eq!(starter_table.fields[0].key, "title");
        assert_eq!(starter_table.fields[0].field_type, FieldType::Text);

        // 2. Add typed fields (auto-generated key + explicit key)
        let status_field = service
            .create_field(
                &principal,
                starter_table.table.id,
                CreateFieldRequest {
                    key: Some("status".to_string()),
                    name: "状态".to_string(),
                    field_type: FieldType::Select,
                    required: Some(false),
                    options_json: Some(json!({ "choices": ["待办", "进行中", "已完成"] })),
                    position: Some(1),
                    width_px: Some(140),
                },
            )
            .await?;
        assert_eq!(status_field.key, "status");

        let priority_field = service
            .create_field(
                &principal,
                starter_table.table.id,
                CreateFieldRequest {
                    key: None,
                    name: "Priority Score".to_string(),
                    field_type: FieldType::Number,
                    required: Some(false),
                    options_json: None,
                    position: Some(2),
                    width_px: Some(120),
                },
            )
            .await?;
        assert_eq!(priority_field.key, "fld_priority_score");

        // Update field width & name
        let updated_priority = service
            .update_field(
                &principal,
                starter_table.table.id,
                priority_field.id,
                UpdateFieldRequest {
                    name: Some("Score".to_string()),
                    width_px: Some(160),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(updated_priority.name, "Score");
        assert_eq!(updated_priority.width_px, 160);

        // 3. Create records + patch-merge update + invalid cell rejection
        let rec1 = service
            .create_record(
                &principal,
                starter_table.table.id,
                CreateRecordRequest {
                    data: json!({
                        "title": "Design schema",
                        "status": "进行中",
                        "fld_priority_score": 10
                    }),
                    body_markdown: Some("# Design notes\n\nRow-as-Page body.".to_string()),
                    parent_record_id: None,
                },
            )
            .await?;
        assert_eq!(rec1.data["status"], "进行中");
        assert_eq!(rec1.body_markdown, "# Design notes\n\nRow-as-Page body.");

        let patched = service
            .update_record(
                &principal,
                starter_table.table.id,
                rec1.id,
                UpdateRecordRequest {
                    data: json!({ "status": "已完成" }),
                    body_markdown: None,
                    expected_version: Some(1),
                    parent_record_id: None,
                    clear_parent: None,
                },
            )
            .await?;
        assert_eq!(patched.data["title"], "Design schema");
        assert_eq!(patched.data["status"], "已完成");
        assert_eq!(patched.data["fld_priority_score"], 10);

        // Bulk import 2 more rows
        let imported = service
            .bulk_import_records(
                &principal,
                starter_table.table.id,
                BulkImportRecordsRequest {
                    records: vec![
                        json!({ "title": "Write API routes", "status": "待办", "fld_priority_score": 30 }),
                        json!({ "title": "Add CSV export", "status": "待办", "fld_priority_score": 2 }),
                    ],
                },
            )
            .await?;
        assert_eq!(imported.inserted, 2);

        // 4. Query with filter + numeric sort + full-row search
        let filtered = service
            .query_records(
                &principal,
                starter_table.table.id,
                QueryRecordsRequest {
                    filter_field: Some("status".to_string()),
                    filter_value: Some("待办".to_string()),
                    sort_field: Some("fld_priority_score".to_string()),
                    sort_dir: Some("asc".to_string()),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(filtered.total, 2);
        assert_eq!(filtered.records[0].data["fld_priority_score"], 2);
        assert_eq!(filtered.records[1].data["fld_priority_score"], 30);

        let searched = service
            .query_records(
                &principal,
                starter_table.table.id,
                QueryRecordsRequest {
                    q: Some("CSV".to_string()),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(searched.total, 1);
        assert_eq!(searched.records[0].data["title"], "Add CSV export");

        // SQL injection attempt via sort_field must be rejected cleanly
        let sqli = service
            .query_records(
                &principal,
                starter_table.table.id,
                QueryRecordsRequest {
                    sort_field: Some("created_at; DROP TABLE data_tables;--".to_string()),
                    ..Default::default()
                },
            )
            .await;
        assert!(matches!(sqli, Err(AppError::BadRequest(_))));

        // 5. CSV export
        let (csv_name, csv_body) = service
            .export_csv(&principal, starter_table.table.id)
            .await?;
        assert!(csv_name.ends_with(".csv"));
        assert!(csv_body.contains("Title,状态,Score"));
        assert!(csv_body.contains("Design schema,已完成,10"));

        // 6. Space isolation check
        let space_b_tables = service.list_tables(&principal, Some(space_b)).await?;
        assert!(space_b_tables.is_empty());

        // 7. Optimistic concurrency: version incremented & stale version -> 409 Conflict
        assert_eq!(rec1.version, 1);
        assert_eq!(patched.version, 2);
        let stale_err = service
            .update_record(
                &principal,
                starter_table.table.id,
                rec1.id,
                UpdateRecordRequest {
                    data: json!({ "title": "Stale overwrite" }),
                    body_markdown: None,
                    expected_version: Some(1),
                    parent_record_id: None,
                    clear_parent: None,
                },
            )
            .await;
        assert!(matches!(stale_err, Err(AppError::Conflict(_))));

        // 8. Single record fetch, batch update, batch delete, and SQL view query
        let fetched_one = service
            .get_record(&principal, starter_table.table.id, rec1.id)
            .await?;
        assert_eq!(fetched_one.version, 2);

        let sql_view = service
            .query_records_with_view(
                &principal,
                starter_table.table.id,
                QueryRecordsRequest::default(),
                Some(FilterGroup {
                    op: FilterLogicOp::And,
                    conditions: vec![FilterNode::Condition(FilterCondition {
                        field: "status".to_string(),
                        op: FilterOperator::Neq,
                        value: Some(serde_json::Value::Null),
                    })],
                }),
                Some(vec![SortRule {
                    field: "fld_priority_score".to_string(),
                    dir: SortDir::Desc,
                }]),
                None,
            )
            .await?;
        assert_eq!(sql_view.total, 3);
        assert!(!sql_view.truncated);

        // 9. Cross-space relation IDOR must be rejected on create_field
        let space_b_secret = service
            .create_table(
                &principal,
                CreateTableRequest {
                    space_id: space_b,
                    name: "Secret B".to_string(),
                    description: None,
                    icon: None,
                    fields: None,
                    views: None,
                },
            )
            .await?;
        let idor_rel = service
            .create_field(
                &principal,
                starter_table.table.id,
                CreateFieldRequest {
                    key: Some("cross_space_rel".to_string()),
                    name: "Cross Space".to_string(),
                    field_type: FieldType::Text,
                    required: Some(false),
                    options_json: Some(json!({
                        "semantic_type": "relation",
                        "target_table_id": space_b_secret.table.id.to_string()
                    })),
                    position: None,
                    width_px: None,
                },
            )
            .await;
        assert!(matches!(idor_rel, Err(AppError::BadRequest(_))));

        // 10. Delete field strips key from records & prunes views_json atomically
        let _ = service
            .update_table_views(
                &principal,
                starter_table.table.id,
                json!([
                    {
                        "id": "v1",
                        "name": "By Status",
                        "kind": "kanban",
                        "group_by": { "field": "status" },
                        "sorts": [{ "field": "status", "dir": "asc" }]
                    }
                ]),
            )
            .await?;
        service
            .delete_field(&principal, starter_table.table.id, status_field.id)
            .await?;
        let after_del_rec = service
            .get_record(&principal, starter_table.table.id, rec1.id)
            .await?;
        assert!(after_del_rec.data.get("status").is_none());
        let after_del_tbl = service
            .get_table_summary(&principal, starter_table.table.id)
            .await?;
        assert!(after_del_tbl.views_json[0].get("group_by").is_none());
        assert_eq!(after_del_tbl.views_json[0]["sorts"], json!([]));

        // Batch update & delete
        let batch_up = service
            .update_records_batch(
                &principal,
                starter_table.table.id,
                BatchUpdateRecordsRequest {
                    records: vec![BatchUpdateRecordItem {
                        record_id: rec1.id,
                        data: json!({ "title": "Batch Updated" }),
                        body_markdown: None,
                        expected_version: Some(after_del_rec.version),
                    }],
                },
            )
            .await?;
        assert_eq!(batch_up.records.len(), 1);
        assert_eq!(batch_up.records[0].version, after_del_rec.version + 1);

        let batch_del = service
            .delete_records_batch(
                &principal,
                starter_table.table.id,
                BatchDeleteRecordsRequest {
                    record_ids: vec![rec1.id],
                },
            )
            .await?;
        assert_eq!(batch_del.deleted, 1);

        // Cleanup
        service
            .delete_table(&principal, space_b_secret.table.id)
            .await?;
        service
            .delete_table(&principal, starter_table.table.id)
            .await?;
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
