//! XML, MiniMax, GLM, Qwen special-token, and Perl-style tool-call parsers.
//!
//! Adapted from ZeroClaw (`zeroclaw-tool-call-parser`, MIT OR Apache-2.0).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use super::ParsedToolCall;
use super::json_repair::{
    extract_json_values, find_json_span, map_tool_name_alias, parse_json_lenient,
    parse_tool_calls_from_json_value,
};

pub const SPECIAL_TOKEN_TOOL_CALL_OPEN: &str = "<|tool_call_start|>";
pub const SPECIAL_TOKEN_TOOL_CALL_CLOSE: &str = "<|tool_call_end|>";

pub(crate) const TOOL_CALL_OPEN_TAGS: &[(&str, &str)] = &[
    ("<tool_call>", "</tool_call>"),
    ("<tool_calls>", "</tool_calls>"),
    ("<toolcall>", "</toolcall>"),
    ("<tool-call>", "</tool-call>"),
    ("<function_call>", "</function_call>"),
    ("<minimax:tool_call>", "</minimax:tool_call>"),
    ("<minimax:toolcall>", "</minimax:toolcall>"),
    ("<invoke>", "</invoke>"),
];

const TOOL_CALL_CLOSE_TAGS: &[&str] = &[
    "</tool_call>",
    "</tool_calls>",
    "</toolcall>",
    "</tool-call>",
    "</function_call>",
    "</minimax:tool_call>",
    "</minimax:toolcall>",
    "</invoke>",
];

static INVOKE_ATTR_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?s)<invoke\s+name\s*=\s*"([^"]+)"\s*>(.*?)</invoke>"#).ok());

static PARAMETER_TAG_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?s)<parameter\s+name\s*=\s*"([^"]+)"\s*>(.*?)</parameter>"#).ok()
});

static XML_FUNC_TAG_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?s)<function\s*=\s*"?([a-zA-Z0-9_.:-]+)"?\s*>(.*?)</function>"#).ok()
});

static SPECIAL_TOKEN_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?s)<\|tool_call_start\|>(.*?)(?:<\|tool_call_end\|>|$)").ok());

static PERL_CALL_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?s)tool\s*=>\s*"([^"]+)"\s*,\s*args\s*=>\s*\{([^}]*)\}"#).ok());

static PERL_ARG_PAIR_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"([a-zA-Z0-9_]+)\s*=>\s*"([^"]*)""#).ok());

/// Parses `<invoke name="tool"><parameter name="k">v</parameter></invoke>` blocks
/// (MiniMax / Anthropic XML style).
#[must_use]
pub fn parse_invoke_parameter_calls(response: &str) -> Option<(String, Vec<ParsedToolCall>)> {
    let re = INVOKE_ATTR_RE.as_ref()?;
    let mut calls = Vec::new();
    let mut text_parts = Vec::new();
    let mut last_end = 0usize;

    for cap in re.captures_iter(response) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        let raw_name = cap.get(1).map_or("", |m| m.as_str()).trim();
        let body = cap.get(2).map_or("", |m| m.as_str());
        if raw_name.is_empty() {
            continue;
        }
        let before = response[last_end..full.start()].trim();
        if !before.is_empty() {
            text_parts.push(before.to_string());
        }
        let arguments = parse_xml_parameters(body);
        calls.push(ParsedToolCall {
            name: map_tool_name_alias(raw_name).to_string(),
            arguments,
            tool_call_id: None,
        });
        last_end = full.end();
    }

    if calls.is_empty() {
        return None;
    }

    let after = response[last_end..].trim();
    if !after.is_empty() {
        text_parts.push(after.to_string());
    }
    Some((text_parts.join("\n"), calls))
}

/// Parses `<function=name><parameter name="k">v</parameter></function>` (Qwen/DeepSeek XML).
#[must_use]
pub fn parse_function_tag_calls(inner: &str) -> Vec<ParsedToolCall> {
    let Some(re) = XML_FUNC_TAG_RE.as_ref() else {
        return Vec::new();
    };
    let mut calls = Vec::new();
    for cap in re.captures_iter(inner) {
        let raw_name = cap.get(1).map_or("", |m| m.as_str()).trim();
        let body = cap.get(2).map_or("", |m| m.as_str());
        if raw_name.is_empty() {
            continue;
        }
        let arguments = parse_xml_parameters(body);
        calls.push(ParsedToolCall {
            name: map_tool_name_alias(raw_name).to_string(),
            arguments,
            tool_call_id: None,
        });
    }
    calls
}

fn parse_xml_parameters(body: &str) -> Value {
    let mut map = Map::new();
    if let Some(re) = PARAMETER_TAG_RE.as_ref() {
        for cap in re.captures_iter(body) {
            let key = cap.get(1).map_or("", |m| m.as_str()).trim();
            let raw_val = cap.get(2).map_or("", |m| m.as_str()).trim();
            if key.is_empty() {
                continue;
            }
            let val = parse_typed_scalar_or_json(raw_val);
            map.insert(key.to_string(), val);
        }
    }
    if !map.is_empty() {
        return Value::Object(map);
    }

    // Fallback: simple `<key>value</key>` child tags inside the body.
    let mut rest = body;
    while let Some(open_start) = rest.find('<') {
        let after_lt = &rest[open_start + 1..];
        let Some(open_end) = after_lt.find('>') else {
            break;
        };
        let tag = after_lt[..open_end].trim();
        if tag.is_empty()
            || tag.starts_with('/')
            || tag.contains(char::is_whitespace)
            || !tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            rest = &after_lt[open_end + 1..];
            continue;
        }
        let close_tag = format!("</{tag}>");
        let content_start = &after_lt[open_end + 1..];
        let Some(close_idx) = content_start.find(&close_tag) else {
            rest = content_start;
            continue;
        };
        let val = parse_typed_scalar_or_json(content_start[..close_idx].trim());
        map.insert(tag.to_string(), val);
        rest = &content_start[close_idx + close_tag.len()..];
    }

    Value::Object(map)
}

