//! M3 two-tier Space write governance, dream-run undo snapshots, and user-level cross-space
//! preference `opt-in` with dual pre-write and pre-injection hard gates (Red Lines 3 & 4).

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_platform::memory::policy::{MemoryPolicy, MemoryWriteMode};
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryEntryView, MemoryIngestRequest, MemoryKind, MemoryRecallHit, MemoryTier,
};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::memory::MemoryHub;
use crate::memory_helpers::{
    escape_ilike, extract_recall_ilike_patterns, score_memory_match_extended,
    validate_memory_source_uri,
};
use crate::memory_versions::{
    MEMORY_ENTRY_SELECT_COLS, bump_space_memory_rev, row_to_memory_entry,
};

/// Canonical approval action kind for aggregated team-space dream proposal batches.
pub const MEMORY_DREAM_BATCH_ACTION_KIND: &str = "memory_dream_batch";

/// Space ownership/sharing tier governing default memory write policy (ADR-0006 Decision 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceGovernanceTier {
    /// Private single-user Space: defaults to `add_only_auto` with full run undo snapshots.
    PersonalPrivate,
    /// Shared multi-member / enterprise Space: aggregates proposals into 1 L1 batch HITL card.
    TeamShared,
}

/// Proposal mutation action emitted by a background dream run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DreamProposalAction {
    Add,
    Update,
    MoveCold,
    Retire,
}

impl DreamProposalAction {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Update => "update",
            Self::MoveCold => "move_cold",
            Self::Retire => "retire",
        }
    }
}

/// Single candidate memory mutation produced by a dream run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamProposalInput {
    pub proposal_id: Uuid,
    pub action: DreamProposalAction,
    pub kind: MemoryKind,
    pub tier: MemoryTier,
    pub topic_path: String,
    pub summary_line: String,
    pub content: String,
    pub source_uri: String,
    pub source_label: String,
    pub tags: Vec<String>,
    pub verbatim_quote: String,
    pub target_entry_id: Option<Uuid>,
}

/// Immutable per-entry snapshot recorded during an `add_only_auto` dream run for exact rollback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamRunSnapshotEntry {
    pub proposal_id: Uuid,
    pub entry_id: Uuid,
    pub action: DreamProposalAction,
    pub previous_version_rev: Option<i64>,
}

/// Complete snapshot of a single dream run applied in a Space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamRunRecord {
    pub run_id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub governance_tier: SpaceGovernanceTier,
    pub write_mode: MemoryWriteMode,
    pub applied_entries: Vec<DreamRunSnapshotEntry>,
    pub undone_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// Outcome of dispatching a dream run under the Space's two-tier governance policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum DreamBatchDispatchOutcome {
    /// Personal private Space (`AddOnlyAuto`): verified additive proposals applied silently.
    AutoApplied {
        run_id: Uuid,
        applied_entry_ids: Vec<Uuid>,
        skipped_count: usize,
        snapshot: DreamRunRecord,
    },
    /// Team shared Space (or explicit HITL mode): aggregated into 1 L1 batch HITL approval card.
    PendingBatchApproval {
        run_id: Uuid,
        action_kind: String,
        title: String,
        summary: String,
        payload_json: Value,
        proposal_count: usize,
    },
}

/// Result returned by [`MemoryHub::undo_dream_run`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamUndoResult {
    pub run_id: Uuid,
    pub reverted_entry_ids: Vec<Uuid>,
    pub already_undone: bool,
}

/// Reason a memory entry was hard-blocked from cross-space personal preference storage or injection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CrossSpacePreferenceViolation {
    /// Only `kind = 'preference'` entries may cross Space boundaries.
    NonPreferenceKind { kind: MemoryKind },
    /// Internal `fdb://` business resource URIs are forbidden in cross-space preferences.
    InternalFdbReference { detail: String },
    /// Business entity, project codename, or customer/commercial fact detected.
    BusinessOrCustomerFact { matched_pattern: String },
}

