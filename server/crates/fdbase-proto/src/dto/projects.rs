//! Project, milestone, task, and state-transition DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{
    MilestoneId, MilestoneStatus, OrgId, ProjectId, ProjectStatus, SpaceId, TaskId, TaskPriority,
    TaskStatus, UserId,
};

/// Distinguishes between an omitted JSON field (`None`), an explicit `null` (`Some(None)`),
/// and a concrete value (`Some(Some(v))`) for nullable PATCH fields.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Summary view of a project within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProjectSummary {
    pub id: ProjectId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub key: String,
    pub name: String,
    pub description: String,
    pub status: ProjectStatus,
    pub lead_name: Option<String>,
    pub color: String,
    pub milestone_count: i64,
    pub task_count: i64,
    pub done_task_count: i64,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new project in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateProjectRequest {
    pub space_id: SpaceId,
    pub key: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub lead_name: Option<String>,
    pub color: Option<String>,
}

/// Request payload to partially update a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateProjectRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub status: Option<ProjectStatus>,
    pub lead_name: Option<String>,
    pub color: Option<String>,
}

/// Summary view of a project milestone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MilestoneSummary {
    pub id: MilestoneId,
    pub project_id: ProjectId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub description: String,
    pub status: MilestoneStatus,
    pub due_at: Option<DateTime<Utc>>,
    pub task_count: i64,
    pub done_task_count: i64,
    pub position: i32,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a milestone within a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateMilestoneRequest {
    pub title: String,
    pub description: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub position: Option<i32>,
}

/// Request payload to partially update a project milestone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMilestoneRequest {
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<MilestoneStatus>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<DateTime<Utc>>, nullable = true)]
    pub due_at: Option<Option<DateTime<Utc>>>,
    pub position: Option<i32>,
}

/// Summary view of a project task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TaskSummary {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub milestone_id: Option<MilestoneId>,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub sequence_no: i32,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub priority: TaskPriority,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub labels: Vec<String>,
    pub linked_uris: Vec<String>,
    pub position: i32,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a task within a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateTaskRequest {
    pub milestone_id: Option<MilestoneId>,
    pub title: String,
    pub description: Option<String>,
    pub status: Option<TaskStatus>,
    pub priority: Option<TaskPriority>,
    pub assignee_name: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub labels: Option<Vec<String>>,
    pub linked_uris: Option<Vec<String>>,
    pub position: Option<i32>,
}

/// Request payload to partially update a project task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateTaskRequest {
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<MilestoneId>, nullable = true)]
    pub milestone_id: Option<Option<MilestoneId>>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<TaskStatus>,
    pub priority: Option<TaskPriority>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub assignee_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<DateTime<Utc>>, nullable = true)]
    pub due_at: Option<Option<DateTime<Utc>>>,
    pub labels: Option<Vec<String>>,
    pub linked_uris: Option<Vec<String>>,
    pub position: Option<i32>,
}

/// Request payload to transition a single task to a new lifecycle status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TransitionTaskRequest {
    pub status: TaskStatus,
    pub note: Option<String>,
}

/// Request payload to transition multiple tasks to a target lifecycle status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchTransitionTasksRequest {
    pub task_ids: Vec<TaskId>,
    pub status: TaskStatus,
    pub note: Option<String>,
}

/// Result summary of a batch task status transition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchTransitionTasksResponse {
    pub updated_count: usize,
    pub tasks: Vec<TaskSummary>,
}

/// Full project detail payload including milestones and tasks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProjectDetail {
    pub project: ProjectSummary,
    pub milestones: Vec<MilestoneSummary>,
    pub tasks: Vec<TaskSummary>,
}
