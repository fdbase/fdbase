//! PostgreSQL 17 backed Projects service: project & milestone CRUD, strongly-typed task state
//! transitions, atomic batch transitions, soft `fdb://` URI links, and hybrid FTS search.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::projects::{
    BatchTransitionTasksRequest, BatchTransitionTasksResponse, CreateMilestoneRequest,
    CreateProjectRequest, CreateTaskRequest, MilestoneSummary, ProjectDetail, ProjectSummary,
    TaskSummary, TransitionTaskRequest, UpdateMilestoneRequest, UpdateProjectRequest,
    UpdateTaskRequest,
};
use fdbase_proto::{
    AppError, MilestoneId, MilestoneStatus, OrgId, Principal, ProjectId, ProjectStatus, Role,
    SpaceId, TaskId, TaskPriority, TaskStatus, UserId,
};

use crate::domain::{
    ListTasksFilter, MAX_BATCH_TRANSITION_TASKS, normalize_or_derive_project_key,
    normalize_search_limit, sanitize_color, sanitize_labels, sanitize_linked_uris,
    sanitize_optional_short_field, validate_description, validate_milestone_title,
    validate_project_name, validate_task_title, validate_task_transition,
};
use crate::repo::ProjectsRepo;

#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertProjectParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) key: String,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) lead_name: Option<String>,
    pub(crate) color: String,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateProjectParams {
    pub(crate) scope: AccessScope,
    pub(crate) project_id: ProjectId,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) status: ProjectStatus,
    pub(crate) lead_name: Option<String>,
    pub(crate) color: String,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertMilestoneParams {
    pub(crate) project_id: ProjectId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) position: i32,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateMilestoneParams {
    pub(crate) scope: AccessScope,
    pub(crate) project_id: ProjectId,
    pub(crate) milestone_id: MilestoneId,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) status: MilestoneStatus,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) position: i32,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertTaskParams {
    pub(crate) scope: AccessScope,
    pub(crate) project_id: ProjectId,
    pub(crate) milestone_id: Option<MilestoneId>,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) status: TaskStatus,
    pub(crate) priority: TaskPriority,
    pub(crate) assignee_name: Option<String>,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) labels: Vec<String>,
    pub(crate) linked_uris: Vec<String>,
    pub(crate) position: i32,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone)]
pub(crate) struct UpdateTaskParams {
    pub(crate) scope: AccessScope,
    pub(crate) project_id: ProjectId,
    pub(crate) task_id: TaskId,
    pub(crate) milestone_id: Option<MilestoneId>,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) status: TaskStatus,
    pub(crate) priority: TaskPriority,
    pub(crate) assignee_name: Option<String>,
    pub(crate) due_at: Option<DateTime<Utc>>,
    pub(crate) labels: Vec<String>,
    pub(crate) linked_uris: Vec<String>,
    pub(crate) position: i32,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct SearchTasksParams<'a> {
    pub(crate) scope: AccessScope,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
}

/// PostgreSQL 17 Projects service enforcing strict `org_id` and space membership isolation.
#[derive(Debug, Clone)]
pub struct ProjectsService {
    repo: ProjectsRepo,
}

