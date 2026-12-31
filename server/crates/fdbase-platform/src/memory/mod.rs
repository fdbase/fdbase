//! Pure-decision agent memory module with pre-write secret redaction, token-budget compaction,
//! and legacy co-transactional PostgreSQL 17 storage helpers.
//!
//! Per ADR-0006, `memory_entries` (defined in `0023_memory_hub.sql` and managed by
//! `fdbase_ext::memory::MemoryHub`) is the single PostgreSQL 17 source of truth for Space memory.
//! The [`store`] submodule (`agent_memories` table) is retained strictly as legacy / internal
//! test-only infrastructure for co-transactional red-team verification and must not be used for new
//! production writes.

pub mod compaction;
pub mod secrets;
pub mod store;
pub mod tokens;

pub use compaction::{CompactionDecision, CompactionMessage, TokenBudget, plan_compaction};
pub use secrets::{RedactionMatch, RedactionResult, contains_secret, redact_secrets};
/// Legacy / internal-test-only co-transactional `agent_memories` store exports.
///
/// Production memory storage uses `memory_entries` via `fdbase_ext::memory::MemoryHub` (ADR-0006).
pub use store::{
    AGENT_MEMORIES_SCHEMA_SQL, MemoryRecord, UpsertMemoryInput, ensure_memory_schema,
    get_memory_in_tx, list_memories_in_tx, upsert_memory_in_tx,
};
pub use tokens::{MESSAGE_FRAMING_TOKENS, estimate_message_tokens, estimate_tokens};
