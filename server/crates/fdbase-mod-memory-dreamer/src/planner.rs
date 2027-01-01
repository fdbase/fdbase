//! Tool-less dream model interface, JSON proposal parser, and `MemoryDreamerService` orchestrator.
//!
//! Enforces:
//! - Silent skip with **0 LLM calls** when MemoryHub dreamer is disabled for the Space or
//!   when `MemoryPolicy::auto_dream == false` or sanitized evidence is empty.
//! - Tool-less model client contract (`DreamModelClient`): pure text-in, structured JSON-out.
//! - Full pipeline: sanitize -> model propose -> parse -> E6 bot scope gate -> 4 deterministic
//!   audit gates -> two-tier write routing (`add_only_auto` vs `hitl_batch`/`strict_hitl`) ->
//!   undo snapshot generation.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_platform::memory::{MemoryPolicy, MemoryWriteMode};
use fdbase_proto::dto::memory::{MemoryKind, MemoryTier};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::audit_gate::{
    AuditContext, AuditOutcome, DreamAction, DreamProposalDraft, ExistingEntrySnapshot,
    MAX_EFFECTIVE_CHANGES_PER_RUN, TombstoneEntry, evaluate_proposals,
};
use crate::bot_scope::{BotWritePermission, BotWriteRequest, evaluate_bot_memory_write};
use crate::sanitizer::{SanitizeConfig, SanitizeStats, sanitize_evidence_with_config};

/// Lifecycle status of a `memory_dream_runs` record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DreamRunStatus {
    Running,
    Completed,
    PendingApproval,
    CircuitBroken,
    Undone,
    Failed,
}

impl DreamRunStatus {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::PendingApproval => "pending_approval",
            Self::CircuitBroken => "circuit_broken",
            Self::Undone => "undone",
            Self::Failed => "failed",
        }
    }
}

impl fmt::Display for DreamRunStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DreamRunStatus {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "pending_approval" => Ok(Self::PendingApproval),
            "circuit_broken" => Ok(Self::CircuitBroken),
            "undone" => Ok(Self::Undone),
            "failed" => Ok(Self::Failed),
            other => Err(AppError::BadRequest(format!(
                "invalid dream run status '{other}'"
            ))),
        }
    }
}

/// Approval status of an individual `memory_dream_proposals` record.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DreamProposalApprovalStatus {
    #[default]
    Pending,
    Approved,
    Rejected,
    Applied,
    Undone,
}

impl DreamProposalApprovalStatus {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Applied => "applied",
            Self::Undone => "undone",
        }
    }
}

impl fmt::Display for DreamProposalApprovalStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DreamProposalApprovalStatus {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "pending" => Ok(Self::Pending),
            "approved" => Ok(Self::Approved),
            "rejected" => Ok(Self::Rejected),
            "applied" => Ok(Self::Applied),
            "undone" => Ok(Self::Undone),
            other => Err(AppError::BadRequest(format!(
                "invalid dream proposal approval_status '{other}'"
            ))),
        }
    }
}

/// Compact summary of an existing Space memory entry passed to the tool-less dream model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExistingEntrySummary {
    pub id: Uuid,
    pub tier: MemoryTier,
    pub content: String,
    pub source_uri: String,
}

/// Request sent to the tool-less [`DreamModelClient`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamModelRequest {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub cleaned_evidence: String,
    pub existing_summaries: Vec<ExistingEntrySummary>,
    pub max_proposals: usize,
    pub policy: MemoryPolicy,
}

/// Response returned by the tool-less [`DreamModelClient`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamModelResponse {
    pub model_id: String,
    pub raw_json: String,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
}

/// Boxed future alias for async trait methods without external `async-trait` dependency.
pub type DreamBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Tool-less LLM client contract used exclusively for proposing structured memory edits.
///
/// Implementations MUST NOT expose any tool-calling / function-calling capabilities to the model.
pub trait DreamModelClient: Send + Sync {
    fn propose<'a>(
        &'a self,
        request: DreamModelRequest,
    ) -> DreamBoxFuture<'a, Result<DreamModelResponse, AppError>>;
}

