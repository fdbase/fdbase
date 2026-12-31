//! Real PostgreSQL 17 + Axum HTTP E2E verification suite for ADR-0005 Phase 1
//! (`e2e_v1_2_adr0005_workspace`).
//!
//! Verifies end-to-end:
//! 1. Core plugin defaults: `core.workspace` enabled (`default_enabled: true`), `core.projects`
//!    disabled by default (`default_enabled: false`) while preserving zero-break opt-in.
//! 2. `workspace_nodes` CRUD, mixed-type nesting (`page` -> `table` / `file`), partial unique
//!    index `(space_id, target_uri) WHERE archived_at IS NULL`, `PATCH` double-option null
//!    clearing (`parent_id: null`, `icon: null`), cycle rejection, atomic batch `reorder`,
//!    and soft-archive child promotion.
//! 3. Space RBAC enforcement (`Viewer` read-only, `Editor` write, cross-space & cross-org blocked),
//!    `core.workspace` plugin toggle fail-closed suppression & lossless preservation, and
//!    monotonic SSE `rev` `SystemEvent::WorkspaceTreeUpdated` delivery.

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_proto::dto::auth::{AuthResponse, CreateMemberRequest, LoginRequest, UserSummary};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_PROJECTS, CORE_PLUGIN_WORKSPACE, PluginListResponse, PluginSummary,
    UpdatePluginStateRequest,
};
use fdbase_proto::dto::projects::{CreateProjectRequest, ProjectSummary};
use fdbase_proto::dto::spaces::{
    CreateSpaceRequest, SpaceMemberSummary, SpaceSummary, UpsertSpaceMemberRequest,
};
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    WorkspaceNode, WorkspaceNodeListResponse, WorkspaceNodeReorderItem,
};
use fdbase_proto::{Role, SpaceRole};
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

    // 1. Verify core plugin defaults: core.workspace default_enabled=true, core.projects default_enabled=false.
    let plugin_list: PluginListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/plugins?space_id={space_a}"),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;

    let ws_plugin = plugin_list
        .plugins
        .iter()
        .find(|p| p.id == CORE_PLUGIN_WORKSPACE)
        .ok_or("missing core.workspace in /api/v1/plugins")?;
    assert!(ws_plugin.default_enabled);
    assert!(ws_plugin.enabled);

    let proj_plugin = plugin_list
        .plugins
        .iter()
        .find(|p| p.id == CORE_PLUGIN_PROJECTS)
        .ok_or("missing core.projects in /api/v1/plugins")?;
    assert!(!proj_plugin.default_enabled);
    assert!(!proj_plugin.enabled);

    // Projects API is fail-closed by default until explicitly enabled.
    let (proj_off_status, proj_off_body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/projects?space_id={space_a}"),
        Some(&owner.token),
        None,
    )
    .await?;
    assert_eq!(proj_off_status, StatusCode::NOT_FOUND);
    assert!(String::from_utf8_lossy(&proj_off_body).contains("plugin_disabled"));

    // Enabling core.projects makes all existing project APIs immediately functional.
    let proj_on: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_PROJECTS.to_string(),
            space_id: None,
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(proj_on.enabled);

    let created_proj: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&owner.token),
        Some(&CreateProjectRequest {
            space_id: space_a,
            key: Some("ADR5".to_string()),
            name: "Opt-in Projects Check".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(created_proj.key, "ADR5");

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
            provider_plugin: "core.kb".to_string(),
            node_kind: "page".to_string(),
            target_uri: page_uri.clone(),
            title_cache: Some("Product Spec".to_string()),
            icon: Some("file-text".to_string()),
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
            provider_plugin: "core.kb".to_string(),
            node_kind: "page".to_string(),
            target_uri: page_uri.clone(),
            title_cache: Some("Duplicate".to_string()),
            icon: None,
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
            provider_plugin: "core.kb".to_string(),
            node_kind: "file".to_string(),
            target_uri: format!("fdb://{space_a}/file/fil-deck"),
            title_cache: Some("Launch Deck.pdf".to_string()),
            icon: Some("paperclip".to_string()),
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
                "provider_plugin": "core.kb",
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
            provider_plugin: "core.kb".to_string(),
            node_kind: "file".to_string(),
            target_uri: format!("fdb://{space_a}/file/fil-deck"),
            title_cache: Some("Launch Deck v2.pdf".to_string()),
            icon: None,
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
