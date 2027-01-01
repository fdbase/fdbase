//! Pure gateway domain types, URL/SSRF validation, multi-protocol SSE delta & parallel
//! tool-call assemblers (OpenAI Chat, OpenAI Responses, Anthropic, Gemini, Ollama),
//! and token estimation helpers.

use std::collections::BTreeMap;

use fdbase_platform::netsec;
use fdbase_proto::dto::chat::TokenUsage;
use fdbase_proto::{AppError, ProviderId, ProviderKind, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(super) const MOCK_SCHEME_PREFIX: &str = "mock://";

/// Role + content message passed to the LLM gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// Structured tool call requested by an LLM during a streaming turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallRequest {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// Rich chat message supporting plain text, assistant tool calls, tool results,
/// and optional Gemini `thoughtSignature` replay tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayChatMessage {
    pub role: String,
    pub content: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub tool_call_id: Option<String>,
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thought_signatures: BTreeMap<String, String>,
}

impl GatewayChatMessage {
    /// Creates a standard text message for any role (`system`, `user`, `assistant`).
    #[must_use]
    pub fn text(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            name: None,
            thought_signatures: BTreeMap::new(),
        }
    }

    /// Creates an `assistant` message carrying one or more requested tool calls.
    #[must_use]
    pub fn assistant_tool_calls(
        content: impl Into<String>,
        tool_calls: Vec<ToolCallRequest>,
    ) -> Self {
        Self {
            role: "assistant".to_string(),
            content: content.into(),
            tool_calls,
            tool_call_id: None,
            name: None,
            thought_signatures: BTreeMap::new(),
        }
    }

    /// Creates a `tool` result message correlated to a prior `tool_call_id`.
    #[must_use]
    pub fn tool_result(
        tool_call_id: impl Into<String>,
        name: impl Into<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            role: "tool".to_string(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            name: Some(name.into()),
            thought_signatures: BTreeMap::new(),
        }
    }

    /// Attaches Gemini `thoughtSignature` tokens keyed by `tool_call_id` (or `"__model__"`).
    #[must_use]
    pub fn with_thought_signatures(mut self, sigs: BTreeMap<String, String>) -> Self {
        self.thought_signatures = sigs;
        self
    }
}

impl From<&ChatMessage> for GatewayChatMessage {
    fn from(msg: &ChatMessage) -> Self {
        Self::text(msg.role.clone(), msg.content.clone())
    }
}

/// Complete output of a single streaming LLM turn, including assembled tool calls and usage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamTurnOutput {
    pub content: String,
    #[serde(default)]
    pub thinking: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub usage: CompletionUsage,
    pub finish_reason: String,
    #[serde(default)]
    pub context_window: Option<u32>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thought_signatures: BTreeMap<String, String>,
}

/// Normalized reasoning effort level accepted on chat and bot requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningEffort {
    Off,
    Low,
    Medium,
    High,
    Auto,
}

impl ReasoningEffort {
    /// Parses an optional raw effort string (`"off" | "low" | "medium" | "high" | "auto"`).
    #[must_use]
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw?.trim().to_ascii_lowercase().as_str() {
            "off" | "none" => Some(Self::Off),
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    /// Returns the wire `reasoning_effort` string for OpenAI-compatible providers (`None` omits).
    #[must_use]
    pub const fn openai_value(self) -> Option<&'static str> {
        match self {
            Self::Low => Some("low"),
            Self::Medium => Some("medium"),
            Self::High => Some("high"),
            Self::Off | Self::Auto => None,
        }
    }

    /// Returns the default Anthropic / Gemini `thinking` budget tokens (`None` omits).
    #[must_use]
    pub const fn anthropic_budget_tokens(self) -> Option<u32> {
        match self {
            Self::Low => Some(2048),
            Self::Medium => Some(8192),
            Self::High => Some(16384),
            Self::Off | Self::Auto => None,
        }
    }
}

/// Request envelope for chat completion streaming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCompletionRequest {
    pub space_id: Option<SpaceId>,
    pub provider_id: Option<ProviderId>,
    pub model_override: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    pub messages: Vec<ChatMessage>,
}

/// Single incremental delta emitted during SSE streaming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamChunk {
    pub delta: String,
}