/// Per-entry before/after diff captured in [`DreamRunSnapshot`] for one-click run undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SnapshotEntryDiff {
    pub action: DreamAction,
    pub entry_id: Option<Uuid>,
    pub previous_content: Option<String>,
    pub previous_tier: Option<MemoryTier>,
    pub new_content: Option<String>,
    pub new_tier: Option<MemoryTier>,
}

/// Snapshot persisted in `memory_dream_runs.snapshot_json` to support one-click undo.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamRunSnapshot {
    pub captured_at: Option<DateTime<Utc>>,
    pub total_entries_before: usize,
    pub diffs: Vec<SnapshotEntryDiff>,
}

/// Input to [`MemoryDreamerService::run_dream`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DreamExecutionInput {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    /// Whether MemoryHub dreamer is enabled for this Space. When `false`, the service
    /// silently skips with 0 LLM calls.
    pub plugin_enabled: bool,
    pub trigger_reason: String,
    pub raw_evidence: String,
    pub policy: MemoryPolicy,
    pub existing_entries: Vec<ExistingEntrySnapshot>,
    pub tombstones: Vec<TombstoneEntry>,
    pub hot_tier_used_tokens: usize,
    pub hot_tier_token_cap: usize,
    pub bot_write_request: Option<BotWriteRequest>,
    pub sanitize_config: SanitizeConfig,
}

/// Complete outcome of a single dream orchestration cycle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DreamExecutionReport {
    pub skipped: bool,
    pub skip_reason: Option<String>,
    pub status: DreamRunStatus,
    pub model_id: String,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub sanitize_stats: SanitizeStats,
    pub audit: AuditOutcome,
    pub routed_to_hitl: bool,
    pub proposals_to_apply: Vec<DreamProposalDraft>,
    pub proposals_pending_approval: Vec<DreamProposalDraft>,
    pub snapshot: DreamRunSnapshot,
}

#[derive(Debug, Deserialize)]
struct ProposalEnvelope {
    proposals: Vec<RawProposalItem>,
}

#[derive(Debug, Deserialize)]
struct RawProposalItem {
    action: String,
    #[serde(default)]
    target_entry_id: Option<Uuid>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    tier: Option<String>,
    #[serde(default)]
    topic_path: Option<String>,
    #[serde(default)]
    summary_line: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    source_uri: Option<String>,
    #[serde(default)]
    verbatim_quote: Option<String>,
}

/// Parses structured JSON proposals returned by the tool-less dream model.
///
/// Accepts either a JSON array `[...]` or an envelope object `{"proposals": [...]}`,
/// optionally wrapped in a Markdown JSON fence.
pub fn parse_dream_proposals_json(raw: &str) -> Result<Vec<DreamProposalDraft>, AppError> {
    let trimmed = strip_optional_json_fence(raw.trim());
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let raw_items: Vec<RawProposalItem> = if trimmed.starts_with('[') {
        serde_json::from_str(trimmed).map_err(|err| {
            AppError::BadRequest(format!("invalid dream proposals JSON array: {err}"))
        })?
    } else {
        let env: ProposalEnvelope = serde_json::from_str(trimmed).map_err(|err| {
            AppError::BadRequest(format!("invalid dream proposals JSON object: {err}"))
        })?;
        env.proposals
    };

    let mut out = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        let action = DreamAction::from_str(&item.action)?;
        let kind = match item.kind.as_deref() {
            Some(raw_kind) if !raw_kind.trim().is_empty() => MemoryKind::parse(raw_kind)?,
            _ => MemoryKind::Fact,
        };
        let tier = match item.tier.as_deref() {
            Some(raw_tier) if !raw_tier.trim().is_empty() => MemoryTier::parse(raw_tier)?,
            _ => MemoryTier::ColdNote,
        };

        out.push(DreamProposalDraft {
            action,
            target_entry_id: item.target_entry_id,
            kind,
            tier,
            topic_path: item.topic_path.unwrap_or_default().trim().to_string(),
            summary_line: item.summary_line.unwrap_or_default().trim().to_string(),
            content: item.content.unwrap_or_default().trim().to_string(),
            source_uri: item.source_uri.unwrap_or_default().trim().to_string(),
            verbatim_quote: item.verbatim_quote.unwrap_or_default().trim().to_string(),
        });
    }

    Ok(out)
}

