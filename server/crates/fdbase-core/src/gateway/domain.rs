//! Pure gateway domain types, provider request payload serializers (OpenAI Chat, OpenAI
//! Responses, Anthropic, Gemini), and token estimation helpers.

use fdbase_proto::dto::chat::TokenUsage;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::{ProviderId, ProviderKind, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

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

    /// Returns the Anthropic/Gemini default thinking token budget (`None` omits thinking).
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
    pub(super) attempts: i32,
}

/// Extracts Prompt Cache token buckets (including Anthropic `ephemeral_5m` / `ephemeral_1h`
/// creation buckets, OpenAI `prompt_tokens_details.cached_tokens`, OpenAI Responses
/// `input_tokens_details.cached_tokens`, and Gemini `cachedContentTokenCount`) from an upstream
/// SSE frame.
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
        ProviderKind::OpenaiResponses => {
            if let Some(n) = value
                .get("response")
                .and_then(|r| r.get("usage"))
                .and_then(|u| u.get("input_tokens_details"))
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

/// Builds an OpenAI Responses API (`/v1/responses`) streaming request body.
pub(super) fn build_openai_responses_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
) -> Value {
    let mut system_parts: Vec<&str> = Vec::new();
    let mut input_items: Vec<Value> = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            if !msg.content.is_empty() {
                system_parts.push(msg.content.as_str());
            }
            continue;
        }
        if msg.role == "tool" {
            input_items.push(json!({
                "type": "function_call_output",
                "call_id": msg.tool_call_id.as_deref().unwrap_or(""),
                "output": msg.content,
            }));
        } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            if !msg.content.is_empty() {
                input_items.push(json!({
                    "role": "assistant",
                    "content": msg.content,
                }));
            }
            for tc in &msg.tool_calls {
                let args_str =
                    serde_json::to_string(&tc.arguments).unwrap_or_else(|_| "{}".to_string());
                input_items.push(json!({
                    "type": "function_call",
                    "call_id": tc.id,
                    "name": tc.name,
                    "arguments": args_str,
                }));
            }
        } else {
            let role = if msg.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            input_items.push(json!({
                "role": role,
                "content": msg.content,
            }));
        }
    }

    let mut body = json!({
        "model": model,
        "input": input_items,
        "stream": true,
    });

    if let Some(obj) = body.as_object_mut() {
        if !system_parts.is_empty() {
            obj.insert("instructions".to_string(), json!(system_parts.join("\n\n")));
        }
        if let Some(effort) = reasoning_effort.and_then(ReasoningEffort::openai_value) {
            obj.insert("reasoning".to_string(), json!({ "effort": effort }));
        }
        if !tools.is_empty() {
            let encoded_tools: Vec<Value> = tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters_schema,
                    })
                })
                .collect();
            obj.insert("tools".to_string(), Value::Array(encoded_tools));
        }
    }

    body
}

/// Builds an Anthropic (`/v1/messages`) streaming request body with extracted top-level `system`,
/// structured `tool_use` / `tool_result` content blocks, optional extended `thinking` (honoring
/// per-model `thinking_budget_override`), and `tools` definitions.
pub(super) fn build_anthropic_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    thinking_budget_override: Option<u32>,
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
                blocks.push(json!({ "type": "text", "text": msg.content }));
            }
            for tc in &msg.tool_calls {
                blocks.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            anthropic_messages.push(json!({ "role": "assistant", "content": blocks }));
        } else {
            let role = if msg.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            anthropic_messages.push(json!({ "role": role, "content": msg.content }));
        }
    }

    let thinking_budget = match reasoning_effort {
        Some(ReasoningEffort::Off) => None,
        Some(eff) => thinking_budget_override.or_else(|| eff.anthropic_budget_tokens()),
        None => thinking_budget_override,
    };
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
                json!({ "type": "enabled", "budget_tokens": budget }),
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

