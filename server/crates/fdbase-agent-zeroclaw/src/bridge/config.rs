//! Runtime configuration for [`crate::FdbZeroClawEngine::run_turn`].

use std::time::Duration;

use crate::upstream::loop_detector::LoopDetectorConfig;
use crate::upstream::sop_graph::SopGraph;
use crate::upstream::thinking::ThinkingLevel;

use super::types::AgentMessage;

/// Context window compaction & trimming policy.
#[derive(Debug, Clone)]
pub struct CompactionConfig {
    /// Maximum context token budget before trimming/compaction triggers.
    /// Set to `0` to disable automatic trimming/compaction.
    pub max_context_tokens: usize,
    /// Fraction of `max_context_tokens` at which summary compaction triggers (default `0.8`).
    pub trigger_ratio: f64,
    /// Minimum number of newest whole user turns always kept verbatim.
    pub keep_recent_turns: usize,
    /// When `true`, attempts an LLM summary pass before falling back to hard turn trimming.
    pub enable_llm_summary: bool,
    /// Maximum characters retained per tool result when rendering a compaction transcript.
    pub tool_result_max_chars: usize,
}

impl Default for CompactionConfig {
    fn default() -> Self {
        Self {
            max_context_tokens: 64_000,
            trigger_ratio: 0.80,
            keep_recent_turns: 4,
            enable_llm_summary: true,
            tool_result_max_chars: 1_500,
        }
    }
}

impl CompactionConfig {
    /// Computes the token count threshold at which compaction triggers.
    #[must_use]
    pub fn trigger_tokens(&self) -> Option<usize> {
        if self.max_context_tokens == 0 || !(self.trigger_ratio > 0.0 && self.trigger_ratio <= 1.0)
        {
            return None;
        }
        Some(((self.max_context_tokens as f64) * self.trigger_ratio) as usize).map(|v| v.max(1))
    }
}

/// Configuration for one [`crate::FdbZeroClawEngine::run_turn`] invocation.
#[derive(Debug, Clone)]
pub struct AgentRunConfig {
    /// Stable session/conversation identifier (used for ADR-0006 memory lookup and approvals).
    pub session_id: Option<String>,
    /// Optional base system prompt.
    ///
    /// **ADR-0006**: When `initial_messages` already begins with an `AgentRole::System`
    /// message (e.g. `CoreChatBridge`'s session-frozen `<system>` with `PromptNonce`),
    /// pass `None` or empty here and the engine will NEVER modify index 0!
    pub system_prompt: Option<String>,
    /// Optional skills prompt appended only when assembling a fresh `<system>` message.
    pub skills_prompt: Option<String>,
    /// Prior conversation messages carried into this turn.
    pub initial_messages: Vec<AgentMessage>,
    /// Optional explicit `<warm_patch>` string injected OUTSIDE `<system>` for this turn.
    pub warm_patch: Option<String>,
    /// Revision cursor of the frozen opening memory (passed to `AgentMemoryProvider::warm_patch`).
    pub opening_memory_revision: u64,
    /// Maximum number of model inference steps in this turn (default `16`).
    pub max_steps: usize,
    /// Optional ceiling on total accumulated tokens across steps in this turn.
    pub max_total_tokens: Option<u64>,
    /// Execute read-only tool calls in parallel within one step (default `true`).
    pub parallel_tool_calls: bool,
    /// Maximum concurrency for parallel read-only tool calls (default `4`).
    pub max_parallel_tools: usize,
    /// Optional thinking/reasoning level override.
    pub thinking_level: Option<ThinkingLevel>,
    /// Optional sampling temperature passed to the model provider.
    pub temperature: Option<f32>,
    /// Optional output token limit passed to the model provider.
    pub max_output_tokens: Option<u32>,
    /// Context compaction & trimming settings.
    pub compaction: CompactionConfig,
    /// Loop detector configuration.
    pub loop_detector: LoopDetectorConfig,
    /// Threshold of consecutive identical failing calls before repetition-guard warns/stops.
    pub repetition_threshold: usize,
    /// Optional plugin allowlist for Bot × Plugin RBAC filtering.
    pub allowed_plugins: Option<Vec<String>>,
    /// Optional explicit tool-name allowlist.
    pub allowed_tools: Option<Vec<String>>,
    /// Optional SOP graph guiding multi-step structured execution.
    pub sop_graph: Option<SopGraph>,
    /// Maximum self-repair retries when the model emits malformed textual tool markup.
    pub max_parse_retries: usize,
    /// Optional per-step model inference timeout.
    pub step_timeout: Option<Duration>,
    /// Optional overall turn wall-clock timeout.
    pub turn_timeout: Option<Duration>,
    /// Auto-approve `ReadOnly` tools without invoking `AgentApprovalHandler` (default `true`).
    /// `WriteRequiresApproval` tools ALWAYS invoke `AgentApprovalHandler`.
    pub auto_approve_read_only: bool,
}

impl Default for AgentRunConfig {
    fn default() -> Self {
        Self {
            session_id: None,
            system_prompt: None,
            skills_prompt: None,
            initial_messages: Vec::new(),
            warm_patch: None,
            opening_memory_revision: 0,
            max_steps: 16,
            max_total_tokens: None,
            parallel_tool_calls: true,
            max_parallel_tools: 4,
            thinking_level: None,
            temperature: None,
            max_output_tokens: None,
            compaction: CompactionConfig::default(),
            loop_detector: LoopDetectorConfig::default(),
            repetition_threshold: 3,
            allowed_plugins: None,
            allowed_tools: None,
            sop_graph: None,
            max_parse_retries: 2,
            step_timeout: None,
            turn_timeout: None,
            auto_approve_read_only: true,
        }
    }
}