/// Orchestrator for MemoryHub built-in background dreamer.
#[derive(Debug, Clone)]
pub struct MemoryDreamerService<C> {
    client: C,
}

impl<C: DreamModelClient> MemoryDreamerService<C> {
    #[must_use]
    pub const fn new(client: C) -> Self {
        Self { client }
    }

    /// Executes one full dream cycle with plugin-enable gating, evidence sanitization,
    /// tool-less LLM proposal generation, E6 Bot write gating, 4 deterministic audit gates,
    /// and two-tier write routing (`add_only_auto` vs `hitl_batch`/`strict_hitl`).
    pub async fn run_dream(
        &self,
        input: DreamExecutionInput,
    ) -> Result<DreamExecutionReport, AppError> {
        let total_existing = input.existing_entries.len();

        // 1. Silent skip when plugin is disabled or Space policy disables auto_dream -> 0 LLM calls.
        if !input.plugin_enabled {
            return Ok(skipped_report(
                "memory dreamer is disabled in MemoryHub config for this space",
                SanitizeStats::default(),
                total_existing,
            ));
        }
        if !input.policy.auto_dream {
            return Ok(skipped_report(
                "space memory policy sets auto_dream=false",
                SanitizeStats::default(),
                total_existing,
            ));
        }

        // 2. E6 Bot write-permission pre-check (if read-only denied, skip before calling LLM).
        let bot_force_hitl = if let Some(bot_req) = input.bot_write_request.as_ref() {
            let decision = evaluate_bot_memory_write(bot_req);
            match decision.permission {
                BotWritePermission::ReadOnlyDeny => {
                    return Ok(skipped_report(
                        &decision.reason,
                        SanitizeStats::default(),
                        total_existing,
                    ));
                }
                BotWritePermission::ForceHitlProposal => true,
                BotWritePermission::AllowDirectWrite => false,
            }
        } else {
            false
        };

        // 3. Anti-pollution evidence sanitization.
        let sanitized = sanitize_evidence_with_config(&input.raw_evidence, input.sanitize_config);
        if sanitized.cleaned_text.is_empty() {
            return Ok(skipped_report(
                "no original semantic evidence remaining after sanitization",
                sanitized.stats,
                total_existing,
            ));
        }

        // 4. Invoke tool-less dream model.
        let existing_summaries: Vec<ExistingEntrySummary> = input
            .existing_entries
            .iter()
            .map(|e| ExistingEntrySummary {
                id: e.id,
                tier: e.tier,
                content: e.content.clone(),
                source_uri: e.source_uri.clone(),
            })
            .collect();

        let model_resp = self
            .client
            .propose(DreamModelRequest {
                org_id: input.org_id,
                space_id: input.space_id,
                cleaned_evidence: sanitized.cleaned_text.clone(),
                existing_summaries,
                max_proposals: MAX_EFFECTIVE_CHANGES_PER_RUN,
                policy: input.policy.clone(),
            })
            .await?;

        let parsed = parse_dream_proposals_json(&model_resp.raw_json)?;

        // 5. Run all 4 deterministic audit gates.
        let audit_ctx = AuditContext {
            cleaned_evidence: sanitized.cleaned_text,
            existing_entries: input.existing_entries.clone(),
            tombstones: input.tombstones,
            hot_tier_used_tokens: input.hot_tier_used_tokens,
            hot_tier_token_cap: input.hot_tier_token_cap,
            max_changes_per_run: MAX_EFFECTIVE_CHANGES_PER_RUN,
        };
        let audit = evaluate_proposals(parsed, &audit_ctx);

        if audit.circuit_broken {
            return Ok(DreamExecutionReport {
                skipped: false,
                skip_reason: None,
                status: DreamRunStatus::CircuitBroken,
                model_id: model_resp.model_id,
                prompt_tokens: model_resp.prompt_tokens,
                completion_tokens: model_resp.completion_tokens,
                sanitize_stats: sanitized.stats,
                audit,
                routed_to_hitl: false,
                proposals_to_apply: Vec::new(),
                proposals_pending_approval: Vec::new(),
                snapshot: DreamRunSnapshot {
                    captured_at: Some(Utc::now()),
                    total_entries_before: total_existing,
                    diffs: Vec::new(),
                },
            });
        }

        // 6. Two-tier write governance routing (M3 + E6).
        let mut proposals_to_apply = Vec::new();
        let mut proposals_pending_approval = Vec::new();

        for proposal in &audit.accepted {
            let can_auto_apply = !bot_force_hitl
                && input.policy.write_mode == MemoryWriteMode::AddOnlyAuto
                && proposal.action == DreamAction::Add;

            if can_auto_apply {
                proposals_to_apply.push(proposal.clone());
            } else {
                proposals_pending_approval.push(proposal.clone());
            }
        }

        let routed_to_hitl = !proposals_pending_approval.is_empty();
        let status = if routed_to_hitl {
            DreamRunStatus::PendingApproval
        } else {
            DreamRunStatus::Completed
        };

        let diffs = build_snapshot_diffs(&proposals_to_apply, &input.existing_entries);
        let snapshot = DreamRunSnapshot {
            captured_at: Some(Utc::now()),
            total_entries_before: total_existing,
            diffs,
        };

        Ok(DreamExecutionReport {
            skipped: false,
            skip_reason: None,
            status,
            model_id: model_resp.model_id,
            prompt_tokens: model_resp.prompt_tokens,
            completion_tokens: model_resp.completion_tokens,
            sanitize_stats: sanitized.stats,
            audit,
            routed_to_hitl,
            proposals_to_apply,
            proposals_pending_approval,
            snapshot,
        })
    }
}