/// Typed incremental delta emitted during gateway SSE streaming (text or reasoning/thinking).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamDelta {
    Text(String),
    Thinking(String),
}

/// Parsed text and/or thinking delta extracted from a single upstream SSE JSON frame.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct SseParsedDelta {
    pub(super) text: Option<String>,
    pub(super) thinking: Option<String>,
    pub(super) touched_tool_call: bool,
}

/// Accounting summary returned by [`crate::gateway::GatewayService::stream_chat`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletionUsage {
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub latency_ms: i32,
    pub cancelled: bool,
}

impl CompletionUsage {
    /// Converts this accounting record into a wire [`TokenUsage`] payload.
    #[must_use]
    pub const fn to_token_usage(&self) -> TokenUsage {
        TokenUsage {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            total_tokens: self.prompt_tokens.saturating_add(self.completion_tokens),
            context_window: None,
        }
    }
}

/// Internal accumulator for a single streaming tool call indexed by slot.
#[derive(Debug, Default)]
pub(super) struct PendingToolCall {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) arguments_buf: String,
}

/// Raw result returned by a mock or remote streaming invocation before ledger recording.
pub(super) struct RawStreamOutcome {
    pub(super) content: String,
    pub(super) thinking: String,
    pub(super) tool_calls: Vec<ToolCallRequest>,
    pub(super) thought_signatures: BTreeMap<String, String>,
    pub(super) prompt_tokens: i32,
    pub(super) completion_tokens: i32,
    pub(super) cancelled: bool,
    pub(super) finish_reason: String,
    pub(super) attempts: i32,
}

/// Processes a single SSE `data:` JSON payload across all supported provider protocols,
/// updating pending tool-call accumulators, thought signatures, finish reason, and optional
/// token usage, and returning any text and/or thinking delta.
pub(super) fn process_sse_payload(
    kind: ProviderKind,
    payload: &str,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    thought_signatures: &mut BTreeMap<String, String>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return SseParsedDelta::default();
    };

    match kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => parse_openai_chat_sse(
            &value,
            pending_tools,
            finish_reason,
            reported_prompt_tokens,
            reported_completion_tokens,
        ),
        ProviderKind::OpenaiResponses => parse_openai_responses_sse(
            &value,
            pending_tools,
            finish_reason,
            reported_prompt_tokens,
            reported_completion_tokens,
        ),
        ProviderKind::Anthropic => parse_anthropic_sse(
            &value,
            pending_tools,
            finish_reason,
            reported_prompt_tokens,
            reported_completion_tokens,
        ),
        ProviderKind::Gemini => parse_gemini_sse(
            &value,
            pending_tools,
            thought_signatures,
            finish_reason,
            reported_prompt_tokens,
            reported_completion_tokens,
        ),
    }
}

fn parse_openai_chat_sse(
    value: &Value,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    if let Some(usage) = value.get("usage") {
        if let Some(pt) = usage
            .get("prompt_tokens")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok())
        {
            *reported_prompt_tokens = Some(pt);
        }
        if let Some(ct) = usage
            .get("completion_tokens")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok())
        {
            *reported_completion_tokens = Some(ct);
        }
    }

    let Some(choice) = value.get("choices").and_then(|c| c.get(0)) else {
        return SseParsedDelta::default();
    };
    if let Some(fr) = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        *finish_reason = Some(fr.to_string());
    }

    let Some(delta) = choice.get("delta") else {
        return SseParsedDelta::default();
    };
    let mut touched_tool_call = false;
    if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
        for tc in tool_calls {
            touched_tool_call = true;
            let idx = tc
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            let entry = pending_tools.entry(idx).or_default();
            if let Some(id) = tc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && (entry.id.is_empty() || entry.id != id)
            {
                entry.id.push_str(id);
            }
            if let Some(func) = tc.get("function") {
                if let Some(name) = func
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    && (entry.name.is_empty() || entry.name != name)
                {
                    entry.name.push_str(name);
                }
                if let Some(args) = func.get("arguments").and_then(Value::as_str) {
                    entry.arguments_buf.push_str(args);
                }
            }
        }
    }

    let thinking = delta
        .get("reasoning_content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            delta
                .get("reasoning")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_string);
    let text = delta
        .get("content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    SseParsedDelta {
        text,
        thinking,
        touched_tool_call,
    }
}

