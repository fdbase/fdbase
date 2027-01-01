//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Optional `core.memory_dreamer` runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, State};
use chrono::Utc;
use fdbase_core::approvals::{MemoryDreamBatchPayload, MemoryDreamBatchSelectionRequest};
use fdbase_mod_memory_dreamer::{DreamAction, DreamProposalApprovalStatus};
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryIngestRequest, MemoryKind, MemoryTier, MemoryUpdateRequest,
};
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ErrorBody, Principal, SpaceId, SpaceRole,
};
use serde_json::json;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

use super::dream_dto::*;

/// Precisely rolls back every memory entry applied by `run_id` (M3 personal Space 1-click undo).
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/undo",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("run_id" = Uuid, Path, description = "Dream run ID")
    ),
    responses(
        (status = 200, description = "Dream run rolled back", body = MemoryDreamUndoResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Dream run not found", body = ErrorBody)
    )
)]
pub async fn undo_dream_run(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, run_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<MemoryDreamUndoResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    // Verify run exists in this org/space.
    let run = services
        .memory_dreamer
        .get_run(principal.org_id, space_id, run_id)
        .await?;

    let undo_res = services
        .memory
        .undo_dream_run(principal.org_id, space_id, run_id, Some(principal.user_id))
        .await?;

    let undo_applied_at = if run.undo_applied_at.is_none() {
        match services
            .memory_dreamer
            .mark_run_undone(principal.org_id, space_id, run_id)
            .await
        {
            Ok(updated) => updated.undo_applied_at.unwrap_or_else(Utc::now),
            Err(AppError::Conflict(_)) => Utc::now(),
            Err(err) => return Err(err.into()),
        }
    } else {
        run.undo_applied_at.unwrap_or_else(Utc::now)
    };

    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.dream_run_undone",
            "memory_dream_run",
            Some(&run_id.to_string()),
            json!({
                "reverted_count": undo_res.reverted_entry_ids.len(),
                "already_undone": undo_res.already_undone,
            }),
            None,
        )
        .await?;

    Ok(Json(MemoryDreamUndoResponse {
        run_id,
        undone: true,
        reverted_count: undo_res.reverted_entry_ids.len(),
        reverted_entry_ids: undo_res.reverted_entry_ids,
        already_undone: undo_res.already_undone,
        undo_applied_at,
    }))
}

