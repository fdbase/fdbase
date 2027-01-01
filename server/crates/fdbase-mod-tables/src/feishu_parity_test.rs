//! Comprehensive unit & PG17 integration tests for Core Tables Feishu 1:1 Parity:
//! all 31 StrongFieldTypes, auto_number formatting, lookup/system enrichment,
//! bi_relation sync & same-space guard, parent_record_id cycle detection,
//! view lock & personal filtering, public form sanitization, button URL interpolation,
//! and scatter/wordcloud/multi_select BI aggregation.

use std::collections::HashMap;

use chrono::{TimeZone, Utc};
use fdbase_proto::dto::tables::{
    AggregateGroupBy, AggregateMode, TableAggregateRequest, TableDetail, TableFieldView,
    TableRecordView, TableSummary, TableViewConfig, TableViewKind,
};
use fdbase_proto::{AppError, FieldId, FieldType, OrgId, RecordId, SpaceId, TableId, UserId};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::aggregate::validate_aggregate_request;
use crate::aggregate_bi::{
    compute_wordcloud_frequencies, validate_scatter_request, validate_wordcloud_request,
};
use crate::fields::{
    StrongFieldType, canonicalize_field_options, enrich_records_all_computed_fields,
    validate_field_options, validate_strong_cell_value,
};
use crate::fields_feishu::{
    AutoNumberOptions, format_auto_number, interpolate_button_url, parse_auto_number_options,
};
use crate::views_policy::{
    enforce_view_lock_and_merge_personal, filter_personal_views_on_summary,
    resolve_public_form_view, validate_public_form_submission,
};

fn mk_field(key: &str, name: &str, field_type: FieldType, options_json: Value) -> TableFieldView {
    TableFieldView {
        id: FieldId::new(),
        table_id: TableId::new(),
        org_id: OrgId::new(),
        space_id: SpaceId::new(),
        key: key.to_string(),
        name: name.to_string(),
        field_type,
        required: false,
        options_json,
        position: 0,
        width_px: 180,
        created_at: Utc::now(),
    }
}

