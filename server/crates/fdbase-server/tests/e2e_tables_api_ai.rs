//! End-to-end PG17 integration tests for `core.tables` API, security guards, AI/Bot tools,
//! HITL approval execution loop, SSE events, Search record hits, Public Shares, Canvas, and
//! Workspace bidirectional lifecycle.

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, TestTenant, bootstrap_setup_and_login, build_pg_app, cleanup_tenant, send_json,
    send_status,
};
use fdbase_core::events::ReplayDecision;
use fdbase_ext::{FdbUri, ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest};
use fdbase_proto::dto::bots::{
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, CreateBotRequest,
    SetBotPluginBindingsRequest,
};
use fdbase_proto::dto::canvases::{
    CanvasLayout, CanvasSourcesResponse, CanvasWidget, ListCanvasesResponse, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidgetStatus, WidgetAppearance, WidgetPosition, WidgetSize,
};
use fdbase_proto::dto::chat::{ConversationSummary, CreateConversationRequest, SendMessageRequest};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::ext::{GlobalSearchResponse, ToolDescriptor};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_TABLES, UpdatePluginStateRequest};
use fdbase_proto::dto::shares::{
    AccessPublicShareRequest, CreateShareLinkRequest, CreatedShareLinkResponse, PublicShareContent,
    ShareResourceKind,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsResponse, TableDetail, TableRecordView, TableSummary,
    UpdateRecordRequest, UpdateTableRequest, UpdateTableViewsRequest, UpdateTableViewsResponse,
};
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, FieldType, GlobalSearchHit, Principal, Role, SessionId,
    SpaceId, SpaceRole, TableId, UserId,
};
use fdbase_server::bot_tools::{
    BotToolServices, TOOL_TABLES_AGGREGATE, TOOL_TABLES_CREATE_ROW, TOOL_TABLES_CREATE_TABLE,
    TOOL_TABLES_DELETE_ROW, TOOL_TABLES_GET_SCHEMA, TOOL_TABLES_LIST, TOOL_TABLES_QUERY_ROWS,
    TOOL_TABLES_UPDATE_ROW, execute_bot_tool,
};
use fdbase_server::routes::chat::StreamMessageRequest;
use fdbase_server::routes::workspace_flow::WorkspaceKnowledgeFlowRequest;
use serde_json::{Value, json};
use uuid::Uuid;

async fn create_member_and_login(
    app: &axum::Router,
    owner_token: &str,
    email: &str,
    password: &str,
) -> Result<(UserId, String), Box<dyn std::error::Error>> {
    let created: fdbase_proto::dto::auth::UserSummary = send_json(
        app,
        Method::POST,
        "/api/v1/members",
        Some(owner_token),
        Some(&CreateMemberRequest {
            email: email.to_string(),
            display_name: email.to_string(),
            password: password.to_string(),
            role: Role::Member,
            avatar_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let auth: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email.to_string(),
            password: password.to_string(),
        }),
        StatusCode::OK,
    )
    .await?;
    Ok((created.id, auth.token))
}

async fn toggle_tables_plugin(
    app: &axum::Router,
    token: &str,
    space_id: SpaceId,
    enabled: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let (st, body) = send_status(
        app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_id),
            enabled: Some(enabled),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::OK,
        "toggling core.tables to {enabled} failed: {}",
        String::from_utf8_lossy(&body)
    );
    Ok(())
}

