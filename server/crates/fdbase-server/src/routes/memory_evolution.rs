//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Optional `core.memory_dreamer` runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use fdbase_core::approvals::{
    DreamBatchProposalItem, MemoryDreamBatchPayload, MemoryDreamBatchSelectionRequest,
};
use fdbase_ext::{
    DreamBatchDispatchOutcome, DreamProposalAction, DreamProposalInput, ForgetSubjectRequest,
    SearchHistoryQuery, SpaceGovernanceTier, SpaceNorthStarTelemetry,
    builtin_memory_policy_templates,
};
use fdbase_mod_gitkb::memory_projection::ProjectionWritebackRequest;
use fdbase_mod_memory_dreamer::{
    AuditContext, CompleteDreamRunParams, CreateDreamRunParams, DreamAction,
    DreamProposalApprovalStatus, DreamProposalDraft, DreamProposalRecord, DreamRunRecord,
    DreamRunSnapshot, DreamRunStatus, EvidenceTurn, ExistingEntrySnapshot,
    MAX_EFFECTIVE_CHANGES_PER_RUN, NewDreamProposalRecord, SanitizeConfig, TombstoneEntry,
    evaluate_proposals, sanitize_conversation_turns,
};
use fdbase_platform::memory::compute_memory_fingerprint;
use fdbase_platform::memory::policy::MemoryWriteMode;
use fdbase_platform::memory::secrets::RedactMode;
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryConflictBody, MemoryEntryView, MemoryIngestRequest, MemoryKind,
    MemoryTier, MemoryUpdateRequest, UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_MEMORY_DREAMER;
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ErrorBody, Principal, SpaceId, SpaceRole,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/* ==========================================================================
M1: Space Memory Policy DTOs & Handlers
========================================================================== */

/// Policy parse warning returned by `GET/PUT /api/v1/spaces/{space_id}/memory/policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyWarningView {
    pub field: String,
    pub message: String,
}

/// Builtin G0 `SKILL.md` memory policy template summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyTemplateView {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub write_mode: String,
    pub hot_token_cap: usize,
    pub auto_dream: bool,
    pub retention_days: u32,
    pub redact_mode: String,
    pub require_source_uri: bool,
    pub allowed_kinds: Vec<String>,
}

