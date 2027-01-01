//! Pure gateway domain types, URL/SSRF validation, multi-protocol SSE delta & parallel
//! tool-call assemblers (OpenAI Chat, OpenAI Responses, Anthropic, Gemini, Ollama),
//! and token estimation helpers.

use std::collections::BTreeMap;

use fdbase_platform::netsec;
use fdbase_proto::dto::chat::TokenUsage;
use fdbase_proto::{AppError, ProviderId, ProviderKind, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default)]
    pub context_window: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_usage: Option<CacheTokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_notice: Option<super::fallback::ModelFallbackNotice>,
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
    pub(super) thought_signatures: BTreeMap<String, String>,
    pub(super) prompt_tokens: i32,
    pub(super) completion_tokens: i32,
    pub(super) cache_usage: CacheTokenUsage,
    pub(super) cancelled: bool,
    pub(super) finish_reason: String,
    pub(super) attempts: i32,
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
    use serde_json::json;

    use super::*;
    use crate::gateway::protocol::{
        build_anthropic_request_body, build_openai_request_body,
        build_openai_responses_request_body,
    };
    use crate::gateway::sse::{SseParsedDelta, finalize_pending_tool_calls, process_sse_payload};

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