#[test]
fn all_feishu_strong_field_types_roundtrip_and_validate_cells()
-> Result<(), Box<dyn std::error::Error>> {
    let all_types = [
        StrongFieldType::Text,
        StrongFieldType::Number,
        StrongFieldType::Boolean,
        StrongFieldType::Date,
        StrongFieldType::Select,
        StrongFieldType::MultiSelect,
        StrongFieldType::Url,
        StrongFieldType::Email,
        StrongFieldType::DateRange,
        StrongFieldType::Member,
        StrongFieldType::Relation,
        StrongFieldType::Rollup,
        StrongFieldType::Formula,
        StrongFieldType::Currency,
        StrongFieldType::Progress,
        StrongFieldType::Rating,
        StrongFieldType::Phone,
        StrongFieldType::Barcode,
        StrongFieldType::Location,
        StrongFieldType::Attachment,
        StrongFieldType::Stage,
        StrongFieldType::Group,
        StrongFieldType::BiRelation,
        StrongFieldType::Lookup,
        StrongFieldType::CreatedTime,
        StrongFieldType::UpdatedTime,
        StrongFieldType::CreatedBy,
        StrongFieldType::UpdatedBy,
        StrongFieldType::AutoNumber,
        StrongFieldType::Button,
        StrongFieldType::AiField,
    ];
    assert_eq!(all_types.len(), 31);
    for st in all_types {
        let parsed: StrongFieldType = st.as_str().parse()?;
        assert_eq!(parsed, st);
        let storage = st.to_storage_field_type();
        let resolved = StrongFieldType::resolve(storage, &json!({ "semantic_type": st.as_str() }));
        assert_eq!(resolved, st);
    }

    // Currency & number format options
    assert!(
        validate_field_options(
            FieldType::Number,
            &json!({ "format": "percent", "precision": 2, "thousands": true })
        )
        .is_ok()
    );
    let currency_f = mk_field(
        "price",
        "Price",
        FieldType::Number,
        json!({ "semantic_type": "currency", "currency_code": "CNY", "precision": 2 }),
    );
    assert!(validate_field_options(FieldType::Number, &currency_f.options_json).is_ok());
    assert!(validate_strong_cell_value(&currency_f, &json!(1299.5)).is_ok());
    assert!(validate_strong_cell_value(&currency_f, &json!("1299.5")).is_err());

    // Progress
    let progress_f = mk_field(
        "pct",
        "Progress",
        FieldType::Number,
        json!({ "semantic_type": "progress", "min": 0, "max": 100, "show_percent": true }),
    );
    assert!(validate_field_options(FieldType::Number, &progress_f.options_json).is_ok());
    assert!(validate_strong_cell_value(&progress_f, &json!(75.5)).is_ok());
    assert!(
        validate_field_options(
            FieldType::Number,
            &json!({ "semantic_type": "progress", "min": 100, "max": 10 })
        )
        .is_err()
    );

    // Rating
    let rating_f = mk_field(
        "stars",
        "Stars",
        FieldType::Number,
        json!({ "semantic_type": "rating", "max": 5, "icon": "star" }),
    );
    assert!(validate_field_options(FieldType::Number, &rating_f.options_json).is_ok());
    assert!(validate_strong_cell_value(&rating_f, &json!(0)).is_ok());
    assert!(validate_strong_cell_value(&rating_f, &json!(5)).is_ok());
    assert!(validate_strong_cell_value(&rating_f, &json!(6)).is_err());
    assert!(validate_strong_cell_value(&rating_f, &json!(3.5)).is_err());
    assert!(
        validate_field_options(
            FieldType::Number,
            &json!({ "semantic_type": "rating", "max": 12 })
        )
        .is_err()
    );

    // Phone
    let phone_f = mk_field(
        "tel",
        "Phone",
        FieldType::Text,
        json!({ "semantic_type": "phone" }),
    );
    assert!(validate_strong_cell_value(&phone_f, &json!("+86 138-0013-8000")).is_ok());
    assert!(validate_strong_cell_value(&phone_f, &json!("abc-invalid")).is_err());
    assert!(validate_strong_cell_value(&phone_f, &json!("1".repeat(33))).is_err());

    // Barcode
    let barcode_f = mk_field(
        "sku",
        "SKU",
        FieldType::Text,
        json!({ "semantic_type": "barcode", "format": "qr" }),
    );
    assert!(validate_field_options(FieldType::Text, &barcode_f.options_json).is_ok());
    assert!(validate_strong_cell_value(&barcode_f, &json!("SKU-99102")).is_ok());

    // Location
    let loc_f = mk_field(
        "addr",
        "Location",
        FieldType::Text,
        json!({ "semantic_type": "location" }),
    );
    assert!(validate_strong_cell_value(&loc_f, &json!("Shanghai, China")).is_ok());
    assert!(
        validate_strong_cell_value(
            &loc_f,
            &json!({ "address": "Pudong", "lat": 31.23, "lng": 121.47, "name": "HQ" })
        )
        .is_ok()
    );
    assert!(validate_strong_cell_value(&loc_f, &json!({ "address": "Bad", "lat": 95.0 })).is_err());
    assert!(
        validate_strong_cell_value(&loc_f, &json!({ "address": "Bad", "lng": -185.0 })).is_err()
    );

    // Attachment (blocks javascript:/data:, allows /api/v1/... and https://)
    let att_f = mk_field(
        "files",
        "Files",
        FieldType::Text,
        json!({ "semantic_type": "attachment" }),
    );
    assert!(
        validate_strong_cell_value(
            &att_f,
            &json!([
                { "name": "spec.pdf", "url": "/api/v1/kb/files/abc", "size": 1024 },
                { "name": "logo.png", "url": "https://cdn.example.com/logo.png" }
            ])
        )
        .is_ok()
    );
    assert!(
        validate_strong_cell_value(
            &att_f,
            &json!([{ "name": "xss", "url": "javascript:alert(1)" }])
        )
        .is_err()
    );
    assert!(
        validate_strong_cell_value(
            &att_f,
            &json!([{ "name": "inline", "url": "data:text/html,<script>" }])
        )
        .is_err()
    );

    // Stage
    let stage_opts = canonicalize_field_options(
        FieldType::Select,
        json!({ "semantic_type": "stage", "choices": ["Lead", "Qualified", "Won"] }),
    );
    let stage_f = mk_field("stage", "Stage", FieldType::Select, stage_opts);
    assert!(validate_strong_cell_value(&stage_f, &json!("Qualified")).is_ok());
    assert!(validate_strong_cell_value(&stage_f, &json!("Invalid")).is_err());

    // Group
    let group_f = mk_field(
        "team",
        "Team",
        FieldType::Text,
        json!({ "semantic_type": "group" }),
    );
    assert!(
        validate_strong_cell_value(&group_f, &json!({ "id": "grp_eng", "name": "Eng" })).is_ok()
    );
    assert!(validate_strong_cell_value(&group_f, &json!(["grp_1", { "id": "grp_2" }])).is_ok());

    // Button & AI field
    let btn_f = mk_field(
        "action",
        "Action",
        FieldType::Text,
        json!({
            "semantic_type": "button",
            "label": "Open",
            "action_type": "open_url",
            "url_template": "https://example.com/items/{{sku}}"
        }),
    );
    assert!(validate_field_options(FieldType::Text, &btn_f.options_json).is_ok());
    assert!(
        validate_strong_cell_value(
            &btn_f,
            &json!({ "last_run_at": "2027-01-01T00:00:00Z", "status": "ok" })
        )
        .is_ok()
    );

    let ai_f = mk_field(
        "summary",
        "AI Summary",
        FieldType::Text,
        json!({
            "semantic_type": "ai_field",
            "prompt": "Summarize this row",
            "source_fields": ["title"],
            "output_format": "text"
        }),
    );
    assert!(validate_field_options(FieldType::Text, &ai_f.options_json).is_ok());
    assert!(validate_strong_cell_value(&ai_f, &json!("Manual override")).is_ok());

    // Read-only computed/system fields reject direct writes
    for ro in [
        "lookup",
        "created_time",
        "updated_time",
        "created_by",
        "updated_by",
        "auto_number",
    ] {
        let f = mk_field("ro", "RO", FieldType::Text, json!({ "semantic_type": ro }));
        assert!(
            matches!(
                validate_strong_cell_value(&f, &json!("tamper")),
                Err(AppError::BadRequest(_))
            ),
            "read-only field {ro} must reject writes"
        );
    }

    Ok(())
}