/// Resolved executable Space memory policy (aligned with `useMemoryHub.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryPolicyView {
    pub space_id: SpaceId,
    pub policy_slug: String,
    pub strategy_skill_slug: String,
    pub write_mode: String,
    pub hot_token_cap: usize,
    pub auto_dream: bool,
    pub retention_days: u32,
    pub redact_mode: String,
    pub require_source_uri: bool,
    pub allowed_kinds: Vec<String>,
    pub warnings: Vec<MemoryPolicyWarningView>,
    pub builtin_templates: Vec<MemoryPolicyTemplateView>,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Request payload for `PUT /api/v1/spaces/{space_id}/memory/policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMemoryPolicyRequest {
    /// Policy slug (e.g. `memory-default-personal`, `memory-enterprise-strict`, or custom Space skill slug).
    #[serde(alias = "strategy_skill_slug")]
    pub policy_slug: String,
}

fn write_mode_str(mode: MemoryWriteMode) -> &'static str {
    match mode {
        MemoryWriteMode::AddOnlyAuto => "add_only_auto",
        MemoryWriteMode::HitlBatch => "hitl_batch",
        MemoryWriteMode::StrictHitl => "strict_hitl",
    }
}

fn redact_mode_str(mode: RedactMode) -> &'static str {
    match mode {
        RedactMode::Strict => "strict",
        RedactMode::Balanced => "balanced",
    }
}

fn build_builtin_template_views() -> Vec<MemoryPolicyTemplateView> {
    builtin_memory_policy_templates()
        .into_iter()
        .map(|tpl| {
            let parsed =
                fdbase_platform::memory::policy::parse_memory_policy_frontmatter(tpl.content_md);
            MemoryPolicyTemplateView {
                slug: tpl.slug.to_string(),
                name: tpl.name.to_string(),
                description: tpl.description.to_string(),
                write_mode: write_mode_str(parsed.policy.write_mode).to_string(),
                hot_token_cap: parsed.policy.hot_token_cap,
                auto_dream: parsed.policy.auto_dream,
                retention_days: parsed.policy.retention_days,
                redact_mode: redact_mode_str(parsed.policy.redact_mode).to_string(),
                require_source_uri: parsed.policy.require_source_uri,
                allowed_kinds: parsed.policy.allowed_kinds,
            }
        })
        .collect()
}

async fn resolve_policy_view(
    services: &RuntimeServices,
    org_id: fdbase_proto::OrgId,
    space_id: SpaceId,
) -> Result<MemoryPolicyView, AppError> {
    let cfg = services
        .memory
        .get_provider_config(org_id, space_id)
        .await?;
    let parsed = services
        .memory
        .resolve_space_policy(org_id, space_id, None)
        .await?;
    let slug = if cfg.strategy_skill_slug.trim().is_empty() {
        fdbase_platform::memory::policy::MEMORY_DEFAULT_PERSONAL_SLUG.to_string()
    } else {
        cfg.strategy_skill_slug.clone()
    };

    Ok(MemoryPolicyView {
        space_id,
        policy_slug: slug.clone(),
        strategy_skill_slug: slug,
        write_mode: write_mode_str(parsed.policy.write_mode).to_string(),
        hot_token_cap: parsed.policy.hot_token_cap,
        auto_dream: parsed.policy.auto_dream,
        retention_days: parsed.policy.retention_days,
        redact_mode: redact_mode_str(parsed.policy.redact_mode).to_string(),
        require_source_uri: parsed.policy.require_source_uri,
        allowed_kinds: parsed.policy.allowed_kinds,
        warnings: parsed
            .warnings
            .into_iter()
            .map(|w| MemoryPolicyWarningView {
                field: w.field,
                message: w.message,
            })
            .collect(),
        builtin_templates: build_builtin_template_views(),
        updated_at: cfg.updated_at,
    })
}

/// Returns the resolved Space `SKILL.md` memory policy, parse warnings, and builtin templates.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/policy",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Resolved Space memory policy", body = MemoryPolicyView),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_memory_policy(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<MemoryPolicyView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;
    let view = resolve_policy_view(services, principal.org_id, space_id).await?;
    Ok(Json(view))
}

/// Updates the Space's bound `strategy_skill_slug` and returns the newly resolved policy.
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{space_id}/memory/policy",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = UpdateMemoryPolicyRequest,
    responses(
        (status = 200, description = "Updated Space memory policy", body = MemoryPolicyView),
        (status = 400, description = "Invalid policy slug", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn update_memory_policy(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<UpdateMemoryPolicyRequest>,
) -> ApiResult<Json<MemoryPolicyView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Admin)
        .await?;

    let slug = req.policy_slug.trim().to_string();
    if slug.is_empty() {
        return Err(AppError::BadRequest("policy_slug must not be empty".into()).into());
    }

    let current_cfg = services
        .memory
        .get_provider_config(principal.org_id, space_id)
        .await?;
    let _ = services
        .memory
        .update_provider_config(
            principal.org_id,
            space_id,
            Some(principal.user_id),
            UpdateMemoryProviderConfigRequest {
                active_driver: current_cfg.active_driver,
                mcp_server_id: current_cfg.mcp_server_id,
                strategy_skill_slug: Some(slug.clone()),
                hot_token_cap: None,
                index_token_cap: None,
            },
        )
        .await?;

    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.policy_updated",
            "space",
            Some(&space_id.to_string()),
            json!({ "policy_slug": slug }),
            None,
        )
        .await?;

    let view = resolve_policy_view(services, principal.org_id, space_id).await?;
    Ok(Json(view))
}

/* ==========================================================================
M2 & M3: Memory Dreamer Runs, Trigger, Undo, Batch Decide & Opt-In
========================================================================== */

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

fn map_run_status_for_view(status: DreamRunStatus) -> &'static str {
    match status {
        DreamRunStatus::Running => "running",
        DreamRunStatus::Completed => "completed",
        DreamRunStatus::PendingApproval => "pending_approval",
        DreamRunStatus::CircuitBroken => "tripped",
        DreamRunStatus::Undone => "undone",
        DreamRunStatus::Failed => "failed",
    }
}

fn map_proposal_to_view(p: DreamProposalRecord) -> MemoryDreamProposalView {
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

fn map_run_to_view(run: DreamRunRecord, proposals: Vec<DreamProposalRecord>) -> MemoryDreamRunView {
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

fn map_dream_action_to_governance(action: DreamAction) -> DreamProposalAction {
    match action {
        DreamAction::Add => DreamProposalAction::Add,
        DreamAction::Update => DreamProposalAction::Update,
        DreamAction::MoveCold => DreamProposalAction::MoveCold,
        DreamAction::Retire => DreamProposalAction::Retire,
    }
}

fn parse_governance_tier(
    raw: Option<&str>,
    member_count: i64,
) -> Result<SpaceGovernanceTier, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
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
/// When optional Core Plugin `core.memory_dreamer` is disabled for the Space, silently skips
/// with 0 LLM calls and 0 database mutations.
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

    // Red Line / M2: silently skip with 0 LLM calls when core.memory_dreamer is disabled.
    let dreamer_enabled = services
        .core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_MEMORY_DREAMER)
        .await?;
    if !dreamer_enabled {
        return Ok(Json(TriggerDreamRunResponse {
            skipped: true,
            skip_reason: Some(format!(
                "plugin '{CORE_PLUGIN_MEMORY_DREAMER}' is disabled for this space"
            )),
            llm_calls: 0,
            approval_id: None,
            sanitize_stats: None,
            run: None,
        }));
    }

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
        SELECT content_fingerprint, source_uri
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
            fingerprint: row.try_get("content_fingerprint").unwrap_or_default(),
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

    // 5. Determine Space governance tier (PersonalPrivate vs TeamShared).
    let member_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM space_members WHERE space_id = $1")
            .bind(space_id.as_uuid())
            .fetch_one(services.core.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed counting space_members: {err}")))?;
    let governance_tier = parse_governance_tier(req.governance_tier.as_deref(), member_count)?;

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

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/projection/writeback`.
///
/// Accepts either a raw projected Markdown document (`markdown` with YAML frontmatter containing
/// `fdbase_id` and `version_rev`) OR explicit structured CAS fields (`entry_id`, `expected_rev`,
/// `content`, `topic_path`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryProjectionWritebackRequest {
    #[serde(default)]
    pub markdown: Option<String>,
    #[serde(default)]
    pub entry_id: Option<Uuid>,
    #[serde(default)]
    pub expected_rev: Option<i64>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub topic_path: Option<String>,
}

