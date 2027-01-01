//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Built-in MemoryHub dreamer runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use axum::Json;
use axum::extract::{Path, Query, State};
use fdbase_core::approvals::{DreamBatchProposalItem, MemoryDreamBatchPayload};
use fdbase_ext::{DreamBatchDispatchOutcome, DreamProposalInput};
use fdbase_mod_memory_dreamer::{
    AuditContext, CompleteDreamRunParams, CreateDreamRunParams, DreamAction,
    DreamProposalApprovalStatus, DreamRunSnapshot, DreamRunStatus, EvidenceTurn,
    ExistingEntrySnapshot, MAX_EFFECTIVE_CHANGES_PER_RUN, NewDreamProposalRecord, SanitizeConfig,
    TombstoneEntry, evaluate_proposals, sanitize_conversation_turns,
};
use fdbase_proto::{AppError, ErrorBody, SpaceId, SpaceRole};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

use super::dream_dto::*;

/// Lists recent memory dream runs and their proposals for a Space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/dream-runs",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ListDreamRunsQuery
    ),
    responses(
        (status = 200, description = "Dream runs for space", body = [MemoryDreamRunView]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_dream_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Query(query): Query<ListDreamRunsQuery>,
) -> ApiResult<Json<Vec<MemoryDreamRunView>>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let runs = services
        .memory_dreamer
        .list_runs(principal.org_id, space_id, limit)
        .await?;

    let mut out = Vec::with_capacity(runs.len());
    for run in runs {
        let proposals = services
            .memory_dreamer
            .list_proposals_for_run(principal.org_id, space_id, run.id)
            .await?;
        out.push(map_run_to_view(run, proposals));
    }

    Ok(Json(out))
}

