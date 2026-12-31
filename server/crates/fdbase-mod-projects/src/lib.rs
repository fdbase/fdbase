//! L3 Projects module (`fdbase-mod-projects`): milestone planning, strongly-typed task state
//! transitions, and list/kanban workbench backend.
//!
//! `fdbase-mod-projects` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    DEFAULT_SEARCH_LIMIT, ListTasksFilter, MAX_BATCH_TRANSITION_TASKS, MAX_COLOR_CHARS,
    MAX_DESCRIPTION_CHARS, MAX_LABEL_CHARS, MAX_LABELS, MAX_LINKED_URIS, MAX_SEARCH_LIMIT,
    MAX_SHORT_FIELD_CHARS, MAX_TITLE_CHARS, MAX_URI_CHARS, TaskSortOrder,
    normalize_or_derive_project_key, sanitize_color, sanitize_labels, sanitize_linked_uris,
    validate_task_transition, validate_uri,
};
pub use fdbase_proto::dto::projects::{
    BatchTransitionTasksRequest, BatchTransitionTasksResponse, CreateMilestoneRequest,
    CreateProjectRequest, CreateTaskRequest, MilestoneSummary, ProjectDetail, ProjectSummary,
    TaskSummary, TransitionTaskRequest, UpdateMilestoneRequest, UpdateProjectRequest,
    UpdateTaskRequest,
};
pub use service::ProjectsService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Projects module.
#[derive(Debug, Default, Clone, Copy)]
pub struct ProjectsModule;

