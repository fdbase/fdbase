//! Multi-protocol upstream SSE delta, prompt-cache token bucket, and parallel tool-call
//! assemblers (OpenAI Chat, OpenAI Responses, Anthropic, Gemini, Ollama).

use std::collections::BTreeMap;

use fdbase_proto::ProviderKind;
use serde_json::{Value, json};

use super::domain::{CacheTokenUsage, ToolCallRequest};

/// Parsed text and/or thinking delta extracted from a single upstream SSE JSON frame.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct SseParsedDelta {
    pub(super) text: Option<String>,
    pub(super) thinking: Option<String>,
    pub(super) touched_tool_call: bool,
}

/// Internal accumulator for a single streaming tool call indexed by slot.
#[derive(Debug, Default)]
pub(super) struct PendingToolCall {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) arguments_buf: String,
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
