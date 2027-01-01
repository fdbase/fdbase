//! Pure gateway domain types, URL/SSRF validation, provider request payload serializers,
//! SSE delta & parallel tool-call assemblers, and token estimation helpers.

use std::collections::BTreeMap;

use fdbase_platform::netsec;
use fdbase_proto::dto::chat::TokenUsage;
use fdbase_proto::dto::ext::ToolDescriptor;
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

/// Rich chat message supporting plain text, assistant tool calls, and tool results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayChatMessage {
    pub role: String,
    pub content: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub tool_call_id: Option<String>,
    pub name: Option<String>,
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
        }
    }
}

impl From<&ChatMessage> for GatewayChatMessage {
    fn from(msg: &ChatMessage) -> Self {
        Self::text(msg.role.clone(), msg.content.clone())
    }
}

/// Prompt Cache token buckets parsed from upstream SSE usage frames (including Anthropic
/// `ephemeral_5m` / `ephemeral_1h` write buckets and OpenAI cached tokens).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheTokenUsage {
    pub cache_read_input_tokens: i32,
    pub cache_creation_input_tokens: i32,
    pub ephemeral_5m_input_tokens: i32,
    pub ephemeral_1h_input_tokens: i32,
}

impl CacheTokenUsage {
    #[must_use]
    pub const fn has_any(&self) -> bool {
        self.cache_read_input_tokens > 0
            || self.cache_creation_input_tokens > 0
            || self.ephemeral_5m_input_tokens > 0
            || self.ephemeral_1h_input_tokens > 0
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_usage: Option<CacheTokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_notice: Option<super::fallback::ModelFallbackNotice>,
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

    /// Returns the Anthropic `thinking.budget_tokens` value (`None` omits `thinking`).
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
    pub(super) prompt_tokens: i32,
    pub(super) completion_tokens: i32,
    pub(super) cache_usage: CacheTokenUsage,
    pub(super) cancelled: bool,
    pub(super) finish_reason: String,
}

/// Extracts Prompt Cache token buckets (including Anthropic `ephemeral_5m` / `ephemeral_1h`
/// creation buckets and OpenAI `prompt_tokens_details.cached_tokens`) from an upstream SSE frame.
pub(super) fn extract_cache_usage_from_sse(
    kind: ProviderKind,
    payload: &str,
    cache_usage: &mut CacheTokenUsage,
) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    match kind {
        ProviderKind::Anthropic => {
            let usage = match value.get("type").and_then(Value::as_str) {
                Some("message_start") => value.get("message").and_then(|m| m.get("usage")),
                Some("message_delta") => value.get("usage"),
                _ => None,
            };
            let Some(u) = usage else {
                return;
            };
            if let Some(n) = u
                .get("cache_read_input_tokens")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
            {
                cache_usage.cache_read_input_tokens = cache_usage.cache_read_input_tokens.max(n);
            }
            if let Some(n) = u
                .get("cache_creation_input_tokens")
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
            {
                cache_usage.cache_creation_input_tokens =
                    cache_usage.cache_creation_input_tokens.max(n);
            }
            if let Some(cc) = u.get("cache_creation") {
                if let Some(n) = cc
                    .get("ephemeral_5m_input_tokens")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok())
                {
                    cache_usage.ephemeral_5m_input_tokens =
                        cache_usage.ephemeral_5m_input_tokens.max(n);
                }
                if let Some(n) = cc
                    .get("ephemeral_1h_input_tokens")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok())
                {
                    cache_usage.ephemeral_1h_input_tokens =
                        cache_usage.ephemeral_1h_input_tokens.max(n);
                }
            }
        }
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => {
            if let Some(n) = value
                .get("usage")
                .and_then(|u| u.get("prompt_tokens_details"))
                .and_then(|d| d.get("cached_tokens"))
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
            {
                cache_usage.cache_read_input_tokens = cache_usage.cache_read_input_tokens.max(n);
            }
        }
        ProviderKind::Gemini => {
            if let Some(n) = value
                .get("usageMetadata")
                .and_then(|u| u.get("cachedContentTokenCount"))
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
            {
                cache_usage.cache_read_input_tokens = cache_usage.cache_read_input_tokens.max(n);
            }
        }
    }
}