#[test]
fn auto_number_formatting_and_system_lookup_enrichment_work()
-> Result<(), Box<dyn std::error::Error>> {
    let ts = Utc
        .with_ymd_and_hms(2027, 3, 15, 10, 30, 0)
        .single()
        .ok_or("ts")?;
    let opts = parse_auto_number_options(&json!({
        "semantic_type": "auto_number",
        "prefix": "TASK-",
        "suffix": "-CN",
        "digits": 5,
        "include_date": true
    }))?;
    assert_eq!(format_auto_number(&opts, 42, ts), "TASK-20270315-00042-CN");

    let simple_opts = AutoNumberOptions {
        prefix: "ID-".to_string(),
        suffix: String::new(),
        digits: 4,
        include_date: false,
    };
    assert_eq!(format_auto_number(&simple_opts, 7, ts), "ID-0007");

    // Enrich lookup + created_time + updated_time + created_by + updated_by + auto_number + formula
    let creator = UserId::new();
    let updater = UserId::new();
    let mut user_names = HashMap::new();
    user_names.insert(creator.as_uuid(), "Alice Chen".to_string());
    user_names.insert(updater.as_uuid(), "Bob Lin".to_string());

    let fields = vec![
        mk_field(
            "project",
            "Project",
            FieldType::Text,
            json!({ "semantic_type": "bi_relation", "target_table_id": "tbl_proj" }),
        ),
        mk_field(
            "project_codes",
            "Project Codes",
            FieldType::Text,
            json!({
                "semantic_type": "lookup",
                "relation_field": "project",
                "target_field": "code"
            }),
        ),
        mk_field(
            "code_no",
            "Code No",
            FieldType::Text,
            json!({ "semantic_type": "auto_number", "prefix": "REQ-", "digits": 4 }),
        ),
        mk_field(
            "ctime",
            "Created",
            FieldType::Date,
            json!({ "semantic_type": "created_time" }),
        ),
        mk_field(
            "utime",
            "Updated",
            FieldType::Date,
            json!({ "semantic_type": "updated_time" }),
        ),
        mk_field(
            "cby",
            "Creator",
            FieldType::Text,
            json!({ "semantic_type": "created_by" }),
        ),
        mk_field(
            "uby",
            "Updater",
            FieldType::Text,
            json!({ "semantic_type": "updated_by" }),
        ),
    ];

    let mut records = vec![TableRecordView {
        id: RecordId::new(),
        table_id: TableId::new(),
        space_id: SpaceId::new(),
        data: json!({ "project": ["p1", "p2"] }),
        body_markdown: String::new(),
        version: 1,
        row_seq: Some(12),
        parent_record_id: None,
        created_by: Some(creator),
        updated_by: Some(updater),
        created_at: ts,
        updated_at: ts,
    }];

    let mut proj_rows = HashMap::new();
    proj_rows.insert("p1".to_string(), json!({ "code": "ALPHA" }));
    proj_rows.insert("p2".to_string(), json!({ "code": "BETA" }));
    let mut linked = HashMap::new();
    linked.insert("tbl_proj".to_string(), proj_rows);

    enrich_records_all_computed_fields(&fields, &mut records, &linked, &user_names);

    let data = &records[0].data;
    assert_eq!(data["project_codes"], json!(["ALPHA", "BETA"]));
    assert_eq!(data["code_no"], json!("REQ-0012"));
    assert_eq!(data["ctime"], json!(ts.to_rfc3339()));
    assert_eq!(data["utime"], json!(ts.to_rfc3339()));
    assert_eq!(
        data["cby"],
        json!({ "id": creator.to_string(), "name": "Alice Chen" })
    );
    assert_eq!(
        data["uby"],
        json!({ "id": updater.to_string(), "name": "Bob Lin" })
    );
    Ok(())
}

