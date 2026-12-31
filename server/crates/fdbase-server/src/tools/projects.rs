//! Built-in Projects agent tools wired in `fdbase-server`.

use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_ext::{BoxFuture, FdbUri, ToolHandler};
use fdbase_mod_projects::{ListTasksFilter, ProjectsService, TaskSortOrder};
use fdbase_proto::dto::projects::{BatchTransitionTasksRequest, CreateTaskRequest};
use fdbase_proto::{
    AppError, MilestoneId, Principal, ProjectId, SpaceId, TaskId, TaskPriority, TaskStatus,
    ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};

const DEFAULT_PROJECTS_TOOL_LIMIT: usize = 50;
const MAX_PROJECTS_TOOL_LIMIT: usize = 200;

fn parse_rfc3339_arg(args: &Value, key: &str) -> Result<Option<DateTime<Utc>>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let raw = val.as_str().ok_or_else(|| {
        AppError::BadRequest(format!("'{key}' must be an RFC 3339 timestamp string"))
    })?;
    let parsed = DateTime::parse_from_rfc3339(raw)
        .map_err(|err| AppError::BadRequest(format!("invalid RFC 3339 '{key}': {err}")))?;
    Ok(Some(parsed.with_timezone(&Utc)))
}

fn parse_string_vec_arg(args: &Value, key: &str) -> Result<Option<Vec<String>>, AppError> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val
        .as_array()
        .ok_or_else(|| AppError::BadRequest(format!("'{key}' must be an array of strings")))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| AppError::BadRequest(format!("'{key}' items must be strings")))?;
        out.push(s.to_string());
    }
    Ok(Some(out))
}

fn parse_optional_enum<T: serde::de::DeserializeOwned>(
    args: &Value,
    key: &str,
) -> Result<Option<T>, AppError> {
    match args.get(key) {
        Some(v) if !v.is_null() => {
            let parsed = serde_json::from_value::<T>(v.clone())
                .map_err(|err| AppError::BadRequest(format!("invalid '{key}': {err}")))?;
            Ok(Some(parsed))
        }
        _ => Ok(None),
    }
}

// ============================================================================
// 10. projects_list_tasks (ReadOnly)
// ============================================================================

pub(super) struct ProjectsListTasksTool {
    projects: Arc<ProjectsService>,
}

impl ProjectsListTasksTool {
    pub(super) const fn new(projects: Arc<ProjectsService>) -> Self {
        Self { projects }
    }
}

