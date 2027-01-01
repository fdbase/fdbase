//! T06 red-team end-to-end verification lock for Obsidian-style Core Plugin toggles and
//! `ToolScopeCeiling` enforcement against live PostgreSQL 17.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_2_plugins -- --test-threads=1`

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_ext::{ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest, MessageView};
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, DocumentDetail, DocumentSummary, KbSearchHit, UpdateDocumentRequest,
};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_CHANNELS, CORE_PLUGIN_CHAT,
    CORE_PLUGIN_COLLAB, CORE_PLUGIN_CONNECTORS, CORE_PLUGIN_DEVSTUDIO, CORE_PLUGIN_GITKB,
    CORE_PLUGIN_KB, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_MEMORY_DREAMER, CORE_PLUGIN_ONTOLOGY,
    CORE_PLUGIN_PROJECTS, CORE_PLUGIN_REFINERY, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKFLOWS,
    CORE_PLUGIN_WORKSPACE, PluginListResponse, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateRecordRequest, CreateTableRequest, QueryRecordsResponse, TableDetail,
    TableRecordView, TableSummary,
};
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, FieldType, GlobalSearchResponse,
    OrgId, Principal, Role, SessionId, SpaceId, SpaceRole, ToolDescriptor, UserId,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{context}: expected 404 Not Found with plugin_disabled, got {status} body={text}"
    );
    assert!(
        text.contains("plugin_disabled"),
        "{context}: expected body to contain 'plugin_disabled', got body={text}"
    );
}

async fn seed_user_and_login(
    app: &axum::Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: &str,
    prefix: &str,
) -> Result<(UserId, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let user_id = UserId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(format!("{prefix} User"))
    .bind(&pw_hash)
    .bind(org_role)
    .execute(db.pool())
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

    Ok((user_id, login.token))
}