/// Applies a controlled external writeback from a projected Markdown file through `MemoryHub` CAS.
/// Returns `409 Conflict` with [`MemoryConflictBody`] if `expected_rev` is stale.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/projection/writeback",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = MemoryProjectionWritebackRequest,
    responses(
        (status = 200, description = "Memory entry updated via CAS", body = MemoryEntryView),
        (status = 400, description = "Invalid projection payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Memory entry not found", body = ErrorBody),
        (status = 409, description = "Optimistic lock CAS revision conflict", body = MemoryConflictBody)
    )
)]
pub async fn memory_projection_writeback(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<MemoryProjectionWritebackRequest>,
) -> ApiResult<Response> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let wb = if let Some(md) = req.markdown.as_deref().filter(|s| !s.trim().is_empty()) {
        ProjectionWritebackRequest::from_projected_markdown(md)?
    } else {
        let entry_id = req.entry_id.ok_or_else(|| {
            AppError::BadRequest(
                "projection writeback requires either 'markdown' or 'entry_id'".into(),
            )
        })?;
        let expected_rev = req.expected_rev.ok_or_else(|| {
            AppError::BadRequest(
                "projection writeback requires 'expected_rev' for CAS optimistic locking".into(),
            )
        })?;
        let content = req.content.ok_or_else(|| {
            AppError::BadRequest("projection writeback requires 'content'".into())
        })?;
        ProjectionWritebackRequest {
            entry_id,
            expected_rev,
            content,
            topic_path: req.topic_path.unwrap_or_default(),
        }
    };

    let update_req = wb.to_memory_update_request()?;
    match services
        .memory
        .update_entry_cas(
            principal.org_id,
            space_id,
            wb.entry_id,
            Some(principal.user_id),
            update_req,
        )
        .await?
    {
        Ok(entry) => Ok((StatusCode::OK, Json(entry)).into_response()),
        Err(conflict) => Ok((StatusCode::CONFLICT, Json(conflict)).into_response()),
    }
}