impl ToolHandler for ProjectsListTasksTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "projects_list_tasks".to_string(),
            module_id: "projects".to_string(),
            description: "List and filter project tasks within the current space.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "project_id": { "type": "string", "format": "uuid", "description": "Optional project ID filter" },
                    "status": { "type": "string", "enum": ["backlog", "todo", "in_progress", "in_review", "done", "cancelled"] },
                    "priority": { "type": "string", "enum": ["low", "medium", "high", "urgent"] },
                    "assignee": { "type": "string", "description": "Optional assignee display name filter" },
                    "q": { "type": "string", "description": "Optional search query across task title, description, and assignee" },
                    "sort": { "type": "string", "enum": ["position", "priority", "due_at", "updated_at"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let projects = Arc::clone(&self.projects);
        Box::pin(async move {
            let status = parse_optional_enum::<TaskStatus>(&args, "status")?;
            let priority = parse_optional_enum::<TaskPriority>(&args, "priority")?;
            let sort = parse_optional_enum::<TaskSortOrder>(&args, "sort")?.unwrap_or_default();
            let assignee = args
                .get("assignee")
                .or_else(|| args.get("assignee_name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let query = args
                .get("q")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(DEFAULT_PROJECTS_TOOL_LIMIT)
                .clamp(1, MAX_PROJECTS_TOOL_LIMIT);

            let filter = ListTasksFilter {
                status,
                priority,
                milestone_id: None,
                assignee,
                query,
                sort,
            };

            let tasks = match args.get("project_id").and_then(Value::as_str) {
                Some(raw_id) => {
                    let project_id = ProjectId::from_str(raw_id).map_err(|err| {
                        AppError::BadRequest(format!("invalid project_id: {err}"))
                    })?;
                    let project = projects.get_project(principal, project_id).await?;
                    if project.space_id != space_id {
                        return Err(AppError::Forbidden(format!(
                            "project '{project_id}' does not belong to space '{space_id}'"
                        )));
                    }
                    projects
                        .list_tasks(principal, project_id, filter)
                        .await?
                        .into_iter()
                        .take(limit)
                        .collect::<Vec<_>>()
                }
                None => {
                    let space_projects = projects
                        .list_projects(principal, Some(space_id), None)
                        .await?;
                    let mut collected = Vec::new();
                    for proj in space_projects {
                        if collected.len() >= limit {
                            break;
                        }
                        let mut proj_tasks = projects
                            .list_tasks(principal, proj.id, filter.clone())
                            .await?;
                        let remaining = limit - collected.len();
                        proj_tasks.truncate(remaining);
                        collected.extend(proj_tasks);
                    }
                    collected
                }
            };

            let mut items = Vec::with_capacity(tasks.len());
            for t in &tasks {
                let uri = FdbUri::new(t.space_id, "projects", "task", t.id.to_string(), None)?
                    .to_string();
                items.push(json!({
                    "uri": uri,
                    "task_id": t.id,
                    "project_id": t.project_id,
                    "milestone_id": t.milestone_id,
                    "sequence_no": t.sequence_no,
                    "title": t.title,
                    "status": t.status,
                    "priority": t.priority,
                    "assignee_name": t.assignee_name,
                    "due_at": t.due_at,
                    "labels": t.labels,
                }));
            }

            Ok(ToolExecutionOutput {
                tool_name: "projects_list_tasks".to_string(),
                ok: true,
                summary: format!("Found {} project task(s)", items.len()),
                result_json: json!({
                    "space_id": space_id,
                    "tasks": items,
                }),
            })
        })
    }
}

// ============================================================================
// 11. projects_create_task (WriteRequiresApproval)
// ============================================================================

pub(super) struct ProjectsCreateTaskTool {
    projects: Arc<ProjectsService>,
}

impl ProjectsCreateTaskTool {
    pub(super) const fn new(projects: Arc<ProjectsService>) -> Self {
        Self { projects }
    }
}

impl ToolHandler for ProjectsCreateTaskTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "projects_create_task".to_string(),
            module_id: "projects".to_string(),
            description:
                "Create a new task in a project within the current space (requires HITL approval)."
                    .to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["project_id", "title"],
                "properties": {
                    "project_id": { "type": "string", "format": "uuid", "description": "Target project ID" },
                    "milestone_id": { "type": "string", "format": "uuid", "description": "Optional milestone ID" },
                    "title": { "type": "string", "description": "Task title" },
                    "description": { "type": "string", "description": "Optional task description" },
                    "status": { "type": "string", "enum": ["backlog", "todo", "in_progress", "in_review", "done", "cancelled"] },
                    "priority": { "type": "string", "enum": ["low", "medium", "high", "urgent"] },
                    "assignee_name": { "type": "string", "description": "Optional assignee display name" },
                    "due_at": { "type": "string", "format": "date-time", "description": "Optional due timestamp (RFC 3339)" },
                    "labels": { "type": "array", "items": { "type": "string" } },
                    "linked_uris": { "type": "array", "items": { "type": "string" } }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let projects = Arc::clone(&self.projects);
        Box::pin(async move {
            let project_id_raw =
                args.get("project_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest(
                            "projects_create_task requires a 'project_id' UUID string".into(),
                        )
                    })?;
            let project_id = ProjectId::from_str(project_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid project_id: {err}")))?;

            let title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "projects_create_task requires a non-empty 'title' string".into(),
                    )
                })?
                .to_string();

            let project = projects.get_project(principal, project_id).await?;
            if project.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "project '{project_id}' does not belong to space '{space_id}'"
                )));
            }

            let milestone_id =
                match args.get("milestone_id").and_then(Value::as_str) {
                    Some(raw) => Some(MilestoneId::from_str(raw).map_err(|err| {
                        AppError::BadRequest(format!("invalid milestone_id: {err}"))
                    })?),
                    None => None,
                };

            let req = CreateTaskRequest {
                milestone_id,
                title,
                description: args
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                status: parse_optional_enum::<TaskStatus>(&args, "status")?,
                priority: parse_optional_enum::<TaskPriority>(&args, "priority")?,
                assignee_name: args
                    .get("assignee_name")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                due_at: parse_rfc3339_arg(&args, "due_at")?,
                labels: parse_string_vec_arg(&args, "labels")?,
                linked_uris: parse_string_vec_arg(&args, "linked_uris")?,
                position: None,
            };

            let task = projects.create_task(principal, project_id, req).await?;
            let uri = FdbUri::new(task.space_id, "projects", "task", task.id.to_string(), None)?
                .to_string();

            Ok(ToolExecutionOutput {
                tool_name: "projects_create_task".to_string(),
                ok: true,
                summary: format!(
                    "Created task '{}-{}' ({}) in project '{}'",
                    project.key, task.sequence_no, task.title, project.name
                ),
                result_json: json!({
                    "uri": uri,
                    "task": task,
                }),
            })
        })
    }
}

