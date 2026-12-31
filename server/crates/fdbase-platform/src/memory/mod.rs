//! Pure-decision agent memory module with pre-write secret redaction, token-budget compaction,
//! and co-transactional PostgreSQL 17 storage.

pub mod compaction;
pub mod secrets;
pub mod store;
pub mod tokens;

pub use compaction::{CompactionDecision, CompactionMessage, TokenBudget, plan_compaction};
pub use secrets::{RedactionMatch, RedactionResult, contains_secret, redact_secrets};
pub use store::{
    AGENT_MEMORIES_SCHEMA_SQL, MemoryRecord, UpsertMemoryInput, ensure_memory_schema,
    get_memory_in_tx, list_memories_in_tx, upsert_memory_in_tx,
};
pub use tokens::{MESSAGE_FRAMING_TOKENS, estimate_message_tokens, estimate_tokens};
