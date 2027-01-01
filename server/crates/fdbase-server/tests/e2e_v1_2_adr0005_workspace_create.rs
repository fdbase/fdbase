//! Real PostgreSQL 17 + Axum HTTP E2E tests for unified `core.workspace` node-type discovery,
//! starter Markdown templates, disabled-plugin creation hardening, instant blank page creation,
//! and OpenAPI contract parity.

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_ext::MEDIA_PLUGIN_PHOTOS;
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::kb::DocumentDetail;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, WorkspaceCreateMode, WorkspaceCreateOptionGroup,
    WorkspaceCreateOptionsResponse, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{Role, SpaceRole};
use serde_json::{Value, json};
use uuid::Uuid;

async fn create_member_and_login(
    app: &axum::Router,
    admin_token: &str,
    email_prefix: &str,
    role: Role,
) -> Result<(UserSummary, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let email = format!("{email_prefix}-{unique}@fdbase.local");
    let password = "WsCreateMemberPass123!".to_string();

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

#[tokio::test]
async fn e2e_workspace_create_options_rbac_plugin_guards_and_blank_pages()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "ws-create-owner").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "ws-create-org2").await?;
    let space_a = owner.space_id;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Workspace Create Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (non_member, non_member_token) =
        create_member_and_login(&app, &owner.token, "non-member", Role::Member).await?;
    let (viewer, viewer_token) =
        create_member_and_login(&app, &owner.token, "viewer", Role::Member).await?;
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;
    let _ = non_member;

    // 1. RBAC checks on GET /workspace/create-options.
    let (unauth_status, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        None,
        None,
    )
    .await?;
    assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);

    let (non_member_status, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        Some(&non_member_token),
        None,
    )
    .await?;
    assert_eq!(non_member_status, StatusCode::FORBIDDEN);

    let (cross_org_status, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        Some(&org2.token),
        None,
    )
    .await?;
    assert!(
        matches!(
            cross_org_status,
            StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
        ),
        "cross-org create-options must be rejected, got {cross_org_status}"
    );

    // Viewer member CAN read create-options and sees core defaults + 4 starter templates.
    let initial: WorkspaceCreateOptionsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        Some(&viewer_token),
        None,
        StatusCode::OK,
    )
    .await?;

    let kinds: Vec<&str> = initial
        .node_types
        .iter()
        .map(|n| n.node_kind.as_str())
        .collect();
    assert_eq!(kinds, vec!["page", "table", "file"]);
    assert!(
        !kinds.contains(&"folder"),
        "folder must never be returned as a creation type"
    );

    assert_eq!(initial.node_types[0].provider_plugin, CORE_PLUGIN_WORKSPACE);
    assert_eq!(
        initial.node_types[0].group,
        WorkspaceCreateOptionGroup::Core
    );
    assert_eq!(
        initial.node_types[0].create_mode,
        WorkspaceCreateMode::InstantPage
    );
    assert_eq!(initial.node_types[0].icon, "file-text");
    assert!(initial.node_types[0].supports_children);

    assert_eq!(initial.node_types[1].provider_plugin, CORE_PLUGIN_TABLES);
    assert_eq!(
        initial.node_types[1].create_mode,
        WorkspaceCreateMode::InstantTable
    );
    assert_eq!(initial.node_types[1].icon, "table-2");
    assert!(initial.node_types[1].supports_children);

    assert_eq!(initial.node_types[2].provider_plugin, CORE_PLUGIN_WORKSPACE);
    assert_eq!(
        initial.node_types[2].create_mode,
        WorkspaceCreateMode::UploadFile
    );
    assert_eq!(initial.node_types[2].icon, "upload");
    assert!(!initial.node_types[2].supports_children);

    let tpl_ids: Vec<&str> = initial
        .page_templates
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        tpl_ids,
        vec![
            "meeting-notes",
            "project-spec",
            "weekly-review",
            "decision-log",
        ]
    );
    for tpl in &initial.page_templates {
        assert!(!tpl.title_zh.is_empty());
        assert!(!tpl.title_en.is_empty());
        assert!(!tpl.description_zh.is_empty());
        assert!(!tpl.description_en.is_empty());
        assert!(!tpl.suggested_title_zh.is_empty());
        assert!(!tpl.suggested_title_en.is_empty());
        assert!(!tpl.content_markdown.trim().is_empty());
    }

    // 2. Disable core.tables in space_a -> filtered out of create-options AND rejected on POST /workspace/nodes.
    let tables_off: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!tables_off.enabled);

    let after_tables_off: WorkspaceCreateOptionsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let kinds_off: Vec<&str> = after_tables_off
        .node_types
        .iter()
        .map(|n| n.node_kind.as_str())
        .collect();
    assert_eq!(kinds_off, vec!["page", "file"]);

    // Space B is unaffected and still offers table.
    let space_b_opts: WorkspaceCreateOptionsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{}/workspace/create-options", space_b.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        space_b_opts
            .node_types
            .iter()
            .any(|n| n.node_kind == "table")
    );

    // Bypass attempt on POST /workspace/nodes for disabled core.tables -> 403 plugin_disabled.
    let (bypass_status, bypass_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/{}", Uuid::new_v4()),
            title_cache: Some("Blocked Table".to_string()),
            icon: Some("table-2".to_string()),
            cover_url: None,
            cover_position: None,
        }),
    )
    .await?;
    assert_eq!(bypass_status, StatusCode::FORBIDDEN);
    assert!(
        String::from_utf8_lossy(&bypass_body).contains("plugin_disabled"),
        "expected plugin_disabled marker, got: {}",
        String::from_utf8_lossy(&bypass_body)
    );

    // Unenabled extension plugin (ext.whiteboard) is also rejected on POST /workspace/nodes.
    let (ext_off_status, ext_off_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: "ext.whiteboard".to_string(),
            node_kind: "whiteboard".to_string(),
            target_uri: format!("fdb://{space_a}/whiteboard/{}", Uuid::new_v4()),
            title_cache: Some("Blocked Board".to_string()),
            icon: Some("layout-grid".to_string()),
            cover_url: None,
            cover_position: None,
        }),
    )
    .await?;
    assert_eq!(ext_off_status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&ext_off_body).contains("plugin_disabled"));

    // Enabling ext.photos in plugin_states for space_a surfaces it in create-options and unlocks POST.
    sqlx::query(
        r#"
        INSERT INTO plugin_states (org_id, space_id, plugin_id, enabled, updated_by, updated_at)
        VALUES ($1, $2, $3, TRUE, $4, NOW())
        "#,
    )
    .bind(owner.org_id.as_uuid())
    .bind(space_a.as_uuid())
    .bind(MEDIA_PLUGIN_PHOTOS)
    .bind(owner.user_id.as_uuid())
    .execute(db.pool())
    .await?;

    let with_photos: WorkspaceCreateOptionsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/create-options"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let photo_opt = with_photos
        .node_types
        .iter()
        .find(|n| n.provider_plugin == MEDIA_PLUGIN_PHOTOS)
        .ok_or("ext.photos should appear in create-options when enabled for space")?;
    assert_eq!(photo_opt.group, WorkspaceCreateOptionGroup::Extension);
    assert_eq!(photo_opt.create_mode, WorkspaceCreateMode::PluginResource);
    assert_eq!(photo_opt.node_kind, "photo");
    assert_eq!(photo_opt.icon, "image");

    let created_photo_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: MEDIA_PLUGIN_PHOTOS.to_string(),
            node_kind: "photo".to_string(),
            target_uri: format!("fdb://{space_a}/photo/{}", Uuid::new_v4()),
            title_cache: Some("Design Assets".to_string()),
            icon: Some("image".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(created_photo_node.provider_plugin, MEDIA_PLUGIN_PHOTOS);

    // Re-enabling core.tables restores both create-options and POST /workspace/nodes.
    let tables_on: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_a),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(tables_on.enabled);

    let table_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: CORE_PLUGIN_TABLES.to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/{}", Uuid::new_v4()),
            title_cache: Some("Allowed Table".to_string()),
            icon: Some("table-2".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(table_node.provider_plugin, CORE_PLUGIN_TABLES);

    // 3. POST /api/v1/kb/documents supports instant blank page creation (whitespace/omitted title
    //    + empty content_markdown) with seamless workspace node sync.
    let blank_doc_1: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&json!({
            "space_id": space_a,
            "title": "   ",
            "content_markdown": ""
        })),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(blank_doc_1.title, "Untitled");
    assert_eq!(blank_doc_1.content_md, "");
    assert_eq!(blank_doc_1.size_bytes, 0);

    let blank_doc_2: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&json!({
            "space_id": space_a
        })),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(blank_doc_2.title, "Untitled");
    assert_eq!(blank_doc_2.content_md, "");

    let ws_nodes: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let expected_uri_1 = format!("fdb://{space_a}/page/{}", blank_doc_1.id);
    let expected_uri_2 = format!("fdb://{space_a}/page/{}", blank_doc_2.id);
    let synced_1 = ws_nodes
        .nodes
        .iter()
        .find(|n| n.target_uri == expected_uri_1)
        .ok_or("blank_doc_1 must auto-register active workspace page node")?;
    assert_eq!(synced_1.title_cache, "Untitled");
    assert_eq!(synced_1.node_kind, "page");
    assert_eq!(synced_1.provider_plugin, CORE_PLUGIN_WORKSPACE);
    assert!(
        ws_nodes
            .nodes
            .iter()
            .any(|n| n.target_uri == expected_uri_2),
        "blank_doc_2 must auto-register active workspace page node"
    );

    // 4. OpenAPI contract parity: live /api/v1/openapi.json exposes path & all new schemas.
    let openapi: Value = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/openapi.json",
        None,
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        openapi["paths"]["/api/v1/spaces/{space_id}/workspace/create-options"]["get"].is_object(),
        "OpenAPI must expose GET /api/v1/spaces/{{space_id}}/workspace/create-options"
    );
    for schema_name in [
        "WorkspaceCreateOptionsResponse",
        "WorkspaceCreateNodeOption",
        "WorkspacePageTemplate",
        "WorkspaceCreateOptionGroup",
        "WorkspaceCreateMode",
    ] {
        assert!(
            openapi["components"]["schemas"][schema_name].is_object(),
            "OpenAPI must include schema {schema_name}"
        );
    }

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    cleanup_tenant(&db, &org2, &tmp_dir).await;
    Ok(())
}

#[test]
fn docs_openapi_json_matches_live_workspace_create_options_contract()
-> Result<(), Box<dyn std::error::Error>> {
    let live = serde_json::to_value(fdbase_server::openapi::openapi_spec())?;
    let docs_path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../docs/openapi.json");
    let docs_raw = std::fs::read_to_string(&docs_path)?;
    let docs: Value = serde_json::from_str(&docs_raw)?;

    assert_eq!(
        docs["paths"]["/api/v1/spaces/{space_id}/workspace/create-options"],
        live["paths"]["/api/v1/spaces/{space_id}/workspace/create-options"],
        "docs/openapi.json path spec must match live utoipa spec (run `make openapi`)"
    );
    for schema_name in [
        "WorkspaceCreateOptionsResponse",
        "WorkspaceCreateNodeOption",
        "WorkspacePageTemplate",
        "WorkspaceCreateOptionGroup",
        "WorkspaceCreateMode",
    ] {
        assert_eq!(
            docs["components"]["schemas"][schema_name], live["components"]["schemas"][schema_name],
            "docs/openapi.json schema {schema_name} must match live utoipa spec"
        );
    }
    Ok(())
}