#[tokio::test]
async fn pg17_tables_security_ai_tools_hitl_sse_search_shares_canvas_and_workspace_lifecycle()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let tenant: TestTenant = bootstrap_setup_and_login(&app, &db, "tables-api-ai").await?;
    let services = state
        .services
        .as_ref()
        .ok_or("expected initialized RuntimeServices")?;
    let space_a = tenant.space_id;

    // Create Space B and two Member users:
    // - user_a: Editor in Space A, NOT in Space B
    // - viewer_a: Viewer in Space A
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            name: "Space B Restricted".to_string(),
            slug: None,
            description: Some("Isolated space".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let suffix = Uuid::new_v4().simple().to_string();
    let (user_a_id, token_a) = create_member_and_login(
        &app,
        &tenant.token,
        &format!("user-a-{suffix}@fdbase.local"),
        "TablesPass123!",
    )
    .await?;
    let (viewer_a_id, viewer_a_token) = create_member_and_login(
        &app,
        &tenant.token,
        &format!("viewer-a-{suffix}@fdbase.local"),
        "TablesPass123!",
    )
    .await?;

    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&tenant.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: user_a_id,
            role: SpaceRole::Editor,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&tenant.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_a_id,
            role: SpaceRole::Viewer,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::OK);

    // Subscribe to EventBus BEFORE table mutations to verify realtime SSE SystemEvent::TableUpdated.
    let mut event_rx = match services.core.events.subscribe_since(None) {
        ReplayDecision::Replay { rx, .. } | ReplayDecision::ResyncRequired { rx, .. } => rx,
    };

    // ------------------------------------------------------------------------
    // 1. Create tables in Space A and Space B + Single-Record GET + Formula + Anti-Oracle 404
    // ------------------------------------------------------------------------
    let table_a: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: space_a,
            name: "Revenue Deals".to_string(),
            description: Some("Pipeline tracker".to_string()),
            icon: Some("table".to_string()),
            fields: Some(vec![
                CreateFieldRequest {
                    key: Some("title".to_string()),
                    name: "Deal".to_string(),
                    field_type: FieldType::Text,
                    required: Some(true),
                    options_json: None,
                    position: Some(0),
                    width_px: Some(200),
                },
                CreateFieldRequest {
                    key: Some("amount".to_string()),
                    name: "Amount".to_string(),
                    field_type: FieldType::Number,
                    required: Some(false),
                    options_json: None,
                    position: Some(1),
                    width_px: Some(120),
                },
                CreateFieldRequest {
                    key: Some("status".to_string()),
                    name: "Status".to_string(),
                    field_type: FieldType::Select,
                    required: Some(false),
                    options_json: Some(json!({
                        "options": [
                            { "label": "Open", "color": "blue" },
                            { "label": "Won", "color": "green" }
                        ]
                    })),
                    position: Some(2),
                    width_px: Some(140),
                },
                CreateFieldRequest {
                    key: Some("taxed".to_string()),
                    name: "Taxed".to_string(),
                    field_type: FieldType::Text,
                    required: Some(false),
                    options_json: Some(json!({
                        "semantic_type": "formula",
                        "expression": "{amount} * 2"
                    })),
                    position: Some(3),
                    width_px: Some(120),
                },
            ]),
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table_b: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: space_b.id,
            name: "Space B Secret Table".to_string(),
            description: Some("Top Secret".to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let secret_b_rec: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table_b.table.id),
        Some(&tenant.token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "CLASSIFIED_SPACE_B_ROW" }),
            body_markdown: Some("secret body".to_string()),
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Anti-oracle: User A (not in Space B) probing Space B table MUST receive 404 (NOT 403!).
    let (st_probe_table, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", table_b.table.id),
        Some(&token_a),
        None,
    )
    .await?;
    assert_eq!(
        st_probe_table,
        StatusCode::NOT_FOUND,
        "cross-space non-member table access must return 404 to prevent existence oracle"
    );
    let (st_probe_rec, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/tables/{}/records/{}",
            table_b.table.id, secret_b_rec.id
        ),
        Some(&token_a),
        None,
    )
    .await?;
    assert_eq!(st_probe_rec, StatusCode::NOT_FOUND);

    // Viewer in Space A CAN read table_a, gets 403 Forbidden on Editor write.
    let (st_viewer_write, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table_a.table.id),
        Some(&viewer_a_token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "Blocked" }),
            body_markdown: None,
            parent_record_id: None,
        }),
    )
    .await?;
    assert_eq!(st_viewer_write, StatusCode::FORBIDDEN);

    // Create records in Space A and verify GET /api/v1/tables/{id}/records/{record_id} returns formula.
    let rec_a1: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table_a.table.id),
        Some(&tenant.token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "Hyperion Enterprise", "amount": 50, "status": "Won" }),
            body_markdown: Some("Notes about QuantumFlux architecture in body.".to_string()),
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let single: TableRecordView = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records/{}", table_a.table.id, rec_a1.id),
        Some(&viewer_a_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(single.id, rec_a1.id);
    assert_eq!(
        single.data.get("taxed").and_then(Value::as_f64),
        Some(100.0),
        "GET single record must evaluate computed formula fields"
    );

    // Bulk import + update + saved views so we verify SSE events too.
    let _imported: BulkImportRecordsResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records/import", table_a.table.id),
        Some(&tenant.token),
        Some(&BulkImportRecordsRequest {
            records: vec![
                json!({ "title": "Apollo Starter", "amount": 20, "status": "Open" }),
                json!({ "title": "Zephyr Pro", "amount": 80, "status": "Won" }),
            ],
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _updated_rec: TableRecordView = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/records/{}", table_a.table.id, rec_a1.id),
        Some(&tenant.token),
        Some(&UpdateRecordRequest {
            data: json!({ "amount": 60 }),
            body_markdown: None,
            expected_version: None,
            parent_record_id: None,
            clear_parent: None,
        }),
        StatusCode::OK,
    )
    .await?;
    let _views_resp: UpdateTableViewsResponse = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/views", table_a.table.id),
        Some(&tenant.token),
        Some(&UpdateTableViewsRequest {
            views: json!([
                {
                    "id": "v_won",
                    "name": "Won Deals",
                    "kind": "grid",
                    "filter_group": {
                        "op": "and",
                        "conditions": [
                            { "field": "status", "op": "eq", "value": "Won" }
                        ]
                    }
                }
            ]),
        }),
        StatusCode::OK,
    )
    .await?;

    // Drain SSE events and confirm TableUpdated events were emitted for create/record/import/update/views.
    let mut observed_actions = Vec::new();
    while let Ok(ev) = event_rx.try_recv() {
        if let SystemEvent::TableUpdated {
            table_id, action, ..
        } = ev.event
            && table_id == table_a.table.id
        {
            observed_actions.push(action);
        }
    }
    for expected_action in [
        "table_created",
        "record_created",
        "records_imported",
        "record_updated",
        "views_updated",
    ] {
        assert!(
            observed_actions.iter().any(|a| a == expected_action),
            "missing SSE TableUpdated action '{expected_action}' in {observed_actions:?}"
        );
    }

    // ------------------------------------------------------------------------
    // 2. Search Record Hits (data_json + body_markdown + space isolation)
    // ------------------------------------------------------------------------
    let cell_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q=Hyperion&space_id={space_a}"),
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    let cell_hit: &GlobalSearchHit = cell_search
        .hits
        .iter()
        .find(|h| h.module_id == "tables" && h.kind == "record" && h.id == rec_a1.id.to_string())
        .ok_or("expected table record hit matching data_json cell 'Hyperion'")?;
    let parsed_uri = FdbUri::parse(&cell_hit.uri)?;
    assert_eq!(parsed_uri.module, "tables");
    assert_eq!(parsed_uri.kind, "record");
    assert_eq!(parsed_uri.id, rec_a1.id.to_string());
    assert_eq!(
        parsed_uri.anchor.as_deref(),
        Some(table_a.table.id.to_string().as_str())
    );

    let body_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q=QuantumFlux&space_id={space_a}"),
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        body_search.hits.iter().any(|h| h.module_id == "tables"
            && h.kind == "record"
            && h.id == rec_a1.id.to_string()),
        "expected table record hit matching body_markdown 'QuantumFlux'"
    );

    // Space B record must NEVER leak to User A in unscoped search!
    let leak_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/search?q=CLASSIFIED_SPACE_B_ROW",
        Some(&token_a),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        leak_search.hits.is_empty(),
        "cross-space record leaked into global search: {:?}",
        leak_search.hits
    );

    // ------------------------------------------------------------------------
    // 3. Public Share: Computed formula + Stripped created_by/updated_by + total/limit/offset
    // ------------------------------------------------------------------------
    let share: CreatedShareLinkResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/shares",
        Some(&tenant.token),
        Some(&CreateShareLinkRequest {
            space_id: space_a,
            resource_kind: ShareResourceKind::Table,
            resource_id: table_a.table.id.as_uuid(),
            title: Some("Public Deals".to_string()),
            passcode: None,
            expires_in_hours: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let share_content: PublicShareContent = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/public/shares/{}", share.share_token),
        None,
        Some(&AccessPublicShareRequest {
            passcode: None,
            limit: Some(1),
            offset: Some(0),
        }),
        StatusCode::OK,
    )
    .await?;
    match share_content {
        PublicShareContent::Table { table, .. } => {
            assert_eq!(table.total, 3, "public share must report total=3");
            assert_eq!(table.records.len(), 1, "public share must obey limit=1");
            assert_eq!(
                table.records[0].created_by, None,
                "public share must strip created_by"
            );
            assert_eq!(
                table.records[0].updated_by, None,
                "public share must strip updated_by"
            );
            assert_eq!(
                table.records[0].data.get("taxed").and_then(Value::as_f64),
                Some(120.0),
                "public share must compute formula values via TablesService"
            );
        }
        other => return Err(format!("expected Table share, got {other:?}").into()),
    }

    // ------------------------------------------------------------------------
    // 4. Canvas: table_list registered in sources & resolve_table_widget respects view_id
    // ------------------------------------------------------------------------
    let sources: CanvasSourcesResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/canvases/sources?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        sources.builtins.iter().any(|b| b.id == "table_list"),
        "canvas sources must register builtin 'table_list'"
    );
    assert!(
        sources
            .tables
            .iter()
            .any(|t| t.table_id == table_a.table.id && t.fields.len() == 4),
        "canvas sources must batch-load all table fields"
    );
    let home_canvases: ListCanvasesResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/canvases?space_id={space_a}&scope_type=home"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let home_id = home_canvases.canvases[0].id;
    let resolved: ResolveCanvasResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/canvases/{home_id}/resolve"),
        Some(&tenant.token),
        Some(&ResolveCanvasRequest {
            layout: Some(CanvasLayout {
                schema_version: 1,
                columns: 4,
                widgets: vec![CanvasWidget {
                    id: "w_won_deals".to_string(),
                    provider: "builtin".to_string(),
                    widget_type: "table_list".to_string(),
                    size: WidgetSize::S2x2,
                    pos: WidgetPosition { col: 0, row: 0 },
                    title: "Won Deals Widget".to_string(),
                    appearance: WidgetAppearance::default(),
                    config: json!({
                        "table_id": table_a.table.id,
                        "view_id": "v_won",
                        "limit": 10
                    }),
                    spec: json!({}),
                }],
            }),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(resolved.widgets[0].status, ResolvedWidgetStatus::Ok);
    let widget_spec = resolved.widgets[0]
        .spec
        .as_ref()
        .ok_or("missing widget spec")?;
    assert_eq!(
        widget_spec["total"].as_i64(),
        Some(2),
        "table_list widget with view_id='v_won' should only return the 2 Won deals"
    );

    // ------------------------------------------------------------------------
    // 5. Workspace Knowledge Flow IDOR Block (cross-space table node in Space A pointing to Space B)
    // ------------------------------------------------------------------------
    let rogue_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&tenant.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(1.0),
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/{}", table_b.table.id),
            title_cache: Some("Spoofed Table Node".to_string()),
            icon: Some("table".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (st_idor, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/knowledge-flow"),
        Some(&tenant.token),
        Some(&WorkspaceKnowledgeFlowRequest {
            source_node_id: rogue_node.id,
            target_table_id: None,
            create_summary_page: false,
            pin_to_home: false,
            hitl_approved: false,
        }),
    )
    .await?;
    assert_eq!(
        st_idor,
        StatusCode::FORBIDDEN,
        "workspace_flow inspect_source MUST block cross-space table IDOR"
    );

    // ------------------------------------------------------------------------
    // 6. AI Tools (Chat/MCP ToolRegistry + Bot Tools) & Bot HITL Approval Execution Loop
    // ------------------------------------------------------------------------
    let tools_list: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let tool_names: Vec<&str> = tools_list.iter().map(|t| t.name.as_str()).collect();
    for expected_tool in [
        "table_list",
        "table_get_schema",
        "table_query",
        "table_aggregate",
        "table_create_record",
        "table_update_record",
        "table_delete_record",
        "table_create",
    ] {
        assert!(
            tool_names.contains(&expected_tool),
            "missing AI table tool '{expected_tool}' in /api/v1/tools"
        );
    }

    let owner_principal = Principal {
        user_id: tenant.user_id,
        org_id: tenant.org_id,
        role: Role::Owner,
        email: tenant.email.clone(),
        display_name: "Owner".to_string(),
        session_id: SessionId::new(),
    };
    let viewer_principal = Principal {
        user_id: viewer_a_id,
        org_id: tenant.org_id,
        role: Role::Member,
        email: format!("viewer-a-{suffix}@fdbase.local"),
        display_name: "Viewer".to_string(),
        session_id: SessionId::new(),
    };
    let outsider_principal = Principal {
        user_id: user_a_id,
        org_id: tenant.org_id,
        role: Role::Member,
        email: format!("user-a-{suffix}@fdbase.local"),
        display_name: "User A".to_string(),
        session_id: SessionId::new(),
    };

    // Exercise Chat/MCP ToolRegistry table tools directly (`table_get_schema`, `table_query`, `table_aggregate`).
    let allow_all = ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
    let reg_schema = services
        .tools
        .execute_with_ceiling(
            "table_get_schema",
            &owner_principal,
            space_a,
            json!({ "table_id": table_a.table.id }),
            allow_all,
            false,
        )
        .await?;
    assert!(reg_schema.ok);
    assert_eq!(
        reg_schema.result_json["fields"].as_array().map(Vec::len),
        Some(4)
    );

    let reg_query = services
        .tools
        .execute_with_ceiling(
            "table_query",
            &owner_principal,
            space_a,
            json!({
                "table_id": table_a.table.id,
                "filter_group": {
                    "op": "and",
                    "conditions": [{ "field": "status", "op": "eq", "value": "Won" }]
                },
                "sorts": [{ "field": "amount", "dir": "desc" }],
                "fields": ["title", "amount"],
                "offset": 0,
                "limit": 1
            }),
            allow_all,
            false,
        )
        .await?;
    assert!(reg_query.ok);
    assert_eq!(reg_query.result_json["total"].as_i64(), Some(2));
    assert_eq!(reg_query.result_json["returned"].as_u64(), Some(1));
    assert_eq!(reg_query.result_json["truncated"].as_bool(), Some(true));
    assert_eq!(
        reg_query.result_json["records"][0]["data"]["title"].as_str(),
        Some("Zephyr Pro")
    );

    let reg_agg = services
        .tools
        .execute_with_ceiling(
            "table_aggregate",
            &owner_principal,
            space_a,
            json!({
                "table_id": table_a.table.id,
                "group_by": { "field": "status" },
                "metrics": [{ "op": "count", "alias": "cnt" }]
            }),
            allow_all,
            false,
        )
        .await?;
    assert!(reg_agg.ok);
    assert_eq!(reg_agg.result_json["total_groups"].as_i64(), Some(2));

    // Exercise Bot Tools with dotted capabilities + HITL approval execution!
    let bot: BotSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/bots"),
        Some(&tenant.token),
        Some(&CreateBotRequest {
            slug: format!("deals-bot-{}", &suffix[..6]),
            name: "Deals Bot".to_string(),
            description: None,
            avatar_emoji: None,
            system_prompt: None,
            harness_engine: Some("zeroclaw".to_string()),
            local_harness_binding: None,
            model: None,
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let bindings: Vec<BotPluginBindingDto> = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/bots/{}/plugins", bot.id),
        Some(&tenant.token),
        Some(&SetBotPluginBindingsRequest {
            bindings: vec![BotPluginBindingInput {
                plugin_id: CORE_PLUGIN_TABLES.to_string(),
                plugin_driver: "builtin".to_string(),
                allowed_capabilities: vec![
                    "tables.records.list".to_string(),
                    "tables.schema.read".to_string(),
                    "tables.records.create".to_string(),
                    "tables.records.update".to_string(),
                    "tables.records.delete".to_string(),
                ],
                required_role: Some("member".to_string()),
                hitl_required: Some(true),
                enabled: Some(true),
            }],
        }),
        StatusCode::OK,
    )
    .await?;
    let bot_tool_services = BotToolServices::new(services.kb.clone(), services.tables.clone());
    let thread_id = Uuid::new_v4();

    // Schema + Query (with fields projection) + Aggregate
    let schema_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_GET_SCHEMA,
        &json!({ "table_id": table_a.table.id }),
    )
    .await;
    assert_eq!(schema_out.status, "succeeded");
    assert_eq!(
        schema_out.result_json["fields"].as_array().map(Vec::len),
        Some(4)
    );

    let query_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_QUERY_ROWS,
        &json!({
            "table_id": table_a.table.id,
            "view_id": "v_won",
            "fields": ["title"],
            "limit": 10
        }),
    )
    .await;
    assert_eq!(query_out.status, "succeeded");
    assert_eq!(query_out.result_json["total"].as_i64(), Some(2));
    assert!(
        query_out.result_json["records"][0]["data"]
            .get("title")
            .is_some()
    );
    assert!(
        query_out.result_json["records"][0]["data"]
            .get("amount")
            .is_none()
    );

    let agg_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_AGGREGATE,
        &json!({
            "table_id": table_a.table.id,
            "group_by": { "field": "status" },
            "metrics": [{ "op": "sum", "field": "amount", "alias": "total_amount" }]
        }),
    )
    .await;
    assert_eq!(agg_out.status, "succeeded");
    assert_eq!(agg_out.result_json["total_groups"].as_i64(), Some(2));

    // Space RBAC guard on bot tools: Viewer cannot call tables_create_row; non-member cannot list Space B.
    let viewer_write_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &viewer_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_CREATE_ROW,
        &json!({ "table_id": table_a.table.id, "data": { "title": "Nope" } }),
    )
    .await;
    assert_eq!(viewer_write_out.status, "failed");

    let outsider_list_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &outsider_principal,
        space_b.id,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_LIST,
        &json!({}),
    )
    .await;
    assert_eq!(outsider_list_out.status, "failed");

    // HITL Approval Execution Loop:
    // (a) bot.tables_create_row -> pending_approval -> admin approves -> row ACTUALLY created!
    let create_hitl = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_CREATE_ROW,
        &json!({
            "table_id": table_a.table.id,
            "data": { "title": "HITL Approved Deal", "amount": 99, "status": "Open" },
            "body_markdown": "Created via HITL loop"
        }),
    )
    .await;
    assert_eq!(create_hitl.status, "pending_approval");
    let create_approval_id = create_hitl
        .approval_id
        .ok_or("expected approval_id for bot.tables_create_row")?;

    let decided_create: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{create_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Ship it".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided_create.status, ApprovalStatus::Approved);
    assert_eq!(
        decided_create.payload_json["execution_result"]["ok"].as_bool(),
        Some(true),
        "approving bot.tables_create_row must execute and return execution_result"
    );
    let created_rec_id = decided_create.payload_json["execution_result"]["record_id"]
        .as_str()
        .ok_or("missing created record_id")?
        .to_string();

    // Verify created row actually exists in PG17 via single-record GET.
    let fetched_created: TableRecordView = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/tables/{}/records/{created_rec_id}",
            table_a.table.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_created.data["title"], "HITL Approved Deal");
    assert_eq!(fetched_created.body_markdown, "Created via HITL loop");

    // (b) bot.tables_update_row -> pending_approval -> admin approves -> row ACTUALLY updated!
    let update_hitl = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_UPDATE_ROW,
        &json!({
            "table_id": table_a.table.id,
            "record_id": created_rec_id,
            "data": { "status": "Won", "amount": 150 }
        }),
    )
    .await;
    assert_eq!(update_hitl.status, "pending_approval");
    let update_approval_id = update_hitl
        .approval_id
        .ok_or("expected approval_id for bot.tables_update_row")?;
    let decided_update: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{update_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        decided_update.payload_json["execution_result"]["ok"].as_bool(),
        Some(true)
    );
    let after_update: TableRecordView = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/tables/{}/records/{created_rec_id}",
            table_a.table.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(after_update.data["status"], "Won");
    assert_eq!(after_update.data["amount"], 150);

    // (c) bot.tables_delete_row -> pending_approval -> admin approves -> row ACTUALLY deleted!
    let delete_hitl = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_DELETE_ROW,
        &json!({
            "table_id": table_a.table.id,
            "record_id": created_rec_id
        }),
    )
    .await;
    assert_eq!(delete_hitl.status, "pending_approval");
    let delete_approval_id = delete_hitl
        .approval_id
        .ok_or("expected approval_id for bot.tables_delete_row")?;
    let decided_delete: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{delete_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        decided_delete.payload_json["execution_result"]["deleted"].as_bool(),
        Some(true)
    );
    let (st_deleted, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/tables/{}/records/{created_rec_id}",
            table_a.table.id
        ),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(st_deleted, StatusCode::NOT_FOUND);

    // (d) bot.tables_create_table -> pending_approval -> admin approves -> table ACTUALLY created!
    let create_tbl_hitl = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_CREATE_TABLE,
        &json!({ "name": "Bot Created Roadmap" }),
    )
    .await;
    assert_eq!(create_tbl_hitl.status, "pending_approval");
    let tbl_approval_id = create_tbl_hitl
        .approval_id
        .ok_or("expected approval_id for bot.tables_create_table")?;
    let decided_tbl: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{tbl_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        decided_tbl.payload_json["execution_result"]["ok"].as_bool(),
        Some(true)
    );
    let bot_created_tid: TableId = decided_tbl.payload_json["execution_result"]["table_id"]
        .as_str()
        .ok_or("missing created table_id")?
        .parse()?;
    let _: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{bot_created_tid}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;

    // ------------------------------------------------------------------------
    // 7. Workspace Bidirectional Consistency (rename sync, delete archive, trash purge cascade)
    // ------------------------------------------------------------------------
    let ws_node_a: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&tenant.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(2.0),
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/{}", table_a.table.id),
            title_cache: Some("Revenue Deals".to_string()),
            icon: Some("table".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Rename table -> workspace_nodes.title_cache and icon MUST sync automatically!
    let _renamed: TableSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}", table_a.table.id),
        Some(&tenant.token),
        Some(&UpdateTableRequest {
            name: Some("Q4 Revenue Pipeline".to_string()),
            description: None,
            icon: Some("bar-chart".to_string()),
            views: None,
        }),
        StatusCode::OK,
    )
    .await?;
    let ws_after_rename: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let synced = ws_after_rename
        .nodes
        .iter()
        .find(|n| n.id == ws_node_a.id)
        .ok_or("workspace node missing after rename")?;
    assert_eq!(synced.title_cache, "Q4 Revenue Pipeline");
    assert_eq!(synced.icon.as_deref(), Some("bar-chart"));

    // Permanent delete workspace table node from Trash -> MUST cascade delete underlying data_table!
    let ws_node_bot_tbl: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&tenant.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(3.0),
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/{bot_created_tid}"),
            title_cache: Some("Bot Created Roadmap".to_string()),
            icon: Some("table".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (st_arch, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/workspace/nodes/{}", ws_node_bot_tbl.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(st_arch, StatusCode::OK);
    let (st_purge, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!(
            "/api/v1/spaces/{space_a}/workspace/nodes/{}/permanent",
            ws_node_bot_tbl.id
        ),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(st_purge, StatusCode::OK);
    let (st_cascaded, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{bot_created_tid}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(
        st_cascaded,
        StatusCode::NOT_FOUND,
        "permanent_delete_workspace_node must cascade delete data_tables"
    );

    // ------------------------------------------------------------------------
    // 8. Plugin-Toggle Bypasses Closed: disable core.tables in Space A and verify ALL entrypoints!
    // ------------------------------------------------------------------------
    toggle_tables_plugin(&app, &tenant.token, space_a, false).await?;

    // (a) Bot tools blocked when core.tables disabled
    let bot_disabled_out = execute_bot_tool(
        &services.core,
        &bot_tool_services,
        &owner_principal,
        space_a,
        thread_id,
        &bot,
        &bindings,
        TOOL_TABLES_LIST,
        &json!({}),
    )
    .await;
    assert_eq!(
        bot_disabled_out.status, "failed",
        "tables_list bot tool must fail when core.tables is disabled"
    );

    // (b) Public share blocked when core.tables disabled
    let (st_share_off, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/public/shares/{}", share.share_token),
        None,
        Some(&AccessPublicShareRequest::default()),
    )
    .await?;
    assert_eq!(
        st_share_off,
        StatusCode::NOT_FOUND,
        "public table share must be blocked when core.tables is disabled"
    );

    // (c) Canvas list_canvases(TableView) blocked when core.tables disabled
    let (st_canvas_off, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/canvases?space_id={space_a}&scope_type=table_view&table_id={}",
            table_a.table.id
        ),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(
        st_canvas_off,
        StatusCode::NOT_FOUND,
        "table_view canvas must be blocked when core.tables is disabled"
    );

    // (d) workspace_flow preview mode (hitl_approved=false) with target_table_id blocked
    let (st_flow_preview_off, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/knowledge-flow"),
        Some(&tenant.token),
        Some(&WorkspaceKnowledgeFlowRequest {
            source_node_id: ws_node_a.id,
            target_table_id: Some(table_a.table.id),
            create_summary_page: false,
            pin_to_home: false,
            hitl_approved: false,
        }),
    )
    .await?;
    assert_eq!(
        st_flow_preview_off,
        StatusCode::NOT_FOUND,
        "workspace_flow preview must enforce core.tables plugin toggle"
    );

    // (e) Chat @fdb://table/ workspace ref blocked when core.tables disabled
    let conv_a: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&tenant.token),
        Some(&CreateConversationRequest {
            space_id: space_a,
            title: Some("Table Ref Guard".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (st_chat_ref_off, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages/stream", conv_a.id),
        Some(&tenant.token),
        Some(&StreamMessageRequest {
            base: SendMessageRequest {
                content: "Summarize this table".to_string(),
                reply_to_id: None,
                provider_id: None,
                model_override: None,
                referenced_doc_ids: Vec::new(),
                reasoning_effort: None,
            },
            attachments: Vec::new(),
            workspace_refs: vec![format!("fdb://{space_a}/table/{}", table_a.table.id)],
        }),
    )
    .await?;
    assert_eq!(
        st_chat_ref_off,
        StatusCode::NOT_FOUND,
        "chat @fdb://table/ ref must enforce core.tables plugin toggle"
    );

    // Re-enable core.tables and test DELETE table archives workspace node
    toggle_tables_plugin(&app, &tenant.token, space_a, true).await?;
    let (st_del_tbl, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/tables/{}", table_a.table.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert_eq!(st_del_tbl, StatusCode::NO_CONTENT);
    let ws_after_delete: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        ws_after_delete.nodes.iter().all(|n| n.id != ws_node_a.id),
        "deleting a table must archive its active workspace node"
    );

    // ------------------------------------------------------------------------
    // 9. OpenAPI 3.1 Spec Verification (FilterGroup, SortRule, single-record GET)
    // ------------------------------------------------------------------------
    let openapi_doc: Value = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/openapi.json",
        None,
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        openapi_doc["paths"]["/api/v1/tables/{id}/records/{record_id}"]["get"].is_object(),
        "OpenAPI missing GET /api/v1/tables/{{id}}/records/{{record_id}}"
    );
    assert!(
        openapi_doc["components"]["schemas"]["FilterGroup"].is_object(),
        "OpenAPI missing FilterGroup schema"
    );
    assert!(
        openapi_doc["components"]["schemas"]["SortRule"].is_object(),
        "OpenAPI missing SortRule schema"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

// Stateless OpenAPI 3.1 contract test (runs unconditionally without PG17).
#[tokio::test]
async fn openapi_registers_tables_single_record_filter_group_sort_rule_and_401_404()
-> Result<(), Box<dyn std::error::Error>> {
    let config = fdbase_platform::PlatformConfig::from_lookup(|_| None)?;
    let app = fdbase_server::build_router_stateless(config);
    let doc: Value = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/openapi.json",
        None,
        None,
        StatusCode::OK,
    )
    .await?;

    let single_rec = &doc["paths"]["/api/v1/tables/{id}/records/{record_id}"]["get"];
    assert!(
        single_rec.is_object(),
        "GET /api/v1/tables/{{id}}/records/{{record_id}} missing from OpenAPI"
    );
    assert!(single_rec["responses"]["401"].is_object());
    assert!(single_rec["responses"]["404"].is_object());

    let get_tbl = &doc["paths"]["/api/v1/tables/{id}"]["get"];
    assert!(get_tbl["responses"]["401"].is_object());
    assert!(get_tbl["responses"]["404"].is_object());

    for schema_name in [
        "FilterGroup",
        "FilterNode",
        "FilterCondition",
        "FilterLogicOp",
        "FilterOperator",
        "SortRule",
        "SortDir",
        "PublicSharedTable",
    ] {
        assert!(
            doc["components"]["schemas"][schema_name].is_object(),
            "missing OpenAPI schema '{schema_name}'"
        );
    }

    let r = QueryRecordsResponse {
        records: Vec::new(),
        total: 0,
        truncated: false,
    };
    assert_eq!(r.total, 0);
    Ok(())
}
