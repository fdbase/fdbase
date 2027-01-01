//! Shared DTOs and wire types for the `fdbase-agent-zeroclaw` four-slot bridge.
//!
//! Designed to be 100% decoupled from `fdbase-proto` and `edge-core` internals so
//! BOTH `fdbase-server` (`core.chat` & `core.bots`) and `apps/NSH/edge` (`edge-core`)
//! can depend on this crate cleanly.

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::upstream::sop_graph::NodeRunState;
use crate::upstream::thinking::ThinkingLevel;

/// Heap-allocated `Send` future alias used to keep bridge traits object-safe
/// without pulling in `async-trait`.
pub type AgentBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Conversation message role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRole {
    System,
    User,
    Assistant,
    Tool,
}

impl AgentRole {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::System => "system",
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::Tool => "tool",
        }
    }
}

/// Structured tool invocation requested by a model turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// One message in an agent conversation history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentMessage {
    pub role: AgentRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<AgentToolCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
}

impl AgentMessage {
    #[must_use]
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: AgentRole::System,
            content: content.into(),
            thinking: None,
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
        }
    }

    #[must_use]
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: AgentRole::User,
            content: content.into(),
            thinking: None,
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
        }
    }

    #[must_use]
    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: AgentRole::Assistant,
            content: content.into(),
            thinking: None,
            tool_calls: Vec::new(),
            tool_call_id: None,
            tool_name: None,
        }
    }

    #[must_use]
    pub fn assistant_tool_calls(
        content: impl Into<String>,
        thinking: Option<String>,
        tool_calls: Vec<AgentToolCall>,
    ) -> Self {
        Self {
            role: AgentRole::Assistant,
            content: content.into(),
            thinking,
            tool_calls,
            tool_call_id: None,
            tool_name: None,
        }
    }

    #[must_use]
    pub fn tool_result(
        tool_call_id: impl Into<String>,
        tool_name: impl Into<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            role: AgentRole::Tool,
            content: content.into(),
            thinking: None,
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            tool_name: Some(tool_name.into()),
        }
    }
}

/// Risk classification determining whether HITL approval is required before executing a tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolRiskLevel {
    #[default]
    ReadOnly,
    WriteRequiresApproval,
}

/// Declarative descriptor of a tool exposed to the model and RBAC filter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    #[serde(default)]
    pub risk_level: AgentToolRiskLevel,
    /// Optional owning plugin ID (e.g. `"core.workspace"`, `"core.tables"`, `"local.fs"`)
    /// used for Bot × Plugin RBAC filtering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    /// Optional capability tags (e.g. `"kb.read"`, `"fs.write"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_capabilities: Vec<String>,
}

/// Result returned by executing one tool invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToolResult {
    pub call_id: String,
    pub tool_name: String,
    pub output: String,
    pub success: bool,
    /// Optional structured payload (e.g. unified diff patch, citation refs, exit code).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

/// Structured execution trace record for one tool invocation in a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToolExecutionRecord {
    pub call_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub output: String,
    pub success: bool,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub approved: bool,
}

/// Token consumption and latency metrics accumulated across model steps.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub latency_ms: u64,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

impl AgentUsage {
    /// Accumulates another step's usage into this running total.
    pub fn accumulate(&mut self, other: &Self) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(other.prompt_tokens);
        self.completion_tokens = self
            .completion_tokens
            .saturating_add(other.completion_tokens);
        let step_total = if other.total_tokens > 0 {
            other.total_tokens
        } else {
            other.prompt_tokens.saturating_add(other.completion_tokens)
        };
        self.total_tokens = self.total_tokens.saturating_add(step_total);
        self.latency_ms = self.latency_ms.saturating_add(other.latency_ms);
        if !other.model.is_empty() {
            self.model.clone_from(&other.model);
        }
        if other.context_window.is_some() {
            self.context_window = other.context_window;
        }
    }
}

/// Streaming chunk emitted by [`crate::AgentModelProvider::stream_turn`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelStreamChunk {
    TextDelta(String),
    ThinkingDelta(String),
}

