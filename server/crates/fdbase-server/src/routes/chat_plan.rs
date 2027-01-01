//! Thin HTTP routes for `/plan` version persistence, L1 HITL start-work proposals,
//! and Space-scoped Work Capsule status.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use fdbase_mod_chat::{
    ChatPlanVersion, PlanStatus, ProposalStatus, ProposedWorkTask, WorkCapsuleSummary, WorkPhase,
    WorkTaskRecord,
};
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::{ApprovalStatus, ConversationId, ErrorBody, SpaceId, SpaceRole};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::chat::require_chat_conv_access;
use crate::state::AppState;

/// Single proposed task inside a `/plan` start-work proposal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProposedWorkTaskDto {
    pub task_key: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_task_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
}

impl From<ProposedWorkTask> for ProposedWorkTaskDto {
    fn from(t: ProposedWorkTask) -> Self {
        Self {
            task_key: t.task_key,
            title: t.title,
            after_task_key: t.after_task_key,
            worktree_branch: t.worktree_branch,
        }
    }
}

impl From<ProposedWorkTaskDto> for ProposedWorkTask {
    fn from(dto: ProposedWorkTaskDto) -> Self {
        Self {
            task_key: dto.task_key,
            title: dto.title,
            after_task_key: dto.after_task_key,
            worktree_branch: dto.worktree_branch,
        }
    }
}

/// Lifecycle status of a persisted `/plan` version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatusDto {
    Open,
    Proposed,
    Approved,
    Superseded,
    Archived,
}

impl From<PlanStatus> for PlanStatusDto {
    fn from(status: PlanStatus) -> Self {
        match status {
            PlanStatus::Open => Self::Open,
            PlanStatus::Proposed => Self::Proposed,
            PlanStatus::Approved => Self::Approved,
            PlanStatus::Superseded => Self::Superseded,
            PlanStatus::Archived => Self::Archived,
        }
    }
}

/// Lifecycle status of the L1 HITL `propose_start_work` proposal on a plan version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatusDto {
    None,
    Pending,
    Approved,
    Invalidated,
    Rejected,
}

impl From<ProposalStatus> for ProposalStatusDto {
    fn from(status: ProposalStatus) -> Self {
        match status {
            ProposalStatus::None => Self::None,
            ProposalStatus::Pending => Self::Pending,
            ProposalStatus::Approved => Self::Approved,
            ProposalStatus::Invalidated => Self::Invalidated,
            ProposalStatus::Rejected => Self::Rejected,
        }
    }
}

/// Persisted versioned plan record returned by `/api/v1/conversations/{id}/plan`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChatPlanVersionDto {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub conversation_id: ConversationId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_conversation_id: Option<ConversationId>,
    pub topic: String,
    pub version: i32,
    pub content: String,
    pub status: PlanStatusDto,
    pub plan_open: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<Uuid>,
    pub proposal_status: ProposalStatusDto,
    pub proposed_tasks: Vec<ProposedWorkTaskDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invalidated_reason: Option<String>,
    pub spawned_task_ids: Vec<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<ChatPlanVersion> for ChatPlanVersionDto {
    fn from(p: ChatPlanVersion) -> Self {
        Self {
            id: p.id,
            space_id: p.space_id,
            conversation_id: p.conversation_id,
            parent_conversation_id: p.parent_conversation_id,
            topic: p.topic,
            version: p.version,
            content: p.content,
            status: p.status.into(),
            plan_open: p.plan_open,
            proposal_id: p.proposal_id,
            proposal_status: p.proposal_status.into(),
            proposed_tasks: p.proposed_tasks.into_iter().map(Into::into).collect(),
            invalidated_reason: p.invalidated_reason,
            spawned_task_ids: p.spawned_task_ids,
            created_at: p.created_at,
            updated_at: p.updated_at,
        }
    }
}

/// Response returned by `GET /api/v1/conversations/{id}/plan`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConversationPlanResponse {
    pub conversation_id: ConversationId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<ChatPlanVersionDto>,
}

