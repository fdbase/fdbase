//! Four deterministic audit gates for MemoryHub background dreamer proposals (zero I/O).
//!
//! Every proposal emitted by the tool-less dream model MUST pass all four gates before any
//! persistence or HITL queueing:
//! 1. **Verbatim quote verification**: `verbatim_quote` must exist verbatim in sanitized evidence
//!    and must NOT be a bare acknowledgement (`好的`, `收到`, `OK`, `thanks`, `got it`, etc.).
//! 2. **Bidirectional tombstone filter**: proposals matching `memory_tombstones` by canonical
//!    content fingerprint OR `source_uri` are automatically rejected.
//! 3. **`author_kind = 'user'` protection**: `update` and `retire` are strictly forbidden on
//!    user-authored entries; `move_cold` is permitted ONLY when hot tier is near full (>= 90%)
//!    AND content is preserved verbatim.
//! 4. **Change circuit breaker**: at most `<= 10` effective changes per run, and if net reduction
//!    from retire/update exceeds `1/4` of total Space entries (`net_reduction * 4 > total_entries`
//!    and `total_entries > 0`), the entire run is circuit-broken with 0 changes applied.

use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;

use fdbase_platform::memory::{
    ContentCheckScope, HOT_TIER_EVICTION_TRIGGER_PCT, compute_memory_fingerprint,
    validate_memory_content,
};
use fdbase_proto::AppError;
use fdbase_proto::dto::memory::{MemoryAuthorKind, MemoryKind, MemoryTier};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

/// Hard upper bound on effective memory mutations per single dream run.
pub const MAX_EFFECTIVE_CHANGES_PER_RUN: usize = 10;
/// Circuit-breaker denominator: `net_reduction * 4 > total_entries` trips the run.
pub const CIRCUIT_BREAK_REDUCTION_DENOMINATOR: usize = 4;
/// Hot-tier fill percentage threshold (90%) required before verbatim `move_cold` of user entries.
pub const HOT_TIER_NEAR_FULL_PCT: usize = HOT_TIER_EVICTION_TRIGGER_PCT;

/// Supported mutation actions proposed by the dream model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DreamAction {
    Add,
    Update,
    MoveCold,
    Retire,
}

impl DreamAction {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Update => "update",
            Self::MoveCold => "move_cold",
            Self::Retire => "retire",
        }
    }
}

impl fmt::Display for DreamAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DreamAction {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "add" => Ok(Self::Add),
            "update" => Ok(Self::Update),
            "move_cold" => Ok(Self::MoveCold),
            "retire" => Ok(Self::Retire),
            other => Err(AppError::BadRequest(format!(
                "invalid dream action '{other}' (expected add, update, move_cold, or retire)"
            ))),
        }
    }
}

/// Structured rejection reason emitted by the deterministic audit gates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalRejectReason {
    MissingVerbatimQuote,
    BareAcknowledgementQuote,
    QuoteNotFoundInEvidence,
    TombstoneMatchedFingerprint,
    TombstoneMatchedSourceUri,
    MissingTargetEntry,
    UserAuthorProtected,
    UserMoveColdHotTierNotNearFull,
    UserMoveColdContentModified,
    EmptyProposalContent,
    ContentSafetyViolation(String),
    ExceedsPerRunChangeCap,
    RunCircuitBroken(String),
}

impl ProposalRejectReason {
    #[must_use]
    pub fn to_reason_string(&self) -> String {
        match self {
            Self::MissingVerbatimQuote => "missing_verbatim_quote".to_string(),
            Self::BareAcknowledgementQuote => "bare_acknowledgement_quote".to_string(),
            Self::QuoteNotFoundInEvidence => "quote_not_found_in_evidence".to_string(),
            Self::TombstoneMatchedFingerprint => "tombstone_matched_fingerprint".to_string(),
            Self::TombstoneMatchedSourceUri => "tombstone_matched_source_uri".to_string(),
            Self::MissingTargetEntry => "missing_target_entry".to_string(),
            Self::UserAuthorProtected => "user_author_protected".to_string(),
            Self::UserMoveColdHotTierNotNearFull => {
                "user_move_cold_hot_tier_not_near_full".to_string()
            }
            Self::UserMoveColdContentModified => "user_move_cold_content_modified".to_string(),
            Self::EmptyProposalContent => "empty_proposal_content".to_string(),
            Self::ContentSafetyViolation(detail) => format!("content_safety_violation: {detail}"),
            Self::ExceedsPerRunChangeCap => "exceeds_per_run_change_cap".to_string(),
            Self::RunCircuitBroken(detail) => format!("run_circuit_broken: {detail}"),
        }
    }
}

