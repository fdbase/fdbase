//! Real PostgreSQL 17 + Axum HTTP E2E verification suite for ADR-0005 Phase 1
//! (`e2e_v1_2_adr0005_workspace`).
//!
//! Verifies end-to-end:
//! 1. Core plugin defaults: exact 7 Core Plugins enabled (`default_enabled: true`), including `core.workspace`.
//!    disabled by default (`default_enabled: false`) while preserving zero-break opt-in.
//! 2. `workspace_nodes` CRUD, mixed-type nesting (`page` -> `table` / `file`), partial unique
//!    index `(space_id, target_uri) WHERE archived_at IS NULL`, `PATCH` double-option null
//!    clearing (`parent_id: null`, `icon: null`), cycle rejection, atomic batch `reorder`,
//!    and soft-archive child promotion.
//! 3. Space RBAC enforcement (`Viewer` read-only, `Editor` write, cross-space & cross-org blocked),
//!    `core.workspace` plugin toggle fail-closed suppression & lossless preservation, and
//!    monotonic SSE `rev` `SystemEvent::WorkspaceTreeUpdated` delivery.

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
    send_status,
};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, DocumentDetail, DocumentSummary, KbSearchHit, UpdateDocumentRequest,
};
use fdbase_proto::dto::memory::{MemoryIngestRequest, MemoryKind};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_WORKSPACE, PluginListResponse, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateTableRequest, TableDetail, TableSummary, UpdateTableViewsRequest,
    UpdateTableViewsResponse,
};
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    WorkspaceNode, WorkspaceNodeListResponse, WorkspaceNodeReorderItem,
};
use fdbase_proto::{
    FieldType, GlobalSearchResponse, Principal, Role, SessionId, SpaceRole, ToolDescriptor,
    ToolRiskLevel,
};
use fdbase_server::routes::workspace::PermanentDeleteWorkspaceNodeResponse;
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
    let password = "Adr0005MemberPass123!".to_string();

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
async fn e2e_adr0005_workspace_nodes_crud_reorder_rbac_and_sse_rev()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "adr0005-ws-owner").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "adr0005-ws-org2").await?;
    let space_a = owner.space_id;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "ADR-0005 Isolated Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Verify core plugin defaults: exact 8 Core Plugins (ADR-0008 two-layer hierarchy) with core.workspace default_enabled=true.
    let plugin_list: PluginListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/plugins?space_id={space_a}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(plugin_list.plugins.len(), 8);

    let ws_plugin = plugin_list
        .plugins
        .iter()
        .find(|p| p.id == CORE_PLUGIN_WORKSPACE)
        .ok_or("missing core.workspace in /api/v1/plugins")?;
    assert!(ws_plugin.default_enabled);
    assert!(ws_plugin.enabled);

    // 2. Subscribe to EventBus to verify monotonic SSE rev events emitted on every write.
    let services = state.require_services()?;
    let mut rx = services.core.events.subscribe();

    // Initial GET returns empty list.
    let empty: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(empty.nodes.is_empty());

    // 3. Create root Page node + nested Table node + root File node.
    let page_uri = format!("fdb://{space_a}/page/pg-root-1");
    let page_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(100.0),
            provider_plugin: "core.workspace".to_string(),
            node_kind: "page".to_string(),
            target_uri: page_uri.clone(),
            title_cache: Some("Product Spec".to_string()),
            icon: Some("file-text".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(page_node.space_id, space_a);
    assert_eq!(page_node.parent_id, None);
    assert_eq!(page_node.position, 100.0);
    assert_eq!(page_node.title_cache, "Product Spec");
    assert_eq!(page_node.icon.as_deref(), Some("file-text"));
    assert!(!page_node.is_pinned);

    let ev_create_1 = rx.recv().await?;
    assert!(matches!(
        ev_create_1.event,
        SystemEvent::WorkspaceTreeUpdated {
            org_id,
            space_id,
            ref action,
            node_id,
        } if org_id == owner.org_id
            && space_id == space_a
            && action == "created"
            && node_id == Some(page_node.id)
    ));

    // Duplicate active (space_id, target_uri) must fail with 409 Conflict.
    let (dup_status, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: "core.workspace".to_string(),
            node_kind: "page".to_string(),
            target_uri: page_uri.clone(),
            title_cache: Some("Duplicate".to_string()),
            icon: None,
            cover_url: None,
            cover_position: None,
        }),
    )
    .await?;
    assert_eq!(dup_status, StatusCode::CONFLICT);

    let table_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: Some(page_node.id),
            position: None,
            provider_plugin: "core.tables".to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_a}/table/tbl-roadmap"),
            title_cache: Some("Q1 Roadmap".to_string()),
            icon: Some("table".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(table_node.parent_id, Some(page_node.id));
    let ev_create_2 = rx.recv().await?;
    assert!(ev_create_2.rev > ev_create_1.rev);

    let file_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(200.0),
            provider_plugin: "core.workspace".to_string(),
            node_kind: "file".to_string(),
            target_uri: format!("fdb://{space_a}/file/fil-deck"),
            title_cache: Some("Launch Deck.pdf".to_string()),
            icon: Some("paperclip".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let ev_create_3 = rx.recv().await?;
    assert!(ev_create_3.rev > ev_create_2.rev);

    // 4. PATCH node: update title, pin, clear icon with null, reject cycle (page under its own child table).
    let (cycle_status, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({ "parent_id": table_node.id })),
    )
    .await?;
    assert_eq!(cycle_status, StatusCode::BAD_REQUEST);

    let patched_page: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({
            "title_cache": "Product Spec v2",
            "icon": null,
            "is_pinned": true,
            "position": 50.0
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(patched_page.title_cache, "Product Spec v2");
    assert_eq!(patched_page.icon, None);
    assert!(patched_page.is_pinned);
    assert_eq!(patched_page.position, 50.0);
    assert_eq!(patched_page.parent_id, None);

    let ev_patch = rx.recv().await?;
    assert!(ev_patch.rev > ev_create_3.rev);
    assert!(matches!(
        ev_patch.event,
        SystemEvent::WorkspaceTreeUpdated {
            ref action,
            node_id,
            ..
        } if action == "updated" && node_id == Some(page_node.id)
    ));

    // 5. Batch reorder: move file_node first (10.0), page_node second (20.0), nest table_node under file_node (30.0).
    let reordered: WorkspaceNodeListResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes/reorder"),
        Some(&owner.token),
        Some(&ReorderWorkspaceNodesRequest {
            items: vec![
                WorkspaceNodeReorderItem {
                    id: file_node.id,
                    parent_id: None,
                    position: 10.0,
                },
                WorkspaceNodeReorderItem {
                    id: page_node.id,
                    parent_id: None,
                    position: 20.0,
                },
                WorkspaceNodeReorderItem {
                    id: table_node.id,
                    parent_id: Some(file_node.id),
                    position: 30.0,
                },
            ],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(reordered.nodes.len(), 3);
    assert_eq!(reordered.nodes[0].id, file_node.id);
    assert_eq!(reordered.nodes[1].id, page_node.id);
    assert_eq!(reordered.nodes[2].id, table_node.id);
    assert_eq!(reordered.nodes[2].parent_id, Some(file_node.id));

    let ev_reorder = rx.recv().await?;
    assert!(ev_reorder.rev > ev_patch.rev);
    assert!(matches!(
        ev_reorder.event,
        SystemEvent::WorkspaceTreeUpdated {
            ref action,
            node_id: None,
            ..
        } if action == "reordered"
    ));

    // Reorder cycle must fail atomically with 400 Bad Request.
    let (reorder_cycle_status, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes/reorder"),
        Some(&owner.token),
        Some(&ReorderWorkspaceNodesRequest {
            items: vec![
                WorkspaceNodeReorderItem {
                    id: file_node.id,
                    parent_id: Some(table_node.id),
                    position: 1.0,
                },
                WorkspaceNodeReorderItem {
                    id: table_node.id,
                    parent_id: Some(file_node.id),
                    position: 2.0,
                },
            ],
        }),
    )
    .await?;
    assert_eq!(reorder_cycle_status, StatusCode::BAD_REQUEST);

    // 6. RBAC: Viewer in Space A can GET, gets 403 on write; Space B Editor & Org 2 Owner blocked.
    let (viewer_a, viewer_a_token) =
        create_member_and_login(&app, &owner.token, "adr0005-viewer-a", Role::Member).await?;
    let (editor_b, editor_b_token) =
        create_member_and_login(&app, &owner.token, "adr0005-editor-b", Role::Member).await?;

    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_a}/members"),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_a.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_b.id),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: editor_b.id,
            role: SpaceRole::Editor,
        }),
        StatusCode::OK,
    )
    .await?;

    let viewer_list: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&viewer_a_token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(viewer_list.nodes.len(), 3);

    for (method, path, payload) in [
        (
            Method::POST,
            format!("/api/v1/spaces/{space_a}/workspace/nodes"),
            Some(json!({
                "provider_plugin": "core.workspace",
                "node_kind": "page",
                "target_uri": format!("fdb://{space_a}/page/viewer-blocked")
            })),
        ),
        (
            Method::PATCH,
            format!("/api/v1/workspace/nodes/{}", page_node.id),
            Some(json!({ "title_cache": "Viewer Tamper" })),
        ),
        (
            Method::DELETE,
            format!("/api/v1/workspace/nodes/{}", page_node.id),
            None,
        ),
        (
            Method::POST,
            format!("/api/v1/spaces/{space_a}/workspace/nodes/reorder"),
            Some(json!({ "items": [] })),
        ),
    ] {
        let (st, _) = send_status(
            &app,
            method.clone(),
            &path,
            Some(&viewer_a_token),
            payload.as_ref(),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "viewer {method} {path} must be 403"
        );
    }

    // Space B Editor & Org 2 Owner cannot view or mutate Space A nodes.
    let (sb_get, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&editor_b_token),
        None,
    )
    .await?;
    assert_eq!(sb_get, StatusCode::FORBIDDEN);

    let (org2_patch, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&org2.token),
        Some(&json!({ "title_cache": "Cross-Org Tamper" })),
    )
    .await?;
    assert_eq!(org2_patch, StatusCode::NOT_FOUND);

    // 7. DELETE (soft-archive) file_node -> returns { deleted: true }, promotes child table_node to root,
    //    and allows reusing file_node's target_uri for a new active node.
    let deleted: DeleteWorkspaceNodeResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!("/api/v1/workspace/nodes/{}", file_node.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(deleted.deleted);

    let ev_archive = rx.recv().await?;
    assert!(ev_archive.rev > ev_reorder.rev);
    assert!(matches!(
        ev_archive.event,
        SystemEvent::WorkspaceTreeUpdated {
            ref action,
            node_id,
            ..
        } if action == "archived" && node_id == Some(file_node.id)
    ));

    let after_archive: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(after_archive.nodes.len(), 2);
    let promoted_table = after_archive
        .nodes
        .iter()
        .find(|n| n.id == table_node.id)
        .ok_or("table_node should still be active")?;
    assert_eq!(
        promoted_table.parent_id, None,
        "archiving parent must promote active child to root"
    );

    // Re-creating a node with the archived node's target_uri succeeds (partial unique index).
    let recreated: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: None,
            provider_plugin: "core.workspace".to_string(),
            node_kind: "file".to_string(),
            target_uri: format!("fdb://{space_a}/file/fil-deck"),
            title_cache: Some("Launch Deck v2.pdf".to_string()),
            icon: None,
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_ne!(recreated.id, file_node.id);

    // 8. Disabling core.workspace suppresses routes with 404 plugin_disabled and preserves all nodes losslessly.
    let ws_off: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!ws_off.enabled);

    let (ws_off_status, ws_off_body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(ws_off_status, StatusCode::NOT_FOUND);
    assert!(String::from_utf8_lossy(&ws_off_body).contains("plugin_disabled"));

    let ws_on: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
            space_id: Some(space_a),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(ws_on.enabled);

    let restored: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_a}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored.nodes.len(), 3);

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    cleanup_tenant(&db, &org2, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_notion_m1_covers_duplicate_and_table_saved_views()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "notion-m1-owner").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "notion-m1-org2").await?;
    let space_id = owner.space_id;

    let (viewer, viewer_token) =
        create_member_and_login(&app, &owner.token, "notion-m1-viewer", Role::Member).await?;
    let _: SpaceMemberSummary = send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_id}/members"),
        Some(&owner.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer.id,
            role: SpaceRole::Viewer,
        }),
        StatusCode::OK,
    )
    .await?;

    let services = state.require_services()?;
    let mut rx = services.core.events.subscribe();

    // 1. Create a parent folder node & verify default cover_position = 0.5, cover_url = None.
    let parent_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: None,
            position: Some(10.0),
            provider_plugin: "core.workspace".to_string(),
            node_kind: "folder".to_string(),
            target_uri: format!("fdb://{space_id}/folder/root-dir"),
            title_cache: Some("Product".to_string()),
            icon: Some("folder".to_string()),
            cover_url: None,
            cover_position: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(parent_node.cover_url, None);
    assert!((parent_node.cover_position - 0.5).abs() < f64::EPSILON);
    let _ = rx.recv().await?;

    // Reject dangerous cover_url protocols and out-of-range cover_position on POST.
    for bad_cover in [
        "javascript:alert(1)",
        "data:image/svg+xml,<svg/>",
        "http://insecure.example.com/a.png",
    ] {
        let (st, _) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
            Some(&owner.token),
            Some(&json!({
                "provider_plugin": "core.workspace",
                "node_kind": "page",
                "target_uri": format!("fdb://{space_id}/page/bad-cover"),
                "cover_url": bad_cover
            })),
        )
        .await?;
        assert_eq!(st, StatusCode::BAD_REQUEST, "must reject {bad_cover}");
    }

    for bad_pos in [-0.1, 1.01] {
        let (st, _) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
            Some(&owner.token),
            Some(&json!({
                "provider_plugin": "core.workspace",
                "node_kind": "page",
                "target_uri": format!("fdb://{space_id}/page/bad-pos"),
                "cover_position": bad_pos
            })),
        )
        .await?;
        assert_eq!(
            st,
            StatusCode::BAD_REQUEST,
            "must reject cover_position {bad_pos}"
        );
    }

    // 2. Create real KB document (auto-registers active workspace page node) and configure
    //    parent/position/icon/cover_url/cover_position on it.
    let src_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Design Spec".to_string(),
            content_md: Some("# Design Spec\n\nPixel-accurate Notion workspace.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _ = rx.recv().await?;

    let expected_page_uri = format!("fdb://{space_id}/page/{}", src_doc.id);
    // Explicit duplicate POST for the already auto-registered target_uri remains strict 409 Conflict.
    let (dup_auto_st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: Some(parent_node.id),
            position: Some(100.0),
            provider_plugin: "core.workspace".to_string(),
            node_kind: "page".to_string(),
            target_uri: expected_page_uri.clone(),
            title_cache: Some(src_doc.title.clone()),
            icon: Some("book-open".to_string()),
            cover_url: Some("preset:warm-sand".to_string()),
            cover_position: Some(0.25),
        }),
    )
    .await?;
    assert_eq!(dup_auto_st, StatusCode::CONFLICT);

    let initial_nodes: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let auto_page = initial_nodes
        .nodes
        .iter()
        .find(|n| n.target_uri == expected_page_uri)
        .ok_or("POST /api/v1/kb/documents must auto-register active workspace page node")?;
    assert_eq!(auto_page.node_kind, "page");
    assert_eq!(auto_page.title_cache, "Design Spec");

    let page_node: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", auto_page.id),
        Some(&owner.token),
        Some(&json!({
            "parent_id": parent_node.id,
            "position": 100.0,
            "icon": "book-open",
            "cover_url": "preset:warm-sand",
            "cover_position": 0.25
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(page_node.cover_url.as_deref(), Some("preset:warm-sand"));
    assert!((page_node.cover_position - 0.25).abs() < f64::EPSILON);
    let _ = rx.recv().await?;

    // PATCH cover_url across gradient/fdb/https, clear with "" and null, update cover_position & icon.
    let patched_grad: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({
            "cover_url": "gradient:dusk-coral",
            "cover_position": 0.0,
            "is_pinned": true
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        patched_grad.cover_url.as_deref(),
        Some("gradient:dusk-coral")
    );
    assert!((patched_grad.cover_position - 0.0).abs() < f64::EPSILON);
    assert!(patched_grad.is_pinned);
    let _ = rx.recv().await?;

    // Clear cover_url & icon via empty string.
    let cleared_empty: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({ "cover_url": "", "icon": "" })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(cleared_empty.cover_url, None);
    assert_eq!(cleared_empty.icon, None);
    let _ = rx.recv().await?;

    // Set https cover_url and icon, then test clearing cover_url via null.
    let patched_https: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({
            "cover_url": "https://cdn.example.com/covers/notion.png",
            "cover_position": 1.0,
            "icon": "sparkles"
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        patched_https.cover_url.as_deref(),
        Some("https://cdn.example.com/covers/notion.png")
    );
    assert!((patched_https.cover_position - 1.0).abs() < f64::EPSILON);
    assert_eq!(patched_https.icon.as_deref(), Some("sparkles"));
    let _ = rx.recv().await?;

    let cleared_null: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({ "cover_url": null })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(cleared_null.cover_url, None);
    let _ = rx.recv().await?;

    // Restore fdb:// cover_url & cover_position 0.75 before testing duplicate inheritance.
    let patched_fdb: WorkspaceNode = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({
            "cover_url": format!("fdb://{space_id}/file/cover-banner"),
            "cover_position": 0.75
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        patched_fdb.cover_url.as_deref(),
        Some(format!("fdb://{space_id}/file/cover-banner").as_str())
    );
    let ev_before_dup = rx.recv().await?;

    // Reject invalid cover_url & cover_position on PATCH.
    let (bad_patch_url, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({ "cover_url": "javascript:void(0)" })),
    )
    .await?;
    assert_eq!(bad_patch_url, StatusCode::BAD_REQUEST);

    let (bad_patch_pos, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        Some(&json!({ "cover_position": 1.5 })),
    )
    .await?;
    assert_eq!(bad_patch_pos, StatusCode::BAD_REQUEST);

    // 3. Duplicate page node: clones KB doc, inherits parent/icon/cover, position + 0.5, is_pinned=false.
    let dup_page: WorkspaceNode = send_json::<(), _>(
        &app,
        Method::POST,
        &format!("/api/v1/workspace/nodes/{}/duplicate", page_node.id),
        Some(&owner.token),
        None,
        StatusCode::CREATED,
    )
    .await?;
    assert_ne!(dup_page.id, page_node.id);
    assert_ne!(dup_page.target_uri, page_node.target_uri);
    assert_eq!(dup_page.parent_id, Some(parent_node.id));
    assert!((dup_page.position - 100.5).abs() < f64::EPSILON);
    assert_eq!(dup_page.title_cache, "Design Spec (Copy)");
    assert_eq!(dup_page.icon.as_deref(), Some("sparkles"));
    assert_eq!(dup_page.cover_url, patched_fdb.cover_url);
    assert!((dup_page.cover_position - 0.75).abs() < f64::EPSILON);
    assert!(!dup_page.is_pinned);

    let ev_dup_page = rx.recv().await?;
    assert!(ev_dup_page.rev > ev_before_dup.rev);
    assert!(matches!(
        ev_dup_page.event,
        SystemEvent::WorkspaceTreeUpdated {
            space_id: ev_space,
            node_id,
            ..
        } if ev_space == space_id && node_id == Some(dup_page.id)
    ));

    let dup_doc_id = dup_page
        .target_uri
        .rsplit('/')
        .next()
        .ok_or("missing doc id in duplicated target_uri")?;
    let dup_doc: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{dup_doc_id}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(dup_doc.title, "Design Spec (Copy)");
    assert_eq!(dup_doc.content_md, src_doc.content_md);

    // 4. Create structured table, persist saved views via PATCH /api/v1/tables/{id}/views, verify reads & duplicate.
    let src_table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id,
            name: "Sprint Tracker".to_string(),
            description: Some("Core sprint tasks".to_string()),
            icon: Some("kanban".to_string()),
            fields: Some(vec![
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
                    key: Some("status".to_string()),
                    name: "Status".to_string(),
                    field_type: FieldType::Select,
                    required: Some(false),
                    options_json: Some(json!({ "choices": ["Todo", "Doing", "Done"] })),
                    position: Some(1),
                    width_px: Some(160),
                },
            ]),
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Reject non-array and >50 views payload.
    let (bad_views_obj, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/views", src_table.table.id),
        Some(&owner.token),
        Some(&UpdateTableViewsRequest {
            views: json!({ "not": "array" }),
        }),
    )
    .await?;
    assert_eq!(bad_views_obj, StatusCode::BAD_REQUEST);

    let too_many: Vec<serde_json::Value> = (0..51)
        .map(|i| json!({ "id": format!("v{i}"), "name": format!("View {i}"), "kind": "grid" }))
        .collect();
    let (bad_views_len, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/views", src_table.table.id),
        Some(&owner.token),
        Some(&UpdateTableViewsRequest {
            views: serde_json::Value::Array(too_many),
        }),
    )
    .await?;
    assert_eq!(bad_views_len, StatusCode::BAD_REQUEST);

    // Viewer cannot PATCH table views (403).
    let (viewer_views_st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/views", src_table.table.id),
        Some(&viewer_token),
        Some(&UpdateTableViewsRequest { views: json!([]) }),
    )
    .await?;
    assert_eq!(viewer_views_st, StatusCode::FORBIDDEN);

    let saved_views_payload = json!([
        {
            "id": "v_grid",
            "name": "All Tasks",
            "kind": "grid",
            "sort_field": "title",
            "sort_dir": "asc",
            "hidden_fields": ["notes"]
        },
        {
            "id": "v_board",
            "name": "By Status",
            "kind": "kanban",
            "group_by_field": "status"
        }
    ]);
    let views_resp: UpdateTableViewsResponse = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/tables/{}/views", src_table.table.id),
        Some(&owner.token),
        Some(&UpdateTableViewsRequest {
            views: saved_views_payload.clone(),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(views_resp.table_id, src_table.table.id);
    assert_eq!(views_resp.views, saved_views_payload);

    // Verify GET /api/v1/spaces/{space_id}/tables & GET /api/v1/tables/{id} return views_json and views.
    let space_tables: Vec<TableSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/tables"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let found_tbl = space_tables
        .iter()
        .find(|t| t.id == src_table.table.id)
        .ok_or("table missing from GET /api/v1/spaces/{space_id}/tables")?;
    assert_eq!(found_tbl.views_json, saved_views_payload);
    assert_eq!(found_tbl.views.len(), 2);

    let fetched_detail: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}", src_table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_detail.table.views_json, saved_views_payload);
    assert_eq!(fetched_detail.table.views.len(), 2);

    // Duplicate table workspace node -> clones table name, fields, and saved views.
    let table_node: WorkspaceNode = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        Some(&CreateWorkspaceNodeRequest {
            parent_id: Some(parent_node.id),
            position: Some(200.0),
            provider_plugin: "core.tables".to_string(),
            node_kind: "table".to_string(),
            target_uri: format!("fdb://{space_id}/table/{}", src_table.table.id),
            title_cache: Some(src_table.table.name.clone()),
            icon: Some("table-2".to_string()),
            cover_url: Some("preset:slate-grid".to_string()),
            cover_position: Some(0.4),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _ = rx.recv().await?;

    let dup_table_node: WorkspaceNode = send_json::<(), _>(
        &app,
        Method::POST,
        &format!("/api/v1/workspace/nodes/{}/duplicate", table_node.id),
        Some(&owner.token),
        None,
        StatusCode::CREATED,
    )
    .await?;
    assert_ne!(dup_table_node.id, table_node.id);
    assert_eq!(dup_table_node.parent_id, Some(parent_node.id));
    assert!((dup_table_node.position - 200.5).abs() < f64::EPSILON);
    assert_eq!(dup_table_node.title_cache, "Sprint Tracker (Copy)");
    assert_eq!(dup_table_node.icon.as_deref(), Some("table-2"));
    assert_eq!(
        dup_table_node.cover_url.as_deref(),
        Some("preset:slate-grid")
    );
    assert!((dup_table_node.cover_position - 0.4).abs() < f64::EPSILON);
    assert!(!dup_table_node.is_pinned);
    let _ = rx.recv().await?;

    let dup_table_id = dup_table_node
        .target_uri
        .rsplit('/')
        .next()
        .ok_or("missing table id in duplicated target_uri")?;
    let dup_table_detail: TableDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{dup_table_id}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(dup_table_detail.table.name, "Sprint Tracker (Copy)");
    assert_eq!(dup_table_detail.fields.len(), 2);
    assert_eq!(dup_table_detail.fields[0].key, "title");
    assert_eq!(dup_table_detail.fields[1].key, "status");
    assert_eq!(dup_table_detail.table.views_json, saved_views_payload);

    // Unsupported kind duplicate returns 400; Viewer duplicate returns 403; cross-org returns 404.
    let (unsupported_dup, _) = send_status::<()>(
        &app,
        Method::POST,
        &format!("/api/v1/workspace/nodes/{}/duplicate", parent_node.id),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(unsupported_dup, StatusCode::BAD_REQUEST);

    let (viewer_dup, _) = send_status::<()>(
        &app,
        Method::POST,
        &format!("/api/v1/workspace/nodes/{}/duplicate", page_node.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(viewer_dup, StatusCode::FORBIDDEN);

    let (cross_org_dup, _) = send_status::<()>(
        &app,
        Method::POST,
        &format!("/api/v1/workspace/nodes/{}/duplicate", page_node.id),
        Some(&org2.token),
        None,
    )
    .await?;
    assert_eq!(cross_org_dup, StatusCode::NOT_FOUND);

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    cleanup_tenant(&db, &org2, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_workspace_lifecycle_trash_cascade_search_downloads_and_tools()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "ws-polish-owner").await?;
    let space_id = owner.space_id;
    let services = state.require_services()?;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&owner.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "WS Polish Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (_outsider, outsider_token) =
        create_member_and_login(&app, &owner.token, "ws-polish-outsider", Role::Member).await?;

    // 1. Seed a memory entry and verify list_workspace_nodes enforces RBAC & plugin enabled FIRST.
    let _ = services
        .memory
        .ingest(
            owner.org_id,
            space_id,
            Some(owner.user_id),
            MemoryIngestRequest {
                kind: MemoryKind::Fact,
                content: "Confidential space memory".to_string(),
                source_uri: format!("fdb://{space_id}/memory/manual"),
                source_label: Some("manual".to_string()),
                tags: Vec::new(),
                strategy_skill_slug: None,
                tier: None,
                topic_path: None,
                summary_line: Some("Confidential memory".to_string()),
                author_kind: None,
            },
        )
        .await?;

    let (outsider_st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&outsider_token),
        None,
    )
    .await?;
    assert_eq!(outsider_st, StatusCode::FORBIDDEN);

    // 2. POST /api/v1/kb/documents auto-registers active workspace_nodes page row.
    let page_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "产品规划 2026".to_string(),
            content_md: Some("Target 100% coverage with user_id tracking.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(page_doc.version, 1);

    let decoy_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Decoy 1000 Plan".to_string(),
            content_md: Some("Tracks userXid and 1000 entries.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 3. POST /api/v1/kb/upload auto-registers active workspace_nodes file row with paperclip icon.
    let boundary = "----FDBaseWsPolishBoundary";
    let multipart_body = format!(
        "--{boundary}\r\n\
         Content-Disposition: form-data; name=\"space_id\"\r\n\r\n\
         {space_id}\r\n\
         --{boundary}\r\n\
         Content-Disposition: form-data; name=\"file\"; filename=\"架构图说明.txt\"\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\n\
         Uploaded architecture notes\r\n\
         --{boundary}--\r\n"
    );
    let upload_req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/kb/upload")
        .header(header::AUTHORIZATION, format!("Bearer {}", owner.token))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(multipart_body))?;
    let (up_st, _, up_bytes) = send_raw(&app, upload_req).await?;
    assert_eq!(up_st, StatusCode::CREATED);
    let file_doc: DocumentDetail = serde_json::from_slice(&up_bytes)?;
    let file_blob_key = file_doc
        .blob_key
        .clone()
        .ok_or("uploaded file must have blob_key")?;
    assert!(services.blobs.exists(&file_blob_key).await?);

    let tree: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let page_node = tree
        .nodes
        .iter()
        .find(|n| n.target_uri == format!("fdb://{space_id}/page/{}", page_doc.id))
        .cloned()
        .ok_or("missing auto-registered page workspace node")?;
    assert_eq!(page_node.node_kind, "page");
    assert_eq!(page_node.title_cache, "产品规划 2026");

    let file_node = tree
        .nodes
        .iter()
        .find(|n| n.target_uri == format!("fdb://{space_id}/file/{}", file_doc.id))
        .cloned()
        .ok_or("missing auto-registered file workspace node")?;
    assert_eq!(file_node.node_kind, "file");
    assert_eq!(file_node.icon.as_deref(), Some("paperclip"));
    assert_eq!(file_node.title_cache, "架构图说明.txt");

    // 4. PATCH /api/v1/kb/documents/{id}: expected_version 409 mismatch + title_cache sync.
    let (stale_st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", page_doc.id),
        Some(&owner.token),
        Some(&UpdateDocumentRequest {
            title: Some("Stale Update".to_string()),
            folder_id: None,
            content_md: None,
            expected_version: Some(99),
        }),
    )
    .await?;
    assert_eq!(stale_st, StatusCode::CONFLICT);

    let updated_page: DocumentDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", page_doc.id),
        Some(&owner.token),
        Some(&UpdateDocumentRequest {
            title: Some("产品规划 2026 终版".to_string()),
            folder_id: None,
            content_md: None,
            expected_version: Some(1),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_page.version, 2);

    let tree_after_rename: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let renamed_node = tree_after_rename
        .nodes
        .iter()
        .find(|n| n.id == page_node.id)
        .ok_or("page node missing after rename")?;
    assert_eq!(renamed_node.title_cache, "产品规划 2026 终版");

    // 5. Download emits RFC 5987 UTF-8 Content-Disposition header.
    let dl_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/v1/kb/documents/{}/download", file_doc.id))
        .header(header::AUTHORIZATION, format!("Bearer {}", owner.token))
        .body(Body::empty())?;
    let (dl_st, dl_headers, _) = send_raw(&app, dl_req).await?;
    assert_eq!(dl_st, StatusCode::OK);
    let cd = dl_headers
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .ok_or("missing Content-Disposition header")?;
    assert!(cd.starts_with("attachment; filename=\""));
    assert!(
        cd.contains("filename*=UTF-8''%E6%9E%B6%E6%9E%84%E5%9B%BE%E8%AF%B4%E6%98%8E.txt"),
        "expected RFC 5987 UTF-8 filename in Content-Disposition, got: {cd}"
    );

    // 6. ILIKE wildcard escaping in /api/v1/kb/search.
    let pct_hits: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={space_id}&q=100%25"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pct_hits.len(), 1);
    assert_eq!(pct_hits[0].document.id, page_doc.id);

    let uid_hits: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={space_id}&q=user_id"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(uid_hits.len(), 1);
    assert_eq!(uid_hits[0].document.id, page_doc.id);

    // 7. Archiving a workspace node excludes it from KB search, SearchHub, list_documents, and kb_search tool.
    let _: DeleteWorkspaceNodeResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!("/api/v1/workspace/nodes/{}", page_node.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;

    let trashed_kb_search: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={space_id}&q=user_id"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(trashed_kb_search.is_empty());

    let trashed_global_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?space_id={space_id}&q=user_id"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !trashed_global_search
            .hits
            .iter()
            .any(|h| h.id == page_doc.id.to_string()),
        "trashed workspace page must not leak into global SearchHub"
    );

    let listed_docs: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_id}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(!listed_docs.iter().any(|d| d.id == page_doc.id));

    let owner_principal = Principal {
        user_id: owner.user_id,
        org_id: owner.org_id,
        role: Role::Owner,
        email: owner.email.clone(),
        display_name: "Owner".to_string(),
        session_id: SessionId::new(),
    };
    let tool_search_trashed = services
        .tools
        .execute_read_only(
            "kb_search",
            &owner_principal,
            space_id,
            json!({ "query": "user_id" }),
        )
        .await?;
    assert_eq!(
        tool_search_trashed.result_json["hits"]
            .as_array()
            .map(Vec::len),
        Some(0)
    );

    // Restoring makes the page searchable again.
    let _: WorkspaceNode = send_json::<(), _>(
        &app,
        Method::POST,
        &format!(
            "/api/v1/spaces/{space_id}/workspace/nodes/{}/restore",
            page_node.id
        ),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let restored_hits: Vec<KbSearchHit> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/search?space_id={space_id}&q=user_id"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_hits.len(), 1);

    // 8. Permanent delete from Trash cascades to kb_documents + BlobStore blob.
    let _: DeleteWorkspaceNodeResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!("/api/v1/workspace/nodes/{}", file_node.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let purged_file: PermanentDeleteWorkspaceNodeResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!(
            "/api/v1/spaces/{space_id}/workspace/nodes/{}/permanent",
            file_node.id
        ),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(purged_file.deleted);
    assert!(
        !services.blobs.exists(&file_blob_key).await?,
        "permanent trash delete must cascade-delete uploaded blob"
    );
    let (purged_doc_st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", file_doc.id),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(purged_doc_st, StatusCode::NOT_FOUND);

    // 9. DELETE /api/v1/kb/documents/{id} removes matching workspace_nodes so no dangling node remains.
    let (del_decoy_st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/kb/documents/{}", decoy_doc.id),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(del_decoy_st, StatusCode::NO_CONTENT);
    let tree_after_doc_del: WorkspaceNodeListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/spaces/{space_id}/workspace/nodes"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tree_after_doc_del
            .nodes
            .iter()
            .any(|n| n.target_uri.contains(&decoy_doc.id.to_string())),
        "deleting kb document must remove its workspace tree node"
    );

    // 10. New workspace agent tools: workspace_list, workspace_create_page, workspace_update_page.
    let tools_list: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let ws_list_desc = tools_list
        .iter()
        .find(|t| t.name == "workspace_list")
        .ok_or("missing workspace_list tool")?;
    assert_eq!(ws_list_desc.module_id, "workspace");
    assert_eq!(ws_list_desc.risk_level, ToolRiskLevel::ReadOnly);

    let ws_create_desc = tools_list
        .iter()
        .find(|t| t.name == "workspace_create_page")
        .ok_or("missing workspace_create_page tool")?;
    assert_eq!(ws_create_desc.module_id, "workspace");
    assert_eq!(
        ws_create_desc.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );

    let ws_update_desc = tools_list
        .iter()
        .find(|t| t.name == "workspace_update_page")
        .ok_or("missing workspace_update_page tool")?;
    assert_eq!(ws_update_desc.module_id, "workspace");
    assert_eq!(
        ws_update_desc.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );
    assert!(tools_list.iter().any(|t| t.name == "kb_search"));
    assert!(tools_list.iter().any(|t| t.name == "kb_read"));

    // Write tools must be blocked on execute_read_only without HITL approval.
    let blocked_write = services
        .tools
        .execute_read_only(
            "workspace_create_page",
            &owner_principal,
            space_id,
            json!({ "title": "Blocked Without Approval" }),
        )
        .await;
    assert!(matches!(
        blocked_write,
        Err(fdbase_proto::AppError::Forbidden(_))
    ));

    let created_out = services
        .tools
        .execute_approved(
            "workspace_create_page",
            &owner_principal,
            space_id,
            json!({
                "title": "Agent Created Page",
                "content_md": "# Hello from tool",
                "parent_id": page_node.id.to_string(),
                "icon": "sparkles"
            }),
        )
        .await?;
    assert!(created_out.ok);
    let created_doc_id = created_out.result_json["document_id"]
        .as_str()
        .ok_or("missing document_id")?
        .to_string();

    let list_out = services
        .tools
        .execute_read_only(
            "workspace_list",
            &owner_principal,
            space_id,
            json!({ "node_kind": "page" }),
        )
        .await?;
    let listed_nodes = list_out.result_json["nodes"]
        .as_array()
        .ok_or("missing nodes array")?;
    assert!(listed_nodes.iter().any(|n| {
        n["target_uri"]
            .as_str()
            .is_some_and(|u| u.ends_with(&created_doc_id))
            && n["title"].as_str() == Some("Agent Created Page")
    }));

    // workspace_update_page enforces expected_version conflict and cross-space isolation.
    let stale_tool_err = services
        .tools
        .execute_approved(
            "workspace_update_page",
            &owner_principal,
            space_id,
            json!({
                "document_id": created_doc_id,
                "title": "Should Conflict",
                "expected_version": 99
            }),
        )
        .await;
    assert!(matches!(
        stale_tool_err,
        Err(fdbase_proto::AppError::Conflict(_))
    ));

    let cross_space_err = services
        .tools
        .execute_approved(
            "workspace_update_page",
            &owner_principal,
            space_b.id,
            json!({
                "document_id": created_doc_id,
                "title": "Cross Space"
            }),
        )
        .await;
    assert!(matches!(
        cross_space_err,
        Err(fdbase_proto::AppError::Forbidden(_))
    ));

    let updated_out = services
        .tools
        .execute_approved(
            "workspace_update_page",
            &owner_principal,
            space_id,
            json!({
                "document_id": created_doc_id,
                "title": "Agent Updated Page",
                "content_md": "# Updated body",
                "expected_version": 1
            }),
        )
        .await?;
    assert_eq!(updated_out.result_json["version"].as_i64(), Some(2));

    let list_after_update = services
        .tools
        .execute_read_only("workspace_list", &owner_principal, space_id, json!({}))
        .await?;
    assert!(
        list_after_update.result_json["nodes"]
            .as_array()
            .ok_or("missing nodes")?
            .iter()
            .any(|n| n["title"].as_str() == Some("Agent Updated Page"))
    );

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