/// Request payload for `POST /api/v1/conversations/{id}/plan`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SavePlanVersionRequest {
    pub content: String,
}

/// Request payload for `POST /api/v1/conversations/{id}/plan/propose`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ProposePlanStartWorkRequest {
    pub tasks: Vec<ProposedWorkTaskDto>,
}

/// Response returned by `POST /api/v1/conversations/{id}/plan/propose`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ProposePlanStartWorkResponse {
    pub plan: ChatPlanVersionDto,
    pub approval: ApprovalSummary,
}

/// Query parameters for `GET /api/v1/chat/work-capsule`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct WorkCapsuleQuery {
    /// Space ID to summarize active work tasks and pending approvals for.
    pub space_id: SpaceId,
}

/// Execution phase of a background Event Box work task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkPhaseDto {
    Turn,
    Background,
    AwaitingUser,
    AwaitingExternal,
    Settling,
}

impl From<WorkPhase> for WorkPhaseDto {
    fn from(phase: WorkPhase) -> Self {
        match phase {
            WorkPhase::Turn => Self::Turn,
            WorkPhase::Background => Self::Background,
            WorkPhase::AwaitingUser => Self::AwaitingUser,
            WorkPhase::AwaitingExternal => Self::AwaitingExternal,
            WorkPhase::Settling => Self::Settling,
        }
    }
}

/// Compact summary of an active Event Box work task shown in the Work Capsule drawer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkTaskSummaryDto {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub to_bot_id: Uuid,
    pub title: String,
    pub status: String,
    pub phase: WorkPhaseDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_task_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_plan_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_text: Option<String>,
    pub updated_at: DateTime<Utc>,
}

impl From<WorkTaskRecord> for WorkTaskSummaryDto {
    fn from(t: WorkTaskRecord) -> Self {
        Self {
            id: t.id,
            space_id: t.space_id,
            to_bot_id: t.to_bot_id,
            title: t.title,
            status: t.status,
            phase: t.phase.into(),
            after_task_id: t.after_task_id,
            worktree_branch: t.worktree_branch,
            source_plan_id: t.source_plan_id,
            result_text: t.result_text,
            updated_at: t.updated_at,
        }
    }
}

/// 1-line Work Capsule summary metrics displayed above the chat composer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkCapsuleSummaryDto {
    pub pending_approvals: usize,
    pub running_count: usize,
    pub queued_count: usize,
    pub undelivered_reports: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_task_title: Option<String>,
    pub headline: String,
}

impl From<WorkCapsuleSummary> for WorkCapsuleSummaryDto {
    fn from(s: WorkCapsuleSummary) -> Self {
        Self {
            pending_approvals: s.pending_approvals,
            running_count: s.running_count,
            queued_count: s.queued_count,
            undelivered_reports: s.undelivered_reports,
            active_task_title: s.active_task_title,
            headline: s.headline,
        }
    }
}

/// Response returned by `GET /api/v1/chat/work-capsule`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkCapsuleResponse {
    pub space_id: SpaceId,
    pub summary: WorkCapsuleSummaryDto,
    pub tasks: Vec<WorkTaskSummaryDto>,
}

/// Fetches the latest persisted plan version for a conversation (if any).
#[utoipa::path(
    get,
    path = "/api/v1/conversations/{id}/plan",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    responses(
        (status = 200, description = "Latest plan version for the conversation", body = ConversationPlanResponse),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn get_conversation_plan(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
) -> ApiResult<Json<ConversationPlanResponse>> {
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Viewer).await?;
    let plan = services.chat.get_latest_plan(&principal, id).await?;
    Ok(Json(ConversationPlanResponse {
        conversation_id: id,
        plan: plan.map(Into::into),
    }))
}

