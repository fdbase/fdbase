//! E5 Right-to-be-Forgotten (RTBF) audit proof export, E6 multi-bot role scope isolation
//! (`space_public` vs `bot_role`), and E7 North-Star metrics aggregation for [`MemoryHub`].

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_platform::memory::compliance::{RightToBeForgottenInput, RightToBeForgottenProof};
use fdbase_platform::memory::compute_memory_fingerprint;
use fdbase_platform::memory::metrics::{
    HotTierUtilizationSample, MemoryNorthStarInput, MemoryNorthStarMetrics,
    compute_north_star_metrics,
};
use fdbase_proto::dto::memory::{
    MemoryEntryView, MemoryIngestRequest, MemoryKind, MemoryRecallHit, MemoryRecallRequest,
    MemoryRecallResponse, MemoryTier,
};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::memory::{DEFAULT_MEMORY_RECALL_LIMIT, MAX_MEMORY_LIST_LIMIT, MemoryHub};
use crate::memory_helpers::escape_ilike;
use crate::memory_versions::{
    MEMORY_ENTRY_SELECT_COLS, bump_space_memory_rev, map_col_err, row_to_memory_entry,
    upsert_tombstone,
};

/// E6 visibility/ownership scope for multi-bot Space memory layering.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    /// Public Space-level facts/decisions shared by all members and bots.
    #[default]
    SpacePublic,
    /// Private operational memory scoped to a single Named Bot (`owner_bot_id`).
    BotRole,
}

impl MemoryScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SpacePublic => "space_public",
            Self::BotRole => "bot_role",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "space_public" | "" => Ok(Self::SpacePublic),
            "bot_role" => Ok(Self::BotRole),
            other => Err(AppError::BadRequest(format!(
                "invalid memory_scope '{other}' (expected 'space_public' or 'bot_role')"
            ))),
        }
    }
}

impl fmt::Display for MemoryScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryScope {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Filter specifying which [`MemoryScope`] and `owner_bot_id` entries are visible on list/recall.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryScopeFilter {
    /// Optional explicit scope filter (`space_public` or `bot_role`).
    pub scope: Option<MemoryScope>,
    /// Optional bot owner filter (required when accessing `bot_role` memories).
    pub owner_bot_id: Option<Uuid>,
    /// When `scope` is `None` and `owner_bot_id` is `Some`, whether `space_public` entries are
    /// included alongside that bot's own `bot_role` entries.
    pub include_space_public: bool,
}

impl Default for MemoryScopeFilter {
    fn default() -> Self {
        Self::space_public_only()
    }
}

impl MemoryScopeFilter {
    /// Visible to human users or general space views: strictly `space_public` entries only.
    #[must_use]
    pub const fn space_public_only() -> Self {
        Self {
            scope: Some(MemoryScope::SpacePublic),
            owner_bot_id: None,
            include_space_public: true,
        }
    }

    /// Visible to a specific Named Bot: its own `bot_role` entries plus `space_public` facts.
    #[must_use]
    pub const fn for_bot_with_public(bot_id: Uuid) -> Self {
        Self {
            scope: None,
            owner_bot_id: Some(bot_id),
            include_space_public: true,
        }
    }

    /// Strictly a single Named Bot's isolated `bot_role` operational memory.
    #[must_use]
    pub const fn bot_role_only(bot_id: Uuid) -> Self {
        Self {
            scope: Some(MemoryScope::BotRole),
            owner_bot_id: Some(bot_id),
            include_space_public: false,
        }
    }
}

/// Pure E6 scope-isolation predicate preventing cross-bot operational memory leakage.
#[must_use]
pub fn matches_memory_scope(
    entry_scope: MemoryScope,
    entry_owner_bot_id: Option<Uuid>,
    filter: &MemoryScopeFilter,
) -> bool {
    match filter.scope {
        Some(MemoryScope::SpacePublic) => entry_scope == MemoryScope::SpacePublic,
        Some(MemoryScope::BotRole) => {
            entry_scope == MemoryScope::BotRole
                && filter.owner_bot_id.is_some()
                && entry_owner_bot_id == filter.owner_bot_id
        }
        None => match entry_scope {
            MemoryScope::SpacePublic => filter.include_space_public,
            MemoryScope::BotRole => {
                filter.owner_bot_id.is_some() && entry_owner_bot_id == filter.owner_bot_id
            }
        },
    }
}

/// Extracts `(MemoryScope, Option<Uuid>)` from a `memory_entries.metadata_json` object.
#[must_use]
pub fn extract_entry_scope_metadata(metadata: &Value) -> (MemoryScope, Option<Uuid>) {
    let scope = metadata
        .get("memory_scope")
        .and_then(Value::as_str)
        .and_then(|s| MemoryScope::parse(s).ok())
        .unwrap_or(MemoryScope::SpacePublic);
    let owner_bot_id = metadata
        .get("owner_bot_id")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok());
    (scope, owner_bot_id)
}