/* ==========================================================================
M7: Batch Memory Import (Redaction, Injection Gate, Fingerprint Dedup, Tombstone Skip)
========================================================================== */

/// Single item in a batch memory import request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryBatchImportItem {
    #[serde(default)]
    pub kind: MemoryKind,
    pub content: String,
    #[serde(default)]
    pub tier: Option<MemoryTier>,
    #[serde(default)]
    pub topic_path: Option<String>,
    #[serde(default)]
    pub summary_line: Option<String>,
    #[serde(default)]
    pub source_uri: Option<String>,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/batch-import`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryBatchImportRequest {
    pub items: Vec<MemoryBatchImportItem>,
}

/// Per-item error entry in [`MemoryBatchImportResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryBatchImportError {
    pub index: usize,
    pub reason: String,
}

/// Summary report returned by `POST /api/v1/spaces/{space_id}/memory/batch-import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryBatchImportResponse {
    pub total_items: usize,
    pub imported_count: usize,
    pub skipped_duplicate_count: usize,
    pub skipped_tombstone_count: usize,
    pub redacted_count: usize,
    pub rejected_count: usize,
    pub imported_entry_ids: Vec<Uuid>,
    pub errors: Vec<MemoryBatchImportError>,
}

/// Batch-imports external memories into a Space with automatic secret redaction, prompt-injection
/// screening, canonical fingerprint deduplication, and tombstone skipping.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/batch-import",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = MemoryBatchImportRequest,
    responses(
        (status = 200, description = "Batch import summary report", body = MemoryBatchImportResponse),
        (status = 400, description = "Invalid batch payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn batch_import_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<MemoryBatchImportRequest>,
) -> ApiResult<Json<MemoryBatchImportResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    if req.items.len() > 500 {
        return Err(AppError::BadRequest(
            "batch-import accepts at most 500 items per request".into(),
        )
        .into());
    }

    // Load active fingerprints in Space for idempotent deduplication.
    let existing_fps: Vec<String> = sqlx::query_scalar(
        r#"
        SELECT content_fingerprint
        FROM memory_entries
        WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL
        "#,
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_all(services.core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed loading existing fingerprints: {err}")))?;
    let mut seen_fps: HashSet<String> = existing_fps
        .into_iter()
        .filter(|fp| !fp.is_empty())
        .collect();

    let policy_res = services
        .memory
        .resolve_space_policy(principal.org_id, space_id, None)
        .await?;

    let mut imported_count = 0usize;
    let mut skipped_duplicate_count = 0usize;
    let mut skipped_tombstone_count = 0usize;
    let mut redacted_count = 0usize;
    let mut rejected_count = 0usize;
    let mut imported_entry_ids = Vec::new();
    let mut errors = Vec::new();

    for (index, item) in req.items.iter().enumerate() {
        let trimmed = item.content.trim();
        if trimmed.is_empty() {
            rejected_count += 1;
            errors.push(MemoryBatchImportError {
                index,
                reason: "content must not be empty".to_string(),
            });
            continue;
        }

        // Compute canonical fingerprint on redacted preview so repeated imports of the same
        // text (even containing redacted tokens) deduplicate idempotently.
        let preview_redacted = fdbase_platform::memory::secrets::redact_secrets_with_mode(
            trimmed,
            policy_res.policy.redact_mode,
        );
        let fp = compute_memory_fingerprint(&preview_redacted.text);
        if seen_fps.contains(&fp) {
            skipped_duplicate_count += 1;
            continue;
        }

        let source_uri = item
            .source_uri
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("external://batch-import/{index}"));

        let ingest_req = MemoryIngestRequest {
            kind: item.kind,
            content: trimmed.to_string(),
            source_uri,
            source_label: item
                .source_label
                .clone()
                .or_else(|| Some("Batch Import".to_string())),
            tags: item.tags.clone(),
            strategy_skill_slug: None,
            tier: Some(item.tier.unwrap_or(MemoryTier::ColdNote)),
            topic_path: item.topic_path.clone(),
            summary_line: item.summary_line.clone(),
            author_kind: Some(MemoryAuthorKind::Import),
        };

        match services
            .memory
            .ingest_with_outcome(
                principal.org_id,
                space_id,
                Some(principal.user_id),
                ingest_req,
            )
            .await
        {
            Ok(outcome) => {
                imported_count += 1;
                if outcome.entry.redaction_count > 0 {
                    redacted_count += 1;
                }
                if !outcome.entry.content_fingerprint.is_empty() {
                    seen_fps.insert(outcome.entry.content_fingerprint.clone());
                } else {
                    seen_fps.insert(fp);
                }
                imported_entry_ids.push(outcome.entry.id);
            }
            Err(AppError::Conflict(_)) => {
                skipped_tombstone_count += 1;
            }
            Err(err) => {
                rejected_count += 1;
                errors.push(MemoryBatchImportError {
                    index,
                    reason: err.to_string(),
                });
            }
        }
    }

    Ok(Json(MemoryBatchImportResponse {
        total_items: req.items.len(),
        imported_count,
        skipped_duplicate_count,
        skipped_tombstone_count,
        redacted_count,
        rejected_count,
        imported_entry_ids,
        errors,
    }))
}

/* ==========================================================================
E4: Raw Conversation History Snippet Search (`search-history`)
========================================================================== */

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/search-history`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemorySearchHistoryRequest {
    #[serde(default)]
    pub keyword: String,
    #[serde(default)]
    pub from: Option<DateTime<Utc>>,
    #[serde(default)]
    pub to: Option<DateTime<Utc>>,
    #[serde(default)]
    pub conversation_id: Option<Uuid>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/// Raw conversation message snippet returned by `search-history`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct HistoryMessageSnippetView {
    pub message_id: Uuid,
    pub conversation_id: Uuid,
    pub role: String,
    pub author_name: String,
    pub snippet: String,
    pub source_uri: String,
    pub created_at: DateTime<Utc>,
}

/// Response payload for `POST /api/v1/spaces/{space_id}/memory/search-history`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemorySearchHistoryResponse {
    pub snippets: Vec<HistoryMessageSnippetView>,
    pub total: usize,
}

/// Searches raw Space conversation history by keyword and optional time window, returning
/// concise snippets with canonical `fdb://` provenance URIs.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/search-history",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = MemorySearchHistoryRequest,
    responses(
        (status = 200, description = "Matching raw conversation snippets", body = MemorySearchHistoryResponse),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn search_memory_history(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<MemorySearchHistoryRequest>,
) -> ApiResult<Json<MemorySearchHistoryResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let snippets = services
        .memory
        .search_history(
            principal.org_id,
            space_id,
            SearchHistoryQuery {
                keyword: req.keyword,
                from: req.from,
                to: req.to,
                conversation_id: req.conversation_id,
                limit: req.limit,
            },
        )
        .await?;
    let views: Vec<HistoryMessageSnippetView> = snippets
        .into_iter()
        .map(|s| HistoryMessageSnippetView {
            message_id: s.message_id,
            conversation_id: s.conversation_id,
            role: s.role,
            author_name: s.author_name,
            snippet: s.snippet,
            source_uri: s.source_uri,
            created_at: s.created_at,
        })
        .collect();
    let total = views.len();
    Ok(Json(MemorySearchHistoryResponse {
        snippets: views,
        total,
    }))
}

/* ==========================================================================
E5: Right-to-be-Forgotten (`forget-subject` & `rtbf/export`)
========================================================================== */

/// Request payload for `POST /api/v1/spaces/{space_id}/memory/forget-subject`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ForgetMemorySubjectRequest {
    pub subject_identifier: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub window_start: Option<DateTime<Utc>>,
    #[serde(default)]
    pub window_end: Option<DateTime<Utc>>,
}

