//! T32-Node1 permanent PostgreSQL 17 E2E lock for `core.projects` (`e2e_v0_5_projects`).
//!
//! Verifies:
//! 1. Strongly-typed task state machine valid lifecycle, illegal transition rejections on both
//!    `POST .../transition` and `PATCH .../tasks/{id}`, and 100% atomic batch-transition rollback.
//! 2. Viewer read-only enforcement (200 reads, 403 on all mutations) and Cross-Space / Cross-Org
//!    RBAC isolation (Space B Member and Org 2 Admin receive 403/404 across all Space A endpoints).
//! 3. Agent MCP HITL approval gating on `projects_create_task` & `projects_batch_transition_tasks`
//!    (`WriteRequiresApproval`) and immediate execution of `projects_list_tasks` (`ReadOnly`).
//! 4. Core plugin toggle (`core.projects`) fail-closed suppression on routes/search/tools,
//!    lossless re-enable (including `linked_uris`), and `SpaceDeleteHook` reclamation of all
//!    `project_projects`, `project_milestones`, and `project_tasks` rows in PG17.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_5_projects -- --test-threads=1 --nocapture`

mod common;

use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{
    AuthResponse, CreateApiTokenRequest, CreatedApiTokenResponse, LoginRequest,
};
use fdbase_proto::dto::mcp::{McpJsonRpcRequest, McpJsonRpcResponse};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_PROJECTS, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::dto::projects::{
    BatchTransitionTasksRequest, BatchTransitionTasksResponse, CreateMilestoneRequest,
    CreateProjectRequest, CreateTaskRequest, MilestoneSummary, ProjectDetail, ProjectSummary,
    TaskSummary, TransitionTaskRequest, UpdateMilestoneRequest, UpdateProjectRequest,
    UpdateTaskRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, GlobalSearchResponse, MilestoneStatus, OrgId, ProjectStatus,
    SpaceId, SpaceRole, TaskId, TaskPriority, TaskStatus, ToolDescriptor, ToolRiskLevel, UserId,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

fn assert_forbidden_or_not_found(status: StatusCode, body: &[u8], context: &str) {
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "{context}: expected 403 or 404, got {status} body={}",
        String::from_utf8_lossy(body)
    );
}

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{context}: expected 404 plugin_disabled, got {status} body={text}"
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