fn skipped_report(
    reason: &str,
    sanitize_stats: SanitizeStats,
    total_existing: usize,
) -> DreamExecutionReport {
    DreamExecutionReport {
        skipped: true,
        skip_reason: Some(reason.to_string()),
        status: DreamRunStatus::Completed,
        model_id: String::new(),
        prompt_tokens: 0,
        completion_tokens: 0,
        sanitize_stats,
        audit: AuditOutcome {
            accepted: Vec::new(),
            rejected: Vec::new(),
            circuit_broken: false,
            circuit_break_reason: None,
            net_reduction: 0,
            total_existing_entries: total_existing,
        },
        routed_to_hitl: false,
        proposals_to_apply: Vec::new(),
        proposals_pending_approval: Vec::new(),
        snapshot: DreamRunSnapshot {
            captured_at: None,
            total_entries_before: total_existing,
            diffs: Vec::new(),
        },
    }
}

fn build_snapshot_diffs(
    to_apply: &[DreamProposalDraft],
    existing_entries: &[ExistingEntrySnapshot],
) -> Vec<SnapshotEntryDiff> {
    to_apply
        .iter()
        .map(|p| {
            let prev = p
                .target_entry_id
                .and_then(|id| existing_entries.iter().find(|e| e.id == id));
            SnapshotEntryDiff {
                action: p.action,
                entry_id: p.target_entry_id,
                previous_content: prev.map(|e| e.content.clone()),
                previous_tier: prev.map(|e| e.tier),
                new_content: if p.content.is_empty() {
                    None
                } else {
                    Some(p.content.clone())
                },
                new_tier: Some(p.tier),
            }
        })
        .collect()
}