// ============================================================================
// 12. projects_batch_transition_tasks (WriteRequiresApproval)
// ============================================================================

pub(super) struct ProjectsBatchTransitionTasksTool {
    projects: Arc<ProjectsService>,
}

impl ProjectsBatchTransitionTasksTool {
    pub(super) const fn new(projects: Arc<ProjectsService>) -> Self {
        Self { projects }
    }
}

impl ToolHandler for ProjectsBatchTransitionTasksTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "projects_batch_transition_tasks".to_string(),
            module_id: "projects".to_string(),
            description: "Atomically transition multiple tasks in a project to a target status (requires HITL approval).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["project_id", "task_ids", "status"],
                "properties": {
                    "project_id": { "type": "string", "format": "uuid", "description": "Target project ID" },
                    "task_ids": {
                        "type": "array",
                        "minItems": 1,
                        "items": { "type": "string", "format": "uuid" },
                        "description": "Task IDs to transition atomically"
                    },
                    "status": { "type": "string", "enum": ["backlog", "todo", "in_progress", "in_review", "done", "cancelled"] },
                    "note": { "type": "string", "description": "Optional transition note" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let projects = Arc::clone(&self.projects);
        Box::pin(async move {
            let project_id_raw =
                args.get("project_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        AppError::BadRequest(
                            "projects_batch_transition_tasks requires a 'project_id' UUID string"
                                .into(),
                        )
                    })?;
            let project_id = ProjectId::from_str(project_id_raw)
                .map_err(|err| AppError::BadRequest(format!("invalid project_id: {err}")))?;

            let project = projects.get_project(principal, project_id).await?;
            if project.space_id != space_id {
                return Err(AppError::Forbidden(format!(
                    "project '{project_id}' does not belong to space '{space_id}'"
                )));
            }

            let raw_ids = args
                .get("task_ids")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "projects_batch_transition_tasks requires a non-empty 'task_ids' array"
                            .into(),
                    )
                })?;
            let mut task_ids = Vec::with_capacity(raw_ids.len());
            for item in raw_ids {
                let raw = item.as_str().ok_or_else(|| {
                    AppError::BadRequest("'task_ids' items must be UUID strings".into())
                })?;
                let tid = TaskId::from_str(raw).map_err(|err| {
                    AppError::BadRequest(format!("invalid task_id '{raw}': {err}"))
                })?;
                task_ids.push(tid);
            }

            let status = parse_optional_enum::<TaskStatus>(&args, "status")?.ok_or_else(|| {
                AppError::BadRequest("projects_batch_transition_tasks requires 'status'".into())
            })?;
            let note = args.get("note").and_then(Value::as_str).map(str::to_string);

            let res = projects
                .batch_transition_tasks(
                    principal,
                    project_id,
                    BatchTransitionTasksRequest {
                        task_ids,
                        status,
                        note,
                    },
                )
                .await?;

            Ok(ToolExecutionOutput {
                tool_name: "projects_batch_transition_tasks".to_string(),
                ok: true,
                summary: format!(
                    "Transitioned {} task(s) in project '{}'",
                    res.updated_count, project.name
                ),
                result_json: json!({
                    "project_id": project_id,
                    "updated_count": res.updated_count,
                    "tasks": res.tasks,
                }),
            })
        })
    }
}