#[test]
fn view_lock_personal_filtering_and_public_form_sanitization_enforce_security()
-> Result<(), Box<dyn std::error::Error>> {
    let alice = UserId::new();
    let bob = UserId::new();

    // 1. Personal view visibility filtering
    let raw_views = json!([
        { "id": "v_shared", "name": "Shared Grid", "kind": "grid", "locked": true },
        { "id": "v_alice", "name": "Alice Personal", "kind": "kanban", "owner_user_id": alice.to_string() },
        { "id": "v_bob", "name": "Bob Personal", "kind": "gantt", "owner_user_id": bob.to_string() }
    ]);
    let mut summary = TableSummary {
        id: TableId::new(),
        org_id: OrgId::new(),
        space_id: SpaceId::new(),
        slug: "tasks".to_string(),
        name: "Tasks".to_string(),
        description: String::new(),
        icon: "table".to_string(),
        views: serde_json::from_value(raw_views.clone())?,
        views_json: raw_views.clone(),
        record_count: 0,
        field_count: 0,
        created_by: Some(alice),
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };
    filter_personal_views_on_summary(&mut summary, alice);
    assert_eq!(summary.views.len(), 2);
    assert!(summary.views.iter().all(|v| v.id != "v_bob"));

    // 2. View lock enforcement: modifying locked view without unlocking -> Forbidden
    let tampered = json!([
        { "id": "v_shared", "name": "Hacked Grid", "kind": "grid", "locked": true },
        { "id": "v_alice", "name": "Alice Personal", "kind": "kanban", "owner_user_id": alice.to_string() }
    ]);
    assert!(matches!(
        enforce_view_lock_and_merge_personal(&raw_views, tampered, alice, false),
        Err(AppError::Forbidden(_))
    ));

    // Unchanged locked view passes AND silently preserves Bob's hidden personal view
    let sibling_edit = json!([
        { "id": "v_shared", "name": "Shared Grid", "kind": "grid", "locked": true },
        { "id": "v_alice", "name": "Alice Renamed", "kind": "kanban", "owner_user_id": alice.to_string() }
    ]);
    let merged = enforce_view_lock_and_merge_personal(&raw_views, sibling_edit, alice, false)?;
    assert_eq!(merged.as_array().map(Vec::len), Some(3));

    // Explicit unlock (`locked: false`) allows editing the view
    let unlocked = json!([
        { "id": "v_shared", "name": "Unlocked Grid", "kind": "grid", "locked": false },
        { "id": "v_alice", "name": "Alice Personal", "kind": "kanban", "owner_user_id": alice.to_string() }
    ]);
    assert!(enforce_view_lock_and_merge_personal(&raw_views, unlocked, alice, false).is_ok());

    // 3. Public Form View sanitization & mass-assignment guard
    let form_views = json!([
        {
            "id": "v_form",
            "name": "Intake Form",
            "kind": "form",
            "form_config": {
                "title": "Submit Bug",
                "visible_field_keys": ["title", "secret_auto", "trigger_btn", "email"],
                "required_field_keys": ["email"],
                "allow_public_submit": true,
                "success_message": "Thanks!"
            }
        }
    ]);
    let detail = TableDetail {
        table: TableSummary {
            views: serde_json::from_value(form_views.clone())?,
            views_json: form_views,
            ..summary
        },
        fields: vec![
            mk_field("title", "Title", FieldType::Text, json!({})),
            mk_field("email", "Email", FieldType::Email, json!({})),
            mk_field("internal_notes", "Internal", FieldType::Text, json!({})),
            mk_field(
                "secret_auto",
                "ID",
                FieldType::Text,
                json!({ "semantic_type": "auto_number" }),
            ),
            mk_field(
                "trigger_btn",
                "Run",
                FieldType::Text,
                json!({ "semantic_type": "button", "label": "Go", "action_type": "webhook", "webhook_url": "https://internal.secret/hook" }),
            ),
        ],
    };

    let form = resolve_public_form_view(&detail, None)?;
    assert_eq!(form.view_id, "v_form");
    // Read-only auto_number, button, and non-visible internal_notes MUST be excluded
    assert_eq!(form.fields.len(), 2);
    assert!(form.allowed_keys.contains("title"));
    assert!(form.allowed_keys.contains("email"));
    assert!(!form.allowed_keys.contains("internal_notes"));
    assert!(!form.allowed_keys.contains("secret_auto"));
    assert!(!form.allowed_keys.contains("trigger_btn"));

    // Mass-assignment attempt on hidden field rejected
    assert!(matches!(
        validate_public_form_submission(
            &detail.fields,
            &form,
            &json!({ "title": "Bug", "email": "u@example.com", "internal_notes": "pwned" })
        ),
        Err(AppError::BadRequest(_))
    ));
    // Missing form-level required field rejected
    assert!(matches!(
        validate_public_form_submission(&detail.fields, &form, &json!({ "title": "Bug" })),
        Err(AppError::BadRequest(_))
    ));
    // Valid submission accepted
    assert!(
        validate_public_form_submission(
            &detail.fields,
            &form,
            &json!({ "title": "Bug", "email": "u@example.com" })
        )
        .is_ok()
    );

    // All 7 TableViewKinds deserialize cleanly
    for kind_str in [
        "grid",
        "kanban",
        "calendar",
        "gallery",
        "gantt",
        "form",
        "dashboard",
    ] {
        let parsed: TableViewKind = serde_json::from_value(json!(kind_str))?;
        assert_eq!(serde_json::to_value(parsed)?, json!(kind_str));
        let _cfg = TableViewConfig {
            id: format!("v_{kind_str}"),
            name: kind_str.to_string(),
            kind: parsed,
            group_by_field: None,
            date_field: None,
            end_date_field: None,
            cover_field: None,
            sort_field: None,
            sort_dir: None,
            filter_field: None,
            filter_value: None,
            hierarchy_enabled: Some(true),
            locked: Some(false),
            owner_user_id: Some(Uuid::new_v4()),
            hidden_fields: Some(vec![]),
            field_widths: None,
            form_config: None,
            dashboard_config: None,
        };
    }

    Ok(())
}