impl ProjectsService {
    /// Creates a new `ProjectsService` backed by PostgreSQL 17.
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: ProjectsRepo::new(db),
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    fn access_scope(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    // ========================================================================
    // Projects
    // ========================================================================

    /// Lists projects visible to `principal`, optionally filtered by `space_id` and `status`.
    pub async fn list_projects(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        status: Option<ProjectStatus>,
    ) -> Result<Vec<ProjectSummary>, AppError> {
        self.repo
            .list_projects(Self::access_scope(principal), space_id, status)
            .await
    }

    /// Fetches a single project summary with aggregate milestone and task counts.
    pub async fn get_project(
        &self,
        principal: &Principal,
        project_id: ProjectId,
    ) -> Result<ProjectSummary, AppError> {
        self.repo
            .get_project(Self::access_scope(principal), project_id)
            .await
    }

    /// Fetches full project detail including milestones (with task counts) and bounded tasks.
    pub async fn get_project_detail(
        &self,
        principal: &Principal,
        project_id: ProjectId,
    ) -> Result<ProjectDetail, AppError> {
        let project = self.get_project(principal, project_id).await?;
        let milestones = self
            .repo
            .list_milestones(principal.org_id, project_id)
            .await?;
        let tasks = self
            .repo
            .list_tasks(principal.org_id, project_id, &ListTasksFilter::default())
            .await?;
        Ok(ProjectDetail {
            project,
            milestones,
            tasks,
        })
    }

    /// Creates a new project inside `req.space_id`.
    pub async fn create_project(
        &self,
        principal: &Principal,
        req: CreateProjectRequest,
    ) -> Result<ProjectSummary, AppError> {
        let scope = Self::access_scope(principal);
        let name = validate_project_name(&req.name)?;
        let key = normalize_or_derive_project_key(req.key.as_deref(), &name)?;
        let description = validate_description(req.description.as_deref().unwrap_or(""))?;
        let lead_name = sanitize_optional_short_field(req.lead_name, "lead_name")?;
        let color = sanitize_color(req.color)?;

        self.repo.ensure_space_access(scope, req.space_id).await?;

        self.repo
            .insert_project(InsertProjectParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                key,
                name,
                description,
                lead_name,
                color,
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates an existing project.
    pub async fn update_project(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        req: UpdateProjectRequest,
    ) -> Result<ProjectSummary, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_project(scope, project_id).await?;

        let name = match req.name {
            Some(raw) => validate_project_name(&raw)?,
            None => existing.name,
        };
        let description = match req.description {
            Some(raw) => validate_description(&raw)?,
            None => existing.description,
        };
        let lead_name = match req.lead_name {
            Some(raw) => sanitize_optional_short_field(Some(raw), "lead_name")?,
            None => existing.lead_name,
        };
        let color = match req.color {
            Some(raw) => sanitize_color(Some(raw))?,
            None => existing.color,
        };

        self.repo
            .update_project(UpdateProjectParams {
                scope,
                project_id,
                name,
                description,
                status: req.status.unwrap_or(existing.status),
                lead_name,
                color,
            })
            .await
    }

    /// Deletes a project and returns its owning `SpaceId`.
    pub async fn delete_project(
        &self,
        principal: &Principal,
        project_id: ProjectId,
    ) -> Result<SpaceId, AppError> {
        self.repo
            .delete_project_returning_space(Self::access_scope(principal), project_id)
            .await
    }

    /// Explicit cleanup helper for `SpaceDeleteHook`, deleting all projects in a space.
    pub async fn delete_space_projects(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_projects(org_id, space_id).await
    }

    // ========================================================================
    // Milestones
    // ========================================================================

    /// Creates a new milestone within `project_id`.
    pub async fn create_milestone(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        req: CreateMilestoneRequest,
    ) -> Result<MilestoneSummary, AppError> {
        let scope = Self::access_scope(principal);
        let title = validate_milestone_title(&req.title)?;
        let description = validate_description(req.description.as_deref().unwrap_or(""))?;

        let project = self.repo.get_project(scope, project_id).await?;

        self.repo
            .insert_milestone(InsertMilestoneParams {
                project_id,
                org_id: principal.org_id,
                space_id: project.space_id,
                title,
                description,
                due_at: req.due_at,
                position: req.position.unwrap_or(0),
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates a milestone belonging to `project_id`.
    pub async fn update_milestone(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        milestone_id: MilestoneId,
        req: UpdateMilestoneRequest,
    ) -> Result<MilestoneSummary, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self
            .repo
            .get_milestone(scope, project_id, milestone_id)
            .await?;

        let title = match req.title {
            Some(raw) => validate_milestone_title(&raw)?,
            None => existing.title,
        };
        let description = match req.description {
            Some(raw) => validate_description(&raw)?,
            None => existing.description,
        };
        let due_at = match req.due_at {
            Some(explicit) => explicit,
            None => existing.due_at,
        };

        self.repo
            .update_milestone(UpdateMilestoneParams {
                scope,
                project_id,
                milestone_id,
                title,
                description,
                status: req.status.unwrap_or(existing.status),
                due_at,
                position: req.position.unwrap_or(existing.position),
            })
            .await
    }

    /// Deletes a milestone belonging to `project_id`.
    pub async fn delete_milestone(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        milestone_id: MilestoneId,
    ) -> Result<(), AppError> {
        self.repo
            .delete_milestone(Self::access_scope(principal), project_id, milestone_id)
            .await
    }

    // ========================================================================
    // Tasks
    // ========================================================================

    /// Lists tasks in `project_id` with optional status, priority, milestone, assignee, text,
    /// and sort filters (bounded `LIMIT 500`).
    pub async fn list_tasks(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        filter: ListTasksFilter,
    ) -> Result<Vec<TaskSummary>, AppError> {
        let _ = self.get_project(principal, project_id).await?;
        self.repo
            .list_tasks(principal.org_id, project_id, &filter)
            .await
    }

    /// Fetches a single task belonging to `project_id`.
    pub async fn get_task(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        task_id: TaskId,
    ) -> Result<TaskSummary, AppError> {
        self.repo
            .get_task(Self::access_scope(principal), project_id, task_id)
            .await
    }

    /// Creates a new task inside `project_id`, atomically assigning a monotonic `sequence_no`.
    pub async fn create_task(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        req: CreateTaskRequest,
    ) -> Result<TaskSummary, AppError> {
        let scope = Self::access_scope(principal);
        let title = validate_task_title(&req.title)?;
        let description = validate_description(req.description.as_deref().unwrap_or(""))?;
        let assignee_name = sanitize_optional_short_field(req.assignee_name, "assignee_name")?;
        let labels = sanitize_labels(req.labels.unwrap_or_default())?;
        let linked_uris = sanitize_linked_uris(req.linked_uris.unwrap_or_default())?;

        self.repo
            .insert_task(InsertTaskParams {
                scope,
                project_id,
                milestone_id: req.milestone_id,
                title,
                description,
                status: req.status.unwrap_or(TaskStatus::Backlog),
                priority: req.priority.unwrap_or(TaskPriority::Medium),
                assignee_name,
                due_at: req.due_at,
                labels,
                linked_uris,
                position: req.position.unwrap_or(0),
                created_by: principal.user_id,
            })
            .await
    }

    /// Partially updates a task, strictly enforcing `validate_task_transition` when `req.status`
    /// is provided.
    pub async fn update_task(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        task_id: TaskId,
        req: UpdateTaskRequest,
    ) -> Result<TaskSummary, AppError> {
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_task(scope, project_id, task_id).await?;

        let next_status = match req.status {
            Some(target) => {
                validate_task_transition(existing.status, target)?;
                target
            }
            None => existing.status,
        };

        let milestone_id = match req.milestone_id {
            Some(Some(mid)) => {
                self.repo
                    .ensure_milestone_in_project(principal.org_id, project_id, mid)
                    .await?;
                Some(mid)
            }
            Some(None) => None,
            None => existing.milestone_id,
        };

        let title = match req.title {
            Some(raw) => validate_task_title(&raw)?,
            None => existing.title,
        };
        let description = match req.description {
            Some(raw) => validate_description(&raw)?,
            None => existing.description,
        };
        let assignee_name = match req.assignee_name {
            Some(explicit) => sanitize_optional_short_field(explicit, "assignee_name")?,
            None => existing.assignee_name,
        };
        let due_at = match req.due_at {
            Some(explicit) => explicit,
            None => existing.due_at,
        };
        let labels = match req.labels {
            Some(items) => sanitize_labels(items)?,
            None => existing.labels,
        };
        let linked_uris = match req.linked_uris {
            Some(uris) => sanitize_linked_uris(uris)?,
            None => existing.linked_uris,
        };

        self.repo
            .update_task(UpdateTaskParams {
                scope,
                project_id,
                task_id,
                milestone_id,
                title,
                description,
                status: next_status,
                priority: req.priority.unwrap_or(existing.priority),
                assignee_name,
                due_at,
                labels,
                linked_uris,
                position: req.position.unwrap_or(existing.position),
            })
            .await
    }

    /// Transitions a single task to `req.status`, enforcing the task lifecycle state machine.
    pub async fn transition_task(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        task_id: TaskId,
        req: TransitionTaskRequest,
    ) -> Result<TaskSummary, AppError> {
        if let Some(note) = req.note.as_deref() {
            let _ = validate_description(note)?;
        }
        let scope = Self::access_scope(principal);
        let existing = self.repo.get_task(scope, project_id, task_id).await?;
        validate_task_transition(existing.status, req.status)?;

        self.repo
            .update_task(UpdateTaskParams {
                scope,
                project_id,
                task_id,
                milestone_id: existing.milestone_id,
                title: existing.title,
                description: existing.description,
                status: req.status,
                priority: existing.priority,
                assignee_name: existing.assignee_name,
                due_at: existing.due_at,
                labels: existing.labels,
                linked_uris: existing.linked_uris,
                position: existing.position,
            })
            .await
    }

    /// Atomically transitions multiple tasks inside a single PostgreSQL transaction.
    ///
    /// If any task is missing or fails `validate_task_transition`, the entire transaction rolls
    /// back with zero partial updates.
    pub async fn batch_transition_tasks(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        req: BatchTransitionTasksRequest,
    ) -> Result<BatchTransitionTasksResponse, AppError> {
        if let Some(note) = req.note.as_deref() {
            let _ = validate_description(note)?;
        }

        let mut seen = HashSet::new();
        let mut unique_ids = Vec::with_capacity(req.task_ids.len());
        for task_id in req.task_ids {
            if seen.insert(task_id) {
                unique_ids.push(task_id);
            }
        }

        if unique_ids.is_empty() {
            return Err(AppError::BadRequest("task_ids must not be empty".into()));
        }
        if unique_ids.len() > MAX_BATCH_TRANSITION_TASKS {
            return Err(AppError::BadRequest(format!(
                "task_ids exceeds maximum batch size of {MAX_BATCH_TRANSITION_TASKS}"
            )));
        }

        let tasks = self
            .repo
            .batch_transition_tasks(
                Self::access_scope(principal),
                project_id,
                &unique_ids,
                req.status,
            )
            .await?;

        Ok(BatchTransitionTasksResponse {
            updated_count: tasks.len(),
            tasks,
        })
    }

    /// Deletes a task belonging to `project_id`.
    pub async fn delete_task(
        &self,
        principal: &Principal,
        project_id: ProjectId,
        task_id: TaskId,
    ) -> Result<(), AppError> {
        self.repo
            .delete_task(Self::access_scope(principal), project_id, task_id)
            .await
    }

    // ========================================================================
    // Global Search
    // ========================================================================

    /// Searches tasks across title and description using hybrid FTS + `ILIKE` (supporting CJK)
    /// with strict org and space membership isolation.
    pub async fn search_tasks(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: usize,
    ) -> Result<Vec<TaskSummary>, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        self.repo
            .search_tasks(SearchTasksParams {
                scope: Self::access_scope(principal),
                space_id,
                query: trimmed,
                limit: normalize_search_limit(limit),
            })
            .await
    }
}
