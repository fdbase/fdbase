//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Built-in MemoryHub dreamer runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use chrono::{DateTime, Utc};
use fdbase_ext::{DreamProposalAction, SpaceGovernanceTier};
use fdbase_mod_memory_dreamer::{
    DreamAction, DreamProposalDraft, DreamProposalRecord, DreamRunRecord, DreamRunStatus,
};
use fdbase_proto::{AppError, SpaceId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

/// Query parameters for `GET /api/v1/spaces/{space_id}/memory/dream-runs`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListDreamRunsQuery {
    pub limit: Option<i64>,
}

/// Proposal view inside a dream run response (aligned with `useMemoryHub.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryDreamProposalView {
    pub id: Uuid,
    pub run_id: Uuid,
    pub action: String,
    pub target_entry_id: Option<Uuid>,
    pub content: String,
    pub summary_line: Option<String>,
    pub kind: Option<String>,
    pub tier: Option<String>,
    pub topic_path: Option<String>,
    pub source_uri: Option<String>,
    pub verbatim_quote: String,
    pub status: String,
    pub reason: Option<String>,
}

/// Dream run view returned by `GET /api/v1/spaces/{space_id}/memory/dream-runs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryDreamRunView {
    pub id: Uuid,
    pub space_id: SpaceId,
    pub trigger_reason: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    pub applied_count: i32,
    pub proposed_count: i32,
    pub rejected_count: i32,
    pub trip_reason: Option<String>,
    pub approval_id: Option<Uuid>,
    pub undo_applied_at: Option<DateTime<Utc>>,
    pub proposals: Vec<MemoryDreamProposalView>,
}

/// Conversation turn input for evidence sanitization during `trigger_dream_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamEvidenceTurnInput {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub source_uri: Option<String>,
}