/// Request passed to [`crate::AgentModelProvider::stream_turn`].
#[derive(Debug, Clone)]
pub struct ModelTurnRequest {
    pub messages: Vec<AgentMessage>,
    pub tools: Vec<AgentToolSpec>,
    pub thinking_level: Option<ThinkingLevel>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f32>,
    pub session_id: Option<String>,
}

/// Completed response returned by [`crate::AgentModelProvider::stream_turn`].
#[derive(Debug, Clone, Default)]
pub struct ModelTurnResponse {
    pub text: String,
    pub thinking: Option<String>,
    pub tool_calls: Vec<AgentToolCall>,
    pub usage: AgentUsage,
    pub finish_reason: String,
}

/// Session-frozen memory opening injected ONCE at session start (ADR-0006).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryOpening {
    pub content: String,
    pub revision: u64,
}

/// Per-turn incremental `<warm_patch>` memory update injected OUTSIDE `<system>`
/// so Prompt Cache prefixes are never invalidated (ADR-0006).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryWarmPatch {
    pub content: String,
    pub revision: u64,
}

/// Human-in-the-loop (HITL) approval request emitted for a write-risk tool call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub call_id: String,
    pub tool_name: String,
    pub description: String,
    pub arguments: Value,
    pub risk_level: AgentToolRiskLevel,
}

/// Decision returned by [`crate::AgentApprovalHandler::request_approval`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    /// Proceed with executing the tool call immediately.
    Allow,
    /// Refuse executing the tool call and return `reason` to the model.
    Deny { reason: String },
    /// Suspend the agent turn immediately so the caller (e.g. HTTP SSE `core.chat`)
    /// can persist a pending HITL approval and resume asynchronously later.
    Suspend {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<Value>,
    },
}

/// Severity of a loop-detector or repetition-guard notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopGuardSeverity {
    Warning,
    Blocked,
    CircuitBreaker,
}

/// Unified streaming event emitted via [`crate::AgentEventSink`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEvent {
    TextDelta {
        text: String,
    },
    ThinkingDelta {
        text: String,
    },
    ToolStarted {
        call_id: String,
        tool_name: String,
        arguments: Value,
        risk_level: AgentToolRiskLevel,
    },
    ToolCompleted {
        record: AgentToolExecutionRecord,
    },
    ApprovalRequired {
        request: ApprovalRequest,
    },
    CompactionNotice {
        dropped_messages: usize,
        dropped_turns: usize,
        tokens_before: usize,
        tokens_after: usize,
        summarized: bool,
    },
    LoopGuardNotice {
        severity: LoopGuardSeverity,
        message: String,
    },
    SopStepChanged {
        step: u32,
        title: String,
        state: NodeRunState,
    },
    Usage {
        usage: AgentUsage,
    },
    Finished {
        finish_reason: AgentFinishReason,
        usage: AgentUsage,
    },
}

/// Terminal reason an agent turn ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentFinishReason {
    Completed,
    MaxStepsReached,
    LoopBroken,
    BudgetExhausted,
    SuspendedForApproval,
    Cancelled,
}

/// State snapshot returned when a turn suspends for asynchronous HITL approval.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalSuspension {
    pub request: ApprovalRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_metadata: Option<Value>,
    pub partial_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partial_thinking: Option<String>,
    pub tool_trace: Vec<AgentToolExecutionRecord>,
    pub usage: AgentUsage,
    pub messages: Vec<AgentMessage>,
}

/// Final outcome returned by [`crate::FdbZeroClawEngine::run_turn`].
#[derive(Debug, Clone)]
pub enum AgentTurnOutcome {
    Completed {
        text: String,
        thinking: Option<String>,
        finish_reason: AgentFinishReason,
        tool_trace: Vec<AgentToolExecutionRecord>,
        usage: AgentUsage,
        messages: Vec<AgentMessage>,
        steps_executed: usize,
    },
    SuspendedForApproval(Box<ApprovalSuspension>),
    Cancelled {
        partial_text: String,
        partial_thinking: Option<String>,
        tool_trace: Vec<AgentToolExecutionRecord>,
        usage: AgentUsage,
    },
}