/// Builds an OpenAI-compatible (`/v1/chat/completions`) streaming request body including
/// serialized history `tool_calls`, `tool` results, optional `reasoning_effort`, and `tools`
/// JSON schemas when provided.
pub(super) fn build_openai_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
) -> Value {
    let serialized_messages: Vec<Value> = messages
        .iter()
        .map(|msg| {
            if msg.role == "tool" {
                let mut obj = serde_json::Map::new();
                obj.insert("role".to_string(), json!("tool"));
                obj.insert(
                    "tool_call_id".to_string(),
                    json!(msg.tool_call_id.as_deref().unwrap_or("")),
                );
                if let Some(ref name) = msg.name
                    && !name.is_empty()
                {
                    obj.insert("name".to_string(), json!(name));
                }
                obj.insert("content".to_string(), json!(msg.content));
                Value::Object(obj)
            } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
                let encoded_calls: Vec<Value> = msg
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        let args_str = serde_json::to_string(&tc.arguments)
                            .unwrap_or_else(|_| "{}".to_string());
                        json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": args_str,
                            }
                        })
                    })
                    .collect();
                json!({
                    "role": "assistant",
                    "content": msg.content,
                    "tool_calls": encoded_calls,
                })
            } else {
                json!({
                    "role": msg.role,
                    "content": msg.content,
                })
            }
        })
        .collect();

    let mut body = json!({
        "model": model,
        "messages": serialized_messages,
        "stream": true,
    });

    if let Some(obj) = body.as_object_mut() {
        if let Some(effort) = reasoning_effort.and_then(ReasoningEffort::openai_value) {
            obj.insert("reasoning_effort".to_string(), json!(effort));
        }
        if !tools.is_empty() {
            let encoded_tools: Vec<Value> = tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.parameters_schema,
                        }
                    })
                })
                .collect();
            obj.insert("tools".to_string(), Value::Array(encoded_tools));
            obj.insert("tool_choice".to_string(), json!("auto"));
        }
    }

    body
}

/// Builds an Anthropic (`/v1/messages`) streaming request body with extracted top-level `system`,
/// structured `tool_use` / `tool_result` content blocks, optional extended `thinking`, and
/// `tools` definitions when provided.
pub(super) fn build_anthropic_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
) -> Value {
    let mut system_parts: Vec<&str> = Vec::new();
    let mut anthropic_messages: Vec<Value> = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            if !msg.content.is_empty() {
                system_parts.push(msg.content.as_str());
            }
            continue;
        }

        if msg.role == "tool" {
            let block = json!({
                "type": "tool_result",
                "tool_use_id": msg.tool_call_id.as_deref().unwrap_or(""),
                "content": msg.content,
            });
            // Merge consecutive tool_result blocks into a single user turn for strict role alternation.
            let merged_into_prev = anthropic_messages.last_mut().is_some_and(|prev| {
                let is_user = prev.get("role").and_then(Value::as_str) == Some("user");
                if !is_user {
                    return false;
                }
                let Some(arr) = prev.get_mut("content").and_then(Value::as_array_mut) else {
                    return false;
                };
                let all_tool_results = arr
                    .iter()
                    .all(|item| item.get("type").and_then(Value::as_str) == Some("tool_result"));
                if all_tool_results {
                    arr.push(block.clone());
                    true
                } else {
                    false
                }
            });
            if !merged_into_prev {
                anthropic_messages.push(json!({
                    "role": "user",
                    "content": [block],
                }));
            }
        } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            let mut blocks = Vec::with_capacity(msg.tool_calls.len() + 1);
            if !msg.content.is_empty() {
                blocks.push(json!({
                    "type": "text",
                    "text": msg.content,
                }));
            }
            for tc in &msg.tool_calls {
                blocks.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            anthropic_messages.push(json!({
                "role": "assistant",
                "content": blocks,
            }));
        } else {
            let role = if msg.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            anthropic_messages.push(json!({
                "role": role,
                "content": msg.content,
            }));
        }
    }

    let thinking_budget = reasoning_effort.and_then(ReasoningEffort::anthropic_budget_tokens);
    let max_tokens = thinking_budget.map_or(4096_u32, |budget| budget.saturating_add(4096));

    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": anthropic_messages,
    });

    if let Some(obj) = body.as_object_mut() {
        if let Some(budget) = thinking_budget {
            obj.insert(
                "thinking".to_string(),
                json!({
                    "type": "enabled",
                    "budget_tokens": budget,
                }),
            );
        }
        if !system_parts.is_empty() {
            obj.insert("system".to_string(), json!(system_parts.join("\n\n")));
        }
        if !tools.is_empty() {
            let encoded_tools: Vec<Value> = tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": tool.parameters_schema,
                    })
                })
                .collect();
            obj.insert("tools".to_string(), Value::Array(encoded_tools));
        }
    }

    body
}