/// Request payload for E5 enterprise Right-to-be-Forgotten (RTBF) subject purge & audit export.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForgetSubjectRequest {
    /// Subject identifier recorded in the compliance certificate (e.g. `user:alice@acme.example`).
    pub subject_identifier: String,
    /// Additional keywords/aliases to match and purge alongside `subject_identifier`.
    #[serde(default)]
    pub keywords: Vec<String>,
    /// Optional inclusive purge window start.
    pub window_start: Option<DateTime<Utc>>,
    /// Optional inclusive purge window end.
    pub window_end: Option<DateTime<Utc>>,
}

/// Pure helper constructing a verifiable [`RightToBeForgottenProof`] with SHA-256 checksum.
#[must_use]
#[allow(clippy::too_many_arguments)] // reason: mirrors canonical RTBF audit certificate fields
pub fn build_rtbf_proof(
    org_id: OrgId,
    space_id: SpaceId,
    subject_identifier: String,
    operator_id: UserId,
    window_start: DateTime<Utc>,
    window_end: DateTime<Utc>,
    purged_entry_count: u64,
    purged_version_count: u64,
    tombstone_fingerprints: Vec<String>,
) -> RightToBeForgottenProof {
    RightToBeForgottenProof::generate(RightToBeForgottenInput {
        proof_id: format!("rtbf-{}", Uuid::new_v4().simple()),
        org_id: org_id.to_string(),
        space_id: space_id.to_string(),
        subject_identifier,
        operator_id: operator_id.to_string(),
        window_start,
        window_end,
        generated_at: Utc::now(),
        purged_entry_count,
        purged_version_count,
        tombstone_fingerprints,
    })
}

/// Caller-supplied runtime telemetry counters merged with live PG17 Space hot-tier watermarks
/// to compute E7's 5 North-Star metrics.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceNorthStarTelemetry {
    pub recall_top5_hits: u64,
    pub recall_eval_total: u64,
    pub follow_up_reask_turns: u64,
    pub total_memory_assisted_turns: u64,
    pub prewrite_false_rejects: u64,
    pub prewrite_total_checks: u64,
    pub truncation_events: u64,
    pub cache_read_tokens: u64,
    pub prompt_tokens: u64,
    pub dream_proposals_accepted: u64,
    pub dream_proposals_total: u64,
    pub dream_runs_undone: u64,
    pub dream_runs_total: u64,
}