impl std::fmt::Display for CrossSpacePreferenceViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NonPreferenceKind { kind } => {
                write!(
                    f,
                    "cross-space preference requires kind 'preference', got '{}'",
                    kind.as_str()
                )
            }
            Self::InternalFdbReference { detail } => {
                write!(
                    f,
                    "cross-space preference cannot contain internal fdb:// business reference ({detail})"
                )
            }
            Self::BusinessOrCustomerFact { matched_pattern } => {
                write!(
                    f,
                    "cross-space preference blocked: detected business/project/customer indicator '{matched_pattern}'"
                )
            }
        }
    }
}

/// Resolves the effective [`MemoryWriteMode`] for a Space given its governance tier and parsed
/// `SKILL.md` policy.
///
/// Enforces Red Line 3: a [`SpaceGovernanceTier::TeamShared`] Space can NEVER fall back to
/// `AddOnlyAuto`; even if a misconfigured skill requests `add_only_auto`, it is upgraded to
/// `HitlBatch`.
#[must_use]
pub fn resolve_space_write_mode(
    tier: SpaceGovernanceTier,
    policy: &MemoryPolicy,
    explicit_policy_bound: bool,
) -> MemoryWriteMode {
    match tier {
        SpaceGovernanceTier::TeamShared => match policy.write_mode {
            MemoryWriteMode::StrictHitl if explicit_policy_bound => MemoryWriteMode::StrictHitl,
            _ => MemoryWriteMode::HitlBatch,
        },
        SpaceGovernanceTier::PersonalPrivate => {
            if explicit_policy_bound {
                policy.write_mode
            } else {
                MemoryWriteMode::AddOnlyAuto
            }
        }
    }
}

/// Builds the single L1 batch HITL approval payload (`action_kind = "memory_dream_batch"`)
/// aggregating all proposals from a dream run for a shared team Space.
///
/// Validates that every proposal carries a valid provenance `source_uri` (Red Line 3).
pub fn build_dream_batch_approval_payload(
    run_id: Uuid,
    space_id: SpaceId,
    strategy_skill_slug: &str,
    proposals: &[DreamProposalInput],
) -> Result<(String, String, Value), AppError> {
    if proposals.is_empty() {
        return Err(AppError::BadRequest(
            "dream batch approval requires at least one proposal".into(),
        ));
    }

    let mut items = Vec::with_capacity(proposals.len());
    for proposal in proposals {
        let valid_uri = validate_memory_source_uri(&proposal.source_uri)?;
        items.push(json!({
            "proposal_id": proposal.proposal_id,
            "action": proposal.action.as_str(),
            "kind": proposal.kind.as_str(),
            "tier": proposal.tier.as_str(),
            "topic_path": proposal.topic_path,
            "summary_line": proposal.summary_line,
            "content": proposal.content,
            "source_uri": valid_uri,
            "verbatim_quote": proposal.verbatim_quote,
            "target_entry_id": proposal.target_entry_id,
            "selected": true,
        }));
    }

    let count = items.len();
    let title = format!("Memory Dream Batch ({count} proposals)");
    let summary = format!(
        "Review and selectively approve {count} memory proposal(s) from dream run {run_id}."
    );
    let payload = json!({
        "run_id": run_id,
        "space_id": space_id,
        "strategy_skill_slug": strategy_skill_slug,
        "proposals": items,
    });
    Ok((title, summary, payload))
}

const BUSINESS_CASE_INSENSITIVE_KEYWORDS: &[&str] = &[
    "客户",
    "甲方",
    "乙方",
    "合同",
    "报价",
    "订单",
    "账期",
    "营收",
    "项目代号",
    "项目名称",
    "内部项目",
    "商业机密",
    "client:",
    "customer:",
    "account:",
    "deal:",
    "contract",
    "invoice",
    "revenue",
    "pricing",
    "nda",
    "sla",
    "crm",
    "arr",
    "mrr",
    "tenant",
    "org_id",
    "space_id",
    "inc.",
    "corp.",
    "llc",
    "ltd.",
    "gmbh",
    "有限公司",
    "股份有限公司",
    "集团",
];

const PROJECT_CODENAME_PREFIXES: &[&str] = &[
    "PROJ-",
    "PRJ-",
    "JIRA-",
    "EPIC-",
    "TICKET-",
    "CASE-",
    "DEAL-",
    "ACCT-",
    "CONTRACT-",
    "PO-",
    "RFQ-",
    "SKU-",
    "PROJECT-",
];