async fn query_task_status_db(
    db: &fdbase_platform::db::DbPool,
    task_id: TaskId,
) -> Result<String, Box<dyn std::error::Error>> {
    let status: String = sqlx::query_scalar("SELECT status FROM project_tasks WHERE id = $1")
        .bind(task_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    Ok(status)
}

async fn query_space_project_counts(
    db: &fdbase_platform::db::DbPool,
    space_id: SpaceId,
) -> Result<(i64, i64, i64), Box<dyn std::error::Error>> {
    let projects: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_projects WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let milestones: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_milestones WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let tasks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM project_tasks WHERE space_id = $1")
        .bind(space_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    Ok((projects, milestones, tasks))
}

async fn enable_core_projects_for_org(
    app: &axum::Router,
    token: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let enabled: PluginSummary = send_json(
        app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_PROJECTS.to_string(),
            space_id: None,
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(enabled.enabled, "core.projects must be enabled for test");
    Ok(())
}

#[tokio::test]
async fn projects_state_machine_rejects_illegal_transitions_and_atomic_batch_rollback()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t32-proj-sm").await?;
    enable_core_projects_for_org(&app, &tenant.token).await?;
    let space_a = tenant.space_id;

    // 1. Create a project (key: "ENG"), a milestone, and 3 tasks (t1, t2, t3 initially backlog).
    let project: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_a,
            key: Some("ENG".to_string()),
            name: "Core Engineering Roadmap".to_string(),
            description: Some("State machine and atomic batch lock".to_string()),
            lead_name: Some("Alice Chen".to_string()),
            color: Some("#2563eb".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(project.key, "ENG");

    let milestone: MilestoneSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project.id),
        Some(&tenant.token),
        Some(&CreateMilestoneRequest {
            title: "v0.5 Milestone".to_string(),
            description: Some("Core lock milestone".to_string()),
            due_at: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let mut seeded_tasks = Vec::with_capacity(3);
    for idx in 1..=3 {
        let task: TaskSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks", project.id),
            Some(&tenant.token),
            Some(&CreateTaskRequest {
                milestone_id: Some(milestone.id),
                title: format!("Task {idx}"),
                description: Some(format!("State machine task {idx}")),
                status: Some(TaskStatus::Backlog),
                priority: Some(TaskPriority::Medium),
                assignee_name: Some("Alice Chen".to_string()),
                due_at: None,
                labels: Some(vec!["core".to_string()]),
                linked_uris: None,
                position: Some(idx),
            }),
            StatusCode::CREATED,
        )
        .await?;
        assert_eq!(task.status, TaskStatus::Backlog);
        seeded_tasks.push(task);
    }
    let [t1, t2, t3] = [
        seeded_tasks[0].clone(),
        seeded_tasks[1].clone(),
        seeded_tasks[2].clone(),
    ];

    // 2. Walk t1 through full valid lifecycle via POST .../transition:
    //    backlog -> todo -> in_progress -> in_review -> done -> in_progress
    for next_status in [
        TaskStatus::Todo,
        TaskStatus::InProgress,
        TaskStatus::InReview,
        TaskStatus::Done,
        TaskStatus::InProgress,
    ] {
        let transitioned: TaskSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t1.id),
            Some(&tenant.token),
            Some(&TransitionTaskRequest {
                status: next_status,
                note: Some(format!("valid transition to {next_status:?}")),
            }),
            StatusCode::OK,
        )
        .await?;
        assert_eq!(transitioned.status, next_status);
    }
    assert_eq!(query_task_status_db(&db, t1.id).await?, "in_progress");

    // 3. Assert illegal transitions are rejected with 400 BadRequest on BOTH
    //    POST .../transition AND PATCH .../tasks/{tid}, leaving DB state untouched.
    //    On t2 (currently backlog): backlog -> done, backlog -> in_review
    for illegal_target in [TaskStatus::Done, TaskStatus::InReview] {
        let (tr_st, tr_body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t2.id),
            Some(&tenant.token),
            Some(&TransitionTaskRequest {
                status: illegal_target,
                note: None,
            }),
        )
        .await?;
        assert_eq!(
            tr_st,
            StatusCode::BAD_REQUEST,
            "POST transition backlog -> {illegal_target:?} must fail with 400, got {tr_st} body={}",
            String::from_utf8_lossy(&tr_body)
        );
        assert_eq!(query_task_status_db(&db, t2.id).await?, "backlog");

        let (patch_st, patch_body) = send_status(
            &app,
            Method::PATCH,
            &format!("/api/v1/projects/{}/tasks/{}", project.id, t2.id),
            Some(&tenant.token),
            Some(&UpdateTaskRequest {
                milestone_id: None,
                title: None,
                description: None,
                status: Some(illegal_target),
                priority: None,
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: None,
            }),
        )
        .await?;
        assert_eq!(
            patch_st,
            StatusCode::BAD_REQUEST,
            "PATCH task backlog -> {illegal_target:?} must fail with 400, got {patch_st} body={}",
            String::from_utf8_lossy(&patch_body)
        );
        assert_eq!(query_task_status_db(&db, t2.id).await?, "backlog");
    }

    // Move t2 to todo, then assert todo -> done and todo -> in_review are rejected on both endpoints.
    let t2_todo: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t2.id),
        Some(&tenant.token),
        Some(&TransitionTaskRequest {
            status: TaskStatus::Todo,
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(t2_todo.status, TaskStatus::Todo);

    for illegal_target in [TaskStatus::Done, TaskStatus::InReview] {
        let (tr_st, tr_body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t2.id),
            Some(&tenant.token),
            Some(&TransitionTaskRequest {
                status: illegal_target,
                note: None,
            }),
        )
        .await?;
        assert_eq!(
            tr_st,
            StatusCode::BAD_REQUEST,
            "POST transition todo -> {illegal_target:?} must fail with 400, got {tr_st} body={}",
            String::from_utf8_lossy(&tr_body)
        );
        assert_eq!(query_task_status_db(&db, t2.id).await?, "todo");

        let (patch_st, patch_body) = send_status(
            &app,
            Method::PATCH,
            &format!("/api/v1/projects/{}/tasks/{}", project.id, t2.id),
            Some(&tenant.token),
            Some(&UpdateTaskRequest {
                milestone_id: None,
                title: None,
                description: None,
                status: Some(illegal_target),
                priority: None,
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: None,
            }),
        )
        .await?;
        assert_eq!(
            patch_st,
            StatusCode::BAD_REQUEST,
            "PATCH task todo -> {illegal_target:?} must fail with 400, got {patch_st} body={}",
            String::from_utf8_lossy(&patch_body)
        );
        assert_eq!(query_task_status_db(&db, t2.id).await?, "todo");
    }

    // Move t3 to cancelled, then assert cancelled -> done is rejected on both endpoints.
    let t3_cancelled: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t3.id),
        Some(&tenant.token),
        Some(&TransitionTaskRequest {
            status: TaskStatus::Cancelled,
            note: Some("cancelled for state machine check".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(t3_cancelled.status, TaskStatus::Cancelled);

    let (tr_st, tr_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t3.id),
        Some(&tenant.token),
        Some(&TransitionTaskRequest {
            status: TaskStatus::Done,
            note: None,
        }),
    )
    .await?;
    assert_eq!(
        tr_st,
        StatusCode::BAD_REQUEST,
        "POST transition cancelled -> done must fail with 400, got {tr_st} body={}",
        String::from_utf8_lossy(&tr_body)
    );
    assert_eq!(query_task_status_db(&db, t3.id).await?, "cancelled");

    let (patch_st, patch_body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/projects/{}/tasks/{}", project.id, t3.id),
        Some(&tenant.token),
        Some(&UpdateTaskRequest {
            milestone_id: None,
            title: None,
            description: None,
            status: Some(TaskStatus::Done),
            priority: None,
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: None,
        }),
    )
    .await?;
    assert_eq!(
        patch_st,
        StatusCode::BAD_REQUEST,
        "PATCH task cancelled -> done must fail with 400, got {patch_st} body={}",
        String::from_utf8_lossy(&patch_body)
    );
    assert_eq!(query_task_status_db(&db, t3.id).await?, "cancelled");

    // 4. Atomic Batch Transition Rollback:
    //    t1 is in_progress (valid -> done), t2 is todo (FORBIDDEN -> done).
    let (batch_err_st, batch_err_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/batch-transition", project.id),
        Some(&tenant.token),
        Some(&BatchTransitionTasksRequest {
            task_ids: vec![t1.id, t2.id],
            status: TaskStatus::Done,
            note: Some("must roll back atomically".to_string()),
        }),
    )
    .await?;
    assert_eq!(
        batch_err_st,
        StatusCode::BAD_REQUEST,
        "batch-transition with illegal member must fail with 400, got {batch_err_st} body={}",
        String::from_utf8_lossy(&batch_err_body)
    );
    assert_eq!(
        query_task_status_db(&db, t1.id).await?,
        "in_progress",
        "t1 must remain in_progress after atomic batch rollback (zero partial writes)"
    );
    assert_eq!(
        query_task_status_db(&db, t2.id).await?,
        "todo",
        "t2 must remain todo after atomic batch rollback"
    );

    // 5. Advance t2 to in_progress, then batch-transition [t1, t2] -> done -> 200 OK.
    let t2_in_progress: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/{}/transition", project.id, t2.id),
        Some(&tenant.token),
        Some(&TransitionTaskRequest {
            status: TaskStatus::InProgress,
            note: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(t2_in_progress.status, TaskStatus::InProgress);

    let batch_ok: BatchTransitionTasksResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/batch-transition", project.id),
        Some(&tenant.token),
        Some(&BatchTransitionTasksRequest {
            task_ids: vec![t1.id, t2.id],
            status: TaskStatus::Done,
            note: Some("complete sprint batch".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(batch_ok.updated_count, 2);
    assert_eq!(batch_ok.tasks.len(), 2);
    assert!(batch_ok.tasks.iter().all(|t| t.status == TaskStatus::Done));
    assert_eq!(query_task_status_db(&db, t1.id).await?, "done");
    assert_eq!(query_task_status_db(&db, t2.id).await?, "done");

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn projects_viewer_readonly_and_cross_space_org_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org1 = seed_isolated_org_and_login(&app, &db, "t32-rbac-org1").await?;
    let org2 = seed_isolated_org_and_login(&app, &db, "t32-rbac-org2").await?;
    enable_core_projects_for_org(&app, &org1.token).await?;
    enable_core_projects_for_org(&app, &org2.token).await?;

    // Create dedicated Space A and Space B in Org 1.
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Projects RBAC Space A".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org1.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Projects RBAC Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Seed Viewer A (SpaceRole::Viewer in Space A) and Member B (SpaceRole::Editor in Space B only).
    let (viewer_a_id, viewer_a_token) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t32-viewer-a").await?;
    let (member_b_id, member_b_token) =
        seed_user_and_login(&app, &db, org1.org_id, "member", "t32-member-b").await?;

    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_a.id),
        Some(&org1.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: viewer_a_id,
            role: SpaceRole::Viewer,
        }),
    )
    .await?;
    assert!(st.is_success());

    let (st, _) = send_status(
        &app,
        Method::PUT,
        &format!("/api/v1/spaces/{}/members", space_b.id),
        Some(&org1.token),
        Some(&UpsertSpaceMemberRequest {
            user_id: member_b_id,
            role: SpaceRole::Editor,
        }),
    )
    .await?;
    assert!(st.is_success());

    // Seed Space A project, milestone, and task as Org 1 Owner.
    let project_a: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&org1.token),
        Some(&CreateProjectRequest {
            space_id: space_a.id,
            key: Some("SEC".to_string()),
            name: "Space A Confidential Project".to_string(),
            description: Some("Private roadmap".to_string()),
            lead_name: Some("Owner".to_string()),
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let milestone_a: MilestoneSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project_a.id),
        Some(&org1.token),
        Some(&CreateMilestoneRequest {
            title: "Space A Milestone".to_string(),
            description: None,
            due_at: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let task_a: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project_a.id),
        Some(&org1.token),
        Some(&CreateTaskRequest {
            milestone_id: Some(milestone_a.id),
            title: "Space A Task".to_string(),
            description: Some("Restricted task".to_string()),
            status: Some(TaskStatus::Backlog),
            priority: Some(TaskPriority::High),
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 1. Viewer A CAN read GET /api/v1/projects, GET /api/v1/projects/{id}, GET /api/v1/projects/{id}/tasks (200 OK).
    for uri in [
        format!("/api/v1/projects?space_id={}", space_a.id),
        "/api/v1/projects".to_string(),
        format!("/api/v1/projects/{}", project_a.id),
        format!("/api/v1/projects/{}/tasks", project_a.id),
    ] {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&viewer_a_token), None).await?;
        assert_eq!(
            st,
            StatusCode::OK,
            "Viewer A must be allowed to GET {uri}, got {st} body={}",
            String::from_utf8_lossy(&body)
        );
    }

    // 2. Viewer A receives 403 Forbidden on ALL mutations.
    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&viewer_a_token),
        Some(&CreateProjectRequest {
            space_id: space_a.id,
            key: Some("VWR".to_string()),
            name: "Viewer Project".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST project");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/projects/{}", project_a.id),
        Some(&viewer_a_token),
        Some(&UpdateProjectRequest {
            name: Some("Mutated".to_string()),
            description: None,
            status: Some(ProjectStatus::Archived),
            lead_name: None,
            color: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH project");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/projects/{}", project_a.id),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE project");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project_a.id),
        Some(&viewer_a_token),
        Some(&CreateMilestoneRequest {
            title: "Viewer Milestone".to_string(),
            description: None,
            due_at: None,
            position: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST milestone");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!(
            "/api/v1/projects/{}/milestones/{}",
            project_a.id, milestone_a.id
        ),
        Some(&viewer_a_token),
        Some(&UpdateMilestoneRequest {
            title: Some("Mutated".to_string()),
            description: None,
            status: Some(MilestoneStatus::Completed),
            due_at: None,
            position: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH milestone");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!(
            "/api/v1/projects/{}/milestones/{}",
            project_a.id, milestone_a.id
        ),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE milestone");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project_a.id),
        Some(&viewer_a_token),
        Some(&CreateTaskRequest {
            milestone_id: None,
            title: "Viewer Task".to_string(),
            description: None,
            status: None,
            priority: None,
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST task");

    let (st, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/projects/{}/tasks/{}", project_a.id, task_a.id),
        Some(&viewer_a_token),
        Some(&UpdateTaskRequest {
            milestone_id: None,
            title: Some("Mutated".to_string()),
            description: None,
            status: None,
            priority: None,
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PATCH task");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/projects/{}/tasks/{}", project_a.id, task_a.id),
        Some(&viewer_a_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer DELETE task");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!(
            "/api/v1/projects/{}/tasks/{}/transition",
            project_a.id, task_a.id
        ),
        Some(&viewer_a_token),
        Some(&TransitionTaskRequest {
            status: TaskStatus::Todo,
            note: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST transition");

    let (st, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks/batch-transition", project_a.id),
        Some(&viewer_a_token),
        Some(&BatchTransitionTasksRequest {
            task_ids: vec![task_a.id],
            status: TaskStatus::Todo,
            note: None,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST batch-transition");

    // 3. Member B (Space B only) AND Org 2 Admin receive 403 or 404 on ALL Space A endpoints.
    for (actor_label, token) in [("Member B", &member_b_token), ("Org 2 Admin", &org2.token)] {
        for uri in [
            format!("/api/v1/projects?space_id={}", space_a.id),
            format!("/api/v1/projects/{}", project_a.id),
            format!("/api/v1/projects/{}/tasks", project_a.id),
        ] {
            let (st, body) = send_status::<()>(&app, Method::GET, &uri, Some(token), None).await?;
            assert_forbidden_or_not_found(st, &body, &format!("{actor_label} GET {uri}"));
        }

        let (st, body) = send_status(
            &app,
            Method::POST,
            "/api/v1/projects",
            Some(token),
            Some(&CreateProjectRequest {
                space_id: space_a.id,
                key: Some("UNAUTH".to_string()),
                name: "Unauthorized Project".to_string(),
                description: None,
                lead_name: None,
                color: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST project"));

        let (st, body) = send_status(
            &app,
            Method::PATCH,
            &format!("/api/v1/projects/{}", project_a.id),
            Some(token),
            Some(&UpdateProjectRequest {
                name: Some("Tampered".to_string()),
                description: None,
                status: None,
                lead_name: None,
                color: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} PATCH project"));

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!("/api/v1/projects/{}", project_a.id),
            Some(token),
            None,
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} DELETE project"));

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/milestones", project_a.id),
            Some(token),
            Some(&CreateMilestoneRequest {
                title: "Unauthorized Milestone".to_string(),
                description: None,
                due_at: None,
                position: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST milestone"));

        let (st, body) = send_status(
            &app,
            Method::PATCH,
            &format!(
                "/api/v1/projects/{}/milestones/{}",
                project_a.id, milestone_a.id
            ),
            Some(token),
            Some(&UpdateMilestoneRequest {
                title: Some("Tampered".to_string()),
                description: None,
                status: None,
                due_at: None,
                position: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} PATCH milestone"));

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!(
                "/api/v1/projects/{}/milestones/{}",
                project_a.id, milestone_a.id
            ),
            Some(token),
            None,
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} DELETE milestone"));

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks", project_a.id),
            Some(token),
            Some(&CreateTaskRequest {
                milestone_id: None,
                title: "Unauthorized Task".to_string(),
                description: None,
                status: None,
                priority: None,
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST task"));

        let (st, body) = send_status(
            &app,
            Method::PATCH,
            &format!("/api/v1/projects/{}/tasks/{}", project_a.id, task_a.id),
            Some(token),
            Some(&UpdateTaskRequest {
                milestone_id: None,
                title: Some("Tampered".to_string()),
                description: None,
                status: None,
                priority: None,
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} PATCH task"));

        let (st, body) = send_status::<()>(
            &app,
            Method::DELETE,
            &format!("/api/v1/projects/{}/tasks/{}", project_a.id, task_a.id),
            Some(token),
            None,
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} DELETE task"));

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!(
                "/api/v1/projects/{}/tasks/{}/transition",
                project_a.id, task_a.id
            ),
            Some(token),
            Some(&TransitionTaskRequest {
                status: TaskStatus::Todo,
                note: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST transition"));

        let (st, body) = send_status(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks/batch-transition", project_a.id),
            Some(token),
            Some(&BatchTransitionTasksRequest {
                task_ids: vec![task_a.id],
                status: TaskStatus::Todo,
                note: None,
            }),
        )
        .await?;
        assert_forbidden_or_not_found(st, &body, &format!("{actor_label} POST batch-transition"));
    }

    cleanup_tenant(&db, &org2, &tmp_dir).await;
    cleanup_tenant(&db, &org1, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn projects_agent_batch_transition_and_create_require_hitl_approval()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t32-proj-hitl").await?;
    enable_core_projects_for_org(&app, &tenant.token).await?;
    let space_a = tenant.space_id;

    // 1. Verify GET /api/v1/tools?space_id=<A> exposes all 3 projects tools with exact risk levels.
    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let find_tool = |name: &str| -> Result<&ToolDescriptor, Box<dyn std::error::Error>> {
        tools
            .iter()
            .find(|t| t.name == name)
            .ok_or_else(|| format!("missing expected tool '{name}' in /api/v1/tools").into())
    };
    assert_eq!(
        find_tool("projects_list_tasks")?.risk_level,
        ToolRiskLevel::ReadOnly
    );
    assert_eq!(
        find_tool("projects_create_task")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );
    assert_eq!(
        find_tool("projects_batch_transition_tasks")?.risk_level,
        ToolRiskLevel::WriteRequiresApproval
    );

    // 2. Seed a project and create a read+write PAT for POST /api/v1/mcp.
    let project: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_a,
            key: Some("HITL".to_string()),
            name: "HITL Governance Project".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let rw_pat: CreatedApiTokenResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/tokens",
        Some(&tenant.token),
        Some(&CreateApiTokenRequest {
            name: "T32 Projects RW PAT".to_string(),
            scopes: vec!["read".to_string(), "write".to_string()],
            expires_in_days: Some(30),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let mcp_uri = format!("/api/v1/mcp?space_id={space_a}");

    // 3. Invoke projects_create_task via POST /api/v1/mcp -> MUST pause for HITL approval!
    let tasks_before_create: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_tasks WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    let create_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(201)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "projects_create_task",
                "arguments": {
                    "project_id": project.id.to_string(),
                    "title": "HITL Approved Agent Task",
                    "description": "Created only after human approval",
                    "priority": "high",
                    "assignee_name": "Bob Li"
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        create_resp.error.is_none(),
        "projects_create_task returned JSON-RPC error: {:?}",
        create_resp.error
    );
    let create_result = create_resp
        .result
        .ok_or("projects_create_task missing result")?;
    assert_eq!(
        create_result["approval_required"].as_bool(),
        Some(true),
        "projects_create_task MUST require HITL approval: {create_result}"
    );
    let create_approval_id = Uuid::parse_str(
        create_result["approval_id"]
            .as_str()
            .ok_or("projects_create_task missing approval_id")?,
    )?;

    let tasks_while_pending: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_tasks WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(
        tasks_while_pending, tasks_before_create,
        "project_tasks count must be UNCHANGED before HITL approval"
    );

    let approval_row =
        sqlx::query("SELECT status, action_kind FROM approvals WHERE id = $1 AND org_id = $2")
            .bind(create_approval_id)
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let approval_status: String = approval_row.try_get("status")?;
    let approval_kind: String = approval_row.try_get("action_kind")?;
    assert_eq!(approval_status, "pending");
    assert_eq!(approval_kind, "tool.projects_create_task");

    // Approve via POST /api/v1/approvals/{id}/decide -> verify persisted in PG17 & GET /tasks.
    let decided_create: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{create_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved create_task by T32 admin".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided_create.status, ApprovalStatus::Approved);

    let tasks_after_create: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM project_tasks WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(tasks_after_create, tasks_before_create + 1);

    let listed_tasks: Vec<TaskSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{}/tasks", project.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        listed_tasks
            .iter()
            .any(|t| t.title == "HITL Approved Agent Task"
                && t.assignee_name.as_deref() == Some("Bob Li")),
        "approved task not visible via GET /api/v1/projects/{{pid}}/tasks: {listed_tasks:?}"
    );

    // 4. Seed 2 tasks in `in_progress` and invoke projects_batch_transition_tasks -> "done".
    let mut in_prog_ids = Vec::with_capacity(2);
    for idx in 1..=2 {
        let task: TaskSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{}/tasks", project.id),
            Some(&tenant.token),
            Some(&CreateTaskRequest {
                milestone_id: None,
                title: format!("Batch HITL Task {idx}"),
                description: None,
                status: Some(TaskStatus::InProgress),
                priority: Some(TaskPriority::Medium),
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: None,
            }),
            StatusCode::CREATED,
        )
        .await?;
        assert_eq!(task.status, TaskStatus::InProgress);
        in_prog_ids.push(task.id);
    }

    let batch_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(202)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "projects_batch_transition_tasks",
                "arguments": {
                    "project_id": project.id.to_string(),
                    "task_ids": [in_prog_ids[0].to_string(), in_prog_ids[1].to_string()],
                    "status": "done",
                    "note": "HITL batch close"
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        batch_resp.error.is_none(),
        "projects_batch_transition_tasks returned JSON-RPC error: {:?}",
        batch_resp.error
    );
    let batch_result = batch_resp
        .result
        .ok_or("projects_batch_transition_tasks missing result")?;
    assert_eq!(
        batch_result["approval_required"].as_bool(),
        Some(true),
        "projects_batch_transition_tasks MUST require HITL approval: {batch_result}"
    );
    let batch_approval_id = Uuid::parse_str(
        batch_result["approval_id"]
            .as_str()
            .ok_or("projects_batch_transition_tasks missing approval_id")?,
    )?;

    // Both tasks MUST remain in_progress before approval!
    assert_eq!(
        query_task_status_db(&db, in_prog_ids[0]).await?,
        "in_progress"
    );
    assert_eq!(
        query_task_status_db(&db, in_prog_ids[1]).await?,
        "in_progress"
    );

    let batch_approval_row =
        sqlx::query("SELECT status, action_kind FROM approvals WHERE id = $1 AND org_id = $2")
            .bind(batch_approval_id)
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let batch_ap_status: String = batch_approval_row.try_get("status")?;
    let batch_ap_kind: String = batch_approval_row.try_get("action_kind")?;
    assert_eq!(batch_ap_status, "pending");
    assert_eq!(batch_ap_kind, "tool.projects_batch_transition_tasks");

    // Approve -> BOTH tasks are now `done` in PG17!
    let decided_batch: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{batch_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved batch_transition by T32 admin".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided_batch.status, ApprovalStatus::Approved);

    assert_eq!(query_task_status_db(&db, in_prog_ids[0]).await?, "done");
    assert_eq!(query_task_status_db(&db, in_prog_ids[1]).await?, "done");

    // 5. Invoke read-only projects_list_tasks via POST /api/v1/mcp -> immediate 200 OK, ZERO new approvals.
    let approvals_before_ro: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM approvals WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    let ro_resp: McpJsonRpcResponse = send_json(
        &app,
        Method::POST,
        &mcp_uri,
        Some(&rw_pat.token),
        Some(&McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(203)),
            method: "tools/call".to_string(),
            params: Some(json!({
                "name": "projects_list_tasks",
                "arguments": {
                    "project_id": project.id.to_string()
                }
            })),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(ro_resp.error.is_none());
    let ro_result = ro_resp.result.ok_or("projects_list_tasks missing result")?;
    assert_eq!(ro_result["isError"].as_bool(), Some(false));
    assert!(ro_result.get("approval_required").is_none());
    let ro_text = ro_result["content"][0]["text"]
        .as_str()
        .ok_or("projects_list_tasks missing text content")?;
    assert!(
        ro_text.contains("HITL Approved Agent Task"),
        "projects_list_tasks should return approved task, got: {ro_text}"
    );

    let approvals_after_ro: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM approvals WHERE org_id = $1")
            .bind(tenant.org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(
        approvals_after_ro, approvals_before_ro,
        "read-only projects_list_tasks must NOT create any approvals"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn projects_plugin_toggle_lossless_and_space_delete_hook_reclaims_all_rows()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t32-proj-toggle").await?;
    enable_core_projects_for_org(&app, &tenant.token).await?;
    let space_a = tenant.space_id;
    let needle = "ORION_PROJECTS_TOGGLE_NEEDLE";
    let soft_uri = "fdb://kb/doc/test".to_string();

    // 1. Seed project + milestone + task with `fdb://kb/doc/test` soft URI in Space A.
    let project_a: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_a,
            key: Some("ORN".to_string()),
            name: format!("Project {needle}"),
            description: Some(format!("Description containing {needle}")),
            lead_name: Some("Owner".to_string()),
            color: Some("#059669".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let milestone_a: MilestoneSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project_a.id),
        Some(&tenant.token),
        Some(&CreateMilestoneRequest {
            title: format!("Milestone {needle}"),
            description: Some("Lossless milestone".to_string()),
            due_at: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let task_a: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project_a.id),
        Some(&tenant.token),
        Some(&CreateTaskRequest {
            milestone_id: Some(milestone_a.id),
            title: format!("Task {needle}"),
            description: Some(format!("Task body with {needle}")),
            status: Some(TaskStatus::InProgress),
            priority: Some(TaskPriority::Urgent),
            assignee_name: Some("Owner".to_string()),
            due_at: None,
            labels: Some(vec!["release".to_string()]),
            linked_uris: Some(vec![soft_uri.clone()]),
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(task_a.linked_uris, vec![soft_uri.clone()]);

    // 2. Verify /api/v1/search?q=... and /api/v1/tools?space_id=<A> surface core.projects.
    let search_before: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={needle}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "projects"),
        "expected projects hit in /api/v1/search before disable: {:?}",
        search_before.hits
    );

    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    for expected_tool in [
        "projects_list_tasks",
        "projects_create_task",
        "projects_batch_transition_tasks",
    ] {
        assert!(
            tools_before.iter().any(|t| t.name == expected_tool),
            "expected tool '{expected_tool}' before disable"
        );
    }

    // 3. Disable core.projects for Space A via PATCH /api/v1/plugins.
    let disabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_PROJECTS.to_string(),
            space_id: Some(space_a),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!disabled.enabled);
    assert_eq!(disabled.space_override, Some(false));

    // Assert /api/v1/projects* endpoints targeting Space A return 404 plugin_disabled.
    for uri in [
        format!("/api/v1/projects?space_id={space_a}"),
        format!("/api/v1/projects/{}", project_a.id),
        format!("/api/v1/projects/{}/tasks", project_a.id),
    ] {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&tenant.token), None).await?;
        assert_plugin_disabled(st, &body, &format!("GET {uri} while disabled"));
    }

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_a,
            key: Some("DIS".to_string()),
            name: "Disabled Space Project".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/projects while disabled");

    let (st, body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project_a.id),
        Some(&tenant.token),
        Some(&CreateTaskRequest {
            milestone_id: None,
            title: "Disabled Space Task".to_string(),
            description: None,
            status: None,
            priority: None,
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: None,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/projects/{id}/tasks while disabled");

    // Unscoped GET /api/v1/projects must not leak Space A's project.
    let unscoped_projects: Vec<ProjectSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/projects",
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !unscoped_projects.iter().any(|p| p.id == project_a.id),
        "unscoped GET /api/v1/projects leaked disabled-space project"
    );

    // Assert /api/v1/search & /api/v1/tools?space_id=<A> suppress project hits/tools.
    for search_uri in [
        format!("/api/v1/search?space_id={space_a}&q={needle}"),
        format!("/api/v1/search?q={needle}"),
    ] {
        let suppressed: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &search_uri,
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            !suppressed.hits.iter().any(|h| h.module_id == "projects"),
            "search '{search_uri}' leaked disabled projects hits: {:?}",
            suppressed.hits
        );
    }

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
        !tools_disabled.iter().any(|t| t.module_id == "projects"),
        "expected projects tools suppressed while disabled, got: {tools_disabled:?}"
    );

    // 4. Re-enable core.projects -> assert project, milestone, and task (including linked_uris) 100% intact.
    let reenabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&tenant.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_PROJECTS.to_string(),
            space_id: Some(space_a),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(reenabled.enabled);

    let restored_detail: ProjectDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{}", project_a.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_detail.project.id, project_a.id);
    assert_eq!(restored_detail.project.name, project_a.name);
    assert_eq!(restored_detail.project.key, project_a.key);
    assert_eq!(restored_detail.milestones.len(), 1);
    assert_eq!(restored_detail.milestones[0].id, milestone_a.id);
    assert_eq!(restored_detail.milestones[0].title, milestone_a.title);
    assert_eq!(restored_detail.tasks.len(), 1);
    assert_eq!(restored_detail.tasks[0].id, task_a.id);
    assert_eq!(restored_detail.tasks[0].title, task_a.title);
    assert_eq!(restored_detail.tasks[0].status, TaskStatus::InProgress);
    assert_eq!(restored_detail.tasks[0].linked_uris, vec![soft_uri]);

    let search_after: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={needle}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(search_after.hits.iter().any(|h| h.module_id == "projects"));

    let tools_after: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_a}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    for expected_tool in [
        "projects_list_tasks",
        "projects_create_task",
        "projects_batch_transition_tasks",
    ] {
        assert!(
            tools_after.iter().any(|t| t.name == expected_tool),
            "expected tool '{expected_tool}' restored after re-enable"
        );
    }

    // 5. SpaceDeleteHook Reclamation Drill:
    //    Create isolated Space C in the same Org; seed 2 projects, 3 milestones, and 5 tasks.
    let space_c: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Reclamation Drill Space C".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let proj_c1: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_c.id,
            key: Some("SPC1".to_string()),
            name: "Space C Project 1".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let proj_c2: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: space_c.id,
            key: Some("SPC2".to_string()),
            name: "Space C Project 2".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let mut c_milestones = Vec::with_capacity(3);
    for (idx, pid) in [(1, proj_c1.id), (2, proj_c1.id), (3, proj_c2.id)] {
        let ms: MilestoneSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{pid}/milestones"),
            Some(&tenant.token),
            Some(&CreateMilestoneRequest {
                title: format!("Space C Milestone {idx}"),
                description: None,
                due_at: None,
                position: Some(idx),
            }),
            StatusCode::CREATED,
        )
        .await?;
        c_milestones.push(ms);
    }

    for (idx, (pid, mid)) in [
        (1, (proj_c1.id, Some(c_milestones[0].id))),
        (2, (proj_c1.id, Some(c_milestones[0].id))),
        (3, (proj_c1.id, Some(c_milestones[1].id))),
        (4, (proj_c2.id, Some(c_milestones[2].id))),
        (5, (proj_c2.id, None)),
    ] {
        let _: TaskSummary = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/projects/{pid}/tasks"),
            Some(&tenant.token),
            Some(&CreateTaskRequest {
                milestone_id: mid,
                title: format!("Space C Task {idx}"),
                description: None,
                status: Some(TaskStatus::Backlog),
                priority: Some(TaskPriority::Low),
                assignee_name: None,
                due_at: None,
                labels: None,
                linked_uris: None,
                position: Some(idx),
            }),
            StatusCode::CREATED,
        )
        .await?;
    }

    assert_eq!(
        query_space_project_counts(&db, space_c.id).await?,
        (2, 3, 5)
    );
    assert_eq!(query_space_project_counts(&db, space_a).await?, (1, 1, 1));

    // Delete Space C via DELETE /api/v1/spaces/{space_c}.
    let (del_st, del_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space_c.id),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert!(
        del_st == StatusCode::NO_CONTENT || del_st == StatusCode::OK,
        "DELETE /api/v1/spaces/{{space_c}} failed: {del_st} body={}",
        String::from_utf8_lossy(&del_body)
    );

    // Assert ALL 3 Space C counts in PostgreSQL 17 are strictly 0!
    assert_eq!(
        query_space_project_counts(&db, space_c.id).await?,
        (0, 0, 0),
        "SpaceDeleteHook must reclaim all project_projects, project_milestones, and project_tasks rows for deleted Space C"
    );

    // Assert Space A's project/milestone/task counts are completely untouched!
    assert_eq!(
        query_space_project_counts(&db, space_a).await?,
        (1, 1, 1),
        "Space A rows must remain completely untouched after Space C deletion"
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