/// Applies approved dream batch proposals to `MemoryHub` and updates `memory_dream_runs` /
/// `memory_dream_proposals` statuses. Shared by both the dream-run decide route and
/// `POST /api/v1/approvals/{id}/decide`.
pub async fn apply_dream_batch_proposals_to_hub(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    run_id: Uuid,
    approved_ids: &[Uuid],
    rejected_ids: &[Uuid],
) -> Result<Vec<Uuid>, AppError> {
    let proposals = services
        .memory_dreamer
        .list_proposals_for_run(principal.org_id, space_id, run_id)
        .await?;
    let approved_set: HashSet<Uuid> = approved_ids.iter().copied().collect();
    let rejected_set: HashSet<Uuid> = rejected_ids.iter().copied().collect();

    let mut applied_entry_ids = Vec::new();
    for p in &proposals {
        if approved_set.contains(&p.id) {
            let kind = p.kind.parse::<MemoryKind>().unwrap_or(MemoryKind::Fact);
            let tier = p.tier.parse::<MemoryTier>().unwrap_or(MemoryTier::ColdNote);
            let entry_id_opt = match p.action {
                DreamAction::Add => {
                    let ingest_req = MemoryIngestRequest {
                        kind,
                        content: p.content.clone(),
                        source_uri: p.source_uri.clone(),
                        source_label: Some("Memory Dream Batch".to_string()),
                        tags: vec!["dream".to_string(), "approved".to_string()],
                        strategy_skill_slug: None,
                        tier: Some(tier),
                        topic_path: Some(p.topic_path.clone()),
                        summary_line: Some(p.summary_line.clone()),
                        author_kind: Some(MemoryAuthorKind::Dream),
                    };
                    let outcome = services
                        .memory
                        .ingest_with_outcome(
                            principal.org_id,
                            space_id,
                            Some(principal.user_id),
                            ingest_req,
                        )
                        .await?;
                    sqlx::query(
                        r#"
                        UPDATE memory_entries
                        SET metadata_json = metadata_json || jsonb_build_object(
                            'dream_run_id', $1::text,
                            'dream_proposal_id', $2::text
                        )
                        WHERE id = $3 AND org_id = $4 AND space_id = $5
                        "#,
                    )
                    .bind(run_id.to_string())
                    .bind(p.id.to_string())
                    .bind(outcome.entry.id)
                    .bind(principal.org_id.as_uuid())
                    .bind(space_id.as_uuid())
                    .execute(services.core.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!(
                            "failed tagging approved dream proposal entry: {err}"
                        ))
                    })?;
                    Some(outcome.entry.id)
                }
                DreamAction::Update => {
                    if let Some(target_id) = p.target_entry_id {
                        let _ = services
                            .memory
                            .update_entry_cas(
                                principal.org_id,
                                space_id,
                                target_id,
                                Some(principal.user_id),
                                MemoryUpdateRequest {
                                    content: Some(p.content.clone()),
                                    kind: Some(kind),
                                    tier: Some(tier),
                                    topic_path: Some(p.topic_path.clone()),
                                    summary_line: Some(p.summary_line.clone()),
                                    source_label: None,
                                    tags: None,
                                    expected_rev: None,
                                },
                            )
                            .await?;
                        Some(target_id)
                    } else {
                        None
                    }
                }
                DreamAction::MoveCold => {
                    if let Some(target_id) = p.target_entry_id {
                        let _ = services
                            .memory
                            .update_entry_cas(
                                principal.org_id,
                                space_id,
                                target_id,
                                Some(principal.user_id),
                                MemoryUpdateRequest {
                                    content: None,
                                    kind: None,
                                    tier: Some(MemoryTier::ColdNote),
                                    topic_path: None,
                                    summary_line: None,
                                    source_label: None,
                                    tags: None,
                                    expected_rev: None,
                                },
                            )
                            .await?;
                        Some(target_id)
                    } else {
                        None
                    }
                }
                DreamAction::Retire => {
                    if let Some(target_id) = p.target_entry_id {
                        let _ = services
                            .memory
                            .forget_entry_with_actor(
                                principal.org_id,
                                space_id,
                                target_id,
                                Some(principal.user_id),
                            )
                            .await?;
                        Some(target_id)
                    } else {
                        None
                    }
                }
            };
            if let Some(eid) = entry_id_opt {
                applied_entry_ids.push(eid);
            }
            sqlx::query(
                r#"
                UPDATE memory_dream_proposals
                SET approval_status = 'applied'
                WHERE id = $1 AND org_id = $2 AND space_id = $3
                "#,
            )
            .bind(p.id)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(services.core.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed marking dream proposal applied: {err}"))
            })?;
        } else if rejected_set.contains(&p.id) {
            sqlx::query(
                r#"
                UPDATE memory_dream_proposals
                SET approval_status = 'rejected'
                WHERE id = $1 AND org_id = $2 AND space_id = $3
                "#,
            )
            .bind(p.id)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(services.core.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed marking dream proposal rejected: {err}"))
            })?;
        }
    }

    let applied_i32 = i32::try_from(applied_entry_ids.len()).unwrap_or(i32::MAX);
    let rejected_i32 = i32::try_from(rejected_ids.len()).unwrap_or(i32::MAX);
    sqlx::query(
        r#"
        UPDATE memory_dream_runs
        SET status = 'completed',
            applied_count = $4,
            rejected_count = rejected_count + $5,
            completed_at = COALESCE(completed_at, now())
        WHERE id = $1 AND org_id = $2 AND space_id = $3
        "#,
    )
    .bind(run_id)
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(applied_i32)
    .bind(rejected_i32)
    .execute(services.core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed finalizing memory_dream_runs: {err}")))?;

    Ok(applied_entry_ids)
}

/// Invoked from `routes/approvals.rs::decide_approval` when a `memory_dream_batch` HITL approval
/// is approved or rejected via `/api/v1/approvals/{id}/decide`.
pub async fn apply_dream_batch_decision_from_approval(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
) -> Result<(), AppError> {
    let payload: MemoryDreamBatchPayload = serde_json::from_value(approval.payload_json.clone())
        .map_err(|err| {
            AppError::Internal(format!(
                "failed decoding memory_dream_batch payload_json: {err}"
            ))
        })?;
    let all_ids: Vec<Uuid> = payload.proposals.iter().map(|p| p.proposal_id).collect();
    let (approved, rejected) = match approval.status {
        fdbase_proto::ApprovalStatus::Approved => (all_ids, Vec::new()),
        fdbase_proto::ApprovalStatus::Rejected => (Vec::new(), all_ids),
        _ => return Ok(()),
    };
    let _ = apply_dream_batch_proposals_to_hub(
        services,
        principal,
        approval.space_id,
        payload.run_id,
        &approved,
        &rejected,
    )
    .await?;
    Ok(())
}