/// Candidate proposal parsed from the tool-less dream model output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamProposalDraft {
    pub action: DreamAction,
    #[serde(default)]
    pub target_entry_id: Option<Uuid>,
    #[serde(default)]
    pub kind: MemoryKind,
    #[serde(default)]
    pub tier: MemoryTier,
    #[serde(default)]
    pub topic_path: String,
    #[serde(default)]
    pub summary_line: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub source_uri: String,
    #[serde(default)]
    pub verbatim_quote: String,
}

/// Lightweight snapshot of an existing active Space memory entry used during deterministic audit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExistingEntrySnapshot {
    pub id: Uuid,
    pub author_kind: MemoryAuthorKind,
    pub tier: MemoryTier,
    pub content: String,
    pub content_fingerprint: String,
    pub source_uri: String,
    pub token_estimate: usize,
}

/// Lightweight tombstone record from `memory_tombstones`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TombstoneEntry {
    pub fingerprint: String,
    pub source_uri: String,
}

/// Complete deterministic audit context for a single dream run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditContext {
    pub cleaned_evidence: String,
    pub existing_entries: Vec<ExistingEntrySnapshot>,
    pub tombstones: Vec<TombstoneEntry>,
    pub hot_tier_used_tokens: usize,
    pub hot_tier_token_cap: usize,
    pub max_changes_per_run: usize,
}

impl AuditContext {
    #[must_use]
    pub fn is_hot_tier_near_full(&self) -> bool {
        self.hot_tier_token_cap > 0
            && self.hot_tier_used_tokens.saturating_mul(100)
                >= self
                    .hot_tier_token_cap
                    .saturating_mul(HOT_TIER_NEAR_FULL_PCT)
    }
}

/// Per-proposal audit verdict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditedProposal {
    pub proposal: DreamProposalDraft,
    pub accepted: bool,
    pub reject_reason: Option<ProposalRejectReason>,
}

/// Aggregate result of running all 4 deterministic audit gates over a batch of proposals.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditOutcome {
    pub accepted: Vec<DreamProposalDraft>,
    pub rejected: Vec<AuditedProposal>,
    pub circuit_broken: bool,
    pub circuit_break_reason: Option<String>,
    pub net_reduction: usize,
    pub total_existing_entries: usize,
}

const BARE_ACKNOWLEDGEMENTS: &[&str] = &[
    "好的",
    "好",
    "好呀",
    "好哒",
    "好嘞",
    "收到",
    "ok",
    "okay",
    "k",
    "kk",
    "嗯",
    "嗯嗯",
    "行",
    "行的",
    "可以",
    "了解",
    "明白",
    "明白了",
    "知道了",
    "没问题",
    "谢谢",
    "感谢",
    "多谢",
    "thanks",
    "thank you",
    "thx",
    "ty",
    "got it",
    "gotcha",
    "roger",
    "ack",
    "sure",
    "yes",
    "yep",
    "yup",
    "fine",
    "cool",
    "lgtm",
    "sounds good",
    "no problem",
    "np",
    "noted",
    "done",
];

/// Returns `true` if `quote` is empty or consists solely of a bare acknowledgement phrase.
#[must_use]
pub fn is_bare_acknowledgement(quote: &str) -> bool {
    let normalized = normalize_ack_phrase(quote);
    if normalized.is_empty() {
        return true;
    }
    BARE_ACKNOWLEDGEMENTS.contains(&normalized.as_str())
}

/// Checks whether `verbatim_quote` appears verbatim (modulo collapsed whitespace and ASCII case)
/// inside `cleaned_evidence`.
#[must_use]
pub fn quote_exists_in_cleaned_evidence(verbatim_quote: &str, cleaned_evidence: &str) -> bool {
    let q = collapse_whitespace_lower(verbatim_quote);
    if q.is_empty() {
        return false;
    }
    let hay = collapse_whitespace_lower(cleaned_evidence);
    hay.contains(&q)
}

