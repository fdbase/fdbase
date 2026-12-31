//! Projects, milestones, tasks, and strongly-typed task transition HTTP routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_projects::{ListTasksFilter, TaskSortOrder};
use fdbase_proto::dto::plugins::CORE_PLUGIN_PROJECTS;
use fdbase_proto::dto::projects::{
    BatchTransitionTasksRequest, BatchTransitionTasksResponse, CreateMilestoneRequest,
    CreateProjectRequest, CreateTaskRequest, MilestoneSummary, ProjectDetail, ProjectSummary,
    TaskSummary, TransitionTaskRequest, UpdateMilestoneRequest, UpdateProjectRequest,
    UpdateTaskRequest,
};
use fdbase_proto::{
    AppError, ErrorBody, MilestoneId, Principal, ProjectId, ProjectStatus, SpaceId, SpaceRole,
    TaskId, TaskPriority, TaskStatus,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/projects`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListProjectsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional project status filter.
    pub status: Option<ProjectStatus>,
}

/// Query parameters for `GET /api/v1/projects/{id}/tasks`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListTasksQuery {
    /// Optional task status filter.
    pub status: Option<TaskStatus>,
    /// Optional task priority filter.
    pub priority: Option<TaskPriority>,
    /// Optional milestone ID filter.
    pub milestone_id: Option<MilestoneId>,
    /// Optional assignee display name filter.
    pub assignee: Option<String>,
    /// Optional assignee display name filter alias used by Web UI clients.
    pub assignee_name: Option<String>,
    /// Optional title/description/assignee substring search query.
    pub q: Option<String>,
    /// Optional task sort order (`position`, `priority`, `due_at`, `updated_at`).
    pub sort: Option<TaskSortOrder>,
}

async fn load_project_and_authorize(
    services: &RuntimeServices,
    principal: &Principal,
    project_id: ProjectId,
    required_role: SpaceRole,
) -> Result<ProjectSummary, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_PROJECTS)
        .await?;
    let project = services.projects.get_project(principal, project_id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(project.space_id),
            CORE_PLUGIN_PROJECTS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, project.space_id, required_role)
        .await?;
    Ok(project)
}

/// Lists projects in the caller's organization, optionally filtered by space or status.
#[utoipa::path(
    get,
    path = "/api/v1/projects",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(ListProjectsQuery),
    responses(
        (status = 200, description = "Project summaries", body = [ProjectSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_projects(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListProjectsQuery>,
) -> ApiResult<Json<Vec<ProjectSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_PROJECTS)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let mut items = services
        .projects
        .list_projects(&principal, query.space_id, query.status)
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_PROJECTS)
            .await?;
        if !disabled_spaces.is_empty() {
            items.retain(|p| !disabled_spaces.contains(&p.space_id));
        }
    }
    Ok(Json(items))
}

/// Creates a new project within a space.
#[utoipa::path(
    post,
    path = "/api/v1/projects",
    tag = "Projects",
    security(("bearer_auth" = [])),
    request_body = CreateProjectRequest,
    responses(
        (status = 201, description = "Project created", body = ProjectSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Duplicate project key in space", body = ErrorBody)
    )
)]
pub async fn create_project(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateProjectRequest>,
) -> ApiResult<(StatusCode, Json<ProjectSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_PROJECTS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;
    let project = services.projects.create_project(&principal, req).await?;

    let target_id = project.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(project.space_id),
            Some(principal.user_id),
            "projects.create",
            "project",
            Some(&target_id),
            json!({
                "key": project.key,
                "name": project.name,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(project)))
}

/// Fetches a project with all its milestones and tasks.
#[utoipa::path(
    get,
    path = "/api/v1/projects/{id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    responses(
        (status = 200, description = "Project detail", body = ProjectDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_project(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
) -> ApiResult<Json<ProjectDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_PROJECTS)
        .await?;
    let detail = services.projects.get_project_detail(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(detail.project.space_id),
            CORE_PLUGIN_PROJECTS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, detail.project.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(detail))
}

/// Partially updates an existing project.
#[utoipa::path(
    patch,
    path = "/api/v1/projects/{id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    request_body = UpdateProjectRequest,
    responses(
        (status = 200, description = "Project updated", body = ProjectSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_project(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
    Json(req): Json<UpdateProjectRequest>,
) -> ApiResult<Json<ProjectSummary>> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let updated = services
        .projects
        .update_project(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes a project and all of its milestones and tasks.
#[utoipa::path(
    delete,
    path = "/api/v1/projects/{id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    responses(
        (status = 204, description = "Project deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_project(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let space_id = services.projects.delete_project(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "projects.delete",
            "project",
            Some(&target_id),
            json!({ "key": existing.key, "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Creates a new milestone inside a project.
#[utoipa::path(
    post,
    path = "/api/v1/projects/{id}/milestones",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    request_body = CreateMilestoneRequest,
    responses(
        (status = 201, description = "Milestone created", body = MilestoneSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_milestone(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
    Json(req): Json<CreateMilestoneRequest>,
) -> ApiResult<(StatusCode, Json<MilestoneSummary>)> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let milestone = services
        .projects
        .create_milestone(&principal, id, req)
        .await?;

    let target_id = milestone.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(milestone.space_id),
            Some(principal.user_id),
            "projects.milestone.create",
            "project_milestone",
            Some(&target_id),
            json!({
                "project_id": milestone.project_id,
                "title": milestone.title,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(milestone)))
}

/// Partially updates a milestone inside a project.
#[utoipa::path(
    patch,
    path = "/api/v1/projects/{id}/milestones/{milestone_id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ("milestone_id" = MilestoneId, Path, description = "Milestone ID")
    ),
    request_body = UpdateMilestoneRequest,
    responses(
        (status = 200, description = "Milestone updated", body = MilestoneSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or milestone not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_milestone(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, milestone_id)): Path<(ProjectId, MilestoneId)>,
    Json(req): Json<UpdateMilestoneRequest>,
) -> ApiResult<Json<MilestoneSummary>> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let updated = services
        .projects
        .update_milestone(&principal, id, milestone_id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes a milestone from a project.
#[utoipa::path(
    delete,
    path = "/api/v1/projects/{id}/milestones/{milestone_id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ("milestone_id" = MilestoneId, Path, description = "Milestone ID")
    ),
    responses(
        (status = 204, description = "Milestone deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or milestone not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_milestone(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, milestone_id)): Path<(ProjectId, MilestoneId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    services
        .projects
        .delete_milestone(&principal, id, milestone_id)
        .await?;

    let target_id = milestone_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "projects.milestone.delete",
            "project_milestone",
            Some(&target_id),
            json!({ "project_id": id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Lists tasks within a project with optional filters and sort order.
#[utoipa::path(
    get,
    path = "/api/v1/projects/{id}/tasks",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ListTasksQuery
    ),
    responses(
        (status = 200, description = "Project tasks", body = [TaskSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_tasks(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
    Query(query): Query<ListTasksQuery>,
) -> ApiResult<Json<Vec<TaskSummary>>> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Viewer).await?;
    let filter = ListTasksFilter {
        status: query.status,
        priority: query.priority,
        milestone_id: query.milestone_id,
        assignee: query.assignee.or(query.assignee_name),
        query: query.q,
        sort: query.sort.unwrap_or_default(),
    };
    let tasks = services.projects.list_tasks(&principal, id, filter).await?;
    Ok(Json(tasks))
}

/// Creates a new task inside a project.
#[utoipa::path(
    post,
    path = "/api/v1/projects/{id}/tasks",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    request_body = CreateTaskRequest,
    responses(
        (status = 201, description = "Task created", body = TaskSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or milestone not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
    Json(req): Json<CreateTaskRequest>,
) -> ApiResult<(StatusCode, Json<TaskSummary>)> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let task = services.projects.create_task(&principal, id, req).await?;

    let target_id = task.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(task.space_id),
            Some(principal.user_id),
            "projects.task.create",
            "project_task",
            Some(&target_id),
            json!({
                "project_id": task.project_id,
                "sequence_no": task.sequence_no,
                "title": task.title,
                "status": task.status,
                "priority": task.priority,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(task)))
}

/// Partially updates a task inside a project.
#[utoipa::path(
    patch,
    path = "/api/v1/projects/{id}/tasks/{task_id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ("task_id" = TaskId, Path, description = "Task ID")
    ),
    request_body = UpdateTaskRequest,
    responses(
        (status = 200, description = "Task updated", body = TaskSummary),
        (status = 400, description = "Invalid input or forbidden status transition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or task not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, task_id)): Path<(ProjectId, TaskId)>,
    Json(req): Json<UpdateTaskRequest>,
) -> ApiResult<Json<TaskSummary>> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let updated = services
        .projects
        .update_task(&principal, id, task_id, req)
        .await?;
    Ok(Json(updated))
}

/// Transitions a single task to a new lifecycle status using the validated state machine.
#[utoipa::path(
    post,
    path = "/api/v1/projects/{id}/tasks/{task_id}/transition",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ("task_id" = TaskId, Path, description = "Task ID")
    ),
    request_body = TransitionTaskRequest,
    responses(
        (status = 200, description = "Task transitioned", body = TaskSummary),
        (status = 400, description = "Forbidden status transition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or task not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn transition_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, task_id)): Path<(ProjectId, TaskId)>,
    Json(req): Json<TransitionTaskRequest>,
) -> ApiResult<Json<TaskSummary>> {
    let services = state.require_services()?;
    let _existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let note = req.note.clone();
    let updated = services
        .projects
        .transition_task(&principal, id, task_id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "projects.task.transition",
            "project_task",
            Some(&target_id),
            json!({
                "project_id": updated.project_id,
                "status": updated.status,
                "note": note,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Atomically transitions multiple tasks inside a project to a target status.
#[utoipa::path(
    post,
    path = "/api/v1/projects/{id}/tasks/batch-transition",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(("id" = ProjectId, Path, description = "Project ID")),
    request_body = BatchTransitionTasksRequest,
    responses(
        (status = 200, description = "Tasks transitioned", body = BatchTransitionTasksResponse),
        (status = 400, description = "Invalid input or forbidden status transition (rolled back)", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or task not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn batch_transition_tasks(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ProjectId>,
    Json(req): Json<BatchTransitionTasksRequest>,
) -> ApiResult<Json<BatchTransitionTasksResponse>> {
    let services = state.require_services()?;
    let existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    let target_status = req.status;
    let note = req.note.clone();
    let res = services
        .projects
        .batch_transition_tasks(&principal, id, req)
        .await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "projects.task.batch_transition",
            "project",
            Some(&target_id),
            json!({
                "updated_count": res.updated_count,
                "status": target_status,
                "note": note,
            }),
            None,
        )
        .await;

    Ok(Json(res))
}

/// Deletes a task from a project.
#[utoipa::path(
    delete,
    path = "/api/v1/projects/{id}/tasks/{task_id}",
    tag = "Projects",
    security(("bearer_auth" = [])),
    params(
        ("id" = ProjectId, Path, description = "Project ID"),
        ("task_id" = TaskId, Path, description = "Task ID")
    ),
    responses(
        (status = 204, description = "Task deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Project or task not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, task_id)): Path<(ProjectId, TaskId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = load_project_and_authorize(services, &principal, id, SpaceRole::Editor).await?;
    services
        .projects
        .delete_task(&principal, id, task_id)
        .await?;

    let target_id = task_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "projects.task.delete",
            "project_task",
            Some(&target_id),
            json!({ "project_id": id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}
