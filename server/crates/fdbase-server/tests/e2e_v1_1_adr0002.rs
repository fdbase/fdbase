//! Real PostgreSQL 17 + Axum HTTP E2E verification suite for ADR-0002 backend contracts
//! (`e2e_v1_1_adr0002`).
//!
//! Verifies end-to-end:
//! 1. `core.tables` multi-view persistence (`Grid`, `Kanban`, `Calendar`, `Gallery`), Row-as-Page
//!    `body_markdown` preservation on cell-only `PATCH`, and lossless Obsidian Markdown + YAML
//!    Frontmatter projection (`fdb://<space>/table/<table>/record/<rec>`).
//! 2. `MemoryHub` Space-scoped RBAC & zero cross-space leakage (Redline #1), mandatory
//!    provenance `source_uri` validation (Redline #2), inspect/edit/forget lifecycle (Redline #3),
//!    and per-Space memory provider config validation.
//! 3. Unified Extension Catalog (`GET /api/v1/extensions/catalog`) RBAC enforcement: `Owner` sees
//!    Core Plugins, `agent.react-builtin` (`G1`), and all `G3` Harness profiles, while `Member`
//!    receives `admin_visible_g3_included == false` with zero `G3` items.

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_mod_tables::parse_record_obsidian_markdown;
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::ext_catalog::UnifiedExtensionCatalogResponse;
use fdbase_proto::dto::memory::{
    MemoryDriverKind, MemoryEntryView, MemoryForgetResponse, MemoryIngestRequest, MemoryKind,
    MemoryProviderConfigView, MemoryRecallRequest, MemoryRecallResponse, MemoryUpdateRequest,
    UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE};
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateRecordRequest, CreateTableRequest, QueryRecordsResponse,
    RecordMarkdownProjection, TableDetail, TableObsidianExportResponse, TableRecordView,
    TableViewConfig, TableViewKind, UpdateRecordRequest,
};
use fdbase_proto::{FieldType, Role, SpaceRole};
use serde_json::json;
use uuid::Uuid;

