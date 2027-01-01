//! ADR-0006 P2 Memory Evolution HTTP routes (M1–M7 & E4/E5/E7):
//! - M1: Space `SKILL.md` memory policy read/write & builtin templates
//! - M2/M3: Built-in MemoryHub dreamer runs, trigger (silent skip when disabled), 1-click undo,
//!   team Space batch HITL partial/all/reject decisions, and user cross-space preference `opt-in`
//! - M4: Controlled external Markdown projection writeback through `MemoryHub` CAS (409 on conflict)
//! - M7: Batch memory import with redaction, injection rejection, fingerprint dedup & tombstone skip
//! - E4: Raw conversation history snippet search (`search-history`)
//! - E5: Enterprise Right-to-be-Forgotten (`forget-subject` / `rtbf/export`) with SHA-256 proof
//! - E7: 5 North-Star memory metrics (`metrics`)

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use fdbase_core::workspace_memory_projection::ProjectionWritebackRequest;
use fdbase_ext::{ForgetSubjectRequest, SearchHistoryQuery, SpaceNorthStarTelemetry};
use fdbase_platform::memory::compute_memory_fingerprint;
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryConflictBody, MemoryEntryView, MemoryIngestRequest, MemoryKind,
    MemoryTier,
};
use fdbase_proto::{AppError, ErrorBody, SpaceId, SpaceRole};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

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