#[test]
fn button_url_interpolation_and_bi_scatter_wordcloud_validation_work()
-> Result<(), Box<dyn std::error::Error>> {
    let url = interpolate_button_url(
        "https://crm.example.com/search?q={{company}}&id={{id}}",
        &json!({ "company": "Acme & Co", "id": 42 }),
    )?;
    assert_eq!(
        url,
        "https://crm.example.com/search?q=Acme%20%26%20Co&id=42"
    );

    let rel = interpolate_button_url(
        "/tables/detail?name={{name}}",
        &json!({ "name": "Q1 Plan" }),
    )?;
    assert_eq!(rel, "/tables/detail?name=Q1%20Plan");

    assert!(interpolate_button_url("javascript:alert({{x}})", &json!({ "x": 1 })).is_err());
    assert!(interpolate_button_url("data:text/html,hi", &json!({})).is_err());

    // Scatter & Wordcloud BI validation (supports currency/progress/rating as numeric)
    let fields = vec![
        mk_field(
            "revenue",
            "Revenue",
            FieldType::Number,
            json!({ "semantic_type": "currency" }),
        ),
        mk_field(
            "score",
            "Score",
            FieldType::Number,
            json!({ "semantic_type": "rating", "max": 5 }),
        ),
        mk_field("tags", "Tags", FieldType::MultiSelect, json!({})),
        mk_field("notes", "Notes", FieldType::Text, json!({})),
    ];

    let scatter_q = validate_scatter_request(
        &fields,
        TableAggregateRequest {
            mode: Some(AggregateMode::Scatter),
            x_field: Some("revenue".to_string()),
            y_field: Some("score".to_string()),
            label_field: Some("notes".to_string()),
            limit: Some(999),
            ..Default::default()
        },
    )?;
    assert_eq!(scatter_q.limit, 500);

    // Non-numeric x_field rejected
    assert!(
        validate_scatter_request(
            &fields,
            TableAggregateRequest {
                mode: Some(AggregateMode::Scatter),
                x_field: Some("notes".to_string()),
                y_field: Some("score".to_string()),
                ..Default::default()
            }
        )
        .is_err()
    );

    // MultiSelect group_by accepted in grouped aggregate
    let ms_agg = validate_aggregate_request(
        &fields,
        TableAggregateRequest {
            group_by: Some(AggregateGroupBy {
                field: "tags".to_string(),
                time_bucket: None,
            }),
            ..Default::default()
        },
    )?;
    assert!(ms_agg.group_by.is_some());

    // Wordcloud request & pure-Rust tokenizer (English + CJK + stopwords)
    let wc_q = validate_wordcloud_request(
        &fields,
        TableAggregateRequest {
            mode: Some(AggregateMode::Wordcloud),
            text_field: Some("notes".to_string()),
            limit: Some(10),
            ..Default::default()
        },
    )?;
    assert_eq!(wc_q.limit, 10);

    let freqs = compute_wordcloud_frequencies(
        &[
            "Rust backend and PostgreSQL database".to_string(),
            "Rust performance with PostgreSQL".to_string(),
            "多维表格 数据看板 多维表格".to_string(),
        ],
        10,
    );
    assert!(freqs.iter().any(|w| w.word == "rust" && w.count == 2));
    assert!(freqs.iter().any(|w| w.word == "postgresql" && w.count == 2));
    assert!(freqs.iter().any(|w| w.word == "多维表格" && w.count == 2));
    assert!(!freqs.iter().any(|w| w.word == "and" || w.word == "with"));

    Ok(())
}