/// Builds a Gemini (`:streamGenerateContent?alt=sse`) request body with top-level
/// `systemInstruction`, `contents` (supporting `functionCall` and `functionResponse` parts),
/// `tools` (`functionDeclarations`), and `generationConfig.thinkingConfig`.
pub(super) fn build_gemini_request_body(
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    thinking_budget_override: Option<u32>,
) -> Value {
    let mut system_parts: Vec<&str> = Vec::new();
    let mut contents: Vec<Value> = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            if !msg.content.is_empty() {
                system_parts.push(msg.content.as_str());
            }
            continue;
        }
        if msg.role == "tool" {
            let response_val: Value = serde_json::from_str(&msg.content)
                .unwrap_or_else(|_| json!({ "output": msg.content }));
            let fn_name = msg
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(msg.tool_call_id.as_deref())
                .unwrap_or("tool");
            contents.push(json!({
                "role": "user",
                "parts": [{
                    "functionResponse": {
                        "name": fn_name,
                        "response": response_val,
                    }
                }],
            }));
        } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            let mut parts = Vec::with_capacity(msg.tool_calls.len() + 1);
            if !msg.content.is_empty() {
                parts.push(json!({ "text": msg.content }));
            }
            for tc in &msg.tool_calls {
                parts.push(json!({
                    "functionCall": {
                        "name": tc.name,
                        "args": tc.arguments,
                    }
                }));
            }
            contents.push(json!({ "role": "model", "parts": parts }));
        } else {
            let role = if msg.role == "assistant" {
                "model"
            } else {
                "user"
            };
            contents.push(json!({
                "role": role,
                "parts": [{ "text": msg.content }],
            }));
        }
    }

    let mut body = json!({ "contents": contents });
    if let Some(obj) = body.as_object_mut() {
        if !system_parts.is_empty() {
            obj.insert(
                "systemInstruction".to_string(),
                json!({ "parts": [{ "text": system_parts.join("\n\n") }] }),
            );
        }
        if !tools.is_empty() {
            let decls: Vec<Value> = tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters_schema,
                    })
                })
                .collect();
            obj.insert(
                "tools".to_string(),
                json!([{ "functionDeclarations": decls }]),
            );
        }
        let thinking_budget = match reasoning_effort {
            Some(ReasoningEffort::Off) => Some(0_u32),
            Some(eff) => thinking_budget_override.or_else(|| eff.anthropic_budget_tokens()),
            None => thinking_budget_override,
        };
        if let Some(budget) = thinking_budget {
            obj.insert(
                "generationConfig".to_string(),
                json!({
                    "thinkingConfig": {
                        "thinkingBudget": budget,
                        "includeThoughts": budget > 0,
                    }
                }),
            );
        }
    }

    body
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

    fn sample_tools() -> Vec<ToolDescriptor> {
        vec![ToolDescriptor {
            name: "search_docs".to_string(),
            module_id: "docs".to_string(),
            description: "Search workspace documents".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "required": ["query"]
            }),
        }]
    }

    #[test]
    fn openai_responses_and_gemini_builders_encode_system_tools_and_thinking() {
        let tools = sample_tools();
        let msgs = vec![
            GatewayChatMessage::text("system", "Be concise."),
            GatewayChatMessage::text("user", "Find rust docs"),
        ];

        let resp_body = build_openai_responses_request_body(
            "gpt-5",
            &msgs,
            &tools,
            ReasoningEffort::parse(Some("high")),
        );
        assert_eq!(resp_body["model"], json!("gpt-5"));
        assert_eq!(resp_body["instructions"], json!("Be concise."));
        assert_eq!(resp_body["reasoning"]["effort"], json!("high"));
        assert_eq!(resp_body["tools"][0]["name"], json!("search_docs"));

        let gem_body =
            build_gemini_request_body(&msgs, &tools, ReasoningEffort::parse(Some("medium")), None);
        assert_eq!(
            gem_body["systemInstruction"]["parts"][0]["text"],
            json!("Be concise.")
        );
        assert_eq!(
            gem_body["tools"][0]["functionDeclarations"][0]["name"],
            json!("search_docs")
        );
        assert_eq!(
            gem_body["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            json!(8192)
        );
    }

    #[test]
    fn anthropic_builder_honors_thinking_budget_override() {
        let msgs = vec![GatewayChatMessage::text("user", "Think")];
        let body = build_anthropic_request_body(
            "claude-sonnet-4-5",
            &msgs,
            &[],
            ReasoningEffort::parse(Some("medium")),
            Some(4096),
        );
        assert_eq!(body["thinking"]["budget_tokens"], json!(4096));
        assert_eq!(body["max_tokens"], json!(8192));
    }
}
