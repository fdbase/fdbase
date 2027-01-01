//! Optional background memory consolidation plugin (`core.memory_dreamer`, ADR-0006 P2 M2).
//!
//! Strictly adheres to L3 module isolation (`no-cross-mod-dep`): depends ONLY on `fdbase-proto`
//! and `fdbase-platform`, never on any other `fdbase-mod-*` crate.

pub mod audit_gate;
pub mod bot_scope;
pub mod planner;
pub mod repo;
pub mod sanitizer;
pub mod sources;

pub use audit_gate::{
    AuditContext, AuditOutcome, AuditedProposal, CIRCUIT_BREAK_REDUCTION_DENOMINATOR, DreamAction,
    DreamProposalDraft, ExistingEntrySnapshot, HOT_TIER_NEAR_FULL_PCT,
    MAX_EFFECTIVE_CHANGES_PER_RUN, ProposalRejectReason, TombstoneEntry, evaluate_proposals,
    is_bare_acknowledgement, quote_exists_in_cleaned_evidence,
};
pub use bot_scope::{
    BotTriggerSource, BotTrustLevel, BotWriteDecision, BotWritePermission, BotWriteRequest,
    MemoryScope, evaluate_bot_memory_write,
};
pub use planner::{
    DreamExecutionInput, DreamExecutionReport, DreamModelClient, DreamModelRequest,
    DreamModelResponse, DreamProposalApprovalStatus, DreamRunSnapshot, DreamRunStatus,
    ExistingEntrySummary, MemoryDreamerService, SnapshotEntryDiff, parse_dream_proposals_json,
};
pub use repo::{
    CompleteDreamRunParams, CreateDreamRunParams, DreamProposalRecord, DreamRunRecord,
    MemoryDreamerRepo, NewDreamProposalRecord, TelemetryEventInput,
};
pub use sanitizer::{
    DEFAULT_MAX_PASTED_BLOCK_CHARS, DEFAULT_MAX_PASTED_BLOCK_LINES, EvidenceTurn, SanitizeConfig,
    SanitizeStats, SanitizedEvidence, sanitize_conversation_turns, sanitize_evidence,
    sanitize_evidence_with_config,
};
pub use sources::{
    InMemoryStaleEntry, MeetingFinalizedInput, MeetingMemoryCandidate, SourceChangeEvent,
    SourceChangeKind, SourcePluginKind, apply_stale_marking_in_memory, extract_meeting_candidates,
    format_stale_reason, mark_stale_by_source_uri,
};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the optional `core.memory_dreamer` plugin.
#[derive(Debug, Default, Clone, Copy)]
pub struct MemoryDreamerModule;

impl MemoryDreamerModule {
    /// Canonical plugin identifier for per-Space enable/disable checks.
    pub const PLUGIN_ID: &'static str = "core.memory_dreamer";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for MemoryDreamerModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::PLUGIN_ID,
            name: "Memory Dreamer",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_metadata_matches_memory_dreamer_contract() {
        let module = MemoryDreamerModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "core.memory_dreamer");
        assert_eq!(meta.name, "Memory Dreamer");
        assert!(!meta.version.is_empty());
    }
}