/// Evaluates `proposals` against all 4 deterministic audit gates.
#[must_use]
pub fn evaluate_proposals(proposals: Vec<DreamProposalDraft>, ctx: &AuditContext) -> AuditOutcome {
    let existing_by_id: HashMap<Uuid, &ExistingEntrySnapshot> =
        ctx.existing_entries.iter().map(|e| (e.id, e)).collect();
    let max_cap = if ctx.max_changes_per_run == 0 {
        MAX_EFFECTIVE_CHANGES_PER_RUN
    } else {
        ctx.max_changes_per_run.min(MAX_EFFECTIVE_CHANGES_PER_RUN)
    };

    let mut accepted: Vec<DreamProposalDraft> = Vec::new();
    let mut rejected: Vec<AuditedProposal> = Vec::new();

    for proposal in proposals {
        if let Some(reason) = evaluate_single_proposal(&proposal, ctx, &existing_by_id) {
            rejected.push(AuditedProposal {
                proposal,
                accepted: false,
                reject_reason: Some(reason),
            });
            continue;
        }

        // Gate 4a: per-run effective change cap (<= 10).
        if accepted.len() >= max_cap {
            rejected.push(AuditedProposal {
                proposal,
                accepted: false,
                reject_reason: Some(ProposalRejectReason::ExceedsPerRunChangeCap),
            });
            continue;
        }

        accepted.push(proposal);
    }

    // Gate 4b: 1/4 net-reduction circuit breaker.
    let total_existing = ctx.existing_entries.len();
    let destructive_count = accepted
        .iter()
        .filter(|p| matches!(p.action, DreamAction::Retire | DreamAction::Update))
        .count();
    let additive_count = accepted
        .iter()
        .filter(|p| p.action == DreamAction::Add)
        .count();
    let net_reduction = destructive_count.saturating_sub(additive_count);

    if total_existing > 0
        && net_reduction.saturating_mul(CIRCUIT_BREAK_REDUCTION_DENOMINATOR) > total_existing
    {
        let reason_text = format!(
            "circuit breaker tripped: net_reduction={net_reduction} exceeds 1/{CIRCUIT_BREAK_REDUCTION_DENOMINATOR} of total_entries={total_existing}"
        );
        for proposal in accepted.drain(..) {
            rejected.push(AuditedProposal {
                proposal,
                accepted: false,
                reject_reason: Some(ProposalRejectReason::RunCircuitBroken(reason_text.clone())),
            });
        }
        return AuditOutcome {
            accepted: Vec::new(),
            rejected,
            circuit_broken: true,
            circuit_break_reason: Some(reason_text),
            net_reduction,
            total_existing_entries: total_existing,
        };
    }

    AuditOutcome {
        accepted,
        rejected,
        circuit_broken: false,
        circuit_break_reason: None,
        net_reduction,
        total_existing_entries: total_existing,
    }
}

fn evaluate_single_proposal(
    proposal: &DreamProposalDraft,
    ctx: &AuditContext,
    existing_by_id: &HashMap<Uuid, &ExistingEntrySnapshot>,
) -> Option<ProposalRejectReason> {
    // Gate 1: Verbatim quote verification + bare acknowledgement rejection.
    let quote = proposal.verbatim_quote.trim();
    if quote.is_empty() {
        return Some(ProposalRejectReason::MissingVerbatimQuote);
    }
    if is_bare_acknowledgement(quote) {
        return Some(ProposalRejectReason::BareAcknowledgementQuote);
    }
    if !quote_exists_in_cleaned_evidence(quote, &ctx.cleaned_evidence) {
        return Some(ProposalRejectReason::QuoteNotFoundInEvidence);
    }

    // Content & safety validation for Add / Update.
    if matches!(proposal.action, DreamAction::Add | DreamAction::Update) {
        if proposal.content.trim().is_empty() {
            return Some(ProposalRejectReason::EmptyProposalContent);
        }
        let scope = match proposal.tier {
            MemoryTier::HotIndex => ContentCheckScope::HotIndex,
            MemoryTier::ColdNote => ContentCheckScope::ColdNote,
        };
        if let Err(violation) = validate_memory_content(&proposal.content, scope) {
            return Some(ProposalRejectReason::ContentSafetyViolation(
                violation.message,
            ));
        }
    }

    // Gate 2: Bidirectional tombstone filtering (fingerprint + source_uri).
    if matches!(proposal.action, DreamAction::Add | DreamAction::Update) {
        let candidate_fp = compute_memory_fingerprint(&proposal.content);
        let candidate_uri = proposal.source_uri.trim();
        for tomb in &ctx.tombstones {
            if !tomb.fingerprint.is_empty() && tomb.fingerprint == candidate_fp {
                return Some(ProposalRejectReason::TombstoneMatchedFingerprint);
            }
            if !tomb.source_uri.is_empty()
                && !candidate_uri.is_empty()
                && tomb.source_uri.trim().eq_ignore_ascii_case(candidate_uri)
            {
                return Some(ProposalRejectReason::TombstoneMatchedSourceUri);
            }
        }
    }

    // Gate 3: `author_kind = 'user'` protection.
    if matches!(
        proposal.action,
        DreamAction::Update | DreamAction::Retire | DreamAction::MoveCold
    ) {
        let Some(target_id) = proposal.target_entry_id else {
            return Some(ProposalRejectReason::MissingTargetEntry);
        };
        let Some(existing) = existing_by_id.get(&target_id) else {
            return Some(ProposalRejectReason::MissingTargetEntry);
        };

        if existing.author_kind == MemoryAuthorKind::User {
            match proposal.action {
                DreamAction::Update | DreamAction::Retire => {
                    return Some(ProposalRejectReason::UserAuthorProtected);
                }
                DreamAction::MoveCold => {
                    if !ctx.is_hot_tier_near_full() {
                        return Some(ProposalRejectReason::UserMoveColdHotTierNotNearFull);
                    }
                    let proposed_content = proposal.content.trim();
                    if !proposed_content.is_empty() && proposed_content != existing.content.trim() {
                        return Some(ProposalRejectReason::UserMoveColdContentModified);
                    }
                }
                DreamAction::Add => {}
            }
        }
    }

    None
}

