//! Workflows (`core.workflows`) DTOs: persisted workflow definitions, DAG step specs,
//! checkpointed run state, step runs, trigger requests, cancel/retry, and HITL resume requests.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalId, OrgId, SpaceId, UserId, WorkflowId, WorkflowRunId, WorkflowRunStatus,
    WorkflowStepKind, WorkflowStepRunId, WorkflowStepStatus, WorkflowTriggerKind,
};

const fn default_workflow_version() -> i32 {
    1
}

/// Declarative specification of a single step within a persisted workflow definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkflowStepSpec {
    pub step_key: String,
    pub name: String,
    pub kind: WorkflowStepKind,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub requires_approval: bool,
    #[serde(default)]
    pub config_json: serde_json::Value,
    /// Optional branch guard controlling whether this step executes or is skipped.
    /// Supports `{"step": "check", "branch": "true"}`, `{"step": "check", "matched": true}`,
    /// `{"field": "...", "eq": ...}`, or `{"all": [...]}` / `{"any": [...]}` / `{"not": {...}}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<serde_json::Value>,
    /// Optional per-step execution timeout in seconds (`1..=3600`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    /// Optional maximum automatic retries on transient step failure (`0..=5`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    /// When true, step failure does not abort the run and this step can run even if an
    /// upstream dependency was skipped or failed (e.g. diamond branch fan-in joins).
    #[serde(default)]
    pub continue_on_error: bool,
}

/// Public summary of a persisted workflow definition.
///
/// Plaintext webhook secrets are never serialized into this DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkflowDefinitionSummary {
    pub id: WorkflowId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub name: String,
    pub description: String,
    pub trigger_kind: WorkflowTriggerKind,
    pub trigger_config_json: serde_json::Value,
    pub steps: Vec<WorkflowStepSpec>,
    pub enabled: bool,
    pub has_webhook_secret: bool,
    pub version: i32,
    #[serde(default)]
    pub next_run_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_run_at: Option<DateTime<Utc>>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new workflow definition in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateWorkflowRequest {
    pub space_id: SpaceId,
    pub name: String,
    pub description: Option<String>,
    pub trigger_kind: Option<WorkflowTriggerKind>,
    pub trigger_config_json: Option<serde_json::Value>,
    #[serde(default)]
    pub steps: Vec<WorkflowStepSpec>,
    pub enabled: Option<bool>,
    pub webhook_secret: Option<String>,
}

/// Request payload to update an existing workflow definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateWorkflowRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub trigger_kind: Option<WorkflowTriggerKind>,
    pub trigger_config_json: Option<serde_json::Value>,
    pub steps: Option<Vec<WorkflowStepSpec>>,
    pub enabled: Option<bool>,
    pub webhook_secret: Option<String>,
}

/// Persisted checkpoint state for a single step execution within a workflow run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkflowStepRunSummary {
    pub id: WorkflowStepRunId,
    pub run_id: WorkflowRunId,
    pub step_key: String,
    pub step_name: String,
    pub kind: WorkflowStepKind,
    #[serde(default)]
    pub step_order: i32,
    pub status: WorkflowStepStatus,
    pub attempt_count: i32,
    pub input_json: serde_json::Value,
    pub output_json: serde_json::Value,
    pub error_message: Option<String>,
    pub approval_id: Option<ApprovalId>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Persisted checkpoint state for a top-level workflow execution run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkflowRunSummary {
    pub id: WorkflowRunId,
    pub workflow_id: WorkflowId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_kind: WorkflowTriggerKind,
    pub status: WorkflowRunStatus,
    #[serde(default = "default_workflow_version")]
    pub workflow_version: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub input_json: serde_json::Value,
    pub output_json: serde_json::Value,
    #[serde(default)]
    pub checkpoint_json: serde_json::Value,
    pub current_step_key: Option<String>,
    pub waiting_approval_id: Option<ApprovalId>,
    pub error_message: Option<String>,
    pub triggered_by: Option<UserId>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Detailed view of a workflow run along with its per-step checkpoint runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkflowRunDetail {
    pub run: WorkflowRunSummary,
    pub steps: Vec<WorkflowStepRunSummary>,
}

/// Request payload to manually or programmatically trigger a workflow run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerWorkflowRequest {
    #[serde(default)]
    pub input_json: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
}

/// Request payload to resume a paused or waiting-approval workflow run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ResumeWorkflowRequest {
    pub step_run_id: Option<WorkflowStepRunId>,
    pub approved: Option<bool>,
    pub note: Option<String>,
}

/// Request payload to cancel an active (`pending`, `running`, or `waiting_approval`) workflow run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CancelWorkflowRunRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Request payload to retry a `failed` or `cancelled` workflow run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RetryWorkflowRunRequest {
    /// When true, resets all steps and re-runs from the first step; when false (default),
    /// preserves already-succeeded steps and retries from the failed/cancelled checkpoint.
    #[serde(default)]
    pub from_scratch: bool,
}