fn parse_openai_responses_sse(
    value: &Value,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    match event_type {
        "response.output_text.delta" => SseParsedDelta {
            text: value
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            thinking: None,
            touched_tool_call: false,
        },
        "response.reasoning_summary_text.delta"
        | "response.reasoning_text.delta"
        | "response.reasoning.delta" => SseParsedDelta {
            text: None,
            thinking: value
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            touched_tool_call: false,
        },
        "response.output_item.added" => {
            if let Some(item) = value.get("item")
                && item.get("type").and_then(Value::as_str) == Some("function_call")
            {
                let idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(pending_tools.len());
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let initial_args = item
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                pending_tools.insert(
                    idx,
                    PendingToolCall {
                        id,
                        name,
                        arguments_buf: initial_args,
                    },
                );
                return SseParsedDelta {
                    touched_tool_call: true,
                    ..SseParsedDelta::default()
                };
            }
            SseParsedDelta::default()
        }
        "response.function_call_arguments.delta" => {
            let idx = value
                .get("output_index")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                let entry = pending_tools.entry(idx).or_default();
                entry.arguments_buf.push_str(delta);
                return SseParsedDelta {
                    touched_tool_call: true,
                    ..SseParsedDelta::default()
                };
            }
            SseParsedDelta::default()
        }
        "response.function_call_arguments.done" => {
            let idx = value
                .get("output_index")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            let entry = pending_tools.entry(idx).or_default();
            if entry.id.is_empty()
                && let Some(id) = value
                    .get("call_id")
                    .or_else(|| value.get("item_id"))
                    .and_then(Value::as_str)
            {
                entry.id = id.to_string();
            }
            if entry.name.is_empty()
                && let Some(name) = value.get("name").and_then(Value::as_str)
            {
                entry.name = name.to_string();
            }
            if entry.arguments_buf.is_empty()
                && let Some(args) = value.get("arguments").and_then(Value::as_str)
            {
                entry.arguments_buf = args.to_string();
            }
            SseParsedDelta {
                touched_tool_call: true,
                ..SseParsedDelta::default()
            }
        }
        "response.completed" | "response.incomplete" => {
            if let Some(usage) = value.get("response").and_then(|r| r.get("usage")) {
                if let Some(pt) = usage
                    .get("input_tokens")
                    .and_then(Value::as_i64)
                    .and_then(|n| i32::try_from(n).ok())
                {
                    *reported_prompt_tokens = Some(pt);
                }
                if let Some(ct) = usage
                    .get("output_tokens")
                    .and_then(Value::as_i64)
                    .and_then(|n| i32::try_from(n).ok())
                {
                    *reported_completion_tokens = Some(ct);
                }
            }
            if event_type == "response.incomplete" {
                let reason = value
                    .get("response")
                    .and_then(|r| r.get("incomplete_details"))
                    .and_then(|d| d.get("reason"))
                    .and_then(Value::as_str)
                    .unwrap_or("length");
                *finish_reason = Some(reason.to_string());
            } else if !pending_tools.is_empty() {
                *finish_reason = Some("tool_calls".to_string());
            } else {
                *finish_reason = Some("stop".to_string());
            }
            SseParsedDelta::default()
        }
        _ => SseParsedDelta::default(),
    }
}

