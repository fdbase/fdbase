//! JSON extraction, malformed-JSON repair, and Markdown code-fence tool-call parsing.
//!
//! Adapted from ZeroClaw (`zeroclaw-tool-call-parser`, MIT OR Apache-2.0).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::ParsedToolCall;

/// Maps common LLM hallucinated tool-name aliases to canonical names where needed.
#[must_use]
pub fn map_tool_name_alias(raw: &str) -> &str {
    raw.trim()
}

pub(crate) fn parse_arguments_value(raw: Option<&Value>) -> Value {
    match raw {
        Some(Value::String(s)) => {
            parse_json_lenient(s).unwrap_or_else(|| Value::Object(serde_json::Map::new()))
        }
        Some(value) => value.clone(),
        None => Value::Object(serde_json::Map::new()),
    }
}

fn parse_tool_call_id(root: &Value, function: Option<&Value>) -> Option<String> {
    function
        .and_then(|func| func.get("id"))
        .or_else(|| root.get("id"))
        .or_else(|| root.get("tool_call_id"))
        .or_else(|| root.get("call_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToString::to_string)
}

/// Parses a single JSON object into a [`ParsedToolCall`] across OpenAI, Anthropic,
/// Responses API, and flat `{name, arguments|parameters|input}` shapes.
#[must_use]
pub fn parse_tool_call_value(value: &Value) -> Option<ParsedToolCall> {
    // OpenAI `{ "function": { "name": ..., "arguments": ... }, "id": ... }`
    if let Some(function) = value.get("function") {
        let tool_call_id = parse_tool_call_id(value, Some(function));
        let raw_name = function.get("name").and_then(Value::as_str).unwrap_or("");
        let name = map_tool_name_alias(raw_name).to_string();
        if !name.is_empty() {
            let arguments = parse_arguments_value(
                function
                    .get("arguments")
                    .or_else(|| function.get("parameters"))
                    .or_else(|| function.get("input")),
            );
            return Some(ParsedToolCall {
                name,
                arguments,
                tool_call_id,
            });
        }
    }

    // Flat `{ "name": ..., "arguments" | "parameters" | "input": ... }`
    // or Anthropic `{ "type": "tool_use", "id": ..., "name": ..., "input": ... }`
    let tool_call_id = parse_tool_call_id(value, None);
    let raw_name = value
        .get("name")
        .or_else(|| value.get("tool"))
        .or_else(|| value.get("tool_name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let name = map_tool_name_alias(raw_name).to_string();
    if name.is_empty() {
        return None;
    }

    let raw_args = value
        .get("arguments")
        .or_else(|| value.get("parameters"))
        .or_else(|| value.get("input"))
        .or_else(|| value.get("args"));

    // Require at least an explicit arguments-like key OR a tool envelope marker so
    // arbitrary JSON objects with a `"name"` field (e.g. a user profile) are not
    // misclassified as tool calls.
    let has_tool_envelope_marker = raw_args.is_some()
        || value
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|t| matches!(t, "tool_use" | "function_call" | "tool_call" | "function"));
    if !has_tool_envelope_marker {
        return None;
    }

    let arguments = parse_arguments_value(raw_args);
    Some(ParsedToolCall {
        name,
        arguments,
        tool_call_id,
    })
}

/// Parses one or more tool calls from a JSON envelope (`tool_calls`, `toolcalls`,
/// `function_call`, array of call objects, or single call object).
#[must_use]
pub fn parse_tool_calls_from_json_value(value: &Value) -> Vec<ParsedToolCall> {
    let mut calls = Vec::new();

    for key in ["tool_calls", "toolcalls", "calls"] {
        if let Some(arr) = value.get(key).and_then(Value::as_array) {
            for item in arr {
                if let Some(parsed) = parse_tool_call_value(item) {
                    calls.push(parsed);
                }
            }
            if !calls.is_empty() {
                return calls;
            }
        }
    }

    if let Some(fc) = value.get("function_call")
        && let Some(parsed) = parse_tool_call_value(fc)
    {
        calls.push(parsed);
        return calls;
    }

    if let Some(arr) = value.as_array() {
        for item in arr {
            if let Some(parsed) = parse_tool_call_value(item) {
                calls.push(parsed);
            }
        }
        return calls;
    }

    if let Some(parsed) = parse_tool_call_value(value) {
        calls.push(parsed);
    }

    calls
}

/// Lenient JSON parser that attempts lightweight structural repair for common
/// LLM output quirks (trailing commas, stray backslashes before underscores,
/// unescaped raw newlines inside strings, or missing closing braces).
#[must_use]
pub fn parse_json_lenient(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }

    let repaired = repair_common_json_quirks(trimmed);
    if let Ok(v) = serde_json::from_str::<Value>(&repaired) {
        return Some(v);
    }

    // Attempt balanced-brace completion for truncated JSON objects.
    let closed = close_unbalanced_json(&repaired);
    serde_json::from_str::<Value>(&closed).ok()
}

/// Repairs common vendor JSON syntax glitches without mutating valid JSON:
/// - removes invalid `\_` escapes emitted by Markdown-biased models
/// - escapes raw newlines inside quoted strings
/// - strips trailing commas before `}` or `]`
#[must_use]
pub fn repair_common_json_quirks(input: &str) -> String {
    let mut pass1 = String::with_capacity(input.len());
    let mut in_string = false;
    let mut escaped = false;

    for ch in input.chars() {
        if in_string {
            if escaped {
                match ch {
                    '"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't' | 'u' => {
                        pass1.push('\\');
                        pass1.push(ch);
                    }
                    // Invalid JSON escapes such as `\_` or `\'` -> drop backslash.
                    other => pass1.push(other),
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
                pass1.push(ch);
            } else if ch == '\n' {
                pass1.push_str("\\n");
            } else if ch == '\r' {
                pass1.push_str("\\r");
            } else if ch == '\t' {
                pass1.push_str("\\t");
            } else {
                pass1.push(ch);
            }
        } else {
            if ch == '"' {
                in_string = true;
            }
            pass1.push(ch);
        }
    }
    if escaped {
        pass1.push('\\');
    }

    // Strip trailing commas immediately preceding `}` or `]` outside strings.
    let mut pass2 = String::with_capacity(pass1.len());
    let bytes = pass1.as_bytes();
    in_string = false;
    escaped = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = pass1[i..].chars().next().unwrap_or('\0');
        let ch_len = ch.len_utf8();
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            pass2.push(ch);
            i += ch_len;
            continue;
        }
        if ch == '"' {
            in_string = true;
            pass2.push(ch);
            i += ch_len;
            continue;
        }
        if ch == ',' {
            let rest = pass1[i + ch_len..].trim_start();
            if rest.starts_with('}') || rest.starts_with(']') {
                i += ch_len;
                continue;
            }
        }
        pass2.push(ch);
        i += ch_len;
    }

    pass2
}