fn normalize_ack_phrase(raw: &str) -> String {
    let stripped = raw.trim().trim_matches(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                '.' | '。'
                    | '!'
                    | '！'
                    | ','
                    | '，'
                    | '~'
                    | '～'
                    | '`'
                    | '"'
                    | '\''
                    | '「'
                    | '」'
                    | '👌'
                    | '👍'
            )
    });
    collapse_whitespace_lower(stripped)
}

fn collapse_whitespace_lower(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_ws = true;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            prev_ws = false;
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry(
        id: Uuid,
        author_kind: MemoryAuthorKind,
        content: &str,
    ) -> ExistingEntrySnapshot {
        ExistingEntrySnapshot {
            id,
            author_kind,
            tier: MemoryTier::HotIndex,
            content: content.to_string(),
            content_fingerprint: compute_memory_fingerprint(content),
            source_uri: format!("fdb://space/chat/{id}"),
            token_estimate: 100,
        }
    }

    fn base_ctx(evidence: &str) -> AuditContext {
        AuditContext {
            cleaned_evidence: evidence.to_string(),
            existing_entries: Vec::new(),
            tombstones: Vec::new(),
            hot_tier_used_tokens: 500,
            hot_tier_token_cap: 1_200,
            max_changes_per_run: MAX_EFFECTIVE_CHANGES_PER_RUN,
        }
    }

    #[test]
    fn gate1_rejects_missing_bare_ack_and_hallucinated_quotes() {
        let evidence = "好的！我们决定每晚 23:00 执行 PG17 增量备份。";
        let ctx = base_ctx(evidence);

        let proposals = vec![
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Decision,
                tier: MemoryTier::ColdNote,
                topic_path: "ops/backup".to_string(),
                summary_line: "PG17 备份".to_string(),
                content: "每晚 23:00 执行 PG17 增量备份。".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "   ".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Decision,
                tier: MemoryTier::ColdNote,
                topic_path: "ops/backup".to_string(),
                summary_line: "裸确认".to_string(),
                content: "用户确认了方案。".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "好的！".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Decision,
                tier: MemoryTier::ColdNote,
                topic_path: "ops/backup".to_string(),
                summary_line: "幻觉原话".to_string(),
                content: "每小时执行一次全量备份。".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "每小时执行一次全量备份".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Decision,
                tier: MemoryTier::ColdNote,
                topic_path: "ops/backup".to_string(),
                summary_line: "PG17 备份".to_string(),
                content: "每晚 23:00 执行 PG17 增量备份。".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "每晚 23:00 执行 PG17 增量备份".to_string(),
            },
        ];

        let outcome = evaluate_proposals(proposals, &ctx);
        assert!(!outcome.circuit_broken);
        assert_eq!(outcome.accepted.len(), 1);
        assert_eq!(outcome.rejected.len(), 3);
        assert_eq!(
            outcome.rejected[0].reject_reason,
            Some(ProposalRejectReason::MissingVerbatimQuote)
        );
        assert_eq!(
            outcome.rejected[1].reject_reason,
            Some(ProposalRejectReason::BareAcknowledgementQuote)
        );
        assert_eq!(
            outcome.rejected[2].reject_reason,
            Some(ProposalRejectReason::QuoteNotFoundInEvidence)
        );
    }

    #[test]
    fn gate2_blocks_tombstone_resurrection_by_fingerprint_or_source_uri() {
        let evidence = "记住我们以前用过 Redis 缓存，以及旧会议决定。";
        let mut ctx = base_ctx(evidence);
        ctx.tombstones = vec![
            TombstoneEntry {
                fingerprint: compute_memory_fingerprint("使用 Redis 缓存"),
                source_uri: String::new(),
            },
            TombstoneEntry {
                fingerprint: "other-fp".to_string(),
                source_uri: "fdb://meetings/old-123".to_string(),
            },
        ];

        let proposals = vec![
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Fact,
                tier: MemoryTier::ColdNote,
                topic_path: "arch".to_string(),
                summary_line: "Redis".to_string(),
                content: "- 使用 Redis 缓存。".to_string(),
                source_uri: "fdb://space/chat/9".to_string(),
                verbatim_quote: "用过 Redis 缓存".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Decision,
                tier: MemoryTier::ColdNote,
                topic_path: "meetings".to_string(),
                summary_line: "旧会议".to_string(),
                content: "旧会议中讨论过迁移方案。".to_string(),
                source_uri: "fdb://meetings/old-123".to_string(),
                verbatim_quote: "旧会议决定".to_string(),
            },
        ];

        let outcome = evaluate_proposals(proposals, &ctx);
        assert!(outcome.accepted.is_empty());
        assert_eq!(outcome.rejected.len(), 2);
        assert_eq!(
            outcome.rejected[0].reject_reason,
            Some(ProposalRejectReason::TombstoneMatchedFingerprint)
        );
        assert_eq!(
            outcome.rejected[1].reject_reason,
            Some(ProposalRejectReason::TombstoneMatchedSourceUri)
        );
    }

    #[test]
    fn gate3_protects_user_entries_and_only_allows_verbatim_move_cold_when_near_full() {
        let user_id = Uuid::new_v4();
        let evidence = "热层接近上限，整理旧规则到冷层，并尝试更新用户规则。";
        let mut ctx = base_ctx(evidence);
        ctx.existing_entries = vec![
            sample_entry(user_id, MemoryAuthorKind::User, "所有合并必须通过 CI。"),
            sample_entry(Uuid::new_v4(), MemoryAuthorKind::Dream, "dream note 1"),
            sample_entry(Uuid::new_v4(), MemoryAuthorKind::Dream, "dream note 2"),
            sample_entry(Uuid::new_v4(), MemoryAuthorKind::Dream, "dream note 3"),
            sample_entry(Uuid::new_v4(), MemoryAuthorKind::Dream, "dream note 4"),
        ];

        // Hot tier not near full (500/1200): update, retire, AND move_cold all rejected.
        let proposals = vec![
            DreamProposalDraft {
                action: DreamAction::Update,
                target_entry_id: Some(user_id),
                kind: MemoryKind::Fact,
                tier: MemoryTier::HotIndex,
                topic_path: "rules".to_string(),
                summary_line: "CI".to_string(),
                content: "改写后的规则".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "尝试更新用户规则".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::Retire,
                target_entry_id: Some(user_id),
                kind: MemoryKind::Fact,
                tier: MemoryTier::HotIndex,
                topic_path: "rules".to_string(),
                summary_line: "CI".to_string(),
                content: String::new(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "整理旧规则到冷层".to_string(),
            },
            DreamProposalDraft {
                action: DreamAction::MoveCold,
                target_entry_id: Some(user_id),
                kind: MemoryKind::Fact,
                tier: MemoryTier::ColdNote,
                topic_path: "rules".to_string(),
                summary_line: "CI".to_string(),
                content: "所有合并必须通过 CI。".to_string(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "整理旧规则到冷层".to_string(),
            },
        ];

        let outcome_not_full = evaluate_proposals(proposals.clone(), &ctx);
        assert!(outcome_not_full.accepted.is_empty());
        assert_eq!(
            outcome_not_full.rejected[0].reject_reason,
            Some(ProposalRejectReason::UserAuthorProtected)
        );
        assert_eq!(
            outcome_not_full.rejected[1].reject_reason,
            Some(ProposalRejectReason::UserAuthorProtected)
        );
        assert_eq!(
            outcome_not_full.rejected[2].reject_reason,
            Some(ProposalRejectReason::UserMoveColdHotTierNotNearFull)
        );

        // Hot tier near full (1100/1200 >= 90%): verbatim move_cold succeeds, modified move_cold fails.
        ctx.hot_tier_used_tokens = 1_100;
        let outcome_near_full = evaluate_proposals(
            vec![
                DreamProposalDraft {
                    action: DreamAction::MoveCold,
                    target_entry_id: Some(user_id),
                    kind: MemoryKind::Fact,
                    tier: MemoryTier::ColdNote,
                    topic_path: "rules".to_string(),
                    summary_line: "CI".to_string(),
                    content: "所有合并必须通过 CI。".to_string(),
                    source_uri: "fdb://space/chat/1".to_string(),
                    verbatim_quote: "整理旧规则到冷层".to_string(),
                },
                DreamProposalDraft {
                    action: DreamAction::MoveCold,
                    target_entry_id: Some(user_id),
                    kind: MemoryKind::Fact,
                    tier: MemoryTier::ColdNote,
                    topic_path: "rules".to_string(),
                    summary_line: "CI".to_string(),
                    content: "被改写的 CI 规则".to_string(),
                    source_uri: "fdb://space/chat/1".to_string(),
                    verbatim_quote: "整理旧规则到冷层".to_string(),
                },
            ],
            &ctx,
        );
        assert_eq!(outcome_near_full.accepted.len(), 1);
        assert_eq!(outcome_near_full.rejected.len(), 1);
        assert_eq!(
            outcome_near_full.rejected[0].reject_reason,
            Some(ProposalRejectReason::UserMoveColdContentModified)
        );
    }

    #[test]
    fn gate4_caps_changes_at_ten_and_trips_circuit_breaker_over_one_quarter() {
        let evidence = "批量整理确认：淘汰过时的临时条目并沉淀新事实。";
        let mut ctx = base_ctx(evidence);

        // 10 existing dream entries; retiring 3 means 3 * 4 = 12 > 10 => circuit broken with 0 applied!
        let ids: Vec<Uuid> = (0..10).map(|_| Uuid::new_v4()).collect();
        ctx.existing_entries = ids
            .iter()
            .enumerate()
            .map(|(i, id)| sample_entry(*id, MemoryAuthorKind::Dream, &format!("temp fact {i}")))
            .collect();

        let retire_three: Vec<DreamProposalDraft> = ids
            .iter()
            .take(3)
            .map(|id| DreamProposalDraft {
                action: DreamAction::Retire,
                target_entry_id: Some(*id),
                kind: MemoryKind::Fact,
                tier: MemoryTier::ColdNote,
                topic_path: "ops".to_string(),
                summary_line: "retire".to_string(),
                content: String::new(),
                source_uri: "fdb://space/chat/1".to_string(),
                verbatim_quote: "淘汰过时的临时条目".to_string(),
            })
            .collect();

        let broken = evaluate_proposals(retire_three, &ctx);
        assert!(broken.circuit_broken);
        assert!(broken.accepted.is_empty());
        assert_eq!(broken.rejected.len(), 3);
        assert_eq!(broken.net_reduction, 3);
        assert!(broken.circuit_break_reason.is_some());

        // 12 additive proposals => capped at 10, 2 rejected for ExceedsPerRunChangeCap.
        let add_twelve: Vec<DreamProposalDraft> = (0..12)
            .map(|i| DreamProposalDraft {
                action: DreamAction::Add,
                target_entry_id: None,
                kind: MemoryKind::Fact,
                tier: MemoryTier::ColdNote,
                topic_path: "facts".to_string(),
                summary_line: format!("fact {i}"),
                content: format!("新沉淀事实 #{i}"),
                source_uri: format!("fdb://space/chat/{i}"),
                verbatim_quote: "沉淀新事实".to_string(),
            })
            .collect();

        let capped = evaluate_proposals(add_twelve, &ctx);
        assert!(!capped.circuit_broken);
        assert_eq!(capped.accepted.len(), MAX_EFFECTIVE_CHANGES_PER_RUN);
        assert_eq!(capped.rejected.len(), 2);
        assert_eq!(
            capped.rejected[0].reject_reason,
            Some(ProposalRejectReason::ExceedsPerRunChangeCap)
        );
    }
}
