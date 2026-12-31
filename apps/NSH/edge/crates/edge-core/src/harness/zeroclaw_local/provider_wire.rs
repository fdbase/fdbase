//! OpenAI-compatible and Anthropic wire serialization / SSE parsing helpers for
//! `EdgeHttpModelProvider`.

use std::collections::HashMap;

use fdbase_agent_zeroclaw::{
    AgentMessage, AgentRole, AgentToolCall, AgentToolSpec, AgentUsage, ModelStreamChunk,
    ModelTurnResponse,
};
use tokio::sync::mpsc;
use uuid::Uuid;

pub(crate) fn agent_tool_spec_to_openai_json(spec: &AgentToolSpec) -> serde_json::Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": spec.name,
            "description": spec.description,
            "parameters": spec.parameters,
        }
    })
}

pub(crate) fn agent_message_to_openai_json(msg: &AgentMessage) -> serde_json::Value {
    match msg.role {
        AgentRole::System => serde_json::json!({
            "role": "system",
            "content": msg.content,
        }),
        AgentRole::User => serde_json::json!({
            "role": "user",
            "content": msg.content,
        }),
        AgentRole::Assistant => {
            if msg.tool_calls.is_empty() {
                serde_json::json!({
                    "role": "assistant",
                    "content": msg.content,
                })
            } else {
                let calls: Vec<serde_json::Value> = msg
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        serde_json::json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.arguments.to_string(),
                            }
                        })
                    })
                    .collect();
                serde_json::json!({
                    "role": "assistant",
                    "content": msg.content,
                    "tool_calls": calls,
                })
            }
        }
        AgentRole::Tool => serde_json::json!({
            "role": "tool",
            "tool_call_id": msg.tool_call_id.as_deref().unwrap_or(""),
            "content": msg.content,
        }),
    }
}

pub(crate) fn agent_message_to_anthropic_json(msg: &AgentMessage) -> serde_json::Value {
    match msg.role {
        AgentRole::Assistant if !msg.tool_calls.is_empty() => {
            let mut blocks = Vec::new();
            if !msg.content.is_empty() {
                blocks.push(serde_json::json!({ "type": "text", "text": msg.content }));
            }
            for tc in &msg.tool_calls {
                blocks.push(serde_json::json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            serde_json::json!({ "role": "assistant", "content": blocks })
        }
        AgentRole::Tool => serde_json::json!({
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": msg.tool_call_id.as_deref().unwrap_or(""),
                "content": msg.content,
            }]
        }),
        AgentRole::Assistant => serde_json::json!({ "role": "assistant", "content": msg.content }),
        AgentRole::User | AgentRole::System => {
            serde_json::json!({ "role": "user", "content": msg.content })
        }
    }
}

pub(crate) async fn parse_openai_json_response(
    val: &serde_json::Value,
    chunk_tx: &mpsc::Sender<ModelStreamChunk>,
    model: &str,
) -> ModelTurnResponse {
    let mut turn = ModelTurnResponse {
        usage: AgentUsage {
            model: model.to_string(),
            ..Default::default()
        },
        ..Default::default()
    };
    if let Some(choice) = val.pointer("/choices/0") {
        if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
            turn.finish_reason = reason.to_string();
        }
        if let Some(msg) = choice.get("message") {
            if let Some(reasoning) = msg
                .get("reasoning_content")
                .or_else(|| msg.get("reasoning"))
                .and_then(|v| v.as_str())
                && !reasoning.is_empty()
            {
                turn.thinking = Some(reasoning.to_string());
                let _ = chunk_tx
                    .send(ModelStreamChunk::ThinkingDelta(reasoning.to_string()))
                    .await;
            }
            if let Some(content) = msg.get("content").and_then(|v| v.as_str())
                && !content.is_empty()
            {
                turn.text.push_str(content);
                let _ = chunk_tx
                    .send(ModelStreamChunk::TextDelta(content.to_string()))
                    .await;
            }
            if let Some(calls) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                for call in calls {
                    let id = call
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = call
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let raw_args = call
                        .pointer("/function/arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("{}");
                    let arguments =
                        serde_json::from_str(raw_args).unwrap_or_else(|_| serde_json::json!({}));
                    if !name.is_empty() {
                        turn.tool_calls.push(AgentToolCall {
                            id: if id.is_empty() {
                                format!("tc-{}", Uuid::new_v4().simple())
                            } else {
                                id
                            },
                            name,
                            arguments,
                        });
                    }
                }
            }
        }
    }
    extract_openai_usage(val, &mut turn.usage);
    if turn.finish_reason.is_empty() {
        turn.finish_reason = "stop".to_string();
    }
    turn
}