/// Saves a new versioned Markdown plan (`vN`) for a conversation, superseding prior versions
/// and invalidating any pending `propose_start_work` proposal card.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/plan",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = SavePlanVersionRequest,
    responses(
        (status = 200, description = "Saved plan version", body = ChatPlanVersionDto),
        (status = 400, description = "Invalid plan content", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn save_conversation_plan(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<SavePlanVersionRequest>,
) -> ApiResult<Json<ChatPlanVersionDto>> {
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;
    let saved = services
        .chat
        .save_plan_version(&principal, id, &req.content)
        .await?;
    Ok(Json(saved.into()))
}

/// Creates an L1 HITL `plan.propose_start_work` approval card bound to the latest saved plan.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/plan/propose",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = ProposePlanStartWorkRequest,
    responses(
        (status = 201, description = "Plan start-work proposal and approval created", body = ProposePlanStartWorkResponse),
        (status = 400, description = "Invalid proposed task DAG or missing saved plan", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn propose_plan_start_work(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<ProposePlanStartWorkRequest>,
) -> ApiResult<(StatusCode, Json<ProposePlanStartWorkResponse>)> {
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;
    let tasks: Vec<ProposedWorkTask> = req.tasks.into_iter().map(Into::into).collect();
    let bridge = Arc::clone(&services.chat_bridge);
    let (plan, approval) = services
        .chat
        .propose_start_work(&principal, id, tasks, bridge)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ProposePlanStartWorkResponse {
            plan: plan.into(),
            approval,
        }),
    ))
}

/// Returns the Space-scoped 1-line Work Capsule summary and active Event Box work tasks.
#[utoipa::path(
    get,
    path = "/api/v1/chat/work-capsule",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(WorkCapsuleQuery),
    responses(
        (status = 200, description = "Work Capsule status for the space", body = WorkCapsuleResponse),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_work_capsule(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<WorkCapsuleQuery>,
) -> ApiResult<Json<WorkCapsuleResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let pending_approvals = services
        .core
        .approvals
        .list_approvals(
            &principal,
            Some(query.space_id),
            Some(ApprovalStatus::Pending),
        )
        .await?
        .len();
    let tasks = services
        .chat
        .list_active_work_tasks(&principal, query.space_id)
        .await?;
    let summary = fdbase_mod_chat::service::summarize_work_capsule(&tasks, pending_approvals);

    Ok(Json(WorkCapsuleResponse {
        space_id: query.space_id,
        summary: summary.into(),
        tasks: tasks.into_iter().map(Into::into).collect(),
    }))
}

/// Mounts Plan & Work Capsule routes onto the chat router.
pub(super) fn router() -> axum::Router<AppState> {
    use axum::routing::{get, post};

    axum::Router::new()
        .route(
            "/api/v1/conversations/{id}/plan",
            get(get_conversation_plan).post(save_conversation_plan),
        )
        .route(
            "/api/v1/conversations/{id}/plan/propose",
            post(propose_plan_start_work),
        )
        .route("/api/v1/chat/work-capsule", get(get_work_capsule))
}

#[cfg(test)]
mod tests {
    #[test]
    fn migration_0046_chat_indexes_is_expand_only_and_idempotent() {
        let sql = include_str!("../../../../migrations/0046_chat_indexes.sql");
        for expected in [
            "CREATE INDEX IF NOT EXISTS idx_messages_org_space_created_active",
            "ON messages (org_id, space_id, created_at DESC)",
            "CREATE INDEX IF NOT EXISTS idx_messages_content_fts_active",
            "USING GIN (to_tsvector('simple', content))",
            "CREATE INDEX IF NOT EXISTS idx_messages_compaction_active",
            "WHERE metadata_json ? 'compaction' AND rewound_at IS NULL",
            "CREATE INDEX IF NOT EXISTS idx_approvals_conversation_status_created",
            "ON approvals (conversation_id, status, created_at DESC)",
            "GREATEST(current_schema_version, 46)",
        ] {
            assert!(
                sql.contains(expected),
                "0046_chat_indexes.sql missing expected clause: {expected}"
            );
        }
        assert!(
            !sql.to_ascii_uppercase().contains("DROP "),
            "0046_chat_indexes.sql must be strictly Expand-only"
        );
    }
}