impl MemoryHub {
    /// E5: Thoroughly forgets all active memories matching `subject_identifier` or `keywords`
    /// within `(org_id, space_id)`, records tombstones to prevent resurrection, purges historical
    /// version snapshots for matched entries, and returns a signed [`RightToBeForgottenProof`].
    pub async fn forget_subject_with_proof(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        operator_id: UserId,
        req: ForgetSubjectRequest,
    ) -> Result<RightToBeForgottenProof, AppError> {
        let subject = req.subject_identifier.trim();
        if subject.is_empty() {
            return Err(AppError::BadRequest(
                "subject_identifier must not be empty".into(),
            ));
        }

        let mut patterns: Vec<String> = Vec::with_capacity(1 + req.keywords.len());
        patterns.push(format!("%{}%", escape_ilike(subject)));
        for kw in &req.keywords {
            let trimmed = kw.trim();
            if !trimmed.is_empty() {
                let pat = format!("%{}%", escape_ilike(trimmed));
                if !patterns.contains(&pat) {
                    patterns.push(pat);
                }
            }
        }

        let now = Utc::now();
        let window_start = req.window_start.unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
        let window_end = req.window_end.unwrap_or(now);

        let matched_rows = sqlx::query(
            r#"
            UPDATE memory_entries
            SET forgotten_at = now(),
                updated_at = now()
            WHERE org_id = $1
              AND space_id = $2
              AND forgotten_at IS NULL
              AND created_at >= $3
              AND created_at <= $4
              AND (
                  content ILIKE ANY($5::text[])
                  OR summary_line ILIKE ANY($5::text[])
                  OR topic_path ILIKE ANY($5::text[])
                  OR source_uri ILIKE ANY($5::text[])
                  OR source_label ILIKE ANY($5::text[])
                  OR tags_json::text ILIKE ANY($5::text[])
              )
            RETURNING id, content, content_fingerprint, source_uri
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(window_start)
        .bind(window_end)
        .bind(&patterns)
        .fetch_all(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed purging subject memory entries: {err}"))
        })?;

        let mut entry_ids = Vec::with_capacity(matched_rows.len());
        let mut fingerprints = Vec::with_capacity(matched_rows.len());

        for row in matched_rows {
            let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
            let content: String = row.try_get("content").map_err(map_col_err("content"))?;
            let raw_fp: String = row
                .try_get("content_fingerprint")
                .map_err(map_col_err("content_fingerprint"))?;
            let source_uri: String = row
                .try_get("source_uri")
                .map_err(map_col_err("source_uri"))?;
            let fp = if raw_fp.is_empty() {
                compute_memory_fingerprint(&content)
            } else {
                raw_fp
            };

            upsert_tombstone(
                self.pool(),
                org_id,
                space_id,
                &fp,
                &source_uri,
                Some(operator_id),
            )
            .await?;

            entry_ids.push(id);
            fingerprints.push(fp);
        }

        let purged_version_count: u64 = if entry_ids.is_empty() {
            0
        } else {
            let res = sqlx::query(
                r#"
                DELETE FROM memory_entry_versions
                WHERE org_id = $1 AND space_id = $2 AND entry_id = ANY($3::uuid[])
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(&entry_ids)
            .execute(self.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed purging memory_entry_versions: {err}"))
            })?;
            let _ = bump_space_memory_rev(self.pool(), org_id, space_id).await?;
            res.rows_affected()
        };

        let purged_entry_count = u64::try_from(entry_ids.len()).unwrap_or(u64::MAX);
        Ok(build_rtbf_proof(
            org_id,
            space_id,
            subject.to_string(),
            operator_id,
            window_start,
            window_end,
            purged_entry_count,
            purged_version_count,
            fingerprints,
        ))
    }

    /// E6: Ingests a memory entry tagged with explicit `memory_scope` (`space_public` | `bot_role`)
    /// and optional `owner_bot_id`.
    pub async fn ingest_scoped(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: Option<UserId>,
        req: MemoryIngestRequest,
        scope: MemoryScope,
        owner_bot_id: Option<Uuid>,
    ) -> Result<MemoryEntryView, AppError> {
        if scope == MemoryScope::BotRole && owner_bot_id.is_none() {
            return Err(AppError::BadRequest(
                "memory_scope 'bot_role' requires a non-empty owner_bot_id".into(),
            ));
        }

        let entry = self.ingest(org_id, space_id, created_by, req).await?;

        let scope_patch = match owner_bot_id {
            Some(bot_id) => json!({
                "memory_scope": scope.as_str(),
                "owner_bot_id": bot_id.to_string(),
            }),
            None => json!({
                "memory_scope": scope.as_str(),
            }),
        };

        sqlx::query(
            r#"
            UPDATE memory_entries
            SET metadata_json = metadata_json || $1::jsonb
            WHERE id = $2 AND org_id = $3 AND space_id = $4
            "#,
        )
        .bind(scope_patch)
        .bind(entry.id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating memory_scope metadata: {err}"))
        })?;