#[tokio::test]
async fn bare_kernel_boots_and_serves_core_routes_with_all_core_plugins_disabled()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t06-bare").await?;

    // Disable all 16 core plugins at the organization level.
    for plugin_id in [
        CORE_PLUGIN_CHAT,
        CORE_PLUGIN_WORKSPACE,
        CORE_PLUGIN_KB,
        CORE_PLUGIN_TABLES,
        CORE_PLUGIN_CALENDAR,
        CORE_PLUGIN_MEETINGS,
        CORE_PLUGIN_PROJECTS,
        CORE_PLUGIN_COLLAB,
        CORE_PLUGIN_REFINERY,
        CORE_PLUGIN_GITKB,
        CORE_PLUGIN_WORKFLOWS,
        CORE_PLUGIN_ONTOLOGY,
        CORE_PLUGIN_CONNECTORS,
        CORE_PLUGIN_CHANNELS,
        CORE_PLUGIN_DEVSTUDIO,
        CORE_PLUGIN_BOTS,
        CORE_PLUGIN_MEMORY_DREAMER,
    ] {
        let updated: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: None,
                enabled: Some(false),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(!updated.enabled, "{plugin_id} must be disabled");
        assert!(
            !updated.org_enabled,
            "{plugin_id} org_enabled must be false"
        );
    }

    // Verify all L1 microkernel routes remain 100% operational.
    let (health_status, _) = send_status::<()>(&app, Method::GET, "/healthz", None, None).await?;
    assert_eq!(health_status, StatusCode::OK);

    let (me_status, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/auth/me",
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(me_status, StatusCode::OK);

    let spaces: Vec<SpaceSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/spaces",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(!spaces.is_empty());

    let new_space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Bare Kernel Space".to_string(),
            description: Some("Created with all optional plugins disabled".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(new_space.name, "Bare Kernel Space");

    let approvals: Vec<ApprovalSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/approvals",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(approvals.is_empty());

    let (settings_status, _) = send_status::<()>(
        &app,
        Method::GET,
        "/api/v1/settings",
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(settings_status, StatusCode::OK);

    let plugins: PluginListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/plugins",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(plugins.plugins.len(), 17);
    assert!(plugins.plugins.iter().all(|p| !p.enabled));

    let audit_val: Value = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/audit",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let audit_items = audit_val
        .as_array()
        .or_else(|| audit_val.get("items").and_then(Value::as_array))
        .expect("audit endpoint should return JSON array or items");
    assert!(
        audit_items
            .iter()
            .any(|item| item.get("action").and_then(Value::as_str) == Some("plugin.state.updated")),
        "audit log must record plugin.state.updated events"
    );

    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tools",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let core_plugin_tools: Vec<&ToolDescriptor> =
        tools.iter().filter(|t| t.module_id != "memory").collect();
    assert!(
        core_plugin_tools.is_empty(),
        "expected 0 core plugin tools when all core plugins are disabled, got {core_plugin_tools:?}"
    );

    let search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/search?q=anything",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search.hits.is_empty(),
        "expected 0 search hits when all core plugins are disabled, got {:?}",
        search.hits
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn plugin_toggle_hides_routes_tools_search_and_preserves_pg17_data_losslessly()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t06-lossless").await?;
    let space_a = tenant.space_id;

    // 1. Seed real data across Chat, KB, and Tables in Space A.
    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: space_a,
            title: Some("LOSSLESS_CHAT_TOKEN conversation".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let msg_id = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO messages (id, conversation_id, org_id, space_id, role, author_user_id, author_name, content, status)
        VALUES ($1, $2, $3, $4, 'user', $5, 'Owner', 'Hello LOSSLESS_CHAT_TOKEN body', 'completed')
        "#,
    )
    .bind(msg_id)
    .bind(conv.id.as_uuid())
    .bind(tenant.org_id.as_uuid())
    .bind(space_a.as_uuid())
    .bind(tenant.user_id.as_uuid())
    .execute(db.pool())
    .await?;

    let doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        Some(&CreateDocumentRequest {
            space_id: space_a,
            folder_id: None,
            title: "LOSSLESS_KB_TOKEN Spec".to_string(),
            content_md: Some("Markdown body with LOSSLESS_KB_TOKEN content.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: space_a,
            name: "LOSSLESS_TABLE_TOKEN Ledger".to_string(),
            description: Some("Table containing LOSSLESS_TABLE_TOKEN rows".to_string()),
            icon: None,
            fields: Some(vec![CreateFieldRequest {
                key: Some("note".to_string()),
                name: "Note".to_string(),
                field_type: FieldType::Text,
                required: Some(true),
                options_json: None,
                position: Some(0),
                width_px: None,
            }]),
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let record: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&tenant.token),
        Some(&CreateRecordRequest {
            data: json!({ "note": "LOSSLESS_TABLE_TOKEN row payload" }),
            body_markdown: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2. Verify tools and global search expose all 3 modules while enabled.
    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(tools_before.iter().any(|t| t.module_id == "kb"));
    assert!(tools_before.iter().any(|t| t.module_id == "tables"));

    let search_before: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?space_id={space_a}&q=LOSSLESS_"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "chat"),
        "expected chat hit before disable: {:?}",
        search_before.hits
    );
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "kb"),
        "expected kb hit before disable: {:?}",
        search_before.hits
    );
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "tables"),
        "expected tables hit before disable: {:?}",
        search_before.hits
    );

    // 3. Disable core.kb, core.tables, and core.chat at Space A level.
    for plugin_id in [CORE_PLUGIN_KB, CORE_PLUGIN_TABLES, CORE_PLUGIN_CHAT] {
        let disabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a),
                enabled: Some(false),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(!disabled.enabled);
        assert_eq!(disabled.space_override, Some(false));
    }

    // 4. Verify all KB endpoints return 404 plugin_disabled.
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_a}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/kb/documents?space_id=A");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        Some(&CreateDocumentRequest {
            space_id: space_a,
            folder_id: None,
            title: "Blocked".to_string(),
            content_md: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/kb/documents");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", doc.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/kb/documents/{id}");

    let (st, body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", doc.id),
        Some(&tenant.token),
        Some(&UpdateDocumentRequest {
            title: Some("Mutated".to_string()),
            folder_id: None,
            content_md: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "PATCH /api/v1/kb/documents/{id}");

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", doc.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "DELETE /api/v1/kb/documents/{id}");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={space_a}&q=LOSSLESS_KB_TOKEN"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/kb/search?space_id=A");

    // 5. Verify all Tables endpoints return 404 plugin_disabled.
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables?space_id={space_a}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/tables?space_id=A");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: space_a,
            name: "Blocked Table".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/tables");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", table.table.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/tables/{id}");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/tables/{id}/records");

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&tenant.token),
        Some(&CreateRecordRequest {
            data: json!({ "note": "blocked" }),
            body_markdown: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/tables/{id}/records");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/export.csv", table.table.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/tables/{id}/export.csv");

    // 6. Verify Chat endpoints return 404 plugin_disabled.
    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations?space_id={space_a}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/conversations?space_id=A");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: space_a,
            title: Some("Blocked".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/conversations");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/conversations/{id}/messages");

    // 7. Verify disabled kb/tables tools disappear for Space A.
    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled
            .iter()
            .any(|t| matches!(t.module_id.as_str(), "kb" | "tables")),
        "expected no kb/tables tools for Space A while disabled, got {tools_disabled:?}"
    );

    // 8. Verify BOTH space-scoped AND unscoped global search NEVER leak disabled plugin data!
    let scoped_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?space_id={space_a}&q=LOSSLESS_KB_TOKEN"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        scoped_search.hits.is_empty(),
        "space-scoped search leaked disabled plugin hits: {:?}",
        scoped_search.hits
    );

    for token_query in [
        "LOSSLESS_KB_TOKEN",
        "LOSSLESS_TABLE_TOKEN",
        "LOSSLESS_CHAT_TOKEN",
    ] {
        let unscoped_search: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &format!("/api/v1/search?q={token_query}"),
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            unscoped_search.hits.is_empty(),
            "unscoped global search leaked space-disabled plugin data for {token_query}: {:?}",
            unscoped_search.hits
        );
    }

    // Also verify unscoped list/search routes never leak space-disabled items.
    let unscoped_docs: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !unscoped_docs.iter().any(|d| d.id == doc.id),
        "unscoped GET /api/v1/kb/documents leaked disabled-space document"
    );

    let unscoped_kb_search: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/kb/search?q=LOSSLESS_KB_TOKEN",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        unscoped_kb_search.is_empty(),
        "unscoped GET /api/v1/kb/search leaked disabled-space document"
    );

    let unscoped_tables: Vec<TableSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tables",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !unscoped_tables.iter().any(|t| t.id == table.table.id),
        "unscoped GET /api/v1/tables leaked disabled-space table"
    );

    let unscoped_convs: Vec<ConversationSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/conversations",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !unscoped_convs.iter().any(|c| c.id == conv.id),
        "unscoped GET /api/v1/conversations leaked disabled-space conversation"
    );

    // 9. Re-enable all 3 plugins and verify 100% lossless data preservation + search/tool recovery.
    for plugin_id in [CORE_PLUGIN_KB, CORE_PLUGIN_TABLES, CORE_PLUGIN_CHAT] {
        let enabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_a),
                enabled: Some(true),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(enabled.enabled);
    }

    let restored_msgs: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_msgs.len(), 1);
    assert!(restored_msgs[0].content.contains("LOSSLESS_CHAT_TOKEN"));

    let restored_doc: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", doc.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_doc.title, doc.title);
    assert_eq!(restored_doc.content_md, doc.content_md);

    let restored_table: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", table.table.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_table.fields.len(), 1);
    assert_eq!(restored_table.fields[0].key, "note");

    let restored_records: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_records.total, 1);
    assert_eq!(restored_records.records[0].id, record.id);
    assert_eq!(
        restored_records.records[0].data["note"],
        json!("LOSSLESS_TABLE_TOKEN row payload")
    );

    let tools_after: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(tools_after.iter().any(|t| t.module_id == "kb"));
    assert!(tools_after.iter().any(|t| t.module_id == "tables"));

    let search_after: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/search?q=LOSSLESS_",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(search_after.hits.iter().any(|h| h.module_id == "chat"));
    assert!(search_after.hits.iter().any(|h| h.module_id == "kb"));
    assert!(search_after.hits.iter().any(|h| h.module_id == "tables"));

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn org_disable_overrides_space_enable_and_space_toggle_is_isolated()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t06-cascade").await?;
    let other_tenant = seed_isolated_org_and_login(&app, &db, "t06-other-org").await?;
    let space_a = tenant.space_id;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Disable core.kb in Space A only; Space B must continue working normally.
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    let (st_a, body_a) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_a}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st_a, &body_a, "Space A KB disabled");

    let doc_b: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        Some(&CreateDocumentRequest {
            space_id: space_b.id,
            folder_id: None,
            title: "Space B Isolation Doc".to_string(),
            content_md: Some("Still readable in Space B".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(doc_b.space_id, space_b.id);

    // 2. Explicitly enable core.kb in Space B, then disable core.kb at Org level -> Org wins.
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_b.id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: None,
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    let list_b: PluginListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/plugins?space_id={}", space_b.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let kb_b = list_b
        .plugins
        .iter()
        .find(|p| p.id == CORE_PLUGIN_KB)
        .expect("core.kb present");
    assert!(!kb_b.org_enabled);
    assert_eq!(kb_b.space_override, Some(true));
    assert!(
        !kb_b.enabled,
        "org disable must override explicit space_override=true"
    );

    let (st_b, body_b) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", doc_b.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st_b, &body_b, "Space B KB blocked by Org disable");

    // 3. Re-enable Org core.kb, then clear Space A override (enabled: None) -> inherits Org true.
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: None,
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    let inherited_a: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_a),
            enabled: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(inherited_a.space_override, None);
    assert!(inherited_a.enabled);

    // 4. RBAC negative tests: Org Member, Space Viewer, Space Editor, Cross-Org Admin, Unknown ID.
    let (viewer_id, viewer_token) =
        seed_user_and_login(&app, &db, tenant.org_id, "member", "t06-viewer").await?;
    let (editor_id, editor_token) =
        seed_user_and_login(&app, &db, tenant.org_id, "member", "t06-editor").await?;

    let _ = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&tenant.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_id,
            role: SpaceRole::Viewer,
        }),
    )
    .await?;
    let _ = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&tenant.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: editor_id,
            role: SpaceRole::Editor,
        }),
    )
    .await?;

    // Org Member -> 403 on Org-level PATCH
    let (st, _) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&viewer_token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: None,
            enabled: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Space Viewer -> 403 on Space-level PATCH
    let (st, _) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&viewer_token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Space Editor -> 403 on Space-level PATCH
    let (st, _) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&editor_token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Cross-Org Admin -> 403 or 404 on Tenant 1's Space A
    let (st, _) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&other_tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_KB.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
    )
    .await?;
    assert!(
        st == StatusCode::FORBIDDEN || st == StatusCode::NOT_FOUND,
        "cross-org admin must get 403 or 404, got {st}"
    );

    // Unknown plugin_id -> 404
    let (st, _) = send_status(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: "core.unknown_plugin".to_string(),
            space_id: None,
            enabled: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::NOT_FOUND);

    cleanup_tenant(&db, &other_tenant, &tmp_dir).await;
    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn tool_scope_ceiling_blocks_escalation_and_disabled_plugin_execution()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t06-ceiling").await?;
    let space_a: SpaceId = tenant.space_id;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: space_a,
            name: "Ceiling Target Table".to_string(),
            description: None,
            icon: None,
            fields: Some(vec![CreateFieldRequest {
                key: Some("title".to_string()),
                name: "Title".to_string(),
                field_type: FieldType::Text,
                required: Some(true),
                options_json: None,
                position: Some(0),
                width_px: None,
            }]),
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let services = state.require_services()?;
    let owner_principal = Principal {
        user_id: tenant.user_id,
        org_id: tenant.org_id,
        role: Role::Owner,
        email: tenant.email.clone(),
        display_name: "Owner".to_string(),
        session_id: SessionId::new(),
    };
    let write_args = json!({
        "table_id": table.table.id,
        "data": { "title": "Escalated Write" }
    });

    // 1. Read-only token ceiling blocks write tool regardless of approved flag.
    let read_token_ceiling =
        ToolScopeCeiling::new(true, ToolAccessLevel::Ask, ToolAccessLevel::Read);
    for approved in [false, true] {
        let res = services
            .tools
            .execute_with_ceiling(
                "table_create_record",
                &owner_principal,
                space_a,
                write_args.clone(),
                read_token_ceiling,
                approved,
            )
            .await;
        assert!(
            matches!(res, Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")),
            "read-only token ceiling (approved={approved}) must fail with mode_escalation_denied, got {res:?}"
        );
    }

    // 2. Viewer space role blocks write tool regardless of approved flag.
    let viewer_ceiling = ToolScopeCeiling::new(
        true,
        ToolAccessLevel::from_space_role(SpaceRole::Viewer),
        ToolAccessLevel::Allow,
    );
    for approved in [false, true] {
        let res = services
            .tools
            .execute_with_ceiling(
                "table_create_record",
                &owner_principal,
                space_a,
                write_args.clone(),
                viewer_ceiling,
                approved,
            )
            .await;
        assert!(
            matches!(res, Err(AppError::Forbidden(ref msg)) if msg.contains("mode_escalation_denied")),
            "viewer ceiling (approved={approved}) must fail with mode_escalation_denied, got {res:?}"
        );
    }

    // Confirm 0 rows exist in PG17 after escalation attempts.
    let count_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM table_records WHERE table_id = $1")
            .bind(table.table.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(count_before, 0);

    // 3. E2E HITL approval blocked when core.tables is disabled after approval creation.
    let approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: space_a,
            conversation_id: None,
            action_kind: "tool.table_create_record".to_string(),
            title: "Insert row into Ceiling Target Table".to_string(),
            summary: "Pending write tool approval".to_string(),
            payload_json: Some(json!({
                "tool_name": "table_create_record",
                "arguments": write_args,
            })),
            risk_level: Some(ApprovalRiskLevel::Medium),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(approval.status, ApprovalStatus::Pending);

    // Disable core.tables in Space A before approving.
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;

    let (decide_st, decide_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval.id),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Attempt approve while plugin disabled".to_string()),
        }),
    )
    .await?;
    assert_plugin_disabled(
        decide_st,
        &decide_body,
        "POST /api/v1/approvals/{id}/decide under disabled plugin",
    );

    // Approval must remain pending (not corrupted to approved) and 0 rows inserted in PG17.
    let still_pending: ApprovalSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", approval.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        still_pending.status,
        ApprovalStatus::Pending,
        "rejected approval under disabled plugin must stay pending so it can be approved after re-enabling"
    );

    let count_disabled: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM table_records WHERE table_id = $1")
            .bind(table.table.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(count_disabled, 0);

    // Re-enable core.tables and approve -> now succeeds and inserts 1 record.
    let _: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_a),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;

    let approved: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval.id),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approve after re-enabling plugin".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(approved.status, ApprovalStatus::Approved);

    let count_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM table_records WHERE table_id = $1")
            .bind(table.table.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(count_after, 1);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
