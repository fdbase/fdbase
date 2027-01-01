//! Multi-protocol LLM request body builders (OpenAI Chat, OpenAI Responses, Anthropic,
//! Gemini) and minimal streaming inference probe payload construction.

use fdbase_proto::ProviderKind;
use fdbase_proto::dto::ext::ToolDescriptor;
use fdbase_proto::dto::gateway::ModelOverrideConfig;
use serde_json::{Map, Value, json};

use super::domain::{GatewayChatMessage, ReasoningEffort};
use super::protocol::merge_extra_body;

/// Builds an OpenAI Chat Completions (`/chat/completions`) streaming request body.
#[must_use]
pub fn build_openai_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    model_override: Option<&ModelOverrideConfig>,
    provider_extra_body: Option<&Value>,
) -> Value {
    let serialized_messages: Vec<Value> = messages
        .iter()
        .map(|msg| {
            if msg.role == "tool" {
                let mut obj = Map::new();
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
        if let Some(max_out) = model_override.and_then(|o| o.max_output_tokens) {
            obj.insert("max_tokens".to_string(), json!(max_out));
        }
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

    apply_extra_bodies(&mut body, provider_extra_body, model_override);
    body
}

/// Builds an OpenAI Responses API (`/responses`) streaming request body.
#[must_use]
pub fn build_openai_responses_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    model_override: Option<&ModelOverrideConfig>,
    provider_extra_body: Option<&Value>,
) -> Value {
    let mut instructions_parts: Vec<&str> = Vec::new();
    let mut input_items: Vec<Value> = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            if !msg.content.trim().is_empty() {
                instructions_parts.push(msg.content.as_str());
            }
            continue;
        }
        if msg.role == "tool" {
            input_items.push(json!({
                "type": "function_call_output",
                "call_id": msg.tool_call_id.as_deref().unwrap_or(""),
                "output": msg.content,
            }));
        } else if msg.role == "assistant" {
            if !msg.content.is_empty() {
                input_items.push(json!({
                    "type": "message",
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
            input_items.push(json!({
                "type": "message",
                "role": "user",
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
        if !instructions_parts.is_empty() {
            obj.insert(
                "instructions".to_string(),
                json!(instructions_parts.join("\n\n")),
            );
        }
        if let Some(max_out) = model_override.and_then(|o| o.max_output_tokens) {
            obj.insert("max_output_tokens".to_string(), json!(max_out));
        }
        if let Some(effort) = reasoning_effort.and_then(ReasoningEffort::openai_value) {
            obj.insert(
                "reasoning".to_string(),
                json!({
                    "effort": effort,
                    "summary": "auto",
                }),
            );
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
            obj.insert("tool_choice".to_string(), json!("auto"));
        }
    }

    apply_extra_bodies(&mut body, provider_extra_body, model_override);
    body
}

/// Builds an Anthropic Messages API (`/messages`) streaming request body.
#[must_use]
pub fn build_anthropic_request_body(
    model: &str,
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    model_override: Option<&ModelOverrideConfig>,
    provider_extra_body: Option<&Value>,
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

    let thinking_budget = match reasoning_effort {
        Some(ReasoningEffort::Off) => None,
        Some(eff) => model_override
            .and_then(|o| o.thinking_budget_tokens)
            .filter(|&b| b > 0)
            .or_else(|| eff.anthropic_budget_tokens()),
        None => None,
    };
    let base_max_tokens = model_override
        .and_then(|o| o.max_output_tokens)
        .unwrap_or(4096);
    let max_tokens = thinking_budget.map_or(base_max_tokens, |budget| {
        base_max_tokens.max(budget.saturating_add(2048))
    });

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

    apply_extra_bodies(&mut body, provider_extra_body, model_override);
    body
}

/// Builds a Gemini `:streamGenerateContent` request body supporting `systemInstruction`,
/// `tools` (`functionDeclarations`), `functionCall`/`functionResponse` history,
/// `thoughtSignature` replay, and `generationConfig.thinkingConfig`.
#[must_use]
pub fn build_gemini_request_body(
    messages: &[GatewayChatMessage],
    tools: &[ToolDescriptor],
    reasoning_effort: Option<ReasoningEffort>,
    model_override: Option<&ModelOverrideConfig>,
    provider_extra_body: Option<&Value>,
) -> Value {
    let mut system_parts: Vec<&str> = Vec::new();
    let mut contents: Vec<Value> = Vec::new();

    for msg in messages {
        if msg.role == "system" {
            if !msg.content.trim().is_empty() {
                system_parts.push(msg.content.as_str());
            }
            continue;
        }

        if msg.role == "tool" {
            let tool_name = msg
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(msg.tool_call_id.as_deref())
                .unwrap_or("tool");
            let parsed_response = serde_json::from_str::<Value>(&msg.content)
                .ok()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({ "result": msg.content }));
            let part = json!({
                "functionResponse": {
                    "name": tool_name,
                    "response": parsed_response,
                }
            });
            let merged_into_prev = contents.last_mut().is_some_and(|prev| {
                let is_user = prev.get("role").and_then(Value::as_str) == Some("user");
                if !is_user {
                    return false;
                }
                let Some(parts) = prev.get_mut("parts").and_then(Value::as_array_mut) else {
                    return false;
                };
                if parts.iter().all(|p| p.get("functionResponse").is_some()) {
                    parts.push(part.clone());
                    true
                } else {
                    false
                }
            });
            if !merged_into_prev {
                contents.push(json!({
                    "role": "user",
                    "parts": [part],
                }));
            }
        } else if msg.role == "assistant" {
            let mut parts: Vec<Value> = Vec::new();
            if !msg.content.is_empty() {
                let mut text_part = Map::new();
                text_part.insert("text".to_string(), json!(msg.content));
                if msg.tool_calls.is_empty()
                    && let Some(sig) = msg.thought_signatures.get("__model__")
                {
                    text_part.insert("thoughtSignature".to_string(), json!(sig));
                }
                parts.push(Value::Object(text_part));
            }
            for tc in &msg.tool_calls {
                let mut part = Map::new();
                part.insert(
                    "functionCall".to_string(),
                    json!({
                        "name": tc.name,
                        "args": tc.arguments,
                    }),
                );
                if let Some(sig) = msg
                    .thought_signatures
                    .get(&tc.id)
                    .or_else(|| msg.thought_signatures.get("__model__"))
                {
                    part.insert("thoughtSignature".to_string(), json!(sig));
                }
                parts.push(Value::Object(part));
            }
            if parts.is_empty() {
                parts.push(json!({ "text": "" }));
            }
            contents.push(json!({
                "role": "model",
                "parts": parts,
            }));
        } else {
            contents.push(json!({
                "role": "user",
                "parts": [{ "text": msg.content }],
            }));
        }
    }

    let mut body = json!({ "contents": contents });

    if let Some(obj) = body.as_object_mut() {
        if !system_parts.is_empty() {
            obj.insert(
                "systemInstruction".to_string(),
                json!({
                    "parts": [{ "text": system_parts.join("\n\n") }]
                }),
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

        let mut gen_cfg = Map::new();
        if let Some(max_out) = model_override.and_then(|o| o.max_output_tokens) {
            gen_cfg.insert("maxOutputTokens".to_string(), json!(max_out));
        }
        let override_budget = model_override.and_then(|o| o.thinking_budget_tokens);
        if let Some(effort) = reasoning_effort {
            let thinking_cfg = match effort {
                ReasoningEffort::Off => json!({ "thinkingBudget": 0 }),
                ReasoningEffort::Auto => match override_budget {
                    Some(b) => json!({ "thinkingBudget": b, "includeThoughts": b > 0 }),
                    None => json!({ "includeThoughts": true }),
                },
                ReasoningEffort::Low | ReasoningEffort::Medium | ReasoningEffort::High => {
                    let budget = override_budget
                        .or_else(|| effort.anthropic_budget_tokens())
                        .unwrap_or(8192);
                    json!({ "thinkingBudget": budget, "includeThoughts": true })
                }
            };
            gen_cfg.insert("thinkingConfig".to_string(), thinking_cfg);
        } else if let Some(budget) = override_budget {
            gen_cfg.insert(
                "thinkingConfig".to_string(),
                json!({ "thinkingBudget": budget, "includeThoughts": budget > 0 }),
            );
        }
        if !gen_cfg.is_empty() {
            obj.insert("generationConfig".to_string(), Value::Object(gen_cfg));
        }
    }

    apply_extra_bodies(&mut body, provider_extra_body, model_override);
    body
}

/// Builds a minimal `max_tokens = 1` streaming inference probe payload for `probe_provider`.
#[must_use]
pub fn build_minimal_probe_body(kind: ProviderKind, model: &str) -> Value {
    match kind {
        ProviderKind::OpenaiCompatible | ProviderKind::Ollama => json!({
            "model": model,
            "messages": [{ "role": "user", "content": "hi" }],
            "max_tokens": 1,
            "stream": true,
        }),
        ProviderKind::OpenaiResponses => json!({
            "model": model,
            "input": [{ "type": "message", "role": "user", "content": "hi" }],
            "max_output_tokens": 1,
            "stream": true,
        }),
        ProviderKind::Anthropic => json!({
            "model": model,
            "max_tokens": 1,
            "stream": true,
            "messages": [{ "role": "user", "content": "hi" }],
        }),
        ProviderKind::Gemini => json!({
            "contents": [{ "role": "user", "parts": [{ "text": "hi" }] }],
            "generationConfig": { "maxOutputTokens": 1 },
        }),
    }
}

fn apply_extra_bodies(
    body: &mut Value,
    provider_extra_body: Option<&Value>,
    model_override: Option<&ModelOverrideConfig>,
) {
    if let Some(extra) = provider_extra_body {
        merge_extra_body(body, extra);
    }
    if let Some(extra) = model_override.and_then(|o| o.extra_body.as_ref()) {
        merge_extra_body(body, extra);
    }
}