fn parse_anthropic_sse(
    value: &Value,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    match value.get("type").and_then(Value::as_str) {
        Some("message_start") => {
            if let Some(pt) = value
                .get("message")
                .and_then(|m| m.get("usage"))
                .and_then(|u| u.get("input_tokens"))
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
            {
                *reported_prompt_tokens = Some(pt);
            }
            SseParsedDelta::default()
        }
        Some("content_block_start") => {
            if let Some(block) = value.get("content_block")
                && block.get("type").and_then(Value::as_str) == Some("tool_use")
            {
                let idx = value
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0);
                let id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                pending_tools.insert(
                    idx,
                    PendingToolCall {
                        id,
                        name,
                        arguments_buf: String::new(),
                    },
                );
                return SseParsedDelta {
                    touched_tool_call: true,
                    ..SseParsedDelta::default()
                };
            }
            SseParsedDelta::default()
        }
        Some("content_block_delta") => {
            let Some(delta) = value.get("delta") else {
                return SseParsedDelta::default();
            };
            match delta.get("type").and_then(Value::as_str) {
                Some("text_delta") => SseParsedDelta {
                    text: delta
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    thinking: None,
                    touched_tool_call: false,
                },
                Some("thinking_delta") => SseParsedDelta {
                    text: None,
                    thinking: delta
                        .get("thinking")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    touched_tool_call: false,
                },
                Some("input_json_delta") => {
                    let idx = value
                        .get("index")
                        .and_then(Value::as_u64)
                        .and_then(|n| usize::try_from(n).ok())
                        .unwrap_or(0);
                    if let Some(partial) = delta.get("partial_json").and_then(Value::as_str) {
                        let entry = pending_tools.entry(idx).or_default();
                        entry.arguments_buf.push_str(partial);
                        return SseParsedDelta {
                            touched_tool_call: true,
                            ..SseParsedDelta::default()
                        };
                    }
                    SseParsedDelta::default()
                }
                _ => SseParsedDelta::default(),
            }
        }
        Some("message_delta") => {
            if let Some(sr) = value
                .get("delta")
                .and_then(|d| d.get("stop_reason"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                *finish_reason = Some(sr.to_string());
            }
            if let Some(ct) = value
                .get("usage")
                .and_then(|u| u.get("output_tokens"))
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
            {
                *reported_completion_tokens = Some(ct);
            }
            SseParsedDelta::default()
        }
        _ => SseParsedDelta::default(),
    }
}