fn parse_typed_scalar_or_json(raw: &str) -> Value {
    if raw.is_empty() {
        return Value::String(String::new());
    }
    if matches!(raw.as_bytes().first(), Some(b'{' | b'['))
        && let Some(parsed) = parse_json_lenient(raw)
    {
        return parsed;
    }
    match raw {
        "true" => Value::Bool(true),
        "false" => Value::Bool(false),
        "null" => Value::Null,
        _ => {
            if let Ok(n) = raw.parse::<i64>() {
                Value::Number(n.into())
            } else if let Ok(f) = raw.parse::<f64>()
                && let Some(num) = serde_json::Number::from_f64(f)
            {
                Value::Number(num)
            } else {
                Value::String(raw.to_string())
            }
        }
    }
}

/// Parses GLM shortened tool call bodies such as:
/// - `kb_search\nquery: rust`
/// - `kb_search>rust`
#[must_use]
pub fn parse_glm_shortened_body(inner: &str) -> Option<ParsedToolCall> {
    let trimmed = inner.trim();
    if trimmed.is_empty() || trimmed.starts_with('{') || trimmed.starts_with('<') {
        return None;
    }

    // `tool_name>single_value`
    if let Some((left, right)) = trimmed.split_once('>') {
        let name = left.trim();
        let arg = right.trim();
        if is_valid_tool_ident(name) && !arg.is_empty() {
            let mut map = Map::new();
            map.insert("input".to_string(), Value::String(arg.to_string()));
            return Some(ParsedToolCall {
                name: map_tool_name_alias(name).to_string(),
                arguments: Value::Object(map),
                tool_call_id: None,
            });
        }
    }

    // `tool_name\nkey: val\nkey2: val2`
    let mut lines = trimmed.lines();
    let first = lines.next()?.trim();
    if !is_valid_tool_ident(first) {
        return None;
    }
    let mut map = Map::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (k, v) = line.split_once(':')?;
        let key = k.trim();
        if key.is_empty() {
            return None;
        }
        map.insert(key.to_string(), parse_typed_scalar_or_json(v.trim()));
    }
    if map.is_empty() {
        return None;
    }
    Some(ParsedToolCall {
        name: map_tool_name_alias(first).to_string(),
        arguments: Value::Object(map),
        tool_call_id: None,
    })
}

fn is_valid_tool_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

/// Parses XML-tagged tool calls (`<tool_call>...</tool_call>`, `<minimax:tool_call>`,
/// `<function_call>`, cross-alias closing tags, and unclosed JSON recovery).
#[must_use]
pub fn parse_xml_tagged_tool_calls(response: &str) -> Option<(String, Vec<ParsedToolCall>)> {
    let mut text_parts = Vec::new();
    let mut calls = Vec::new();
    let mut remaining = response;
    let mut matched_any_tag = false;

    while let Some((start, open_tag, expected_close)) = find_first_open_tag(remaining) {
        let before = remaining[..start].trim();
        if !before.is_empty() {
            text_parts.push(before.to_string());
        }
        let after_open = &remaining[start + open_tag.len()..];

        if let Some((close_idx, close_len)) = find_close_tag(after_open, expected_close) {
            let inner = &after_open[..close_idx];
            let extracted = parse_tag_inner(inner);
            if !extracted.is_empty() {
                matched_any_tag = true;
                calls.extend(extracted);
            }
            remaining = &after_open[close_idx + close_len..];
            continue;
        }

        // Unclosed tag fallback: recover a balanced JSON value or GLM shorthand.
        if let Some((j_start, j_end)) = find_json_span(after_open)
            && let Some(val) = parse_json_lenient(&after_open[j_start..j_end])
        {
            let extracted = parse_tool_calls_from_json_value(&val);
            if !extracted.is_empty() {
                matched_any_tag = true;
                calls.extend(extracted);
                remaining = &after_open[j_end..];
                continue;
            }
        }
        if let Some(val) = parse_json_lenient(after_open) {
            let extracted = parse_tool_calls_from_json_value(&val);
            if !extracted.is_empty() {
                matched_any_tag = true;
                calls.extend(extracted);
                remaining = "";
                continue;
            }
        }
        if let Some(glm) = parse_glm_shortened_body(after_open) {
            matched_any_tag = true;
            calls.push(glm);
            remaining = "";
            continue;
        }

        // Unparseable tag: preserve remaining as prose and stop scanning.
        remaining = &remaining[start..];
        break;
    }

    if !matched_any_tag || calls.is_empty() {
        return None;
    }

    let tail = remaining.trim();
    if !tail.is_empty() {
        text_parts.push(tail.to_string());
    }
    Some((text_parts.join("\n"), calls))
}