/// Dual-gate hard validator (used BOTH pre-write and pre-injection) guaranteeing Red Line 4:
/// only pure working-style / tone / address `preference` memories without any internal `fdb://`
/// links, project codenames, ticket IDs, or customer/business facts may cross Space boundaries.
pub fn validate_cross_space_preference(
    kind: MemoryKind,
    content: &str,
    summary_line: &str,
    source_uri: &str,
    tags: &[String],
) -> Result<(), CrossSpacePreferenceViolation> {
    if kind != MemoryKind::Preference {
        return Err(CrossSpacePreferenceViolation::NonPreferenceKind { kind });
    }

    let combined = format!("{content}\n{summary_line}\n{}", tags.join(" "));
    let lower_combined = combined.to_lowercase();
    let lower_uri = source_uri.trim().to_ascii_lowercase();

    if lower_uri.starts_with("fdb://") || lower_combined.contains("fdb://") {
        return Err(CrossSpacePreferenceViolation::InternalFdbReference {
            detail: "fdb:// URI is space-scoped and cannot cross spaces".to_string(),
        });
    }

    let upper_combined = combined.to_ascii_uppercase();
    for prefix in PROJECT_CODENAME_PREFIXES {
        if let Some(pos) = upper_combined.find(prefix) {
            let after = &upper_combined[pos + prefix.len()..];
            if after
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                return Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact {
                    matched_pattern: (*prefix).to_string(),
                });
            }
        }
    }

    // Detect "Project <CapitalizedCodename>" style references (e.g. "Project Apollo").
    let words: Vec<&str> = combined.split_whitespace().collect();
    for pair in words.windows(2) {
        if pair[0].eq_ignore_ascii_case("project")
            && pair[1]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_uppercase())
        {
            return Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact {
                matched_pattern: format!("{} {}", pair[0], pair[1]),
            });
        }
    }

    // Reject email addresses embedded in content (customer/colleague PII/entity leak).
    if has_email_like_token(&combined) {
        return Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact {
            matched_pattern: "email_address".to_string(),
        });
    }

    for kw in BUSINESS_CASE_INSENSITIVE_KEYWORDS {
        if matches_keyword(&lower_combined, kw) {
            return Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact {
                matched_pattern: (*kw).to_string(),
            });
        }
    }

    Ok(())
}

/// Pre-injection hard filter discarding any candidate hit that fails
/// [`validate_cross_space_preference`].
#[must_use]
pub fn filter_safe_cross_space_preferences(hits: Vec<MemoryRecallHit>) -> Vec<MemoryRecallHit> {
    hits.into_iter()
        .filter(|hit| {
            validate_cross_space_preference(
                hit.entry.kind,
                &hit.entry.content,
                &hit.entry.summary_line,
                &hit.entry.source_uri,
                &hit.entry.tags,
            )
            .is_ok()
        })
        .collect()
}

fn matches_keyword(haystack: &str, keyword: &str) -> bool {
    if !keyword.is_ascii() || keyword.ends_with(':') || keyword.ends_with('.') {
        return haystack.contains(keyword);
    }
    let bytes = haystack.as_bytes();
    let k_bytes = keyword.as_bytes();
    if k_bytes.is_empty() || bytes.len() < k_bytes.len() {
        return false;
    }
    let mut idx = 0usize;
    while idx + k_bytes.len() <= bytes.len() {
        if &bytes[idx..idx + k_bytes.len()] == k_bytes {
            let left_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
            let right_ok = idx + k_bytes.len() == bytes.len()
                || !bytes[idx + k_bytes.len()].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
        }
        idx += 1;
    }
    false
}

fn has_email_like_token(text: &str) -> bool {
    for token in text.split_whitespace() {
        let trimmed = token.trim_matches(|c: char| !c.is_alphanumeric() && c != '@' && c != '.');
        if let Some((local, domain)) = trimmed.split_once('@')
            && !local.is_empty()
            && domain.contains('.')
            && !domain.starts_with('.')
            && !domain.ends_with('.')
        {
            return true;
        }
    }
    false
}