impl ProjectsModule {
    pub const MODULE_ID: &'static str = "projects";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for ProjectsModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Projects",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::{TimeZone, Utc};
    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, MilestoneStatus, OrgId, Principal, ProjectStatus, Role, SessionId, SpaceId,
        TaskPriority, TaskStatus, UserId,
    };
    use uuid::Uuid;

    use super::*;

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: format!("user-{user_id}@fdbase.local"),
            display_name: "Projects Test User".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn module_metadata_matches_projects_contract() {
        let module = ProjectsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "projects");
        assert_eq!(meta.name, "Projects");
    }

    async fn seed_org_with_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("projects-org-{suffix}"))
            .bind(format!("Projects Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(owner_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("projects-owner-{suffix}@fdbase.local"))
        .bind("Projects Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'member')",
        )
        .bind(member_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("projects-member-{suffix}@fdbase.local"))
        .bind("Projects Member")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        for (space_id, slug, name) in [
            (space_a, format!("space-a-{suffix}"), "Space A"),
            (space_b, format!("space-b-{suffix}"), "Space B"),
        ] {
            sqlx::query(
                "INSERT INTO spaces (id, org_id, slug, name, created_by)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(space_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(slug)
            .bind(name)
            .bind(owner_id.as_uuid())
            .execute(db.pool())
            .await?;
        }

        // Grant member access only to space_a.
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_a.as_uuid())
        .bind(member_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            make_principal(org_id, owner_id, Role::Owner),
            make_principal(org_id, member_id, Role::Member),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_projects_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let service = ProjectsService::new(db.clone());

        let (owner, member, space_a, space_b) = seed_org_with_spaces(&db, &suffix).await?;
        let (other_org_owner, _, other_space, _) =
            seed_org_with_spaces(&db, &format!("other-{suffix}")).await?;

        let due_m1 = Utc.with_ymd_and_hms(2027, 1, 15, 18, 0, 0).single();

        // 1. Project CRUD & unique key enforcement
        let project = service
            .create_project(
                &owner,
                CreateProjectRequest {
                    space_id: space_a,
                    key: Some("fdb".to_string()),
                    name: "FDBase Core".to_string(),
                    description: Some("Core Rust platform milestones".to_string()),
                    lead_name: Some("Alice".to_string()),
                    color: Some("indigo".to_string()),
                },
            )
            .await?;
        assert_eq!(project.key, "FDB");
        assert_eq!(project.status, ProjectStatus::Active);
        assert_eq!(project.milestone_count, 0);
        assert_eq!(project.task_count, 0);

        // Duplicate key in the same space returns Conflict
        let dup_key = service
            .create_project(
                &owner,
                CreateProjectRequest {
                    space_id: space_a,
                    key: Some("FDB".to_string()),
                    name: "Duplicate Key".to_string(),
                    description: None,
                    lead_name: None,
                    color: None,
                },
            )
            .await;
        assert!(matches!(dup_key, Err(AppError::Conflict(_))));

        let updated_project = service
            .update_project(
                &owner,
                project.id,
                UpdateProjectRequest {
                    name: Some("FDBase Core v2".to_string()),
                    description: None,
                    status: None,
                    lead_name: None,
                    color: None,
                },
            )
            .await?;
        assert_eq!(updated_project.name, "FDBase Core v2");

        // 2. Milestone CRUD
        let milestone = service
            .create_milestone(
                &owner,
                project.id,
                CreateMilestoneRequest {
                    title: "Wave 2 Backend".to_string(),
                    description: Some("PG17 migrations and services".to_string()),
                    due_at: due_m1,
                    position: Some(1),
                },
            )
            .await?;
        assert_eq!(milestone.status, MilestoneStatus::Open);
        assert_eq!(milestone.position, 1);

        let milestone_updated = service
            .update_milestone(
                &owner,
                project.id,
                milestone.id,
                UpdateMilestoneRequest {
                    title: Some("Wave 2 Backend Ready".to_string()),
                    description: None,
                    status: Some(MilestoneStatus::Completed),
                    due_at: Some(None),
                    position: None,
                },
            )
            .await?;
        assert_eq!(milestone_updated.status, MilestoneStatus::Completed);
        assert_eq!(milestone_updated.due_at, None);

        // 3. Task CRUD, monotonic sequence_no, soft fdb:// URIs, and CJK content
        let task_1 = service
            .create_task(
                &owner,
                project.id,
                CreateTaskRequest {
                    milestone_id: Some(milestone.id),
                    title: "Implement state machine".to_string(),
                    description: Some("Enforce task transitions and 中文搜索验证".to_string()),
                    status: None,
                    priority: Some(TaskPriority::Urgent),
                    assignee_name: Some("Alice".to_string()),
                    due_at: due_m1,
                    labels: Some(vec![
                        "backend".to_string(),
                        "rust".to_string(),
                        "backend".to_string(),
                    ]),
                    linked_uris: Some(vec![
                        "fdb://kb/doc/101".to_string(),
                        "fdb://meetings/record/202".to_string(),
                    ]),
                    position: Some(10),
                },
            )
            .await?;
        assert_eq!(task_1.sequence_no, 1);
        assert_eq!(task_1.status, TaskStatus::Backlog);
        assert_eq!(task_1.labels, vec!["backend", "rust"]);
        assert_eq!(
            task_1.linked_uris,
            vec!["fdb://kb/doc/101", "fdb://meetings/record/202"]
        );

        let task_2 = service
            .create_task(
                &owner,
                project.id,
                CreateTaskRequest {
                    milestone_id: Some(milestone.id),
                    title: "Add Kanban board queries".to_string(),
                    description: Some("Bounded queries with LIMIT 500".to_string()),
                    status: Some(TaskStatus::Todo),
                    priority: Some(TaskPriority::High),
                    assignee_name: Some("Bob".to_string()),
                    due_at: None,
                    labels: Some(vec!["sql".to_string()]),
                    linked_uris: None,
                    position: Some(20),
                },
            )
            .await?;
        assert_eq!(task_2.sequence_no, 2);
        assert_eq!(task_2.status, TaskStatus::Todo);

        let task_3 = service
            .create_task(
                &owner,
                project.id,
                CreateTaskRequest {
                    milestone_id: None,
                    title: "Cancelled archival item".to_string(),
                    description: None,
                    status: Some(TaskStatus::Cancelled),
                    priority: Some(TaskPriority::Low),
                    assignee_name: None,
                    due_at: None,
                    labels: None,
                    linked_uris: None,
                    position: Some(30),
                },
            )
            .await?;
        assert_eq!(task_3.sequence_no, 3);

        // 4. Valid state machine transitions: Backlog -> Todo -> InProgress -> InReview -> Done -> InProgress
        for next_status in [
            TaskStatus::Todo,
            TaskStatus::InProgress,
            TaskStatus::InReview,
            TaskStatus::Done,
            TaskStatus::InProgress,
        ] {
            let moved = service
                .transition_task(
                    &owner,
                    project.id,
                    task_1.id,
                    TransitionTaskRequest {
                        status: next_status,
                        note: Some("valid progression".to_string()),
                    },
                )
                .await?;
            assert_eq!(moved.status, next_status);
        }

        // Forbidden transitions rejected on both transition_task and update_task:
        // task_2 is Todo -> InReview (forbidden)
        let bad_todo_review = service
            .transition_task(
                &owner,
                project.id,
                task_2.id,
                TransitionTaskRequest {
                    status: TaskStatus::InReview,
                    note: None,
                },
            )
            .await;
        assert!(matches!(bad_todo_review, Err(AppError::BadRequest(_))));

        // task_3 is Cancelled -> Done (forbidden)
        let bad_cancelled_done = service
            .update_task(
                &owner,
                project.id,
                task_3.id,
                UpdateTaskRequest {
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
                },
            )
            .await;
        assert!(matches!(bad_cancelled_done, Err(AppError::BadRequest(_))));

        // Move task_2 back to Backlog and verify Backlog -> Done is forbidden
        let task_2_backlog = service
            .transition_task(
                &owner,
                project.id,
                task_2.id,
                TransitionTaskRequest {
                    status: TaskStatus::Backlog,
                    note: None,
                },
            )
            .await?;
        assert_eq!(task_2_backlog.status, TaskStatus::Backlog);

        let bad_backlog_done = service
            .transition_task(
                &owner,
                project.id,
                task_2.id,
                TransitionTaskRequest {
                    status: TaskStatus::Done,
                    note: None,
                },
            )
            .await;
        assert!(matches!(bad_backlog_done, Err(AppError::BadRequest(_))));

        // 5. Atomic batch_transition_tasks: mixed valid + invalid rolls back 100%
        // task_1 is InProgress (can -> Done), task_2 is Backlog (CANNOT -> Done)
        let mixed_batch = service
            .batch_transition_tasks(
                &owner,
                project.id,
                BatchTransitionTasksRequest {
                    task_ids: vec![task_1.id, task_2.id],
                    status: TaskStatus::Done,
                    note: Some("should rollback".to_string()),
                },
            )
            .await;
        assert!(matches!(mixed_batch, Err(AppError::BadRequest(_))));

        // Verify zero partial writes: task_1 MUST still be InProgress!
        let task_1_after_rollback = service.get_task(&owner, project.id, task_1.id).await?;
        assert_eq!(task_1_after_rollback.status, TaskStatus::InProgress);

        // Now all-valid batch: move task_2 (Backlog) and task_3 (Cancelled) -> Todo
        let valid_batch = service
            .batch_transition_tasks(
                &owner,
                project.id,
                BatchTransitionTasksRequest {
                    task_ids: vec![task_2.id, task_3.id],
                    status: TaskStatus::Todo,
                    note: Some("sprint ready".to_string()),
                },
            )
            .await?;
        assert_eq!(valid_batch.updated_count, 2);
        assert_eq!(valid_batch.tasks.len(), 2);
        assert!(
            valid_batch
                .tasks
                .iter()
                .all(|t| t.status == TaskStatus::Todo)
        );

        // Complete task_1 and check detail aggregates
        let _ = service
            .transition_task(
                &owner,
                project.id,
                task_1.id,
                TransitionTaskRequest {
                    status: TaskStatus::Done,
                    note: None,
                },
            )
            .await?;

        let detail = service.get_project_detail(&owner, project.id).await?;
        assert_eq!(detail.project.milestone_count, 1);
        assert_eq!(detail.project.task_count, 3);
        assert_eq!(detail.project.done_task_count, 1);
        assert_eq!(detail.milestones.len(), 1);
        assert_eq!(detail.milestones[0].task_count, 2);
        assert_eq!(detail.milestones[0].done_task_count, 1);
        assert_eq!(detail.tasks.len(), 3);

        // 6. CJK & English search + list_tasks priority sort
        let cjk_hits = service
            .search_tasks(&owner, Some(space_a), "中文搜索验证", 10)
            .await?;
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].id, task_1.id);

        let by_priority = service
            .list_tasks(
                &owner,
                project.id,
                ListTasksFilter {
                    sort: TaskSortOrder::Priority,
                    ..ListTasksFilter::default()
                },
            )
            .await?;
        assert_eq!(by_priority[0].priority, TaskPriority::Urgent);
        assert_eq!(by_priority[1].priority, TaskPriority::High);
        assert_eq!(by_priority[2].priority, TaskPriority::Low);

        // 7. Space membership & cross-org isolation
        let space_b_project = service
            .create_project(
                &owner,
                CreateProjectRequest {
                    space_id: space_b,
                    key: Some("PRIV".to_string()),
                    name: "Private Space B Project".to_string(),
                    description: None,
                    lead_name: None,
                    color: None,
                },
            )
            .await?;

        let member_projects = service.list_projects(&member, None, None).await?;
        assert_eq!(member_projects.len(), 1);
        assert_eq!(member_projects[0].id, project.id);
        assert!(matches!(
            service.get_project(&member, space_b_project.id).await,
            Err(AppError::NotFound(_))
        ));

        assert!(matches!(
            service.get_project(&other_org_owner, project.id).await,
            Err(AppError::NotFound(_))
        ));
        let other_org_hits = service
            .search_tasks(&other_org_owner, None, "中文搜索验证", 10)
            .await?;
        assert!(other_org_hits.is_empty());
        let _ = other_space;

        // 8. Delete task, milestone, project, and delete_space_projects teardown
        service.delete_task(&owner, project.id, task_3.id).await?;
        service
            .delete_milestone(&owner, project.id, milestone.id)
            .await?;
        let deleted_space = service.delete_project(&owner, project.id).await?;
        assert_eq!(deleted_space, space_a);

        let cleaned = service.delete_space_projects(owner.org_id, space_b).await?;
        assert_eq!(cleaned, 1);
        assert!(service.list_projects(&owner, None, None).await?.is_empty());

        // Clean up seeded orgs
        for oid in [owner.org_id, other_org_owner.org_id] {
            sqlx::query("DELETE FROM orgs WHERE id = $1")
                .bind(oid.as_uuid())
                .execute(db.pool())
                .await?;
        }

        Ok(())
    }
}