/// Verifiable RTBF audit certificate with SHA-256 checksum (aligned with `useMemoryHub.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RightToBeForgottenProofView {
    pub schema_version: u32,
    pub proof_id: String,
    pub org_id: String,
    pub space_id: String,
    pub subject_identifier: String,
    pub operator_id: String,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub generated_at: DateTime<Utc>,
    pub purged_entry_count: u64,
    pub purged_version_count: u64,
    pub tombstone_fingerprint_count: u64,
    pub tombstone_fingerprints_digest: String,
    pub sha256_checksum: String,
}

/// Thoroughly forgets all Space memories matching `subject_identifier` (and optional keywords),
/// records anti-resurrection tombstones, purges version snapshots, and returns a verifiable
/// SHA-256 [`RightToBeForgottenProofView`].
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/forget-subject",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = ForgetMemorySubjectRequest,
    responses(
        (status = 200, description = "Verifiable Right-to-be-Forgotten compliance proof", body = RightToBeForgottenProofView),
        (status = 400, description = "Invalid subject_identifier", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn forget_memory_subject(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<ForgetMemorySubjectRequest>,
) -> ApiResult<Json<RightToBeForgottenProofView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Admin)
        .await?;

    let proof = services
        .memory
        .forget_subject_with_proof(
            principal.org_id,
            space_id,
            principal.user_id,
            ForgetSubjectRequest {
                subject_identifier: req.subject_identifier,
                keywords: req.keywords,
                window_start: req.window_start,
                window_end: req.window_end,
            },
        )
        .await?;

    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.forget_subject",
            "space",
            Some(&space_id.to_string()),
            json!({
                "proof_id": proof.proof_id,
                "subject_identifier": proof.subject_identifier,
                "purged_entry_count": proof.purged_entry_count,
                "purged_version_count": proof.purged_version_count,
                "sha256_checksum": proof.sha256_checksum,
            }),
            None,
        )
        .await?;

    Ok(Json(RightToBeForgottenProofView {
        schema_version: proof.schema_version,
        proof_id: proof.proof_id,
        org_id: proof.org_id,
        space_id: proof.space_id,
        subject_identifier: proof.subject_identifier,
        operator_id: proof.operator_id,
        window_start: proof.window_start,
        window_end: proof.window_end,
        generated_at: proof.generated_at,
        purged_entry_count: proof.purged_entry_count,
        purged_version_count: proof.purged_version_count,
        tombstone_fingerprint_count: proof.tombstone_fingerprint_count,
        tombstone_fingerprints_digest: proof.tombstone_fingerprints_digest,
        sha256_checksum: proof.sha256_checksum,
    }))
}