        Ok(entry)
    }

    /// E6: Lists active memory entries in `(org_id, space_id)` filtered by [`MemoryScopeFilter`].
    pub async fn list_entries_scoped(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        tier: Option<MemoryTier>,
        scope_filter: MemoryScopeFilter,
        limit: i64,
    ) -> Result<Vec<MemoryEntryView>, AppError> {
        let clamped_limit = limit.clamp(1, MAX_MEMORY_LIST_LIMIT);
        let scan_limit = clamped_limit
            .saturating_mul(3)
            .min(MAX_MEMORY_LIST_LIMIT * 3);
        let sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS}, metadata_json \
             FROM memory_entries \
             WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL \
               AND ($3::text IS NULL OR kind = $3) \
               AND ($4::text IS NULL OR tier = $4) \
             ORDER BY created_at DESC \
             LIMIT $5"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(kind.map(|k| k.as_str()))
            .bind(tier.map(|t| t.as_str()))
            .bind(scan_limit)
            .fetch_all(self.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed listing scoped memory_entries: {err}"))
            })?;

        let target_len = usize::try_from(clamped_limit).unwrap_or(50);
        let mut out = Vec::with_capacity(target_len.min(rows.len()));
        for row in rows {
            let metadata: Value = row
                .try_get("metadata_json")
                .map_err(map_col_err("metadata_json"))?;
            let (entry_scope, entry_bot) = extract_entry_scope_metadata(&metadata);
            if matches_memory_scope(entry_scope, entry_bot, &scope_filter) {
                out.push(row_to_memory_entry(row)?);
                if out.len() >= target_len {
                    break;
                }
            }
        }
        Ok(out)
    }

    /// E6: Recalls ranked memories in `(org_id, space_id)` enforcing [`MemoryScopeFilter`]
    /// isolation between `space_public` and per-bot `bot_role` memories.
    pub async fn recall_scoped(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        mut req: MemoryRecallRequest,
        scope_filter: MemoryScopeFilter,
    ) -> Result<MemoryRecallResponse, AppError> {
        let requested_limit = req
            .limit
            .unwrap_or(DEFAULT_MEMORY_RECALL_LIMIT)
            .clamp(1, MAX_MEMORY_LIST_LIMIT);
        req.limit = Some(requested_limit.saturating_mul(3).min(MAX_MEMORY_LIST_LIMIT));

        let mut resp = self.recall(org_id, space_id, req).await?;
        if resp.hits.is_empty() {
            return Ok(resp);
        }

        let ids: Vec<Uuid> = resp.hits.iter().map(|h| h.entry.id).collect();
        let meta_rows = sqlx::query(
            r#"
            SELECT id, metadata_json
            FROM memory_entries
            WHERE org_id = $1 AND space_id = $2 AND id = ANY($3::uuid[])
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&ids)
        .fetch_all(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed loading scope metadata for recall: {err}"))
        })?;

        let mut scope_map = std::collections::HashMap::with_capacity(meta_rows.len());
        for row in meta_rows {
            let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
            let meta: Value = row
                .try_get("metadata_json")
                .map_err(map_col_err("metadata_json"))?;
            scope_map.insert(id, extract_entry_scope_metadata(&meta));
        }

        let filtered: Vec<MemoryRecallHit> = resp
            .hits
            .into_iter()
            .filter(|hit| {
                let (entry_scope, entry_bot) = scope_map
                    .get(&hit.entry.id)
                    .copied()
                    .unwrap_or((MemoryScope::SpacePublic, None));
                matches_memory_scope(entry_scope, entry_bot, &scope_filter)
            })
            .take(usize::try_from(requested_limit).unwrap_or(DEFAULT_MEMORY_RECALL_LIMIT as usize))
            .collect();

        resp.hits = filtered;
        Ok(resp)
    }

    /// E7: Aggregates the 5 North-Star memory metrics for `(org_id, space_id)` by combining live
    /// PG17 hot-tier token watermarks, in-process dream undo snapshots, and runtime telemetry.
    pub async fn compute_space_north_star_metrics(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        telemetry: SpaceNorthStarTelemetry,
    ) -> Result<MemoryNorthStarMetrics, AppError> {
        let hot_tokens_i64: i64 = sqlx::query_scalar(
            r#"
            SELECT COALESCE(SUM(token_estimate), 0)::bigint
            FROM memory_entries
            WHERE org_id = $1
              AND space_id = $2
              AND forgotten_at IS NULL
              AND tier = 'hot_index'
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed summing hot-tier tokens: {err}")))?;

        let policy_res = self.resolve_space_policy(org_id, space_id, None).await?;
        let hot_tokens = usize::try_from(hot_tokens_i64.max(0)).unwrap_or(0);
        let hot_token_cap = policy_res.policy.hot_token_cap;

        let (local_runs_total, local_runs_undone) = {
            let guard = self.dream_snapshots().locked();
            let mut total = 0u64;
            let mut undone = 0u64;
            for snap in guard.values() {
                if snap.org_id == org_id && snap.space_id == space_id {
                    total += 1;
                    if snap.undone_at.is_some() {
                        undone += 1;
                    }
                }
            }
            (total, undone)
        };

        let input = MemoryNorthStarInput {
            recall_top5_hits: telemetry.recall_top5_hits,
            recall_eval_total: telemetry.recall_eval_total,
            follow_up_reask_turns: telemetry.follow_up_reask_turns,
            total_memory_assisted_turns: telemetry.total_memory_assisted_turns,
            prewrite_false_rejects: telemetry.prewrite_false_rejects,
            prewrite_total_checks: telemetry.prewrite_total_checks,
            space_hot_samples: vec![HotTierUtilizationSample {
                space_id: space_id.to_string(),
                hot_tokens,
                hot_token_cap,
                truncation_events: telemetry.truncation_events,
            }],
            cache_read_tokens: telemetry.cache_read_tokens,
            prompt_tokens: telemetry.prompt_tokens,
            dream_proposals_accepted: telemetry.dream_proposals_accepted,
            dream_proposals_total: telemetry.dream_proposals_total,
            dream_runs_undone: telemetry.dream_runs_undone.max(local_runs_undone),
            dream_runs_total: telemetry.dream_runs_total.max(local_runs_total),
        };

        Ok(compute_north_star_metrics(&input))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtbf_proof_generates_valid_sha256_checksum_and_detects_tampering() {
        let now = Utc::now();
        let proof = build_rtbf_proof(
            OrgId::new(),
            SpaceId::new(),
            "user:alice@acme.example".to_string(),
            UserId::new(),
            now - chrono::Duration::days(30),
            now,
            5,
            12,
            vec!["fp-a".to_string(), "fp-b".to_string(), "FP-A".to_string()],
        );
        assert_eq!(proof.purged_entry_count, 5);
        assert_eq!(proof.purged_version_count, 12);
        assert_eq!(proof.tombstone_fingerprint_count, 2);
        assert_eq!(proof.sha256_checksum.len(), 64);
        assert!(proof.verify_checksum());

        let mut tampered = proof;
        tampered.purged_entry_count = 4;
        assert!(!tampered.verify_checksum());
    }

    #[test]
    fn memory_scope_filter_isolates_space_public_and_bot_roles() {
        let bot_a = Uuid::new_v4();
        let bot_b = Uuid::new_v4();

        let public_only = MemoryScopeFilter::space_public_only();
        assert!(matches_memory_scope(
            MemoryScope::SpacePublic,
            None,
            &public_only
        ));
        assert!(!matches_memory_scope(
            MemoryScope::BotRole,
            Some(bot_a),
            &public_only
        ));

        let bot_a_view = MemoryScopeFilter::for_bot_with_public(bot_a);
        assert!(matches_memory_scope(
            MemoryScope::SpacePublic,
            None,
            &bot_a_view
        ));
        assert!(matches_memory_scope(
            MemoryScope::BotRole,
            Some(bot_a),
            &bot_a_view
        ));
        assert!(!matches_memory_scope(
            MemoryScope::BotRole,
            Some(bot_b),
            &bot_a_view
        ));

        let bot_a_private = MemoryScopeFilter::bot_role_only(bot_a);
        assert!(!matches_memory_scope(
            MemoryScope::SpacePublic,
            None,
            &bot_a_private
        ));
        assert!(matches_memory_scope(
            MemoryScope::BotRole,
            Some(bot_a),
            &bot_a_private
        ));
        assert!(!matches_memory_scope(
            MemoryScope::BotRole,
            Some(bot_b),
            &bot_a_private
        ));

        let (scope, owner) = extract_entry_scope_metadata(&json!({
            "memory_scope": "bot_role",
            "owner_bot_id": bot_a.to_string(),
        }));
        assert_eq!(scope, MemoryScope::BotRole);
        assert_eq!(owner, Some(bot_a));

        let (default_scope, default_owner) = extract_entry_scope_metadata(&json!({}));
        assert_eq!(default_scope, MemoryScope::SpacePublic);
        assert_eq!(default_owner, None);
    }
}