#[tokio::test]
async fn pg17_feishu_parity_bi_relation_lookup_hierarchy_auto_number_and_bi_aggregate()
-> Result<(), Box<dyn std::error::Error>> {
    use std::path::PathBuf;

    use fdbase_platform::db::DbPool;
    use fdbase_proto::dto::tables::{
        CreateFieldRequest, CreateRecordRequest, CreateTableRequest, UpdateRecordRequest,
    };
    use fdbase_proto::{Principal, Role, SessionId};

    use crate::TablesService;

    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        eprintln!("skipping pg17_feishu_parity test: TEST_DATABASE_URL / DATABASE_URL unset");
        return Ok(());
    };

    let db = DbPool::connect(&database_url, 4).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    db.run_migrations(&migrations_dir, env!("CARGO_PKG_VERSION"))
        .await?;

    let suffix = &Uuid::new_v4().simple().to_string()[..10];
    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_a = SpaceId::new();
    let space_b = SpaceId::new();

    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
        .bind(org_id.as_uuid())
        .bind(format!("feishu-org-{suffix}"))
        .bind(format!("Feishu Org {suffix}"))
        .execute(db.pool())
        .await?;
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(format!("feishu-{suffix}@fdbase.local"))
    .bind("Feishu Parity Owner")
    .bind("argon2-placeholder")
    .execute(db.pool())
    .await?;
    for (sid, sname) in [(space_a, "Space A"), (space_b, "Space B")] {
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(sid.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!(
            "sp-{}-{suffix}",
            sname.to_lowercase().replace(' ', "-")
        ))
        .bind(sname)
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;
    }

    let principal = Principal {
        user_id,
        org_id,
        role: Role::Owner,
        email: format!("feishu-{suffix}@fdbase.local"),
        display_name: "Feishu Parity Owner".to_string(),
        session_id: SessionId::new(),
    };
    let svc = TablesService::new(db.clone());

    // 1. Create Projects table (Space A) and Foreign table (Space B)
    let projects = svc
        .create_table(
            &principal,
            CreateTableRequest {
                space_id: space_a,
                name: "Projects".to_string(),
                description: None,
                icon: None,
                fields: Some(vec![
                    CreateFieldRequest {
                        key: Some("code".to_string()),
                        name: "Code".to_string(),
                        field_type: FieldType::Text,
                        required: Some(true),
                        options_json: Some(json!({})),
                        position: Some(0),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("budget".to_string()),
                        name: "Budget".to_string(),
                        field_type: FieldType::Number,
                        required: Some(false),
                        options_json: Some(
                            json!({ "semantic_type": "currency", "currency_code": "CNY" }),
                        ),
                        position: Some(1),
                        width_px: None,
                    },
                ]),
                views: None,
            },
        )
        .await?;

    let foreign_table = svc
        .create_table(
            &principal,
            CreateTableRequest {
                space_id: space_b,
                name: "Foreign".to_string(),
                description: None,
                icon: None,
                fields: None,
                views: None,
            },
        )
        .await?;

    // 2. Create Tasks table with auto_number, created_by, multi_select, currency, rating, notes
    let tasks = svc
        .create_table(
            &principal,
            CreateTableRequest {
                space_id: space_a,
                name: "Tasks".to_string(),
                description: None,
                icon: None,
                fields: Some(vec![
                    CreateFieldRequest {
                        key: Some("title".to_string()),
                        name: "Title".to_string(),
                        field_type: FieldType::Text,
                        required: Some(true),
                        options_json: Some(json!({})),
                        position: Some(0),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("seq_no".to_string()),
                        name: "No".to_string(),
                        field_type: FieldType::Text,
                        required: Some(false),
                        options_json: Some(
                            json!({ "semantic_type": "auto_number", "prefix": "T-", "digits": 4 }),
                        ),
                        position: Some(1),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("creator".to_string()),
                        name: "Creator".to_string(),
                        field_type: FieldType::Text,
                        required: Some(false),
                        options_json: Some(json!({ "semantic_type": "created_by" })),
                        position: Some(2),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("tags".to_string()),
                        name: "Tags".to_string(),
                        field_type: FieldType::MultiSelect,
                        required: Some(false),
                        options_json: Some(json!({ "choices": ["rust", "pg17", "ui"] })),
                        position: Some(3),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("cost".to_string()),
                        name: "Cost".to_string(),
                        field_type: FieldType::Number,
                        required: Some(false),
                        options_json: Some(json!({ "semantic_type": "currency" })),
                        position: Some(4),
                        width_px: None,
                    },
                    CreateFieldRequest {
                        key: Some("stars".to_string()),
                        name: "Stars".to_string(),
                        field_type: FieldType::Number,
                        required: Some(false),
                        options_json: Some(json!({ "semantic_type": "rating", "max": 5 })),
                        position: Some(5),
                        width_px: None,
                    },
                ]),
                views: None,
            },
        )
        .await?;

    // 3. Cross-space bi_relation MUST be rejected (anti-IDOR)
    let cross_space_err = svc
        .create_field(
            &principal,
            tasks.table.id,
            CreateFieldRequest {
                key: Some("bad_rel".to_string()),
                name: "Bad Rel".to_string(),
                field_type: FieldType::Text,
                required: Some(false),
                options_json: Some(json!({
                    "semantic_type": "bi_relation",
                    "target_table_id": foreign_table.table.id.to_string()
                })),
                position: None,
                width_px: None,
            },
        )
        .await;
    assert!(matches!(cross_space_err, Err(AppError::BadRequest(_))));

    // 4. Same-space bi_relation auto-creates reverse field on Projects + Lookup field
    let bi_field = svc
        .create_field(
            &principal,
            tasks.table.id,
            CreateFieldRequest {
                key: Some("project_rel".to_string()),
                name: "Project".to_string(),
                field_type: FieldType::Text,
                required: Some(false),
                options_json: Some(json!({
                    "semantic_type": "bi_relation",
                    "target_table_id": projects.table.id.to_string()
                })),
                position: None,
                width_px: None,
            },
        )
        .await?;
    let rev_key = bi_field.options_json["reverse_field_key"]
        .as_str()
        .ok_or("expected auto-created reverse_field_key")?
        .to_string();
    let proj_fields = svc.list_fields(&principal, projects.table.id).await?;
    assert!(proj_fields.iter().any(|f| f.key == rev_key));

    let _lookup_field = svc
        .create_field(
            &principal,
            tasks.table.id,
            CreateFieldRequest {
                key: Some("proj_codes".to_string()),
                name: "Project Codes".to_string(),
                field_type: FieldType::Text,
                required: Some(false),
                options_json: Some(json!({
                    "semantic_type": "lookup",
                    "relation_field": "project_rel",
                    "target_field": "code"
                })),
                position: None,
                width_px: None,
            },
        )
        .await?;

    // 5. Create Project + Tasks, verify bi_relation sync, lookup, auto_number, created_by
    let proj_rec = svc
        .create_record(
            &principal,
            projects.table.id,
            CreateRecordRequest {
                data: json!({ "code": "PRJ-01", "budget": 50000 }),
                body_markdown: None,
                parent_record_id: None,
            },
        )
        .await?;

    let task1 = svc
        .create_record(
            &principal,
            tasks.table.id,
            CreateRecordRequest {
                data: json!({
                    "title": "Rust PG17 Backend",
                    "tags": ["rust", "pg17"],
                    "cost": 1200,
                    "stars": 5,
                    "project_rel": [proj_rec.id.to_string()]
                }),
                body_markdown: None,
                parent_record_id: None,
            },
        )
        .await?;
    assert_eq!(task1.row_seq, Some(1));
    assert_eq!(task1.data["seq_no"], json!("T-0001"));
    assert_eq!(task1.data["proj_codes"], json!(["PRJ-01"]));
    assert_eq!(task1.data["creator"]["name"], json!("Feishu Parity Owner"));

    // Verify reverse link appeared on proj_rec
    let proj_after = svc
        .get_record(&principal, projects.table.id, proj_rec.id)
        .await?;
    assert_eq!(proj_after.data[&rev_key], json!([task1.id.to_string()]));

    // 6. Hierarchy: task2 child of task1, prevent cycle task1 -> task2, then clear_parent
    let task2 = svc
        .create_record(
            &principal,
            tasks.table.id,
            CreateRecordRequest {
                data: json!({
                    "title": "Rust UI Polish",
                    "tags": ["rust", "ui"],
                    "cost": 800,
                    "stars": 4
                }),
                body_markdown: None,
                parent_record_id: Some(task1.id.as_uuid()),
            },
        )
        .await?;
    assert_eq!(task2.row_seq, Some(2));
    assert_eq!(task2.data["seq_no"], json!("T-0002"));
    assert_eq!(task2.parent_record_id, Some(task1.id.as_uuid()));

    // Cycle task1 -> task2 rejected
    let cycle_err = svc
        .update_record(
            &principal,
            tasks.table.id,
            task1.id,
            UpdateRecordRequest {
                data: json!({}),
                body_markdown: None,
                expected_version: None,
                parent_record_id: Some(task2.id.as_uuid()),
                clear_parent: None,
            },
        )
        .await;
    assert!(matches!(cycle_err, Err(AppError::BadRequest(_))));

    // Un-nest task2 back to root via clear_parent: true
    let unnested = svc
        .update_record(
            &principal,
            tasks.table.id,
            task2.id,
            UpdateRecordRequest {
                data: json!({}),
                body_markdown: None,
                expected_version: None,
                parent_record_id: None,
                clear_parent: Some(true),
            },
        )
        .await?;
    assert_eq!(unnested.parent_record_id, None);

    // 7. BI Aggregations: multi_select unnest, scatter, wordcloud
    let ms_res = svc
        .aggregate_table(
            &principal,
            tasks.table.id,
            TableAggregateRequest {
                group_by: Some(AggregateGroupBy {
                    field: "tags".to_string(),
                    time_bucket: None,
                }),
                ..Default::default()
            },
        )
        .await?;
    let rust_bucket = ms_res.rows.iter().find(|r| r.group == json!("rust"));
    assert_eq!(rust_bucket.map(|r| &r.metrics["count"]), Some(&json!(2)));

    let scatter_res = svc
        .aggregate_table(
            &principal,
            tasks.table.id,
            TableAggregateRequest {
                mode: Some(AggregateMode::Scatter),
                x_field: Some("cost".to_string()),
                y_field: Some("stars".to_string()),
                label_field: Some("title".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(scatter_res.scatter_points.as_ref().map(Vec::len), Some(2));

    let wc_res = svc
        .aggregate_table(
            &principal,
            tasks.table.id,
            TableAggregateRequest {
                mode: Some(AggregateMode::Wordcloud),
                text_field: Some("title".to_string()),
                ..Default::default()
            },
        )
        .await?;
    assert!(
        wc_res
            .word_frequencies
            .as_ref()
            .is_some_and(|wf| wf.iter().any(|w| w.word == "rust" && w.count == 2))
    );

    // 8. Delete task1 and verify bi_relation reverse link is cleaned up from proj_rec
    svc.delete_record(&principal, tasks.table.id, task1.id)
        .await?;
    let proj_cleaned = svc
        .get_record(&principal, projects.table.id, proj_rec.id)
        .await?;
    assert_eq!(proj_cleaned.data[&rev_key], json!([]));

    // Cleanup org (cascades everything)
    sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await?;

    Ok(())
}