fn parse_gemini_sse(
    value: &Value,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    thought_signatures: &mut BTreeMap<String, String>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    if let Some(usage) = value.get("usageMetadata") {
        if let Some(pt) = usage
            .get("promptTokenCount")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok())
        {
            *reported_prompt_tokens = Some(pt);
        }
        let candidates_tokens = usage
            .get("candidatesTokenCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let thoughts_tokens = usage
            .get("thoughtsTokenCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if (candidates_tokens > 0 || thoughts_tokens > 0)
            && let Ok(ct) = i32::try_from(candidates_tokens.saturating_add(thoughts_tokens))
        {
            *reported_completion_tokens = Some(ct);
        }
    }

    let Some(candidate) = value.get("candidates").and_then(|c| c.get(0)) else {
        return SseParsedDelta::default();
    };
    if let Some(fr) = candidate
        .get("finishReason")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        *finish_reason = Some(fr.to_string());
    }
    let Some(parts) = candidate
        .get("content")
        .and_then(|c| c.get("parts"))
        .and_then(Value::as_array)
    else {
        return SseParsedDelta::default();
    };

    let mut text_buf = String::new();
    let mut thinking_buf = String::new();
    let mut touched_tool_call = false;

    for part in parts {
        let part_sig = part
            .get("thoughtSignature")
            .or_else(|| part.get("thought_signature"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if let Some(fc) = part.get("functionCall")
            && let Some(name) = fc.get("name").and_then(Value::as_str)
        {
            touched_tool_call = true;
            let idx = pending_tools.len();
            let id = fc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map_or_else(|| format!("call_gemini_{idx}"), str::to_string);
            let args_buf = fc
                .get("args")
                .map(|a| serde_json::to_string(a).unwrap_or_else(|_| "{}".to_string()))
                .unwrap_or_else(|| "{}".to_string());
            if let Some(sig) = part_sig {
                thought_signatures.insert(id.clone(), sig);
            }
            pending_tools.insert(
                idx,
                PendingToolCall {
                    id,
                    name: name.to_string(),
                    arguments_buf: args_buf,
                },
            );
            continue;
        }

        if let Some(sig) = part_sig {
            thought_signatures.insert("__model__".to_string(), sig);
        }

        if let Some(t) = part.get("text").and_then(Value::as_str) {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                thinking_buf.push_str(t);
            } else {
                text_buf.push_str(t);
            }
        }
    }

    SseParsedDelta {
        text: (!text_buf.is_empty()).then_some(text_buf),
        thinking: (!thinking_buf.is_empty()).then_some(thinking_buf),
        touched_tool_call,
    }
}

pub(super) fn finalize_pending_tool_calls(
    pending: BTreeMap<usize, PendingToolCall>,
) -> Vec<ToolCallRequest> {
    pending
        .into_iter()
        .filter(|(_, tc)| !tc.id.is_empty() || !tc.name.is_empty() || !tc.arguments_buf.is_empty())
        .map(|(idx, tc)| ToolCallRequest {
            id: if tc.id.is_empty() {
                format!("call_{idx}")
            } else {
                tc.id
            },
            name: tc.name,
            arguments: parse_tool_arguments(&tc.arguments_buf),
        })
        .collect()
}

pub(super) fn parse_tool_arguments(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    serde_json::from_str(trimmed).unwrap_or_else(|_| json!({ "_raw": raw }))
}

pub(super) fn is_mock_url(url: &str) -> bool {
    url.trim().starts_with(MOCK_SCHEME_PREFIX)
}

/// Validates a provider `base_url`, allowing `mock://local` and enforcing `netsec` SSRF protection
/// for all HTTP(S) URLs (permitting private addresses only for `ProviderKind::Ollama`).
pub fn validate_provider_url(raw_url: &str, kind: ProviderKind) -> Result<String, AppError> {
    validate_provider_url_with_local_loopback(raw_url, kind, false)
}

/// Validates a provider `base_url` with an optional local-mode toggle permitting loopback
/// (`127.0.0.0/8`, `::1`, `localhost`) endpoints for OpenAI-compatible/Responses endpoints while
/// preserving unconditional cloud IMDS (`169.254.169.254`, link-local, metadata hosts) and
/// non-loopback RFC1918 private network blocks. Preserves a trailing `#` force-verbatim marker.
pub fn validate_provider_url_with_local_loopback(
    raw_url: &str,
    kind: ProviderKind,
    allow_local_openai_loopback: bool,
) -> Result<String, AppError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("base_url must not be empty".into()));
    }
    if trimmed.starts_with(MOCK_SCHEME_PREFIX) {
        let host = trimmed.trim_start_matches(MOCK_SCHEME_PREFIX).trim();
        if host.is_empty() {
            return Err(AppError::BadRequest(
                "mock provider URL must specify a target".into(),
            ));
        }
        return Ok(trimmed.to_string());
    }

    let force_verbatim = trimmed.ends_with('#');
    let without_hash = trimmed.strip_suffix('#').unwrap_or(trimmed);

    let normalized = if kind == ProviderKind::Ollama {
        let parsed = netsec::validate_outbound_url(without_hash, true)?;
        parsed.as_str().trim_end_matches('/').to_string()
    } else if allow_local_openai_loopback
        && matches!(
            kind,
            ProviderKind::OpenaiCompatible | ProviderKind::OpenaiResponses
        )
    {
        let parsed = netsec::validate_outbound_url(without_hash, true)?;
        let is_loopback = match parsed.host() {
            Some(url::Host::Ipv4(v4)) => v4.is_loopback(),
            Some(url::Host::Ipv6(v6)) => v6.is_loopback(),
            Some(url::Host::Domain(domain)) => domain
                .trim_end_matches('.')
                .eq_ignore_ascii_case("localhost"),
            None => false,
        };
        if is_loopback {
            parsed.as_str().trim_end_matches('/').to_string()
        } else {
            let public_parsed = netsec::validate_outbound_url(without_hash, false)?;
            public_parsed.as_str().trim_end_matches('/').to_string()
        }
    } else {
        let parsed = netsec::validate_outbound_url(without_hash, false)?;
        parsed.as_str().trim_end_matches('/').to_string()
    };

    if force_verbatim {
        Ok(format!("{normalized}#"))
    } else {
        Ok(normalized)
    }
}

pub(super) fn estimate_rich_prompt_tokens(messages: &[GatewayChatMessage]) -> i32 {
    let total_chars: usize = messages
        .iter()
        .map(|m| {
            let mut chars = m.content.chars().count();
            for tc in &m.tool_calls {
                chars += tc.name.chars().count();
                if let Ok(serialized) = serde_json::to_string(&tc.arguments) {
                    chars += serialized.chars().count();
                }
            }
            chars
        })
        .sum();
    estimate_tokens_from_chars(total_chars)
}

