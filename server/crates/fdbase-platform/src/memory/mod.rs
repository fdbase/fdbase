//! Pure-decision agent memory module with pre-write secret redaction, content safety checks,
//! canonical fingerprinting, frozen-opening rendering, token-budget compaction, and legacy
//! co-transactional PostgreSQL 17 storage helpers.
//!
//! Per ADR-0006, `memory_entries` (defined in `0023_memory_hub.sql` and managed by
//! `fdbase_ext::memory::MemoryHub`) is the single PostgreSQL 17 source of truth for Space memory.
//! The [`store`] submodule (`agent_memories` table) is retained strictly as legacy / internal
//! test-only infrastructure for co-transactional red-team verification and must not be used for new
//! production writes.

pub mod cache_ttl;
pub mod check;
pub mod compaction;
pub mod fingerprint;
pub mod opening;
pub mod secrets;
pub mod store;
pub mod tokens;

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
pub use fingerprint::compute_memory_fingerprint;
pub use opening::{
    FrozenOpening, MAX_WARM_PATCH_ITEMS, OpeningColdEntry, OpeningHotEntry, WarmPatchItem,
    WarmPatchKind, render_frozen_opening, render_warm_patch, render_warm_patch_for_kind,
};
pub use secrets::{
    RedactionMatch, RedactionResult, added_secrets, contains_secret, redact_secrets,
};
/// Legacy / internal-test-only co-transactional `agent_memories` store exports.
///
/// Production memory storage uses `memory_entries` via `fdbase_ext::memory::MemoryHub` (ADR-0006).
pub use store::{
    AGENT_MEMORIES_SCHEMA_SQL, MemoryRecord, UpsertMemoryInput, ensure_memory_schema,
    get_memory_in_tx, list_memories_in_tx, upsert_memory_in_tx,
};
pub use tokens::{MESSAGE_FRAMING_TOKENS, estimate_message_tokens, estimate_tokens};