/* ==========================================================================
E7: 5 North-Star Memory Metrics (`metrics`)
========================================================================== */

/// E7 5 North-Star memory metrics view (aligned with `useMemoryHub.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MemoryNorthStarMetricsView {
    pub recall_top5_hit_rate: f64,
    pub follow_up_reask_rate: f64,
    pub prewrite_false_reject_rate: f64,
    pub avg_hot_tier_utilization: f64,
    pub max_hot_tier_utilization: f64,
    pub hot_tier_over_cap_spaces: usize,
    pub hot_tier_truncation_events: u64,
    pub prompt_cache_hit_rate: f64,
    pub dream_proposal_acceptance_rate: f64,
    pub dream_run_undo_rate: f64,
}

/// Returns the 5 North-Star memory quality, utilization, cache, and dream governance metrics
/// for a Space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/metrics",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Space North-Star memory metrics", body = MemoryNorthStarMetricsView),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_memory_metrics(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<MemoryNorthStarMetricsView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let run_stats = sqlx::query(
        r#"
        SELECT
            COUNT(*)::bigint AS runs_total,
            COUNT(*) FILTER (WHERE status = 'undone' OR undo_applied_at IS NOT NULL)::bigint AS runs_undone
        FROM memory_dream_runs
        WHERE org_id = $1 AND space_id = $2
        "#,
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_one(services.core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed aggregating dream run stats: {err}")))?;

    let proposal_stats = sqlx::query(
        r#"
        SELECT
            COUNT(*)::bigint AS proposals_total,
            COUNT(*) FILTER (WHERE approval_status IN ('approved', 'applied'))::bigint AS proposals_accepted
        FROM memory_dream_proposals
        WHERE org_id = $1 AND space_id = $2
        "#,
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_one(services.core.db.pool())
    .await
    .map_err(|err| {
        AppError::Internal(format!("failed aggregating dream proposal stats: {err}"))
    })?;

    let telemetry_rows = sqlx::query(
        r#"
        SELECT event_kind, COUNT(*)::bigint AS cnt, COALESCE(SUM(metric_value), 0)::float8 AS total_val
        FROM memory_telemetry_events
        WHERE org_id = $1 AND space_id = $2
        GROUP BY event_kind
        "#,
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_all(services.core.db.pool())
    .await
    .map_err(|err| {
        AppError::Internal(format!("failed aggregating memory_telemetry_events: {err}"))
    })?;

    let mut counts: HashMap<String, (u64, u64)> = HashMap::new();
    for row in telemetry_rows {
        let kind: String = row.try_get("event_kind").unwrap_or_default();
        let cnt = u64::try_from(row.try_get::<i64, _>("cnt").unwrap_or(0).max(0)).unwrap_or(0);
        let sum_u64 = row
            .try_get::<f64, _>("total_val")
            .unwrap_or(0.0)
            .max(0.0)
            .round() as u64;
        counts.insert(kind, (cnt, sum_u64));
    }

    let dream_runs_total = u64::try_from(
        run_stats
            .try_get::<i64, _>("runs_total")
            .unwrap_or(0)
            .max(0),
    )
    .unwrap_or(0);
    let dream_runs_undone = u64::try_from(
        run_stats
            .try_get::<i64, _>("runs_undone")
            .unwrap_or(0)
            .max(0),
    )
    .unwrap_or(0);
    let dream_proposals_total = u64::try_from(
        proposal_stats
            .try_get::<i64, _>("proposals_total")
            .unwrap_or(0)
            .max(0),
    )
    .unwrap_or(0);
    let dream_proposals_accepted = u64::try_from(
        proposal_stats
            .try_get::<i64, _>("proposals_accepted")
            .unwrap_or(0)
            .max(0),
    )
    .unwrap_or(0);

    let telemetry = SpaceNorthStarTelemetry {
        recall_top5_hits: counts.get("recall_top5_hit").map_or(0, |v| v.1),
        recall_eval_total: counts.get("recall_eval").map_or(0, |v| v.0),
        follow_up_reask_turns: counts.get("follow_up_reask").map_or(0, |v| v.0),
        total_memory_assisted_turns: counts.get("memory_assisted_turn").map_or(0, |v| v.0),
        prewrite_false_rejects: counts.get("prewrite_false_reject").map_or(0, |v| v.0),
        prewrite_total_checks: counts.get("prewrite_check").map_or(0, |v| v.0),
        truncation_events: counts.get("hot_tier_truncation").map_or(0, |v| v.0),
        cache_read_tokens: counts.get("cache_read_tokens").map_or(0, |v| v.1),
        prompt_tokens: counts.get("prompt_tokens").map_or(0, |v| v.1),
        dream_proposals_accepted,
        dream_proposals_total,
        dream_runs_undone,
        dream_runs_total,
    };

    let metrics = services
        .memory
        .compute_space_north_star_metrics(principal.org_id, space_id, telemetry)
        .await?;

    Ok(Json(MemoryNorthStarMetricsView {
        recall_top5_hit_rate: metrics.recall_top5_hit_rate,
        follow_up_reask_rate: metrics.follow_up_reask_rate,
        prewrite_false_reject_rate: metrics.prewrite_false_reject_rate,
        avg_hot_tier_utilization: metrics.avg_hot_tier_utilization,
        max_hot_tier_utilization: metrics.max_hot_tier_utilization,
        hot_tier_over_cap_spaces: metrics.hot_tier_over_cap_spaces,
        hot_tier_truncation_events: metrics.hot_tier_truncation_events,
        prompt_cache_hit_rate: metrics.prompt_cache_hit_rate,
        dream_proposal_acceptance_rate: metrics.dream_proposal_acceptance_rate,
        dream_run_undo_rate: metrics.dream_run_undo_rate,
    }))
}