pub(super) fn estimate_tokens_from_chars(chars: usize) -> i32 {
    if chars == 0 {
        return 0;
    }
    i32::try_from(chars.div_ceil(4)).unwrap_or(i32::MAX)
}

pub(super) fn truncate_for_error(input: &str, max_chars: usize) -> String {
    let mut out: String = input.chars().take(max_chars).collect();
    if input.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

#[cfg(test)]
mod tests {
    use fdbase_proto::dto::ext::{ToolDescriptor, ToolRiskLevel};

    use super::*;
    use crate::gateway::protocol::{
        build_anthropic_request_body, build_openai_request_body,
        build_openai_responses_request_body,
    };

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    fn extract_sse_delta(kind: ProviderKind, payload: &str) -> SseParsedDelta {
        let mut pending = BTreeMap::new();
        let mut sigs = BTreeMap::new();
        let mut finish_reason = None;
        let mut pt = None;
        let mut ct = None;
        process_sse_payload(
            kind,
            payload,
            &mut pending,
            &mut sigs,
            &mut finish_reason,
            &mut pt,
            &mut ct,
        )
    }

    fn sample_tools() -> Vec<ToolDescriptor> {
        vec![
            ToolDescriptor {
                name: "search_docs".to_string(),
                module_id: "docs".to_string(),
                description: "Search workspace documents".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer" }
                    },
                    "required": ["query"]
                }),
            },
            ToolDescriptor {
                name: "get_weather".to_string(),
                module_id: "weather".to_string(),
                description: "Fetch weather for a city".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({
                    "type": "object",
                    "properties": {
                        "city": { "type": "string" }
                    },
                    "required": ["city"]
                }),
            },
        ]
    }

    #[test]
    fn provider_url_validation_handles_mock_ollama_hash_and_ssrf() {
        let mock_local = test_url("mock", "local", "");
        assert_eq!(
            validate_provider_url(&mock_local, ProviderKind::OpenaiCompatible).ok(),
            Some(mock_local)
        );
        let ollama_local = test_url("http", "127.0.0.1:11434", "");
        assert!(validate_provider_url(&ollama_local, ProviderKind::Ollama).is_ok());
        let ssrf_target = test_url("http", "127.0.0.1:8080", "/v1");
        assert!(matches!(
            validate_provider_url(&ssrf_target, ProviderKind::OpenaiCompatible),
            Err(AppError::Forbidden(_))
        ));
        let public_api = test_url("https", "api.openai.com", "/v1");
        assert!(validate_provider_url(&public_api, ProviderKind::OpenaiCompatible).is_ok());
        let forced = "https://api.openai.com/custom/path#";
        assert_eq!(
            validate_provider_url(forced, ProviderKind::OpenaiResponses).ok(),
            Some(forced.to_string())
        );

        let local_vllm = test_url("http", "127.0.0.1:11434", "/v1");
        assert!(
            validate_provider_url_with_local_loopback(
                &local_vllm,
                ProviderKind::OpenaiCompatible,
                true
            )
            .is_ok()
        );
        let imds = test_url("http", "169.254.169.254", "/latest/meta-data/");
        assert!(matches!(
            validate_provider_url_with_local_loopback(&imds, ProviderKind::OpenaiCompatible, true),
            Err(AppError::Forbidden(_))
        ));
        let rfc1918 = test_url("http", "10.0.0.5:8000", "/v1");
        assert!(matches!(
            validate_provider_url_with_local_loopback(
                &rfc1918,
                ProviderKind::OpenaiCompatible,
                true
            ),
            Err(AppError::Forbidden(_))
        ));
    }

    #[test]
    fn extracts_sse_deltas_for_all_five_protocols_including_responses_and_gemini_tools() {
        let openai = r#"{"choices":[{"delta":{"content":"hello"}}]}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::OpenaiCompatible, openai)
                .text
                .as_deref(),
            Some("hello")
        );

        let openai_rc = r#"{"choices":[{"delta":{"reasoning_content":"step 1"}}]}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::OpenaiCompatible, openai_rc)
                .thinking
                .as_deref(),
            Some("step 1")
        );

        let responses_text = r#"{"type":"response.output_text.delta","delta":"resp text"}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::OpenaiResponses, responses_text)
                .text
                .as_deref(),
            Some("resp text")
        );

        let responses_reason =
            r#"{"type":"response.reasoning_summary_text.delta","delta":"summary step"}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::OpenaiResponses, responses_reason)
                .thinking
                .as_deref(),
            Some("summary step")
        );

        let anthropic =
            r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::Anthropic, anthropic)
                .text
                .as_deref(),
            Some("world")
        );

        // Gemini functionCall + thoughtSignature + usageMetadata
        let mut pending = BTreeMap::new();
        let mut sigs = BTreeMap::new();
        let mut finish_reason = None;
        let mut pt = None;
        let mut ct = None;
        let gemini_fc = r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"},{"functionCall":{"name":"search_docs","args":{"query":"rust"}},"thoughtSignature":"sig_999"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":35,"thoughtsTokenCount":10}}"#;
        let parsed = process_sse_payload(
            ProviderKind::Gemini,
            gemini_fc,
            &mut pending,
            &mut sigs,
            &mut finish_reason,
            &mut pt,
            &mut ct,
        );
        assert_eq!(parsed.thinking.as_deref(), Some("plan"));
        assert!(parsed.touched_tool_call);
        assert_eq!(pt, Some(120));
        assert_eq!(ct, Some(45));
        assert_eq!(
            sigs.get("call_gemini_0").map(String::as_str),
            Some("sig_999")
        );
        let calls = finalize_pending_tool_calls(pending);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "search_docs");
        assert_eq!(calls[0].arguments, json!({"query": "rust"}));
    }

    #[test]
    fn request_payload_serializers_encode_openai_responses_and_anthropic_tool_schemas() {
        let tools = sample_tools();
        let history = vec![
            GatewayChatMessage::text("system", "System rule 1"),
            GatewayChatMessage::text("system", "System rule 2"),
            GatewayChatMessage::text("user", "Check docs"),
            GatewayChatMessage::assistant_tool_calls(
                "Calling search_docs",
                vec![ToolCallRequest {
                    id: "call_42".to_string(),
                    name: "search_docs".to_string(),
                    arguments: json!({ "query": "sse", "limit": 2 }),
                }],
            ),
            GatewayChatMessage::tool_result("call_42", "search_docs", "{\"hits\":2}"),
        ];

        let openai = build_openai_request_body("gpt-4o", &history, &tools, None, None, None);
        assert_eq!(openai["model"], json!("gpt-4o"));
        assert_eq!(openai["tools"][0]["function"]["name"], json!("search_docs"));

        let responses = build_openai_responses_request_body(
            "gpt-5",
            &history,
            &tools,
            ReasoningEffort::parse(Some("high")),
            None,
            None,
        );
        assert_eq!(responses["model"], json!("gpt-5"));
        assert_eq!(
            responses["instructions"],
            json!("System rule 1\n\nSystem rule 2")
        );
        assert_eq!(responses["reasoning"]["effort"], json!("high"));
        assert_eq!(responses["tools"][0]["name"], json!("search_docs"));
        assert_eq!(responses["input"][2]["type"], json!("function_call"));
        assert_eq!(responses["input"][3]["type"], json!("function_call_output"));

        let anthropic =
            build_anthropic_request_body("claude-3-5-sonnet", &history, &tools, None, None, None);
        assert_eq!(anthropic["system"], json!("System rule 1\n\nSystem rule 2"));
        assert_eq!(anthropic["tools"][0]["name"], json!("search_docs"));
    }

    #[test]
    fn request_payload_serializers_map_reasoning_effort_for_openai_and_anthropic() {
        let history = vec![GatewayChatMessage::text("user", "Solve this carefully")];
        let oa_high = build_openai_request_body(
            "gpt-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("high")),
            None,
            None,
        );
        assert_eq!(oa_high["reasoning_effort"], json!("high"));

        let ant_med = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("medium")),
            None,
            None,
        );
        assert_eq!(
            ant_med["thinking"],
            json!({ "type": "enabled", "budget_tokens": 8192 })
        );
    }
}