fn close_unbalanced_json(input: &str) -> String {
    let mut stack: Vec<char> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;

    for ch in input.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => stack.push('}'),
            '[' => stack.push(']'),
            '}' | ']' if stack.last() == Some(&ch) => {
                stack.pop();
            }
            _ => {}
        }
    }

    let mut out = input.to_string();
    if in_string {
        out.push('"');
    }
    while let Some(close) = stack.pop() {
        out.push(close);
    }
    out
}

/// Finds the end byte offset of the first balanced JSON object or array starting at
/// the first `{` or `[` in `input`.
#[must_use]
pub fn find_json_span(input: &str) -> Option<(usize, usize)> {
    let bytes = input.as_bytes();
    let start = bytes.iter().position(|&b| b == b'{' || b == b'[')?;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;

    for (rel, ch) in input[start..].char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' | '[' => depth += 1,
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some((start, start + rel + ch.len_utf8()));
                }
            }
            _ => {}
        }
    }
    None
}

/// Extracts all top-level JSON values (with lenient repair) from `input`.
#[must_use]
pub fn extract_json_values(input: &str) -> Vec<Value> {
    let mut values = Vec::new();
    let mut remaining = input;
    while let Some((start, end)) = find_json_span(remaining) {
        let slice = &remaining[start..end];
        if let Some(val) = parse_json_lenient(slice) {
            values.push(val);
        }
        remaining = &remaining[end..];
    }
    if values.is_empty()
        && let Some(val) = parse_json_lenient(input)
    {
        values.push(val);
    }
    values
}

static MD_TOOL_CALL_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?s)```(?:tool[_-]?call|invoke|json)\s*\n(.*?)(?:```|</tool[_-]?call>|</toolcall>|</invoke>|</minimax:toolcall>)",
    )
    .ok()
});

static MD_TOOL_NAME_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?s)```tool\s+([a-zA-Z0-9_.:-]+)\s*\n(.*?)(?:```|$)").ok());

/// Extracts tool calls from Markdown fenced blocks:
/// - ```` ```tool_call\n{...}\n``` ````
/// - ```` ```invoke\n{...}\n``` ````
/// - ```` ```json\n{"name": ..., "arguments": ...}\n``` ````
/// - ```` ```tool <name>\n{...}\n``` ````
#[must_use]
pub fn parse_markdown_fenced_tool_calls(response: &str) -> Option<(String, Vec<ParsedToolCall>)> {
    if let Some(re) = MD_TOOL_CALL_RE.as_ref() {
        let mut calls = Vec::new();
        let mut text_parts = Vec::new();
        let mut last_end = 0usize;

        for cap in re.captures_iter(response) {
            let Some(full) = cap.get(0) else {
                continue;
            };
            let inner = cap.get(1).map_or("", |m| m.as_str());
            let mut block_calls = Vec::new();
            for val in extract_json_values(inner) {
                block_calls.extend(parse_tool_calls_from_json_value(&val));
            }
            if !block_calls.is_empty() {
                let before = response[last_end..full.start()].trim();
                if !before.is_empty() {
                    text_parts.push(before.to_string());
                }
                calls.extend(block_calls);
                last_end = full.end();
            }
        }

        if !calls.is_empty() {
            let after = response[last_end..].trim();
            if !after.is_empty() {
                text_parts.push(after.to_string());
            }
            return Some((text_parts.join("\n"), calls));
        }
    }

    if let Some(re) = MD_TOOL_NAME_RE.as_ref() {
        let mut calls = Vec::new();
        let mut text_parts = Vec::new();
        let mut last_end = 0usize;

        for cap in re.captures_iter(response) {
            let Some(full) = cap.get(0) else {
                continue;
            };
            let tool_name = cap.get(1).map_or("", |m| m.as_str()).trim();
            let inner = cap.get(2).map_or("", |m| m.as_str());
            if tool_name.is_empty() {
                continue;
            }
            if let Some(args) = extract_json_values(inner).into_iter().next() {
                let before = response[last_end..full.start()].trim();
                if !before.is_empty() {
                    text_parts.push(before.to_string());
                }
                calls.push(ParsedToolCall {
                    name: map_tool_name_alias(tool_name).to_string(),
                    arguments: args,
                    tool_call_id: None,
                });
                last_end = full.end();
            }
        }

        if !calls.is_empty() {
            let after = response[last_end..].trim();
            if !after.is_empty() {
                text_parts.push(after.to_string());
            }
            return Some((text_parts.join("\n"), calls));
        }
    }

    None
}