/// Decides a team Space dream run's batch HITL proposals (partial selection, select-all, or reject).
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/proposals/decide",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("run_id" = Uuid, Path, description = "Dream run ID")
    ),
    request_body = MemoryDreamBatchDecisionRequest,
    responses(
        (status = 200, description = "Dream batch proposals decided and approved subset applied", body = MemoryDreamBatchDecisionResponse),
        (status = 400, description = "Invalid proposal selection", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Dream run not found", body = ErrorBody),
        (status = 409, description = "Approval already decided", body = ErrorBody)
    )
)]
pub async fn decide_dream_run_proposals(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, run_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<MemoryDreamBatchDecisionRequest>,
) -> ApiResult<Json<MemoryDreamBatchDecisionResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Admin)
        .await?;

    let run = services
        .memory_dreamer
        .get_run(principal.org_id, space_id, run_id)
        .await?;

    let is_reject_all = !req.select_all && req.approved_proposal_ids.is_empty();
    let (approved_ids, rejected_ids) = if let Some(app_uuid) = run.approval_id {
        let approval_id = ApprovalId::from_uuid(app_uuid);
        let selection_req = MemoryDreamBatchSelectionRequest {
            decision: if is_reject_all {
                ApprovalDecision::Reject
            } else {
                ApprovalDecision::Approve
            },
            selected_proposal_ids: req.approved_proposal_ids.clone(),
            select_all: req.select_all,
            note: req.decision_note.clone(),
        };
        let decision_res = services
            .core
            .approvals
            .decide_memory_dream_batch(&principal, approval_id, selection_req)
            .await?;
        (
            decision_res.approved_proposal_ids,
            decision_res.rejected_proposal_ids,
        )
    } else {
        let proposals = services
            .memory_dreamer
            .list_proposals_for_run(principal.org_id, space_id, run_id)
            .await?;
        let pending_ids: Vec<Uuid> = proposals
            .iter()
            .filter(|p| p.approval_status == DreamProposalApprovalStatus::Pending)
            .map(|p| p.id)
            .collect();
        if req.select_all {
            (pending_ids, Vec::new())
        } else if is_reject_all {
            (Vec::new(), pending_ids)
        } else {
            let approved_set: HashSet<Uuid> = req.approved_proposal_ids.iter().copied().collect();
            let mut approved = Vec::new();
            let mut rejected = Vec::new();
            for pid in pending_ids {
                if approved_set.contains(&pid) {
                    approved.push(pid);
                } else {
                    rejected.push(pid);
                }
            }
            (approved, rejected)
        }
    };

    let applied_entry_ids = apply_dream_batch_proposals_to_hub(
        services,
        &principal,
        space_id,
        run_id,
        &approved_ids,
        &rejected_ids,
    )
    .await?;

    Ok(Json(MemoryDreamBatchDecisionResponse {
        run_id,
        approval_id: run.approval_id,
        approved_count: approved_ids.len(),
        rejected_count: rejected_ids.len(),
        applied_entry_ids,
        status: "completed".to_string(),
    }))
}

/// Returns the caller's user-level cross-space preference `opt-in` status (default `false`).
#[utoipa::path(
    get,
    path = "/api/v1/me/memory/preference-opt-in",
    tag = "Memory",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Cross-space preference opt-in status", body = UserCrossSpacePreferenceConfigView),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn get_preference_opt_in(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<UserCrossSpacePreferenceConfigView>> {
    let services = state.require_services()?;
    let enabled = services
        .memory
        .get_user_preference_opt_in(principal.org_id, principal.user_id)
        .await?;
    Ok(Json(UserCrossSpacePreferenceConfigView {
        opt_in_enabled: enabled,
        allowed_kind: "preference".to_string(),
        updated_at: None,
    }))
}

/// Updates the caller's user-level cross-space preference `opt-in` setting.
#[utoipa::path(
    put,
    path = "/api/v1/me/memory/preference-opt-in",
    tag = "Memory",
    security(("bearer_auth" = [])),
    request_body = UpdatePreferenceOptInRequest,
    responses(
        (status = 200, description = "Updated cross-space preference opt-in status", body = UserCrossSpacePreferenceConfigView),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn update_preference_opt_in(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<UpdatePreferenceOptInRequest>,
) -> ApiResult<Json<UserCrossSpacePreferenceConfigView>> {
    let services = state.require_services()?;
    let enabled = services
        .memory
        .set_user_preference_opt_in(principal.org_id, principal.user_id, req.opt_in_enabled)
        .await?;
    Ok(Json(UserCrossSpacePreferenceConfigView {
        opt_in_enabled: enabled,
        allowed_kind: "preference".to_string(),
        updated_at: Some(Utc::now()),
    }))
}

/* ==========================================================================
M4: Controlled Memory Projection Writeback (CAS -> 409 on revision mismatch)
========================================================================== */