async fn create_member_and_login(
    app: &axum::Router,
    admin_token: &str,
    email_prefix: &str,
    role: Role,
) -> Result<(UserSummary, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let email = format!("{email_prefix}-{unique}@fdbase.local");
    let password = "Adr0002MemberPass123!".to_string();

    let user: UserSummary = send_json(
        app,
        Method::POST,
        "/api/v1/members",
        Some(admin_token),
        Some(&CreateMemberRequest {
            email: email.clone(),
            display_name: format!("Member {email_prefix}"),
            password: password.clone(),
            role,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest { email, password }),
        StatusCode::OK,
    )
    .await?;

    Ok((user, login.token))
}

// ============================================================================
// Test 1: Tables Row-as-Page, Multi-Views, and Lossless Obsidian Projection
// ============================================================================

#[tokio::test]
async fn e2e_adr0002_tables_row_page_views_and_obsidian_projection()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "adr0002-tables").await?;

    let views = vec![
        TableViewConfig {
            id: "view-grid".to_string(),
            name: "All Deals".to_string(),
            kind: TableViewKind::Grid,
            group_by_field: None,
            date_field: None,
            end_date_field: None,
            cover_field: None,
            sort_field: Some("amount".to_string()),
            sort_dir: Some("desc".to_string()),
            filter_field: None,
            filter_value: None,
            hierarchy_enabled: None,
            locked: None,
            owner_user_id: None,
            hidden_fields: None,
            field_widths: None,
            form_config: None,
            dashboard_config: None,
        },
        TableViewConfig {
            id: "view-kanban".to_string(),
            name: "Pipeline Kanban".to_string(),
            kind: TableViewKind::Kanban,
            group_by_field: Some("stage".to_string()),
            date_field: None,
            end_date_field: None,
            cover_field: None,
            sort_field: None,
            sort_dir: None,
            filter_field: None,
            filter_value: None,
            hierarchy_enabled: None,
            locked: None,
            owner_user_id: None,
            hidden_fields: None,
            field_widths: None,
            form_config: None,
            dashboard_config: None,
        },
        TableViewConfig {
            id: "view-calendar".to_string(),
            name: "Due Dates".to_string(),
            kind: TableViewKind::Calendar,
            group_by_field: None,
            date_field: Some("due_date".to_string()),
            end_date_field: None,
            cover_field: None,
            sort_field: None,
            sort_dir: None,
            filter_field: None,
            filter_value: None,
            hierarchy_enabled: None,
            locked: None,
            owner_user_id: None,
            hidden_fields: None,
            field_widths: None,
            form_config: None,
            dashboard_config: None,
        },
        TableViewConfig {
            id: "view-gallery".to_string(),
            name: "Cards Gallery".to_string(),
            kind: TableViewKind::Gallery,
            group_by_field: None,
            date_field: None,
            end_date_field: None,
            cover_field: Some("title".to_string()),
            sort_field: None,
            sort_dir: None,
            filter_field: None,
            filter_value: None,
            hierarchy_enabled: None,
            locked: None,
            owner_user_id: None,
            hidden_fields: None,
            field_widths: None,
            form_config: None,
            dashboard_config: None,
        },
    ];

    let fields = vec![
        CreateFieldRequest {
            key: Some("title".to_string()),
            name: "Title".to_string(),
            field_type: FieldType::Text,
            required: Some(true),
            options_json: Some(json!({})),
            position: Some(0),
            width_px: Some(240),
        },
        CreateFieldRequest {
            key: Some("stage".to_string()),
            name: "Stage".to_string(),
            field_type: FieldType::Select,
            required: Some(true),
            options_json: Some(json!({ "choices": ["todo", "in_progress", "done"] })),
            position: Some(1),
            width_px: Some(160),
        },
        CreateFieldRequest {
            key: Some("amount".to_string()),
            name: "Amount".to_string(),
            field_type: FieldType::Number,
            required: Some(false),
            options_json: Some(json!({})),
            position: Some(2),
            width_px: Some(140),
        },
        CreateFieldRequest {
            key: Some("due_date".to_string()),
            name: "Due Date".to_string(),
            field_type: FieldType::Date,
            required: Some(false),
            options_json: Some(json!({})),
            position: Some(3),
            width_px: Some(160),
        },
    ];

    let created_table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: owner.space_id,
            name: "ADR-0002 Roadmap Deals".to_string(),
            description: Some("Multi-view & Row-as-Page verification table".to_string()),
            icon: Some("table".to_string()),
            fields: Some(fields),
            views: Some(views.clone()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    assert_eq!(created_table.table.views, views);
    assert_eq!(created_table.fields.len(), 4);

    let fetched_table: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", created_table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_table.table.views.len(), 4);
    assert_eq!(fetched_table.table.views[0].kind, TableViewKind::Grid);
    assert_eq!(fetched_table.table.views[1].kind, TableViewKind::Kanban);
    assert_eq!(fetched_table.table.views[2].kind, TableViewKind::Calendar);
    assert_eq!(fetched_table.table.views[3].kind, TableViewKind::Gallery);

    // Create a record with rich CJK Row-as-Page body_markdown.
    let initial_body = "# 季度交付记录：ADR-0002\n\n- 核心目标：保持行即页面（Row-as-Page）无损往返\n- 关键里程碑：完成 Obsidian YAML Frontmatter 投影\n\n> 备注：仅修改单元格时，绝不可覆盖正文 Markdown。\n";
    let created_record: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", created_table.table.id),
        Some(&owner.token),
        Some(&CreateRecordRequest {
            data: json!({
                "title": "核心表投影联调: Q4",
                "stage": "todo",
                "amount": 12500,
                "due_date": "2026-12-31"
            }),
            body_markdown: Some(initial_body.to_string()),
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(created_record.body_markdown, initial_body);

    // Patch ONLY record cells with body_markdown: None -> existing body_markdown MUST be preserved verbatim.
    let patched_cells: TableRecordView = send_json(
        &app,
        Method::PATCH,
        &format!(
            "/api/v1/tables/{}/records/{}",
            created_table.table.id, created_record.id
        ),
        Some(&owner.token),
        Some(&UpdateRecordRequest {
            data: json!({
                "stage": "in_progress",
                "amount": 18800
            }),
            body_markdown: None,
            expected_version: None,
            parent_record_id: None,
            clear_parent: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(patched_cells.data["stage"], json!("in_progress"));
    assert_eq!(patched_cells.data["amount"], json!(18800));
    assert_eq!(patched_cells.data["title"], json!("核心表投影联调: Q4"));
    assert_eq!(
        patched_cells.body_markdown, initial_body,
        "patching cells with body_markdown=None must preserve existing body_markdown verbatim"
    );

    // Patch body_markdown explicitly and verify persistence via GET /records.
    let updated_body = "# 季度交付记录：ADR-0002（已更新）\n\n- 状态：进入联调验收阶段\n- 校验项：Frontmatter + 正文双轨无损往返\n\n```sql\nSELECT 1;\n```\n";
    let patched_body: TableRecordView = send_json(
        &app,
        Method::PATCH,
        &format!(
            "/api/v1/tables/{}/records/{}",
            created_table.table.id, created_record.id
        ),
        Some(&owner.token),
        Some(&UpdateRecordRequest {
            data: json!({ "stage": "done" }),
            body_markdown: Some(updated_body.to_string()),
            expected_version: None,
            parent_record_id: None,
            clear_parent: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(patched_body.data["stage"], json!("done"));
    assert_eq!(patched_body.body_markdown, updated_body);

    let queried: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", created_table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(queried.total, 1);
    assert_eq!(queried.records[0].body_markdown, updated_body);

    // Verify single-record Obsidian Markdown projection.
    let expected_uri = format!(
        "fdb://{}/table/{}/record/{}",
        owner.space_id, created_table.table.id, created_record.id
    );
    let record_projection: RecordMarkdownProjection = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/tables/{}/records/{}/markdown",
            created_table.table.id, created_record.id
        ),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;

    assert_eq!(record_projection.record_id, created_record.id);
    assert_eq!(record_projection.source_uri, expected_uri);
    assert!(record_projection.filename.ends_with(".md"));
    assert!(
        record_projection.markdown.starts_with("---\n"),
        "projected markdown must begin with YAML frontmatter delimiter"
    );
    assert!(
        record_projection.markdown.contains(&expected_uri),
        "projected YAML frontmatter must include canonical fdb:// URI"
    );
    assert!(record_projection.markdown.contains("stage: done\n"));
    assert!(record_projection.markdown.contains("amount: 18800\n"));
    assert!(
        record_projection
            .markdown
            .contains("due_date: 2026-12-31\n")
    );

    let (parsed_data, parsed_body) =
        parse_record_obsidian_markdown(&record_projection.markdown, &created_table.fields)?;
    assert_eq!(
        parsed_data,
        json!({
            "title": "核心表投影联调: Q4",
            "stage": "done",
            "amount": 18800,
            "due_date": "2026-12-31"
        })
    );
    assert_eq!(parsed_body, updated_body);

    // Verify full-table Obsidian export bundle matches the single-record projection.
    let export_bundle: TableObsidianExportResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/export/obsidian", created_table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(export_bundle.table_id, created_table.table.id);
    assert_eq!(export_bundle.table_slug, created_table.table.slug);
    assert_eq!(export_bundle.files.len(), 1);
    assert_eq!(export_bundle.files[0], record_projection);

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

// ============================================================================
// Test 2: MemoryHub Space RBAC, Provenance Redlines, Forget Lifecycle & Config
// ============================================================================

#[tokio::test]
async fn e2e_adr0002_memory_hub_space_rbac_provenance_and_forget_lifecycle()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "adr0002-memory").await?;

    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "Memory Space Alpha".to_string(),
            slug: None,
            description: Some("Isolated space A".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            name: "Memory Space Beta".to_string(),
            slug: None,
            description: Some("Isolated space B".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Redline #2 (Mandatory provenance): blank source_uri and invalid scheme must return 400.
    for invalid_uri in ["", "   ", "foo://bar"] {
        let (status, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/spaces/{}/memory/ingest", space_a.id),
            Some(&owner.token),
            Some(&MemoryIngestRequest {
                kind: MemoryKind::Decision,
                content: "ADR-0002 requires explicit provenance URIs.".to_string(),
                source_uri: invalid_uri.to_string(),
                source_label: Some("Invalid Source".to_string()),
                tags: vec!["redline".to_string()],
                strategy_skill_slug: None,
                tier: None,
                topic_path: None,
                summary_line: None,
                author_kind: None,
            }),
        )
        .await?;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "invalid source_uri '{invalid_uri}' must return 400 Bad Request, body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // Ingest a valid provenance-tracked memory in space_a.
    let valid_source_uri = format!("fdb://{}/doc/adr0002", space_a.id);
    let ingested: MemoryEntryView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/memory/ingest", space_a.id),
        Some(&owner.token),
        Some(&MemoryIngestRequest {
            kind: MemoryKind::Decision,
            content: "PostgreSQL 17 is the sole source of truth for Space Alpha memory."
                .to_string(),
            source_uri: valid_source_uri.clone(),
            source_label: Some("ADR-0002 Architecture".to_string()),
            tags: vec!["adr0002".to_string(), "pg17".to_string()],
            strategy_skill_slug: None,
            tier: None,
            topic_path: None,
            summary_line: None,
            author_kind: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(ingested.space_id, space_a.id);
    assert_eq!(ingested.source_uri, valid_source_uri);
    assert_eq!(
        ingested.tags,
        vec!["adr0002".to_string(), "pg17".to_string()]
    );

    // Redline #1 (Zero cross-space leakage): space_b cannot list, recall, patch, or delete space_a's entry.
    let space_b_list: Vec<MemoryEntryView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/memory", space_b.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        space_b_list.is_empty(),
        "space_b memory list must return 0 entries"
    );

    let space_b_recall: MemoryRecallResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/memory/recall", space_b.id),
        Some(&owner.token),
        Some(&MemoryRecallRequest {
            query: "PostgreSQL".to_string(),
            limit: Some(10),
            kind: None,
            include_external_mcp: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        space_b_recall.hits.is_empty(),
        "space_b recall must return 0 hits for space_a memories"
    );

    let (patch_cross_status, patch_cross_body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/spaces/{}/memory/{}", space_b.id, ingested.id),
        Some(&owner.token),
        Some(&MemoryUpdateRequest {
            content: Some("Cross-space tamper attempt".to_string()),
            ..Default::default()
        }),
    )
    .await?;
    assert_eq!(
        patch_cross_status,
        StatusCode::NOT_FOUND,
        "cross-space PATCH must return 404 Not Found, body={}",
        String::from_utf8_lossy(&patch_cross_body)
    );

    let (del_cross_status, del_cross_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}/memory/{}", space_b.id, ingested.id),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(
        del_cross_status,
        StatusCode::NOT_FOUND,
        "cross-space DELETE must return 404 Not Found, body={}",
        String::from_utf8_lossy(&del_cross_body)
    );

    // Redline #3 (Inspect / Edit / Forget): recall -> PATCH correction -> verify -> DELETE forget -> 0 hits.
    let initial_recall: MemoryRecallResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/memory/recall", space_a.id),
        Some(&owner.token),
        Some(&MemoryRecallRequest {
            query: "PostgreSQL".to_string(),
            limit: Some(10),
            kind: Some(MemoryKind::Decision),
            include_external_mcp: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(initial_recall.hits.len(), 1);
    assert_eq!(initial_recall.hits[0].entry.id, ingested.id);
    assert_eq!(initial_recall.hits[0].entry.source_uri, valid_source_uri);

    let corrected_content =
        "PostgreSQL 17 is the sole SSOT with mandatory provenance and weekly distillation.";
    let updated_entry: MemoryEntryView = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/spaces/{}/memory/{}", space_a.id, ingested.id),
        Some(&owner.token),
        Some(&MemoryUpdateRequest {
            content: Some(corrected_content.to_string()),
            tags: Some(vec![
                "adr0002".to_string(),
                "pg17".to_string(),
                "corrected".to_string(),
            ]),
            ..Default::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_entry.content, corrected_content);
    assert_eq!(updated_entry.source_uri, valid_source_uri);

    let listed_after_patch: Vec<MemoryEntryView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/memory", space_a.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(listed_after_patch.len(), 1);
    assert_eq!(listed_after_patch[0].content, corrected_content);

    let recall_after_patch: MemoryRecallResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/memory/recall", space_a.id),
        Some(&owner.token),
        Some(&MemoryRecallRequest {
            query: "distillation".to_string(),
            limit: Some(10),
            kind: None,
            include_external_mcp: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(recall_after_patch.hits.len(), 1);
    assert_eq!(recall_after_patch.hits[0].entry.content, corrected_content);

    let forget_resp: MemoryForgetResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}/memory/{}", space_a.id, ingested.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(forget_resp.forgotten);
    assert_eq!(forget_resp.entry_id, ingested.id);

    let listed_after_forget: Vec<MemoryEntryView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/memory", space_a.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        listed_after_forget.is_empty(),
        "forgotten memory must not appear in GET /memory"
    );

    let recall_after_forget: MemoryRecallResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{}/memory/recall", space_a.id),
        Some(&owner.token),
        Some(&MemoryRecallRequest {
            query: "distillation".to_string(),
            limit: Some(10),
            kind: None,
            include_external_mcp: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        recall_after_forget.hits.is_empty(),
        "forgotten memory must not appear in POST /memory/recall"
    );

    // Per-Space Memory Provider Config validation (GET / PUT).
    let default_cfg: MemoryProviderConfigView = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/memory/config", space_a.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(default_cfg.space_id, space_a.id);
    assert_eq!(default_cfg.active_driver, MemoryDriverKind::BuiltinSpace);

    let (mcp_invalid_status, mcp_invalid_body) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/memory/config", space_a.id),
        Some(&owner.token),
        Some(&UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::Mcp,
            mcp_server_id: None,
            strategy_skill_slug: None,
            hot_token_cap: None,
            index_token_cap: None,
            dreamer_enabled: None,
        }),
    )
    .await?;
    assert_eq!(
        mcp_invalid_status,
        StatusCode::BAD_REQUEST,
        "active_driver=mcp without mcp_server_id must return 400 Bad Request, body={}",
        String::from_utf8_lossy(&mcp_invalid_body)
    );

    let updated_cfg: MemoryProviderConfigView = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/memory/config", space_a.id),
        Some(&owner.token),
        Some(&UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::BuiltinSpace,
            mcp_server_id: None,
            strategy_skill_slug: Some("memory-weekly-distill".to_string()),
            hot_token_cap: None,
            index_token_cap: None,
            dreamer_enabled: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_cfg.active_driver, MemoryDriverKind::BuiltinSpace);
    assert_eq!(updated_cfg.strategy_skill_slug, "memory-weekly-distill");

    let fetched_cfg: MemoryProviderConfigView = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/memory/config", space_a.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_cfg.active_driver, MemoryDriverKind::BuiltinSpace);
    assert_eq!(fetched_cfg.strategy_skill_slug, "memory-weekly-distill");

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

// ============================================================================
// Test 3: Unified Extension Catalog G3 Admin RBAC Visibility
// ============================================================================

#[tokio::test]
async fn e2e_adr0002_unified_extension_catalog_enforces_g3_admin_visibility()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "adr0002-extcat").await?;
    let (member_user, member_token) =
        create_member_and_login(&app, &owner.token, "adr0002-member", Role::Member).await?;

    // Grant Member Viewer access to the default space so ?space_id=... succeeds.
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", owner.space_id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: member_user.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;

    let catalog_uri = format!("/api/v1/extensions/catalog?space_id={}", owner.space_id);

    // Owner sees built-in Core Plugins, agent.react-builtin (G1), and all 4 G3 Harness profiles.
    let owner_catalog: UnifiedExtensionCatalogResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &catalog_uri,
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        owner_catalog.admin_visible_g3_included,
        "owner must receive admin_visible_g3_included == true"
    );

    for core_id in [CORE_PLUGIN_CHAT, CORE_PLUGIN_WORKSPACE, CORE_PLUGIN_TABLES] {
        let entry = owner_catalog
            .items
            .iter()
            .find(|item| item.id == core_id)
            .ok_or_else(|| format!("owner catalog missing core plugin '{core_id}'"))?;
        assert_eq!(entry.driver, "builtin");
        assert_eq!(entry.source, "core");
    }

    let react_agent = owner_catalog
        .items
        .iter()
        .find(|item| item.id == "agent.react-builtin")
        .ok_or("owner catalog missing agent.react-builtin")?;
    assert_eq!(react_agent.grade, "G1");
    assert_eq!(react_agent.driver, "builtin");

    for harness_id in [
        "harness.claude-code",
        "harness.codex",
        "harness.pi-agent",
        "harness.acp-stdio",
    ] {
        let harness = owner_catalog
            .items
            .iter()
            .find(|item| item.id == harness_id)
            .ok_or_else(|| format!("owner catalog missing G3 harness '{harness_id}'"))?;
        assert_eq!(harness.grade, "G3");
        assert_eq!(harness.driver, "harness");
    }

    // Member receives admin_visible_g3_included == false and ZERO G3 items.
    let member_catalog: UnifiedExtensionCatalogResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &catalog_uri,
        Some(&member_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !member_catalog.admin_visible_g3_included,
        "member must receive admin_visible_g3_included == false"
    );
    assert!(
        member_catalog.items.iter().all(|item| item.grade != "G3"),
        "member catalog must contain ZERO G3 items, found: {:?}",
        member_catalog
            .items
            .iter()
            .filter(|item| item.grade == "G3")
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>()
    );
    assert!(
        member_catalog
            .items
            .iter()
            .any(|item| item.id == "agent.react-builtin" && item.grade == "G1"),
        "member catalog should still include non-G3 agent.react-builtin"
    );
    assert!(
        member_catalog
            .items
            .iter()
            .any(|item| item.id == CORE_PLUGIN_TABLES && item.driver == "builtin"),
        "member catalog should still include built-in Core Plugins"
    );

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