fn parse_tag_inner(inner: &str) -> Vec<ParsedToolCall> {
    let mut calls = Vec::new();
    for val in extract_json_values(inner) {
        calls.extend(parse_tool_calls_from_json_value(&val));
    }
    if !calls.is_empty() {
        return calls;
    }
    if let Some((_, invoke_calls)) = parse_invoke_parameter_calls(inner) {
        return invoke_calls;
    }
    let fn_calls = parse_function_tag_calls(inner);
    if !fn_calls.is_empty() {
        return fn_calls;
    }
    if let Some(glm) = parse_glm_shortened_body(inner) {
        calls.push(glm);
    }
    calls
}

fn find_first_open_tag(text: &str) -> Option<(usize, &'static str, &'static str)> {
    TOOL_CALL_OPEN_TAGS
        .iter()
        .filter_map(|&(open, close)| text.find(open).map(|idx| (idx, open, close)))
        .min_by_key(|(idx, _, _)| *idx)
}

fn find_close_tag(after_open: &str, expected: &str) -> Option<(usize, usize)> {
    if let Some(idx) = after_open.find(expected) {
        return Some((idx, expected.len()));
    }
    // Cross-alias close tag tolerance (e.g. `<tool_call>...</invoke>`).
    TOOL_CALL_CLOSE_TAGS
        .iter()
        .filter_map(|&close| after_open.find(close).map(|idx| (idx, close.len())))
        .min_by_key(|(idx, _)| *idx)
}

/// Parses Qwen/Open-weights `<|tool_call_start|>...<|tool_call_end|>` special-token calls.
#[must_use]
pub fn parse_special_token_calls(response: &str) -> Option<(String, Vec<ParsedToolCall>)> {
    if !response.contains(SPECIAL_TOKEN_TOOL_CALL_OPEN) {
        return None;
    }
    let re = SPECIAL_TOKEN_RE.as_ref()?;
    let mut calls = Vec::new();
    let mut text_parts = Vec::new();
    let mut last_end = 0usize;

    for cap in re.captures_iter(response) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        let inner = cap.get(1).map_or("", |m| m.as_str()).trim();
        let extracted = parse_tag_inner(inner);
        if !extracted.is_empty() {
            let before = response[last_end..full.start()].trim();
            if !before.is_empty() {
                text_parts.push(before.to_string());
            }
            calls.extend(extracted);
            last_end = full.end();
        }
    }

    if calls.is_empty() {
        return None;
    }

    let after = response[last_end..].trim();
    if !after.is_empty() {
        text_parts.push(after.to_string());
    }
    Some((text_parts.join("\n"), calls))
}

/// Parses Perl-style `tool => "name", args => { key => "val" }` tool calls.
#[must_use]
pub fn parse_perl_style_calls(response: &str) -> Option<(String, Vec<ParsedToolCall>)> {
    let re = PERL_CALL_RE.as_ref()?;
    let pair_re = PERL_ARG_PAIR_RE.as_ref()?;
    let mut calls = Vec::new();
    let mut text_parts = Vec::new();
    let mut last_end = 0usize;

    for cap in re.captures_iter(response) {
        let Some(full) = cap.get(0) else {
            continue;
        };
        let name = cap.get(1).map_or("", |m| m.as_str()).trim();
        let args_raw = cap.get(2).map_or("", |m| m.as_str());
        if name.is_empty() {
            continue;
        }
        let mut map = Map::new();
        for pair in pair_re.captures_iter(args_raw) {
            let k = pair.get(1).map_or("", |m| m.as_str()).trim();
            let v = pair.get(2).map_or("", |m| m.as_str());
            if !k.is_empty() {
                map.insert(k.to_string(), Value::String(v.to_string()));
            }
        }
        let before = response[last_end..full.start()].trim();
        if !before.is_empty() {
            text_parts.push(before.to_string());
        }
        calls.push(ParsedToolCall {
            name: map_tool_name_alias(name).to_string(),
            arguments: Value::Object(map),
            tool_call_id: None,
        });
        last_end = full.end();
    }

    if calls.is_empty() {
        return None;
    }

    let after = response[last_end..].trim();
    if !after.is_empty() {
        text_parts.push(after.to_string());
    }
    Some((text_parts.join("\n"), calls))
}
