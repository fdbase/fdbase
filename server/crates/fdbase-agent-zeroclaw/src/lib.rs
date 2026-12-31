//! `fdbase-agent-zeroclaw`: Monorepo-embedded, surgically trimmed pure-Rust
//! ZeroClaw default agent execution engine for FDBase (ADR-0007).
//!
//! - Zero SQLite (`rusqlite` / `libsqlite3-sys`)
//! - Zero `aws-lc-rs`, zero `openssl`, zero `reqwest`
//! - Zero `unwrap()` / `expect()`
//! - Shared cleanly across `fdbase-server` (`core.chat` & `core.bots`) and
//!   `apps/NSH/edge` (`edge-core` local Coding mode).

pub mod bridge;
pub mod upstream;

pub use bridge::config::{AgentRunConfig, CompactionConfig};
pub use bridge::engine::FdbZeroClawEngine;
pub use bridge::error::{AgentError, AgentResult};
pub use bridge::traits::{
    AgentApprovalHandler, AgentEventSink, AgentMemoryProvider, AgentModelProvider, AgentTool,
    AgentToolRegistry, AllowAllApprovalHandler, ChannelEventSink, DenyAllWriteApprovalHandler,
    NoopEventSink, NoopMemoryProvider, StaticToolRegistry, SuspendOnWriteApprovalHandler,
};
pub use bridge::types::{
    AgentBoxFuture, AgentEvent, AgentFinishReason, AgentMessage, AgentRole, AgentToolCall,
    AgentToolExecutionRecord, AgentToolResult, AgentToolRiskLevel, AgentToolSpec, AgentTurnOutcome,
    AgentUsage, ApprovalDecision, ApprovalRequest, ApprovalSuspension, LoopGuardSeverity,
    MemoryOpening, MemoryWarmPatch, ModelStreamChunk, ModelTurnRequest, ModelTurnResponse,
};

pub use upstream::budget::{
    ExecutionTreeBudget, ExecutionTreeBudgetExhausted, ExecutionTreeBudgetRole,
    ExecutionTreeReservation,
};
pub use upstream::history::{
    PrunedOrphans, SUMMARY_CRUMB_PREFIX, SUMMARY_SYSTEM_PROMPT, TrimResult,
    estimate_messages_tokens, estimate_text_tokens, prune_orphaned_tool_messages,
    trim_to_recent_turns,
};
pub use upstream::loop_detector::{LoopDetectionResult, LoopDetector, LoopDetectorConfig};
pub use upstream::repetition::{RepetitionDisposition, RepetitionGuard, ToolRoundEvidence};
pub use upstream::sop_graph::{
    FlowRole, GraphDiagnostic, GraphLayout, GraphLegend, GraphNode, GraphPin, GraphSeverity,
    GraphWire, LayoutGeometry, LegendEntry, NodeKind, NodePosition, NodeRunState, PinClass,
    SopGraph, SopGraphRunner, TRIGGER_NODE_BASE, validate_sop_graph,
};
pub use upstream::thinking::{
    ThinkingLevel, ThinkingParams, apply_thinking_level, extract_thinking_blocks,
    parse_thinking_directive, strip_think_tags, strip_thinking_directive,
};
pub use upstream::tool_call_parser::{
    ParsedToolCall, StreamTerminalMarkerStripper, StreamTextGuard, StreamThinkTagStripper,
    TERMINAL_MARKERS, ThinkSplitOutput, canonicalize_json_for_tool_signature,
    detect_tool_call_parse_issue, parse_tool_calls, parse_tool_calls_from_text,
    strip_tool_result_blocks, strip_trailing_terminal_markers,
};
pub use upstream::turn_stop::{TurnStop, TurnStopClass, TurnStopCode};