fn preference_opt_in_setting_key(org_id: OrgId, user_id: UserId) -> String {
    format!("user:{org_id}:{user_id}:memory_preference_opt_in")
}

impl MemoryHub {
    /// Dispatches a completed dream run according to the Space's two-tier governance policy:
    /// - Personal private Space (`AddOnlyAuto`): silently applies `Add` proposals, attaches
    ///   `dream_run_id` metadata, and records a full snapshot for [`Self::undo_dream_run`].
    /// - Team shared Space (or explicit HITL mode): aggregates all proposals into 1 single
    ///   `memory_dream_batch` HITL approval card payload.
    pub async fn apply_or_propose_dream_run(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        governance_tier: SpaceGovernanceTier,
        run_id: Uuid,
        proposals: Vec<DreamProposalInput>,
        actor_user_id: Option<UserId>,
    ) -> Result<DreamBatchDispatchOutcome, AppError> {
        let cfg = self.get_provider_config(org_id, space_id).await?;
        let policy_res = self.resolve_space_policy(org_id, space_id, None).await?;
        let explicit_bound = !cfg.strategy_skill_slug.trim().is_empty();
        let write_mode =
            resolve_space_write_mode(governance_tier, &policy_res.policy, explicit_bound);

        if write_mode != MemoryWriteMode::AddOnlyAuto {
            let (title, summary, payload_json) = build_dream_batch_approval_payload(
                run_id,
                space_id,
                &cfg.strategy_skill_slug,
                &proposals,
            )?;
            return Ok(DreamBatchDispatchOutcome::PendingBatchApproval {
                run_id,
                action_kind: MEMORY_DREAM_BATCH_ACTION_KIND.to_string(),
                title,
                summary,
                payload_json,
                proposal_count: proposals.len(),
            });
        }

        let mut applied_entries = Vec::new();
        let mut applied_entry_ids = Vec::new();
        let mut skipped_count = 0usize;

        for proposal in proposals {
            if proposal.action != DreamProposalAction::Add {
                skipped_count += 1;
                continue;
            }
            let ingest_req = MemoryIngestRequest {
                kind: proposal.kind,
                content: proposal.content,
                source_uri: proposal.source_uri,
                source_label: Some(proposal.source_label),
                tags: proposal.tags,
                strategy_skill_slug: None,
                tier: Some(proposal.tier),
                topic_path: Some(proposal.topic_path),
                summary_line: Some(proposal.summary_line),
                author_kind: Some(MemoryAuthorKind::Dream),
            };
            match self
                .ingest(org_id, space_id, actor_user_id, ingest_req)
                .await
            {
                Ok(entry) => {
                    // Tag entry metadata with dream_run_id so undo_dream_run remains durable
                    // across process restarts.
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
                    .bind(proposal.proposal_id.to_string())
                    .bind(entry.id)
                    .bind(org_id.as_uuid())
                    .bind(space_id.as_uuid())
                    .execute(self.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!(
                            "failed tagging dream_run_id on memory_entries: {err}"
                        ))
                    })?;

                    applied_entry_ids.push(entry.id);
                    applied_entries.push(DreamRunSnapshotEntry {
                        proposal_id: proposal.proposal_id,
                        entry_id: entry.id,
                        action: DreamProposalAction::Add,
                        previous_version_rev: None,
                    });
                }
                Err(AppError::Conflict(_)) => {
                    // Tombstoned memory skipped cleanly without failing the whole run.
                    skipped_count += 1;
                }
                Err(err) => return Err(err),
            }
        }

        let snapshot = DreamRunRecord {
            run_id,
            org_id,
            space_id,
            governance_tier,
            write_mode,
            applied_entries,
            undone_at: None,
            created_at: Utc::now(),
        };
        {
            let mut guard = self.dream_snapshots().locked();
            guard.insert(run_id, snapshot.clone());
        }

        Ok(DreamBatchDispatchOutcome::AutoApplied {
            run_id,
            applied_entry_ids,
            skipped_count,
            snapshot,
        })
    }

    /// Precisely rolls back every memory entry applied by `run_id` in `(org_id, space_id)`.
    pub async fn undo_dream_run(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        run_id: Uuid,
        actor_user_id: Option<UserId>,
    ) -> Result<DreamUndoResult, AppError> {
        let cached_snapshot = {
            let guard = self.dream_snapshots().locked();
            guard.get(&run_id).cloned()
        };

        if let Some(ref snap) = cached_snapshot {
            if snap.org_id != org_id || snap.space_id != space_id {
                return Err(AppError::NotFound(format!(
                    "dream run '{run_id}' not found in space '{space_id}'"
                )));
            }
            if snap.undone_at.is_some() {
                return Ok(DreamUndoResult {
                    run_id,
                    reverted_entry_ids: Vec::new(),
                    already_undone: true,
                });
            }
        }

        let db_entry_ids: Vec<Uuid> = sqlx::query_scalar(
            r#"
            SELECT id
            FROM memory_entries
            WHERE org_id = $1
              AND space_id = $2
              AND forgotten_at IS NULL
              AND metadata_json->>'dream_run_id' = $3
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(run_id.to_string())
        .fetch_all(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed querying dream run entries: {err}")))?;

        let mut target_entries: HashMap<Uuid, Option<i64>> = HashMap::new();
        for id in db_entry_ids {
            target_entries.insert(id, None);
        }
        if let Some(snap) = cached_snapshot {
            for item in snap.applied_entries {
                target_entries.insert(item.entry_id, item.previous_version_rev);
            }
        }

        let mut reverted_entry_ids = Vec::new();
        for (entry_id, prev_rev) in target_entries {
            if let Some(rev) = prev_rev {
                if self
                    .restore_version(org_id, space_id, entry_id, rev, actor_user_id)
                    .await
                    .is_ok()
                {
                    reverted_entry_ids.push(entry_id);
                }
            } else if self
                .forget_entry_with_actor(org_id, space_id, entry_id, actor_user_id)
                .await
                .is_ok()
            {
                reverted_entry_ids.push(entry_id);
            }
        }

        if !reverted_entry_ids.is_empty() {
            let _ = bump_space_memory_rev(self.pool(), org_id, space_id).await?;
        }

        {
            let mut guard = self.dream_snapshots().locked();
            if let Some(snap) = guard.get_mut(&run_id) {
                snap.undone_at = Some(Utc::now());
            }
        }

        Ok(DreamUndoResult {
            run_id,
            reverted_entry_ids,
            already_undone: false,
        })
    }

    /// Reads the user-level cross-space personal preference `opt-in` flag (defaults to `false`).
    pub async fn get_user_preference_opt_in(
        &self,
        org_id: OrgId,
        user_id: UserId,
    ) -> Result<bool, AppError> {
        let key = preference_opt_in_setting_key(org_id, user_id);
        let value: Option<Value> =
            sqlx::query_scalar("SELECT value_json FROM system_settings WHERE key = $1")
                .bind(&key)
                .fetch_optional(self.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed reading user preference opt-in: {err}"))
                })?;

        Ok(value
            .and_then(|v| v.get("enabled").and_then(Value::as_bool))
            .unwrap_or(false))
    }

    /// Sets the user-level cross-space personal preference `opt-in` flag.
    pub async fn set_user_preference_opt_in(
        &self,
        org_id: OrgId,
        user_id: UserId,
        enabled: bool,
    ) -> Result<bool, AppError> {
        let key = preference_opt_in_setting_key(org_id, user_id);
        let payload = json!({
            "enabled": enabled,
            "org_id": org_id,
            "user_id": user_id,
        });
        sqlx::query(
            r#"
            INSERT INTO system_settings (key, value_json, updated_by, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (key) DO UPDATE SET
                value_json = EXCLUDED.value_json,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            "#,
        )
        .bind(&key)
        .bind(payload)
        .bind(user_id.as_uuid())
        .execute(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating user preference opt-in: {err}"))
        })?;

        Ok(enabled)
    }

    /// Ingests a user preference explicitly marked eligible for cross-space recall after passing
    /// the pre-write hard gate ([`validate_cross_space_preference`]).
    pub async fn ingest_cross_space_preference(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        user_id: UserId,
        req: MemoryIngestRequest,
    ) -> Result<MemoryEntryView, AppError> {
        let summary_preview = req.summary_line.as_deref().unwrap_or("");
        validate_cross_space_preference(
            req.kind,
            &req.content,
            summary_preview,
            &req.source_uri,
            &req.tags,
        )
        .map_err(|v| AppError::BadRequest(format!("policy_violation(422): {v}")))?;

        let entry = self.ingest(org_id, space_id, Some(user_id), req).await?;

        sqlx::query(
            r#"
            UPDATE memory_entries
            SET metadata_json = metadata_json || '{"cross_space_preference": true}'::jsonb
            WHERE id = $1 AND org_id = $2 AND space_id = $3
            "#,
        )
        .bind(entry.id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(self.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed marking cross_space_preference metadata: {err}"
            ))
        })?;

        Ok(entry)
    }

    /// Recalls cross-space user preferences ONLY when the user has explicitly opted in, applying
    /// the pre-injection hard gate ([`filter_safe_cross_space_preferences`]) so business facts,
    /// project codenames, customer details, or internal `fdb://` references never leak across Spaces.
    pub async fn recall_cross_space_preferences(
        &self,
        org_id: OrgId,
        user_id: UserId,
        current_space_id: SpaceId,
        query: &str,
        limit: i64,
    ) -> Result<Vec<MemoryRecallHit>, AppError> {
        if !self.get_user_preference_opt_in(org_id, user_id).await? {
            return Ok(Vec::new());
        }

        let trimmed = query.trim();
        let clamped_limit = limit.clamp(1, 50);
        let like_pattern = format!("%{}%", escape_ilike(trimmed));
        let ilike_terms = extract_recall_ilike_patterns(trimmed);

        let sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS}, \
                    CASE WHEN $4 = '' THEN 0.5::float8 \
                         ELSE ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $4))::float8 \
                    END AS fts_rank \
             FROM memory_entries \
             WHERE org_id = $1 \
               AND created_by = $2 \
               AND space_id <> $3 \
               AND forgotten_at IS NULL \
               AND kind = 'preference' \
               AND COALESCE(metadata_json->>'cross_space_preference', 'false') = 'true' \
               AND ( \
                   $4 = '' \
                   OR to_tsvector('simple', content) @@ plainto_tsquery('simple', $4) \
                   OR content ILIKE $5 ESCAPE '\\' \
                   OR summary_line ILIKE $5 ESCAPE '\\' \
                   OR (cardinality($6::text[]) > 0 AND (content || ' ' || summary_line) ILIKE ALL($6::text[])) \
               ) \
             ORDER BY fts_rank DESC, updated_at DESC \
             LIMIT $7"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(user_id.as_uuid())
            .bind(current_space_id.as_uuid())
            .bind(trimmed)
            .bind(&like_pattern)
            .bind(&ilike_terms)
            .bind(clamped_limit)
            .fetch_all(self.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed recalling cross-space preferences: {err}"))
            })?;

        let mut raw_hits = Vec::with_capacity(rows.len());
        for row in rows {
            let fts_rank: f64 = row.try_get("fts_rank").unwrap_or(0.0);
            let entry = row_to_memory_entry(row)?;
            let (score, _) = score_memory_match_extended(
                trimmed,
                &entry.content,
                &entry.topic_path,
                &entry.summary_line,
                &entry.tags,
                fts_rank,
            );
            raw_hits.push(MemoryRecallHit {
                entry,
                score,
                matched_via: "cross_space_preference".to_string(),
            });
        }

        // Pre-injection hard gate (second line of defense — Red Line 4).
        Ok(filter_safe_cross_space_preferences(raw_hits))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_tier_write_mode_never_allows_auto_add_on_team_space() {
        let personal_policy = MemoryPolicy {
            write_mode: MemoryWriteMode::AddOnlyAuto,
            ..MemoryPolicy::default()
        };
        assert_eq!(
            resolve_space_write_mode(
                SpaceGovernanceTier::PersonalPrivate,
                &personal_policy,
                false
            ),
            MemoryWriteMode::AddOnlyAuto
        );
        // TeamShared must force HitlBatch even if a skill specifies AddOnlyAuto (Red Line 3).
        assert_eq!(
            resolve_space_write_mode(SpaceGovernanceTier::TeamShared, &personal_policy, true),
            MemoryWriteMode::HitlBatch
        );

        let strict_policy = MemoryPolicy {
            write_mode: MemoryWriteMode::StrictHitl,
            ..MemoryPolicy::default()
        };
        assert_eq!(
            resolve_space_write_mode(SpaceGovernanceTier::TeamShared, &strict_policy, true),
            MemoryWriteMode::StrictHitl
        );
    }

    #[test]
    fn cross_space_preference_hard_gate_blocks_non_preferences_and_business_facts() {
        // Pure personal working-style preference passes cleanly.
        assert!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "回答请尽量使用简洁中文，优先给出结论再列要点。",
                "偏好简洁中文输出",
                "external://user-profile/style",
                &["style".to_string(), "language".to_string()],
            )
            .is_ok()
        );

        // Non-preference kind is hard-blocked.
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Fact,
                "User prefers dark mode",
                "dark mode",
                "external://user-profile/ui",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::NonPreferenceKind {
                kind: MemoryKind::Fact
            })
        ));

        // Internal fdb:// URI in source_uri or content is hard-blocked.
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "Use bullet points",
                "bullets",
                "fdb://00000000-0000-0000-0000-000000000001/kb/doc/doc-1",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::InternalFdbReference { .. })
        ));
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "Always reference fdb://space-1/kb/doc/pricing when replying",
                "ref",
                "external://user/pref",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::InternalFdbReference { .. })
        ));

        // Project codename, ticket ID, customer facts, and emails are hard-blocked.
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "For PROJ-402 always summarize milestones in English",
                "proj style",
                "external://user/pref",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact { .. })
        ));
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "Project Apollo updates should use tables",
                "apollo",
                "external://user/pref",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact { .. })
        ));
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "给重要客户发报价单前需要附带合同条款",
                "客户偏好",
                "external://user/pref",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact { .. })
        ));
        assert!(matches!(
            validate_cross_space_preference(
                MemoryKind::Preference,
                "Always cc alice@acme.example on summaries",
                "cc preference",
                "external://user/pref",
                &[],
            ),
            Err(CrossSpacePreferenceViolation::BusinessOrCustomerFact { .. })
        ));
    }

    #[test]
    fn dream_batch_approval_payload_aggregates_all_proposals_into_one_card()
    -> Result<(), Box<dyn std::error::Error>> {
        let run_id = Uuid::new_v4();
        let space_id = SpaceId::new();
        let p1 = DreamProposalInput {
            proposal_id: Uuid::new_v4(),
            action: DreamProposalAction::Add,
            kind: MemoryKind::Decision,
            tier: MemoryTier::HotIndex,
            topic_path: "decisions/db".to_string(),
            summary_line: "PG17 single SSOT".to_string(),
            content: "Use PostgreSQL 17 as single SSOT.".to_string(),
            source_uri: format!("fdb://{space_id}/chat/message/{}", Uuid::new_v4()),
            source_label: "Chat".to_string(),
            tags: vec!["pg17".to_string()],
            verbatim_quote: "Use PostgreSQL 17 as single SSOT.".to_string(),
            target_entry_id: None,
        };
        let p2 = DreamProposalInput {
            proposal_id: Uuid::new_v4(),
            action: DreamProposalAction::MoveCold,
            kind: MemoryKind::Fact,
            tier: MemoryTier::ColdNote,
            topic_path: "ops/legacy".to_string(),
            summary_line: "Move old note to cold".to_string(),
            content: "Archived migration notes.".to_string(),
            source_uri: format!("fdb://{space_id}/kb/doc/doc-9"),
            source_label: "KB".to_string(),
            tags: vec![],
            verbatim_quote: "Archived migration notes.".to_string(),
            target_entry_id: Some(Uuid::new_v4()),
        };

        let (title, summary, payload) = build_dream_batch_approval_payload(
            run_id,
            space_id,
            "memory-enterprise-strict",
            &[p1, p2],
        )?;
        assert!(title.contains("2 proposals"));
        assert!(summary.contains(&run_id.to_string()));
        assert_eq!(payload["proposals"].as_array().map(Vec::len), Some(2));
        Ok(())
    }
}
