//! Upstream SSE payload parsers and incremental tool-call assemblers for OpenAI Chat,
//! OpenAI Responses, Anthropic Messages, and Google Gemini protocols.

use std::collections::BTreeMap;

use fdbase_proto::ProviderKind;
use serde_json::{Value, json};

use super::domain::ToolCallRequest;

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
    match value.get("type").and_then(Value::as_str) {
        Some("response.output_text.delta") => SseParsedDelta {
            text: value
                .get("delta")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            thinking: None,
            touched_tool_call: false,
        },
        Some("response.reasoning_summary_text.delta" | "response.reasoning.delta") => {
            SseParsedDelta {
                text: None,
                thinking: value
                    .get("delta")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                touched_tool_call: false,
            }
        }
        Some("response.output_item.added") => {
            if let Some(item) = value.get("item")
                && item.get("type").and_then(Value::as_str) == Some("function_call")
            {
                let idx = value
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or_else(|| pending_tools.len());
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
                pending_tools.insert(
                    idx,
                    PendingToolCall {
                        id,
                        name,
                        arguments_buf: String::new(),
                    },
                );
                return SseParsedDelta {
                    text: None,
                    thinking: None,
                    touched_tool_call: true,
                };
            }
            SseParsedDelta::default()
        }
        Some("response.function_call_arguments.delta") => {
            let idx = value
                .get("output_index")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                let entry = pending_tools.entry(idx).or_default();
                entry.arguments_buf.push_str(delta);
                return SseParsedDelta {
                    text: None,
                    thinking: None,
                    touched_tool_call: true,
                };
            }
            SseParsedDelta::default()
        }
        Some("response.completed" | "response.incomplete") => {
            if let Some(resp) = value.get("response") {
                if let Some(usage) = resp.get("usage") {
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
                if let Some(status) = resp.get("status").and_then(Value::as_str) {
                    *finish_reason = Some(if status == "completed" {
                        if pending_tools.is_empty() {
                            "stop".to_string()
                        } else {
                            "tool_calls".to_string()
                        }
                    } else {
                        status.to_string()
                    });
                }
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
                    text: None,
                    thinking: None,
                    touched_tool_call: true,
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
                            text: None,
                            thinking: None,
                            touched_tool_call: true,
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
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                thinking_buf.push_str(t);
            } else {
                text_buf.push_str(t);
            }
        }
        if let Some(fc) = part.get("functionCall") {
            let idx = pending_tools.len();
            let name = fc
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args = fc
                .get("args")
                .map(|a| serde_json::to_string(a).unwrap_or_else(|_| "{}".to_string()))
                .unwrap_or_else(|| "{}".to_string());
            pending_tools.insert(
                idx,
                PendingToolCall {
                    id: format!("gemini_call_{idx}"),
                    name,
                    arguments_buf: args,
                },
            );
            touched_tool_call = true;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openai_responses_text_reasoning_tool_calls_and_usage() {
        let mut pending = BTreeMap::new();
        let mut finish = None;
        let mut pt = None;
        let mut ct = None;

        let d1 = process_sse_payload(
            ProviderKind::OpenaiResponses,
            r#"{"type":"response.reasoning_summary_text.delta","delta":"thinking..."}"#,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );
        assert_eq!(d1.thinking.as_deref(), Some("thinking..."));

        let d2 = process_sse_payload(
            ProviderKind::OpenaiResponses,
            r#"{"type":"response.output_text.delta","delta":"Hello"}"#,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );
        assert_eq!(d2.text.as_deref(), Some("Hello"));

        let d3 = process_sse_payload(
            ProviderKind::OpenaiResponses,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"fc_1","name":"search_docs"}}"#,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );
        assert!(d3.touched_tool_call);

        process_sse_payload(
            ProviderKind::OpenaiResponses,
            r#"{"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\"query\":\"rust\"}"}"#,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );
        process_sse_payload(
            ProviderKind::OpenaiResponses,
            r#"{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":33,"output_tokens":12}}}"#,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );

        assert_eq!(pt, Some(33));
        assert_eq!(ct, Some(12));
        assert_eq!(finish.as_deref(), Some("tool_calls"));
        let calls = finalize_pending_tool_calls(pending);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "fc_1");
        assert_eq!(calls[0].arguments, json!({ "query": "rust" }));
    }

    #[test]
    fn parses_gemini_thoughts_function_calls_and_usage_metadata() {
        let mut pending = BTreeMap::new();
        let mut finish = None;
        let mut pt = None;
        let mut ct = None;
        let payload = r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"},{"text":"ok"},{"functionCall":{"name":"search_docs","args":{"query":"gemini"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":101,"candidatesTokenCount":20,"thoughtsTokenCount":5}}"#;
        let parsed = process_sse_payload(
            ProviderKind::Gemini,
            payload,
            &mut pending,
            &mut finish,
            &mut pt,
            &mut ct,
        );
        assert_eq!(parsed.thinking.as_deref(), Some("plan"));
        assert_eq!(parsed.text.as_deref(), Some("ok"));
        assert!(parsed.touched_tool_call);
        assert_eq!(pt, Some(101));
        assert_eq!(ct, Some(25));
        let calls = finalize_pending_tool_calls(pending);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "search_docs");
        assert_eq!(calls[0].arguments, json!({ "query": "gemini" }));
    }
}
