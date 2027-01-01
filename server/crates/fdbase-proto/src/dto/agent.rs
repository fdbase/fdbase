//! Unified `core.agent` hub DTOs: Space Super Agent supervisor, isomorphic worker dispatch,
//! mid-session executor hot-switch, transactional rewind, and Needs You aggregator (ADR-0008).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use super::approvals::{ApprovalSummary, TrustCeiling};
use super::chat::{
    AgentDotPriority, ConversationSummary, ExecutorTargetDto, WorkerConversationStatus,
};
use crate::{
    ApprovalId, ConversationId, MessageId, ProviderId, SpaceId, WorkflowId, WorkflowRunId,
    WorkflowRunStatus,
};

/// Maximum number of isomorphic worker conversations dispatched in a single batch.
pub const MAX_SUPERVISOR_DISPATCH_TASKS: usize = 16;

/// Compact Work Capsule summary embedded on the Space Supervisor response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AgentWorkCapsuleDto {
    pub pending_approvals: usize,
    pub running_count: usize,
    pub queued_count: usize,
    pub undelivered_reports: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_task_title: Option<String>,
    pub headline: String,
}

/// Summary of an isomorphic worker sub-conversation owned by a Space Supervisor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkerConversationSummary {
    pub conversation: ConversationSummary,
    pub parent_conversation_id: ConversationId,
    pub status: WorkerConversationStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<ExecutorTargetDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closure_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dot_priority: Option<AgentDotPriority>,
}

/// Response returned by `GET /api/v1/spaces/{space_id}/agent/supervisor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SpaceSupervisorResponse {
    pub space_id: SpaceId,
    pub conversation: ConversationSummary,
    pub active_worker_count: usize,
    pub blocked_worker_count: usize,
    pub workers: Vec<WorkerConversationSummary>,
    pub work_capsule: AgentWorkCapsuleDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dot_priority: Option<AgentDotPriority>,
}

/// Single isolated worker task specification submitted to supervisor dispatch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DispatchSupervisorWorkerTask {
    pub title: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<ExecutorTargetDto>,
}

/// Request payload for `POST /api/v1/spaces/{space_id}/agent/supervisor/dispatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DispatchSupervisorWorkersRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<Uuid>,
    pub tasks: Vec<DispatchSupervisorWorkerTask>,
}

/// Response returned by `POST /api/v1/spaces/{space_id}/agent/supervisor/dispatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DispatchSupervisorWorkersResponse {
    pub space_id: SpaceId,
    pub supervisor_conversation_id: ConversationId,
    pub batch_id: Uuid,
    pub workers: Vec<WorkerConversationSummary>,
}

/// Request payload for `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SwitchExecutorRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compute_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Bounded deterministic Handoff Recap generated when switching executors mid-session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct HandoffRecapDto {
    pub summary_markdown: String,
    pub recent_user_lines: Vec<String>,
    pub open_task_anchors: Vec<String>,
    pub space_memory_pointer: String,
    pub byte_len: usize,
}

/// Response returned by `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/switch-executor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SwitchExecutorResponse {
    pub conversation: ConversationSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_executor: Option<ExecutorTargetDto>,
    pub active_executor: ExecutorTargetDto,
    pub handoff_recap: HandoffRecapDto,
    pub handoff_message_id: MessageId,
}

/// Request payload for `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/rewind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RewindConversationRequest {
    pub target_message_id: MessageId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_draft: Option<String>,
}

/// Response returned by `POST /api/v1/spaces/{space_id}/chat/conversations/{id}/rewind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RewindConversationResponse {
    pub conversation_id: ConversationId,
    pub target_message_id: MessageId,
    pub recalled_content: String,
    pub restored_draft: String,
    pub rewound_message_ids: Vec<MessageId>,
    pub rewound_count: usize,
    pub remaining_message_count: usize,
}

/// Origin subsystem of a pending HITL approval in the Needs You aggregator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NeedsYouApprovalSource {
    Chat,
    Bots,
    Workflows,
    Plan,
    System,
}

/// Enriched pending approval item in `GET /api/v1/spaces/{space_id}/agent/needs-you`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NeedsYouApprovalItem {
    pub approval: ApprovalSummary,
    pub source: NeedsYouApprovalSource,
    pub allow_always_stripped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_ceiling: Option<TrustCeiling>,
}

/// Waiting workflow run surfaced in `GET /api/v1/spaces/{space_id}/agent/needs-you`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NeedsYouWorkflowItem {
    pub run_id: WorkflowRunId,
    pub workflow_id: WorkflowId,
    pub status: WorkflowRunStatus,
    pub trigger_source: String,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_approval_id: Option<ApprovalId>,
}

/// Aggregated Needs You response for a Space (`GET /api/v1/spaces/{space_id}/agent/needs-you`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NeedsYouResponse {
    pub space_id: SpaceId,
    pub total_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dot_priority: Option<AgentDotPriority>,
    pub pending_approvals: Vec<NeedsYouApprovalItem>,
    pub blocked_workers: Vec<WorkerConversationSummary>,
    pub waiting_workflows: Vec<NeedsYouWorkflowItem>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_dot_priority_orders_needs_you_above_failed_above_unread() {
        assert!(AgentDotPriority::NeedsYou > AgentDotPriority::Failed);
        assert!(AgentDotPriority::Failed > AgentDotPriority::Unread);
        assert_eq!(
            AgentDotPriority::highest([
                None,
                Some(AgentDotPriority::Unread),
                Some(AgentDotPriority::Failed),
            ]),
            Some(AgentDotPriority::Failed)
        );
        assert_eq!(
            AgentDotPriority::highest([
                Some(AgentDotPriority::Unread),
                Some(AgentDotPriority::NeedsYou),
                Some(AgentDotPriority::Failed),
            ]),
            Some(AgentDotPriority::NeedsYou)
        );
        assert_eq!(AgentDotPriority::highest([None, None]), None);
    }

    #[test]
    fn dispatch_and_switch_executor_dtos_roundtrip() -> Result<(), serde_json::Error> {
        let dispatch = DispatchSupervisorWorkersRequest {
            batch_id: None,
            tasks: vec![DispatchSupervisorWorkerTask {
                title: "Fix auth".to_string(),
                prompt: "Check token verification".to_string(),
                bot_id: None,
                executor: Some(ExecutorTargetDto {
                    engine: Some("claude".to_string()),
                    compute_node_id: Some("mac-studio".to_string()),
                    project_root: Some("server".to_string()),
                    ..ExecutorTargetDto::default()
                }),
            }],
        };
        let decoded: DispatchSupervisorWorkersRequest =
            serde_json::from_str(&serde_json::to_string(&dispatch)?)?;
        assert_eq!(decoded, dispatch);

        let switch_req: SwitchExecutorRequest = serde_json::from_str(
            r#"{"engine":"codex","model":"o3","compute_node_id":"mac-studio","approval_mode":"ask"}"#,
        )?;
        assert_eq!(switch_req.engine.as_deref(), Some("codex"));
        assert_eq!(switch_req.approval_mode.as_deref(), Some("ask"));
        Ok(())
    }
}