fn strip_optional_json_fence(input: &str) -> &str {
    let trimmed = input.trim();
    if let Some(after_open) = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
    {
        if let Some(stripped) = after_open.trim().strip_suffix("```") {
            return stripped.trim();
        }
    }
    trimmed
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use fdbase_platform::memory::compute_memory_fingerprint;
    use fdbase_proto::dto::memory::MemoryAuthorKind;

    use super::*;
    use crate::bot_scope::{BotTriggerSource, BotTrustLevel, MemoryScope};

    struct CountingStubModel {
        calls: Arc<AtomicUsize>,
        response_json: String,
    }

    impl DreamModelClient for CountingStubModel {
        fn propose<'a>(
            &'a self,
            _request: DreamModelRequest,
        ) -> DreamBoxFuture<'a, Result<DreamModelResponse, AppError>> {
            let calls = Arc::clone(&self.calls);
            let raw_json = self.response_json.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(DreamModelResponse {
                    model_id: "stub-cheap-model".to_string(),
                    raw_json,
                    prompt_tokens: 120,
                    completion_tokens: 60,
                })
            })
        }
    }

    fn base_input(plugin_enabled: bool, raw_evidence: &str) -> DreamExecutionInput {
        DreamExecutionInput {
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            plugin_enabled,
            trigger_reason: "scheduled".to_string(),
            raw_evidence: raw_evidence.to_string(),
            policy: MemoryPolicy {
                write_mode: MemoryWriteMode::AddOnlyAuto,
                ..MemoryPolicy::default()
            },
            existing_entries: Vec::new(),
            tombstones: Vec::new(),
            hot_tier_used_tokens: 300,
            hot_tier_token_cap: 1_200,
            bot_write_request: None,
            sanitize_config: SanitizeConfig::default(),
        }
    }

    #[tokio::test]
    async fn disabled_plugin_silently_skips_with_zero_llm_calls()
    -> Result<(), Box<dyn std::error::Error>> {
        let calls = Arc::new(AtomicUsize::new(0));
        let svc = MemoryDreamerService::new(CountingStubModel {
            calls: Arc::clone(&calls),
            response_json: "[]".to_string(),
        });

        let report = svc
            .run_dream(base_input(false, "记住我们每周四发版。"))
            .await?;
        assert!(report.skipped);
        assert_eq!(report.status, DreamRunStatus::Completed);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        Ok(())
    }

    #[tokio::test]
    async fn full_pipeline_sanitizes_audits_and_applies_verified_proposal()
    -> Result<(), Box<dyn std::error::Error>> {
        let calls = Arc::new(AtomicUsize::new(0));
        let response_json = r#"```json
{
  "proposals": [
    {
      "action": "add",
      "kind": "decision",
      "tier": "cold_note",
      "topic_path": "release/schedule",
      "summary_line": "每周四发版",
      "content": "团队决定每周四下午进行常规发版。",
      "source_uri": "fdb://space/chat/101",
      "verbatim_quote": "每周四下午进行常规发版"
    },
    {
      "action": "add",
      "kind": "fact",
      "tier": "cold_note",
      "topic_path": "noise",
      "summary_line": "收到",
      "content": "用户回复了收到。",
      "source_uri": "fdb://space/chat/102",
      "verbatim_quote": "收到"
    }
  ]
}
```"#;

        let svc = MemoryDreamerService::new(CountingStubModel {
            calls: Arc::clone(&calls),
            response_json: response_json.to_string(),
        });

        let raw = "收到\n\n```rust\nlet x = 1;\n```\n\n我们决定每周四下午进行常规发版。";
        let report = svc.run_dream(base_input(true, raw)).await?;

        assert!(!report.skipped);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(report.sanitize_stats.removed_code_blocks, 1);
        assert_eq!(report.status, DreamRunStatus::Completed);
        assert_eq!(report.proposals_to_apply.len(), 1);
        assert_eq!(report.audit.rejected.len(), 1);
        assert_eq!(report.snapshot.diffs.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn circuit_breaker_marks_run_circuit_broken_and_writes_zero_changes()
    -> Result<(), Box<dyn std::error::Error>> {
        let calls = Arc::new(AtomicUsize::new(0));
        let e1 = Uuid::new_v4();
        let e2 = Uuid::new_v4();
        let response_json = format!(
            r#"[
  {{"action":"retire","target_entry_id":"{e1}","verbatim_quote":"淘汰两条旧规则"}},
  {{"action":"retire","target_entry_id":"{e2}","verbatim_quote":"淘汰两条旧规则"}}
]"#
        );

        let svc = MemoryDreamerService::new(CountingStubModel {
            calls: Arc::clone(&calls),
            response_json,
        });

        let mut input = base_input(true, "请淘汰两条旧规则。");
        input.existing_entries = vec![
            ExistingEntrySnapshot {
                id: e1,
                author_kind: MemoryAuthorKind::Dream,
                tier: MemoryTier::ColdNote,
                content: "old 1".to_string(),
                content_fingerprint: compute_memory_fingerprint("old 1"),
                source_uri: "fdb://space/chat/1".to_string(),
                token_estimate: 20,
            },
            ExistingEntrySnapshot {
                id: e2,
                author_kind: MemoryAuthorKind::Dream,
                tier: MemoryTier::ColdNote,
                content: "old 2".to_string(),
                content_fingerprint: compute_memory_fingerprint("old 2"),
                source_uri: "fdb://space/chat/2".to_string(),
                token_estimate: 20,
            },
            ExistingEntrySnapshot {
                id: Uuid::new_v4(),
                author_kind: MemoryAuthorKind::Dream,
                tier: MemoryTier::ColdNote,
                content: "keep 3".to_string(),
                content_fingerprint: compute_memory_fingerprint("keep 3"),
                source_uri: "fdb://space/chat/3".to_string(),
                token_estimate: 20,
            },
        ];

        // 2 retires out of 3 total entries => 2 * 4 = 8 > 3 => circuit_broken!
        let report = svc.run_dream(input).await?;
        assert_eq!(report.status, DreamRunStatus::CircuitBroken);
        assert!(report.audit.circuit_broken);
        assert!(report.proposals_to_apply.is_empty());
        assert!(report.proposals_pending_approval.is_empty());
        assert!(report.snapshot.diffs.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn unattended_cron_bot_forces_hitl_or_skips_in_readonly_mode()
    -> Result<(), Box<dyn std::error::Error>> {
        let calls = Arc::new(AtomicUsize::new(0));
        let response_json = r#"[{
            "action": "add",
            "kind": "fact",
            "tier": "cold_note",
            "content": "夜间巡检发现磁盘使用率稳定。",
            "source_uri": "fdb://space/cron/1",
            "verbatim_quote": "夜间巡检发现磁盘使用率稳定"
        }]"#;
        let svc = MemoryDreamerService::new(CountingStubModel {
            calls: Arc::clone(&calls),
            response_json: response_json.to_string(),
        });

        // Read-only unattended cron skips with 0 LLM calls.
        let mut readonly_input = base_input(true, "夜间巡检发现磁盘使用率稳定。");
        readonly_input.bot_write_request = Some(BotWriteRequest {
            bot_id: Uuid::new_v4(),
            target_scope: MemoryScope::BotRole,
            trigger_source: BotTriggerSource::UnattendedCron,
            trust_level: BotTrustLevel::Standard,
            allow_hitl_queue: false,
        });
        let readonly_report = svc.run_dream(readonly_input).await?;
        assert!(readonly_report.skipped);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // With allow_hitl_queue=true, even under AddOnlyAuto policy, proposals route to HITL.
        let mut hitl_input = base_input(true, "夜间巡检发现磁盘使用率稳定。");
        hitl_input.bot_write_request = Some(BotWriteRequest {
            bot_id: Uuid::new_v4(),
            target_scope: MemoryScope::BotRole,
            trigger_source: BotTriggerSource::UnattendedCron,
            trust_level: BotTrustLevel::Standard,
            allow_hitl_queue: true,
        });
        let hitl_report = svc.run_dream(hitl_input).await?;
        assert!(!hitl_report.skipped);
        assert_eq!(hitl_report.status, DreamRunStatus::PendingApproval);
        assert!(hitl_report.proposals_to_apply.is_empty());
        assert_eq!(hitl_report.proposals_pending_approval.len(), 1);
        Ok(())
    }
}