pub(crate) async fn apply_openai_sse_chunk(
    val: &serde_json::Value,
    turn: &mut ModelTurnResponse,
    thinking_acc: &mut String,
    pending_calls: &mut HashMap<usize, (String, String, String)>,
    chunk_tx: &mpsc::Sender<ModelStreamChunk>,
) {
    extract_openai_usage(val, &mut turn.usage);
    let Some(choice) = val.pointer("/choices/0") else {
        return;
    };
    if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
        turn.finish_reason = reason.to_string();
    }
    let Some(delta) = choice.get("delta") else {
        return;
    };
    if let Some(reasoning) = delta
        .get("reasoning_content")
        .or_else(|| delta.get("reasoning"))
        .and_then(|v| v.as_str())
        && !reasoning.is_empty()
    {
        thinking_acc.push_str(reasoning);
        let _ = chunk_tx
            .send(ModelStreamChunk::ThinkingDelta(reasoning.to_string()))
            .await;
    }
    if let Some(content) = delta.get("content").and_then(|v| v.as_str())
        && !content.is_empty()
    {
        turn.text.push_str(content);
        let _ = chunk_tx
            .send(ModelStreamChunk::TextDelta(content.to_string()))
            .await;
    }
    if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
        for tc in tcs {
            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let entry = pending_calls
                .entry(idx)
                .or_insert_with(|| (String::new(), String::new(), String::new()));
            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                entry.0.push_str(id);
            }
            if let Some(name) = tc.pointer("/function/name").and_then(|v| v.as_str()) {
                entry.1.push_str(name);
            }
            if let Some(args) = tc.pointer("/function/arguments").and_then(|v| v.as_str()) {
                entry.2.push_str(args);
            }
        }
    }
}

pub(crate) fn finalize_pending_openai_tool_calls(
    turn: &mut ModelTurnResponse,
    pending_calls: HashMap<usize, (String, String, String)>,
) {
    let mut ordered: Vec<(usize, (String, String, String))> = pending_calls.into_iter().collect();
    ordered.sort_by_key(|(idx, _)| *idx);
    for (_, (id, name, raw_args)) in ordered {
        if name.is_empty() {
            continue;
        }
        let arguments = serde_json::from_str(&raw_args).unwrap_or_else(|_| serde_json::json!({}));
        turn.tool_calls.push(AgentToolCall {
            id: if id.is_empty() {
                format!("tc-{}", Uuid::new_v4().simple())
            } else {
                id
            },
            name,
            arguments,
        });
    }
}

pub(crate) fn extract_openai_usage(val: &serde_json::Value, usage: &mut AgentUsage) {
    let Some(u) = val.get("usage").and_then(|v| v.as_object()) else {
        return;
    };
    if let Some(pt) = u.get("prompt_tokens").and_then(|v| v.as_u64()) {
        usage.prompt_tokens = pt;
    }
    if let Some(ct) = u.get("completion_tokens").and_then(|v| v.as_u64()) {
        usage.completion_tokens = ct;
    }
    if let Some(tt) = u.get("total_tokens").and_then(|v| v.as_u64()) {
        usage.total_tokens = tt;
    } else {
        usage.total_tokens = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    }
}

/// Extracts plain summary text from a non-streaming OpenAI-compatible JSON response.
pub(crate) fn extract_openai_summary_text(val: &serde_json::Value) -> Option<String> {
    val.pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// Extracts plain summary text from a non-streaming Anthropic Messages JSON response.
pub(crate) fn extract_anthropic_summary_text(val: &serde_json::Value) -> Option<String> {
    let blocks = val.get("content")?.as_array()?;
    let mut out = String::new();
    for block in blocks {
        if block.get("type").and_then(|v| v.as_str()) == Some("text")
            && let Some(t) = block.get("text").and_then(|v| v.as_str())
        {
            out.push_str(t);
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}