/// Processes a single SSE `data:` JSON payload, updating pending tool-call accumulators,
/// finish reason, and optional token usage, and returning any text and/or thinking delta.
pub(super) fn process_sse_payload(
    kind: ProviderKind,
    payload: &str,
    pending_tools: &mut BTreeMap<usize, PendingToolCall>,
    finish_reason: &mut Option<String>,
    reported_prompt_tokens: &mut Option<i32>,
    reported_completion_tokens: &mut Option<i32>,
) -> SseParsedDelta {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return SseParsedDelta::default();
    };

    match kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => {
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
            if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for tc in tool_calls {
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

            SseParsedDelta { text, thinking }
        }
        ProviderKind::Anthropic => match value.get("type").and_then(Value::as_str) {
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
                    },
                    Some("thinking_delta") => SseParsedDelta {
                        text: None,
                        thinking: delta
                            .get("thinking")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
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
        },
        ProviderKind::Gemini => {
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
            for part in parts {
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
            }
        }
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
/// (`127.0.0.0/8`, `::1`, `localhost`) endpoints for `ProviderKind::OpenaiCompatible` while
/// preserving unconditional cloud IMDS (`169.254.169.254`, link-local, metadata hosts) and
/// non-loopback RFC1918 private network blocks.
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
    if kind == ProviderKind::Ollama {
        let parsed = netsec::validate_outbound_url(trimmed, true)?;
        return Ok(parsed.as_str().trim_end_matches('/').to_string());
    }
    if allow_local_openai_loopback && kind == ProviderKind::OpenaiCompatible {
        // First run with allow_private=true so scheme and unconditional IMDS/link-local blocks
        // always fire; then allow either strict loopback or standard public URLs.
        let parsed = netsec::validate_outbound_url(trimmed, true)?;
        let is_loopback = match parsed.host() {
            Some(url::Host::Ipv4(v4)) => v4.is_loopback(),
            Some(url::Host::Ipv6(v6)) => v6.is_loopback(),
            Some(url::Host::Domain(domain)) => domain
                .trim_end_matches('.')
                .eq_ignore_ascii_case("localhost"),
            None => false,
        };
        if is_loopback {
            return Ok(parsed.as_str().trim_end_matches('/').to_string());
        }
    }
    let parsed = netsec::validate_outbound_url(trimmed, false)?;
    Ok(parsed.as_str().trim_end_matches('/').to_string())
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
    use fdbase_proto::dto::ext::ToolRiskLevel;

    use super::*;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    fn extract_sse_delta(kind: ProviderKind, payload: &str) -> SseParsedDelta {
        let mut pending = BTreeMap::new();
        let mut finish_reason = None;
        let mut pt = None;
        let mut ct = None;
        process_sse_payload(
            kind,
            payload,
            &mut pending,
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
    fn provider_url_validation_handles_mock_ollama_and_ssrf() {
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

        // Local mode permits loopback OpenaiCompatible endpoints while still hard-blocking IMDS & RFC1918.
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
    fn extracts_sse_deltas_for_all_supported_providers() {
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

        let openai_r = r#"{"choices":[{"delta":{"reasoning":"step 2"}}]}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::OpenaiCompatible, openai_r)
                .thinking
                .as_deref(),
            Some("step 2")
        );

        let anthropic =
            r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::Anthropic, anthropic)
                .text
                .as_deref(),
            Some("world")
        );

        let anthropic_thinking = r#"{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"deep thought"}}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::Anthropic, anthropic_thinking)
                .thinking
                .as_deref(),
            Some("deep thought")
        );

        let gemini = r#"{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::Gemini, gemini)
                .text
                .as_deref(),
            Some("hi")
        );

        let gemini_thought =
            r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"}]}}]}"#;
        assert_eq!(
            extract_sse_delta(ProviderKind::Gemini, gemini_thought)
                .thinking
                .as_deref(),
            Some("plan")
        );
    }

    #[test]
    fn request_payload_serializers_encode_openai_and_anthropic_tool_schemas() {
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

        // OpenAI-compatible payload verification
        let openai = build_openai_request_body("gpt-4o", &history, &tools, None);
        assert_eq!(openai["model"], json!("gpt-4o"));
        assert_eq!(openai["stream"], json!(true));
        assert_eq!(openai["tool_choice"], json!("auto"));
        assert_eq!(openai["tools"][0]["type"], json!("function"));
        assert_eq!(openai["tools"][0]["function"]["name"], json!("search_docs"));
        assert_eq!(
            openai["tools"][0]["function"]["parameters"],
            tools[0].parameters_schema
        );
        assert_eq!(openai["messages"][3]["role"], json!("assistant"));
        assert_eq!(
            openai["messages"][3]["tool_calls"][0]["id"],
            json!("call_42")
        );
        assert_eq!(
            openai["messages"][3]["tool_calls"][0]["type"],
            json!("function")
        );
        assert_eq!(
            openai["messages"][3]["tool_calls"][0]["function"]["name"],
            json!("search_docs")
        );
        let parsed_args: Value = serde_json::from_str(
            openai["messages"][3]["tool_calls"][0]["function"]["arguments"]
                .as_str()
                .unwrap_or_default(),
        )
        .unwrap_or(Value::Null);
        assert_eq!(parsed_args, json!({ "query": "sse", "limit": 2 }));
        assert_eq!(openai["messages"][4]["role"], json!("tool"));
        assert_eq!(openai["messages"][4]["tool_call_id"], json!("call_42"));
        assert_eq!(openai["messages"][4]["name"], json!("search_docs"));
        assert_eq!(openai["messages"][4]["content"], json!("{\"hits\":2}"));

        // Anthropic payload verification
        let anthropic = build_anthropic_request_body("claude-3-5-sonnet", &history, &tools, None);
        assert_eq!(anthropic["model"], json!("claude-3-5-sonnet"));
        assert_eq!(anthropic["stream"], json!(true));
        assert_eq!(anthropic["system"], json!("System rule 1\n\nSystem rule 2"));
        assert_eq!(anthropic["tools"][0]["name"], json!("search_docs"));
        assert_eq!(
            anthropic["tools"][0]["input_schema"],
            tools[0].parameters_schema
        );
        // Messages exclude system prompts: [user, assistant(text + tool_use), user(tool_result)]
        assert_eq!(anthropic["messages"].as_array().map(Vec::len), Some(3));
        assert_eq!(anthropic["messages"][0]["role"], json!("user"));
        assert_eq!(anthropic["messages"][1]["role"], json!("assistant"));
        assert_eq!(
            anthropic["messages"][1]["content"][0]["type"],
            json!("text")
        );
        assert_eq!(
            anthropic["messages"][1]["content"][1]["type"],
            json!("tool_use")
        );
        assert_eq!(
            anthropic["messages"][1]["content"][1]["id"],
            json!("call_42")
        );
        assert_eq!(
            anthropic["messages"][1]["content"][1]["input"],
            json!({ "query": "sse", "limit": 2 })
        );
        assert_eq!(anthropic["messages"][2]["role"], json!("user"));
        assert_eq!(
            anthropic["messages"][2]["content"][0]["type"],
            json!("tool_result")
        );
        assert_eq!(
            anthropic["messages"][2]["content"][0]["tool_use_id"],
            json!("call_42")
        );
        assert_eq!(
            anthropic["messages"][2]["content"][0]["content"],
            json!("{\"hits\":2}")
        );

        // Verify parse_tool_arguments safety on empty and malformed JSON
        assert_eq!(parse_tool_arguments(""), json!({}));
        assert_eq!(
            parse_tool_arguments("{bad json"),
            json!({ "_raw": "{bad json" })
        );
    }

    #[test]
    fn request_payload_serializers_map_reasoning_effort_for_openai_and_anthropic() {
        let history = vec![GatewayChatMessage::text("user", "Solve this carefully")];

        // OpenAI: low/medium/high forwarded; off/auto/None omitted.
        let oa_high =
            build_openai_request_body("gpt-5", &history, &[], ReasoningEffort::parse(Some("high")));
        assert_eq!(oa_high["reasoning_effort"], json!("high"));
        let oa_off =
            build_openai_request_body("gpt-5", &history, &[], ReasoningEffort::parse(Some("off")));
        assert!(oa_off.get("reasoning_effort").is_none());
        let oa_auto =
            build_openai_request_body("gpt-5", &history, &[], ReasoningEffort::parse(Some("auto")));
        assert!(oa_auto.get("reasoning_effort").is_none());

        // Anthropic: low=2048, medium=8192, high=16384; off/auto/None omitted.
        let ant_low = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("low")),
        );
        assert_eq!(
            ant_low["thinking"],
            json!({ "type": "enabled", "budget_tokens": 2048 })
        );
        assert_eq!(ant_low["max_tokens"], json!(6144));

        let ant_med = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("medium")),
        );
        assert_eq!(
            ant_med["thinking"],
            json!({ "type": "enabled", "budget_tokens": 8192 })
        );
        assert_eq!(ant_med["max_tokens"], json!(12288));

        let ant_high = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("high")),
        );
        assert_eq!(
            ant_high["thinking"],
            json!({ "type": "enabled", "budget_tokens": 16384 })
        );
        assert_eq!(ant_high["max_tokens"], json!(20480));

        let ant_off = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &history,
            &[],
            ReasoningEffort::parse(Some("off")),
        );
        assert!(ant_off.get("thinking").is_none());
        assert_eq!(ant_off["max_tokens"], json!(4096));
    }
}
