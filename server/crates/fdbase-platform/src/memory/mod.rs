//! Pure-decision agent memory module with pre-write secret redaction, content safety checks,
//! canonical fingerprinting, frozen-opening rendering, token-budget compaction, G0 `SKILL.md`
//! policy parsing, prompt-cache economics, lifecycle self-healing planners, bilingual retrieval
//! evaluation + RRF fusion, RTBF compliance proofs, North-Star metrics, and legacy
//! co-transactional PostgreSQL 17 storage helpers.
//!
//! Per ADR-0006, `memory_entries` (defined in `0023_memory_hub.sql` and managed by
//! `fdbase_ext::memory::MemoryHub`) is the single PostgreSQL 17 source of truth for Space memory.
//! The [`store`] submodule (`agent_memories` table) is retained strictly as legacy / internal
//! test-only infrastructure for co-transactional red-team verification and must not be used for new
//! production writes.

pub mod cache_economics;
pub mod cache_ttl;
pub mod check;
pub mod compaction;
pub mod compliance;
pub mod eval_bench;
mod eval_bench_data;
pub mod fingerprint;
pub mod lifecycle;
pub mod metrics;
pub mod opening;
pub mod policy;
pub mod secrets;
mod secrets_rules;
pub mod store;
pub mod tokens;

pub use cache_economics::{
    CacheHitHealth, CacheHitObservation, CacheHitReport, CompactionAttempt, HandoffRolloverInput,
    HandoffRolloverOutput, IdleRebaseDecision, IdleRebaseInput, IdleRebaseWindow, LoopGuard,
    LoopGuardDecision, LoopGuardTripReason, ProviderCacheTtl, render_handoff_rollover,
};
pub use cache_ttl::{
    CacheBucketKind, CacheObservationVerdict, CachePauseSample, CachePricingRates, CacheTtlInputs,
    CacheTtlResolution, CacheTtlSource, EPHEMERAL_1H_TTL_SECS, EPHEMERAL_5M_TTL_SECS,
    IDLE_REBASE_LEAD_SECS, KEEP_WARM_PING_ENABLED, MIN_OBSERVED_KEPT_BEFORE_TOKENS,
    MIN_REBASE_PREFIX_TOKENS, ObservedCacheTtl, ReportedCacheSignal, StatedCacheFact,
    classify_pause_sample, lookup_stated_cache_fact, resolve_cache_ttl,
    should_rebase_before_expiry,
};
pub use check::{ContentCheckScope, ContentViolation, validate_memory_content};
pub use compaction::{
    CompactionDecision, CompactionMessage, RebaseOutcome, RebaseSessionState, TokenBudget,
    execute_rebase, plan_compaction,
};
pub use compliance::{RightToBeForgottenInput, RightToBeForgottenProof};
pub use eval_bench::{
    DEFAULT_RRF_K, EvalCase, EvalCategory, EvalDoc, EvalMetrics, RrfCandidate, builtin_eval_cases,
    builtin_eval_corpus, default_lexical_retrieve, evaluate_retrieval, rrf_fuse,
};
pub use fingerprint::compute_memory_fingerprint;
pub use lifecycle::{
    EvictionSuggestion, HOT_TIER_EVICTION_TARGET_PCT, HOT_TIER_EVICTION_TRIGGER_PCT,
    HotTierEvictionPlan, LifecycleHotEntry, PrunePlan, TemporalReviewAction, TemporalReviewEntry,
    TemporalReviewSuggestion, VersionSnapshotMeta, analyze_temporal_review,
    plan_hot_tier_evictions, plan_rolling_prune,
};
pub use metrics::{
    HotTierUtilizationSample, MemoryCitation, MemoryCitationTier, MemoryNorthStarInput,
    MemoryNorthStarMetrics, compute_north_star_metrics, rank_memory_citations,
};
pub use opening::{
    FrozenOpening, MAX_WARM_PATCH_ITEMS, OpeningColdEntry, OpeningHotEntry, WarmPatchItem,
    WarmPatchKind, render_frozen_opening, render_warm_patch, render_warm_patch_for_kind,
};
pub use policy::{
    DEFAULT_HOT_TOKEN_CAP, DEFAULT_RETENTION_DAYS, MAX_HOT_TOKEN_CAP, MAX_RETENTION_DAYS,
    MEMORY_DEFAULT_PERSONAL_SKILL_MD, MEMORY_DEFAULT_PERSONAL_SLUG,
    MEMORY_ENTERPRISE_STRICT_SKILL_MD, MEMORY_ENTERPRISE_STRICT_SLUG, MIN_HOT_TOKEN_CAP,
    MIN_RETENTION_DAYS, MemoryPolicy, MemoryWriteMode, PolicyParseResult, PolicyWarning,
    VALID_MEMORY_KINDS, builtin_memory_policy, builtin_memory_policy_skill,
    parse_memory_policy_frontmatter,
};
pub use secrets::{
    RedactMode, RedactionMatch, RedactionResult, added_secrets, contains_secret,
    contains_secret_with_mode, detect_cross_edit_secret, detect_cross_edit_secret_with_mode,
    redact_secrets, redact_secrets_with_mode, shannon_entropy,
};
/// Legacy / internal-test-only co-transactional `agent_memories` store exports.
///
/// Production memory storage uses `memory_entries` via `fdbase_ext::memory::MemoryHub` (ADR-0006).
pub use store::{
    AGENT_MEMORIES_SCHEMA_SQL, MemoryRecord, UpsertMemoryInput, ensure_memory_schema,
    get_memory_in_tx, list_memories_in_tx, upsert_memory_in_tx,
};
pub use tokens::{MESSAGE_FRAMING_TOKENS, estimate_message_tokens, estimate_tokens};