/// Sanitization statistics returned by `POST /api/v1/spaces/{space_id}/memory/dream-runs/trigger`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamSanitizeStatsView {
    pub turns_total: usize,
    pub turns_dropped: usize,
    pub code_blocks_stripped: usize,
    pub quoted_lines_stripped: usize,
    pub long_blocks_stripped: usize,
    pub cleaned_evidence_chars: usize,
}

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/dream-runs/trigger`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerDreamRunRequest {
    #[serde(default)]
    pub trigger_reason: Option<String>,
    /// Optional raw conversation turns to pass through M2 evidence sanitization.
    #[serde(default)]
    pub evidence_turns: Vec<DreamEvidenceTurnInput>,
    /// Candidate dream proposals evaluated through the 4 deterministic audit gates.
    #[serde(default)]
    pub proposals: Vec<DreamProposalDraft>,
    /// Optional explicit governance tier override (`personal_private` or `team_shared`).
    /// When omitted, inferred from Space membership count (`<= 1` => personal, `> 1` => team).
    #[serde(default)]
    pub governance_tier: Option<String>,
}

/// Response payload for `POST /api/v1/spaces/{space_id}/memory/dream-runs/trigger`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerDreamRunResponse {
    pub skipped: bool,
    pub skip_reason: Option<String>,
    pub llm_calls: u32,
    pub approval_id: Option<Uuid>,
    pub sanitize_stats: Option<DreamSanitizeStatsView>,
    pub run: Option<MemoryDreamRunView>,
}

/// Response payload for `POST /api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/undo`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryDreamUndoResponse {
    pub run_id: Uuid,
    pub undone: bool,
    pub reverted_count: usize,
    pub reverted_entry_ids: Vec<Uuid>,
    pub already_undone: bool,
    pub undo_applied_at: DateTime<Utc>,
}

/// Request payload for deciding proposals on a team Space dream run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryDreamBatchDecisionRequest {
    #[serde(default)]
    pub approved_proposal_ids: Vec<Uuid>,
    #[serde(default)]
    pub rejected_proposal_ids: Vec<Uuid>,
    #[serde(default)]
    pub select_all: bool,
    #[serde(default)]
    pub decision_note: Option<String>,
}

/// Response payload for `POST /api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/proposals/decide`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryDreamBatchDecisionResponse {
    pub run_id: Uuid,
    pub approval_id: Option<Uuid>,
    pub approved_count: usize,
    pub rejected_count: usize,
    pub applied_entry_ids: Vec<Uuid>,
    pub status: String,
}

/// Response payload for `GET/PUT /api/v1/me/memory/preference-opt-in`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UserCrossSpacePreferenceConfigView {
    pub opt_in_enabled: bool,
    pub allowed_kind: String,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Request payload for `PUT /api/v1/me/memory/preference-opt-in`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdatePreferenceOptInRequest {
    #[serde(alias = "enabled")]
    pub opt_in_enabled: bool,
}

pub(super) fn map_run_status_for_view(status: DreamRunStatus) -> &'static str {
    match status {
        DreamRunStatus::Running => "running",
        DreamRunStatus::Completed => "completed",
        DreamRunStatus::PendingApproval => "pending_approval",
        DreamRunStatus::CircuitBroken => "tripped",
        DreamRunStatus::Undone => "undone",
        DreamRunStatus::Failed => "failed",
    }
}

pub(super) fn map_proposal_to_view(p: DreamProposalRecord) -> MemoryDreamProposalView {
    MemoryDreamProposalView {
        id: p.id,
        run_id: p.run_id,
        action: p.action.as_str().to_string(),
        target_entry_id: p.target_entry_id,
        content: p.content,
        summary_line: Some(p.summary_line),
        kind: Some(p.kind),
        tier: Some(p.tier),
        topic_path: Some(p.topic_path),
        source_uri: Some(p.source_uri),
        verbatim_quote: p.verbatim_quote,
        status: p.approval_status.as_str().to_string(),
        reason: p.reject_reason,
    }
}

pub(super) fn map_run_to_view(
    run: DreamRunRecord,
    proposals: Vec<DreamProposalRecord>,
) -> MemoryDreamRunView {
    MemoryDreamRunView {
        id: run.id,
        space_id: run.space_id,
        trigger_reason: run.trigger_reason,
        status: map_run_status_for_view(run.status).to_string(),
        created_at: run.created_at,
        finished_at: run.completed_at,
        applied_count: run.applied_count,
        proposed_count: run.proposed_count,
        rejected_count: run.rejected_count,
        trip_reason: run.circuit_break_reason,
        approval_id: run.approval_id,
        undo_applied_at: run.undo_applied_at,
        proposals: proposals.into_iter().map(map_proposal_to_view).collect(),
    }
}

pub(super) fn map_dream_action_to_governance(action: DreamAction) -> DreamProposalAction {
    match action {
        DreamAction::Add => DreamProposalAction::Add,
        DreamAction::Update => DreamProposalAction::Update,
        DreamAction::MoveCold => DreamProposalAction::MoveCold,
        DreamAction::Retire => DreamProposalAction::Retire,
    }
}

pub(super) fn parse_governance_tier(
    raw: Option<&str>,
    member_count: i64,
) -> Result<SpaceGovernanceTier, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some("personal_private" | "personal") if member_count > 1 => Err(AppError::Forbidden(
            "cannot downgrade Team Space governance_tier to 'personal_private'".into(),
        )),
        Some("personal_private" | "personal") => Ok(SpaceGovernanceTier::PersonalPrivate),
        Some("team_shared" | "team") => Ok(SpaceGovernanceTier::TeamShared),
        Some(other) => Err(AppError::BadRequest(format!(
            "invalid governance_tier '{other}' (expected 'personal_private' or 'team_shared')"
        ))),
        None => {
            if member_count <= 1 {
                Ok(SpaceGovernanceTier::PersonalPrivate)
            } else {
                Ok(SpaceGovernanceTier::TeamShared)
            }
        }
    }
}

#[cfg(test)]
#[path = "dream_dto_test.rs"]
mod tests;