/// Triggers a memory consolidation dream run for a Space.
///
/// When background dreaming is disabled in the Space's MemoryHub config (`dreamer_enabled == false`),
/// silently skips with 0 LLM calls and 0 database mutations.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/dream-runs/trigger",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = TriggerDreamRunRequest,
    responses(
        (status = 200, description = "Dream run result or silent skip when plugin disabled", body = TriggerDreamRunResponse),
        (status = 400, description = "Invalid trigger payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn trigger_dream_run(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<TriggerDreamRunRequest>,
) -> ApiResult<Json<TriggerDreamRunResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    // Red Line / M2: silently skip with 0 LLM calls when MemoryHub dreamer_enabled is false.
    let memory_cfg = services
        .memory
        .get_provider_config(principal.org_id, space_id)
        .await?;
    if !memory_cfg.dreamer_enabled {
        return Ok(Json(TriggerDreamRunResponse {
            skipped: true,
            skip_reason: Some(
                "background memory dreamer is disabled in MemoryHub config for this space"
                    .to_string(),
            ),
            llm_calls: 0,
            approval_id: None,
            sanitize_stats: None,
            run: None,
        }));
    }

    // Determine Space governance tier (PersonalPrivate vs TeamShared) before creating any run row
    // so an unauthorized Team Space downgrade returns 403 immediately with zero DB mutation.
    let member_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM space_members WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(services.core.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed counting space_members: {err}")))?;
    let governance_tier = parse_governance_tier(req.governance_tier.as_deref(), member_count)?;

    // 1. Sanitize raw conversation evidence (stripping code blocks, quotes, long pastes, etc.).
    let evidence_turns: Vec<EvidenceTurn> = req
        .evidence_turns
        .iter()
        .map(|t| EvidenceTurn {
            role: t.role.clone(),
            content: t.content.clone(),
        })
        .collect();
    let (cleaned_turns, sanitize_stats) =
        sanitize_conversation_turns(&evidence_turns, SanitizeConfig::default());
    let cleaned_evidence = cleaned_turns
        .iter()
        .map(|t| format!("[{}] {}", t.role, t.content))
        .collect::<Vec<_>>()
        .join("\n");
    let sanitize_view = DreamSanitizeStatsView {
        turns_total: evidence_turns.len(),
        turns_dropped: evidence_turns.len().saturating_sub(cleaned_turns.len()),
        code_blocks_stripped: sanitize_stats.removed_code_blocks,
        quoted_lines_stripped: sanitize_stats.removed_quote_lines,
        long_blocks_stripped: sanitize_stats
            .removed_pasted_blocks
            .saturating_add(sanitize_stats.removed_forwarded_email_blocks),
        cleaned_evidence_chars: cleaned_evidence.chars().count(),
    };

    // 2. Load current active entries, tombstones, hot-tier token watermark, and Space policy.
    let existing_entries_raw = services
        .memory
        .list_entries(principal.org_id, space_id, None, None, 200)
        .await?;
    let existing_entries: Vec<ExistingEntrySnapshot> = existing_entries_raw
        .iter()
        .map(|e| ExistingEntrySnapshot {
            id: e.id,
            author_kind: e.author_kind,
            tier: e.tier,
            content: e.content.clone(),
            content_fingerprint: e.content_fingerprint.clone(),
            source_uri: e.source_uri.clone(),
            token_estimate: usize::try_from(e.token_estimate.max(0)).unwrap_or(0),
        })
        .collect();

    let tombstone_rows = sqlx::query(
        r#"
        SELECT fingerprint, source_uri
        FROM memory_tombstones
        WHERE org_id = $1 AND space_id = $2
        "#,
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_all(services.core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed loading memory_tombstones: {err}")))?;
    let tombstones: Vec<TombstoneEntry> = tombstone_rows
        .into_iter()
        .map(|row| TombstoneEntry {
            fingerprint: row.try_get("fingerprint").unwrap_or_default(),
            source_uri: row.try_get("source_uri").unwrap_or_default(),
        })
        .collect();

    let hot_tier_used_tokens = services
        .memory
        .sum_hot_tier_tokens(principal.org_id, space_id)
        .await?;
    let policy_res = services
        .memory
        .resolve_space_policy(principal.org_id, space_id, None)
        .await?;

    // 3. Evaluate proposals against all 4 deterministic audit gates.
    let audit_ctx = AuditContext {
        cleaned_evidence,
        existing_entries,
        tombstones,
        hot_tier_used_tokens,
        hot_tier_token_cap: policy_res.policy.hot_token_cap,
        max_changes_per_run: MAX_EFFECTIVE_CHANGES_PER_RUN,
    };
    let total_proposed = i32::try_from(req.proposals.len()).unwrap_or(i32::MAX);
    let audit_outcome = evaluate_proposals(req.proposals, &audit_ctx);

    let trigger_reason = req
        .trigger_reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("manual")
        .to_string();

    let run = services
        .memory_dreamer
        .create_run(CreateDreamRunParams {
            org_id: principal.org_id,
            space_id,
            trigger_reason,
            model_id: "deterministic-audit".to_string(),
        })
        .await?;

    // 4. Handle circuit breaker trip (0 changes applied).
    if audit_outcome.circuit_broken {
        let rejected_records: Vec<NewDreamProposalRecord> = audit_outcome
            .rejected
            .iter()
            .map(|r| NewDreamProposalRecord {
                run_id: run.id,
                org_id: principal.org_id,
                space_id,
                action: r.proposal.action,
                target_entry_id: r.proposal.target_entry_id,
                kind: r.proposal.kind.as_str().to_string(),
                tier: r.proposal.tier.as_str().to_string(),
                topic_path: r.proposal.topic_path.clone(),
                summary_line: r.proposal.summary_line.clone(),
                content: r.proposal.content.clone(),
                source_uri: r.proposal.source_uri.clone(),
                verbatim_quote: r.proposal.verbatim_quote.clone(),
                approval_status: DreamProposalApprovalStatus::Rejected,
                reject_reason: r.reject_reason.as_ref().map(|rr| rr.to_reason_string()),
            })
            .collect();
        let inserted_proposals = services
            .memory_dreamer
            .insert_proposals(&rejected_records)
            .await?;
        let completed_run = services
            .memory_dreamer
            .complete_run(CompleteDreamRunParams {
                run_id: run.id,
                org_id: principal.org_id,
                space_id,
                status: DreamRunStatus::CircuitBroken,
                model_id: run.model_id.clone(),
                prompt_tokens: 0,
                completion_tokens: 0,
                proposed_count: total_proposed,
                applied_count: 0,
                rejected_count: i32::try_from(inserted_proposals.len()).unwrap_or(i32::MAX),
                circuit_break_reason: audit_outcome.circuit_break_reason.clone(),
                approval_id: None,
                snapshot: DreamRunSnapshot::default(),
            })
            .await?;

        return Ok(Json(TriggerDreamRunResponse {
            skipped: false,
            skip_reason: None,
            llm_calls: 0,
            approval_id: None,
            sanitize_stats: Some(sanitize_view),
            run: Some(map_run_to_view(completed_run, inserted_proposals)),
        }));
    }

    // 5. Build accepted dream proposals using the pre-validated Space governance tier.

    let mut proposal_inputs = Vec::with_capacity(audit_outcome.accepted.len());
    for draft in &audit_outcome.accepted {
        let source_uri = if draft.source_uri.trim().is_empty() {
            format!("fdb://{space_id}/dream/run/{}", run.id)
        } else {
            draft.source_uri.clone()
        };
        proposal_inputs.push(DreamProposalInput {
            proposal_id: Uuid::new_v4(),
            action: map_dream_action_to_governance(draft.action),
            kind: draft.kind,
            tier: draft.tier,
            topic_path: draft.topic_path.clone(),
            summary_line: draft.summary_line.clone(),
            content: draft.content.clone(),
            source_uri,
            source_label: "Memory Dreamer".to_string(),
            tags: vec!["dream".to_string()],
            verbatim_quote: draft.verbatim_quote.clone(),
            target_entry_id: draft.target_entry_id,
        });
    }

    // If zero accepted proposals, complete cleanly with 0 applied.
    if proposal_inputs.is_empty() {
        let rejected_records: Vec<NewDreamProposalRecord> = audit_outcome
            .rejected
            .iter()
            .map(|r| NewDreamProposalRecord {
                run_id: run.id,
                org_id: principal.org_id,
                space_id,
                action: r.proposal.action,
                target_entry_id: r.proposal.target_entry_id,
                kind: r.proposal.kind.as_str().to_string(),
                tier: r.proposal.tier.as_str().to_string(),
                topic_path: r.proposal.topic_path.clone(),
                summary_line: r.proposal.summary_line.clone(),
                content: r.proposal.content.clone(),
                source_uri: r.proposal.source_uri.clone(),
                verbatim_quote: r.proposal.verbatim_quote.clone(),
                approval_status: DreamProposalApprovalStatus::Rejected,
                reject_reason: r.reject_reason.as_ref().map(|rr| rr.to_reason_string()),
            })
            .collect();
        let inserted = services
            .memory_dreamer
            .insert_proposals(&rejected_records)
            .await?;
        let completed_run = services
            .memory_dreamer
            .complete_run(CompleteDreamRunParams {
                run_id: run.id,
                org_id: principal.org_id,
                space_id,
                status: DreamRunStatus::Completed,
                model_id: run.model_id.clone(),
                prompt_tokens: 0,
                completion_tokens: 0,
                proposed_count: total_proposed,
                applied_count: 0,
                rejected_count: i32::try_from(inserted.len()).unwrap_or(i32::MAX),
                circuit_break_reason: None,
                approval_id: None,
                snapshot: DreamRunSnapshot::default(),
            })
            .await?;
        return Ok(Json(TriggerDreamRunResponse {
            skipped: false,
            skip_reason: None,
            llm_calls: 0,
            approval_id: None,
            sanitize_stats: Some(sanitize_view),
            run: Some(map_run_to_view(completed_run, inserted)),
        }));
    }

    // 6. Dispatch via MemoryHub two-tier governance (Personal auto-apply vs Team HITL batch).
    let dispatch = services
        .memory
        .apply_or_propose_dream_run(
            principal.org_id,
            space_id,
            governance_tier,
            run.id,
            proposal_inputs.clone(),
            Some(principal.user_id),
        )
        .await?;

    let (final_status, applied_count, approval_id, inserted_proposals) = match dispatch {
        DreamBatchDispatchOutcome::AutoApplied {
            applied_entry_ids, ..
        } => {
            let mut records =
                Vec::with_capacity(audit_outcome.accepted.len() + audit_outcome.rejected.len());
            for (idx, draft) in audit_outcome.accepted.iter().enumerate() {
                let source_uri = proposal_inputs
                    .get(idx)
                    .map(|p| p.source_uri.clone())
                    .unwrap_or_else(|| draft.source_uri.clone());
                let applied = draft.action == DreamAction::Add;
                records.push(NewDreamProposalRecord {
                    run_id: run.id,
                    org_id: principal.org_id,
                    space_id,
                    action: draft.action,
                    target_entry_id: draft.target_entry_id,
                    kind: draft.kind.as_str().to_string(),
                    tier: draft.tier.as_str().to_string(),
                    topic_path: draft.topic_path.clone(),
                    summary_line: draft.summary_line.clone(),
                    content: draft.content.clone(),
                    source_uri,
                    verbatim_quote: draft.verbatim_quote.clone(),
                    approval_status: if applied {
                        DreamProposalApprovalStatus::Applied
                    } else {
                        DreamProposalApprovalStatus::Pending
                    },
                    reject_reason: None,
                });
            }
            for r in &audit_outcome.rejected {
                records.push(NewDreamProposalRecord {
                    run_id: run.id,
                    org_id: principal.org_id,
                    space_id,
                    action: r.proposal.action,
                    target_entry_id: r.proposal.target_entry_id,
                    kind: r.proposal.kind.as_str().to_string(),
                    tier: r.proposal.tier.as_str().to_string(),
                    topic_path: r.proposal.topic_path.clone(),
                    summary_line: r.proposal.summary_line.clone(),
                    content: r.proposal.content.clone(),
                    source_uri: r.proposal.source_uri.clone(),
                    verbatim_quote: r.proposal.verbatim_quote.clone(),
                    approval_status: DreamProposalApprovalStatus::Rejected,
                    reject_reason: r.reject_reason.as_ref().map(|rr| rr.to_reason_string()),
                });
            }
            let inserted = services.memory_dreamer.insert_proposals(&records).await?;
            (
                DreamRunStatus::Completed,
                i32::try_from(applied_entry_ids.len()).unwrap_or(i32::MAX),
                None,
                inserted,
            )
        }
        DreamBatchDispatchOutcome::PendingBatchApproval { .. } => {
            let mut pending_records = Vec::with_capacity(audit_outcome.accepted.len());
            for (idx, draft) in audit_outcome.accepted.iter().enumerate() {
                let source_uri = proposal_inputs
                    .get(idx)
                    .map(|p| p.source_uri.clone())
                    .unwrap_or_else(|| draft.source_uri.clone());
                pending_records.push(NewDreamProposalRecord {
                    run_id: run.id,
                    org_id: principal.org_id,
                    space_id,
                    action: draft.action,
                    target_entry_id: draft.target_entry_id,
                    kind: draft.kind.as_str().to_string(),
                    tier: draft.tier.as_str().to_string(),
                    topic_path: draft.topic_path.clone(),
                    summary_line: draft.summary_line.clone(),
                    content: draft.content.clone(),
                    source_uri,
                    verbatim_quote: draft.verbatim_quote.clone(),
                    approval_status: DreamProposalApprovalStatus::Pending,
                    reject_reason: None,
                });
            }
            let inserted_pending = services
                .memory_dreamer
                .insert_proposals(&pending_records)
                .await?;

            let rejected_records: Vec<NewDreamProposalRecord> = audit_outcome
                .rejected
                .iter()
                .map(|r| NewDreamProposalRecord {
                    run_id: run.id,
                    org_id: principal.org_id,
                    space_id,
                    action: r.proposal.action,
                    target_entry_id: r.proposal.target_entry_id,
                    kind: r.proposal.kind.as_str().to_string(),
                    tier: r.proposal.tier.as_str().to_string(),
                    topic_path: r.proposal.topic_path.clone(),
                    summary_line: r.proposal.summary_line.clone(),
                    content: r.proposal.content.clone(),
                    source_uri: r.proposal.source_uri.clone(),
                    verbatim_quote: r.proposal.verbatim_quote.clone(),
                    approval_status: DreamProposalApprovalStatus::Rejected,
                    reject_reason: r.reject_reason.as_ref().map(|rr| rr.to_reason_string()),
                })
                .collect();
            let inserted_rejected = services
                .memory_dreamer
                .insert_proposals(&rejected_records)
                .await?;

            let cfg = services
                .memory
                .get_provider_config(principal.org_id, space_id)
                .await?;
            let batch_items: Vec<DreamBatchProposalItem> = inserted_pending
                .iter()
                .map(|p| DreamBatchProposalItem {
                    proposal_id: p.id,
                    action: p.action.as_str().to_string(),
                    kind: p.kind.clone(),
                    tier: p.tier.clone(),
                    topic_path: p.topic_path.clone(),
                    summary_line: p.summary_line.clone(),
                    content: p.content.clone(),
                    source_uri: p.source_uri.clone(),
                    verbatim_quote: p.verbatim_quote.clone(),
                    target_entry_id: p.target_entry_id,
                    selected: true,
                })
                .collect();
            let approval = services
                .core
                .approvals
                .create_memory_dream_batch_approval(
                    &principal,
                    space_id,
                    None,
                    MemoryDreamBatchPayload {
                        run_id: run.id,
                        space_id,
                        strategy_skill_slug: cfg.strategy_skill_slug,
                        proposals: batch_items,
                    },
                    None,
                )
                .await?;

            let mut all = inserted_pending;
            all.extend(inserted_rejected);
            (
                DreamRunStatus::PendingApproval,
                0,
                Some(approval.id.as_uuid()),
                all,
            )
        }
    };

    let rejected_count = i32::try_from(audit_outcome.rejected.len()).unwrap_or(i32::MAX);
    let completed_run = services
        .memory_dreamer
        .complete_run(CompleteDreamRunParams {
            run_id: run.id,
            org_id: principal.org_id,
            space_id,
            status: final_status,
            model_id: run.model_id.clone(),
            prompt_tokens: 0,
            completion_tokens: 0,
            proposed_count: total_proposed,
            applied_count,
            rejected_count,
            circuit_break_reason: None,
            approval_id,
            snapshot: DreamRunSnapshot::default(),
        })
        .await?;

    Ok(Json(TriggerDreamRunResponse {
        skipped: false,
        skip_reason: None,
        llm_calls: 0,
        approval_id,
        sanitize_stats: Some(sanitize_view),
        run: Some(map_run_to_view(completed_run, inserted_proposals)),
    }))
}
