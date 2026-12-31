//! Multi-model tool-call parser with XML, JSON, Markdown, MiniMax, GLM, Qwen,
//! Perl-style quirk repair, and streaming protocol guards.
//!
//! Adapted from ZeroClaw (`zeroclaw-tool-call-parser`, MIT OR Apache-2.0).

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

pub mod json_repair;
pub mod stream_guard;
pub mod xml_formats;

pub use crate::upstream::thinking::strip_think_tags;
pub use stream_guard::{
    StreamTerminalMarkerStripper, StreamTextGuard, StreamThinkTagStripper, ThinkSplitOutput,
};

/// A single parsed tool call extracted from LLM output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedToolCall {
    pub name: String,
    pub arguments: Value,
    pub tool_call_id: Option<String>,
}

/// Canonical vocabulary of provider terminal markers stripped from visible text.
pub const TERMINAL_MARKERS: [&str; 2] = ["<|eom|>", "<eom>"];

/// Strips trailing terminal markers (`<eom>`, `<|eom|>`) from a response string.
#[must_use]
pub fn strip_trailing_terminal_markers(text: &str) -> String {
    let mut result = text.to_string();
    loop {
        let trimmed = result.trim_end();
        let mut stripped = false;
        for marker in TERMINAL_MARKERS {
            if let Some(prefix) = trimmed.strip_suffix(marker) {
                result = prefix.to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    result
}

/// Canonicalizes a JSON value by sorting object keys recursively for deterministic
/// tool-call signature hashing.
#[must_use]
pub fn canonicalize_json_for_tool_signature(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort_unstable();
            let mut ordered = serde_json::Map::new();
            for key in keys {
                if let Some(child) = map.get(&key) {
                    ordered.insert(key, canonicalize_json_for_tool_signature(child));
                }
            }
            Value::Object(ordered)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(canonicalize_json_for_tool_signature)
                .collect(),
        ),
        _ => value.clone(),
    }
}

/// Checks whether `name` (after alias normalization) is in `known_tool_names`.
#[must_use]
pub fn names_known_tool(name: &str, known_tool_names: &HashSet<String>) -> bool {
    let canonical = json_repair::map_tool_name_alias(name);
    known_tool_names.contains(canonical)
}

/// Strips `<think>`/`<thinking>` blocks and parses tool calls from any supported
/// text/XML/JSON/Markdown/vendor format.
#[must_use]
pub fn parse_tool_calls(response: &str) -> (String, Vec<ParsedToolCall>) {
    let cleaned = strip_think_tags(response);
    parse_tool_calls_from_text(&cleaned)
}

/// Parses tool-call envelopes from `response` without stripping `<think>` tags.
#[must_use]
pub fn parse_tool_calls_from_text(response: &str) -> (String, Vec<ParsedToolCall>) {
    let trimmed = strip_trailing_terminal_markers(response);
    let trimmed_ref = trimmed.trim();
    if trimmed_ref.is_empty() {
        return (String::new(), Vec::new());
    }

    // 1. Direct JSON object/array envelope (OpenAI / Anthropic / Responses / flat).
    if matches!(trimmed_ref.as_bytes().first(), Some(b'{' | b'['))
        && let Some(val) = json_repair::parse_json_lenient(trimmed_ref)
    {
        let calls = json_repair::parse_tool_calls_from_json_value(&val);
        if !calls.is_empty() {
            let text = val
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            return (text, calls);
        }
    }

    // 2. XML-tagged tool calls (`<tool_call>`, `<minimax:tool_call>`, `<function_call>`, etc.).
    if let Some((text, calls)) = xml_formats::parse_xml_tagged_tool_calls(&trimmed) {
        return (text, calls);
    }

    // 3. Standalone `<invoke name="..."><parameter name="...">...</parameter></invoke>`.
    if let Some((text, calls)) = xml_formats::parse_invoke_parameter_calls(&trimmed) {
        return (text, calls);
    }

    // 4. Qwen / open-weights `<|tool_call_start|>...<|tool_call_end|>`.
    if let Some((text, calls)) = xml_formats::parse_special_token_calls(&trimmed) {
        return (text, calls);
    }

    // 5. Markdown fenced blocks (```` ```tool_call ````, ```` ```tool <name> ````, ```` ```json ````).
    if let Some((text, calls)) = json_repair::parse_markdown_fenced_tool_calls(&trimmed) {
        return (text, calls);
    }

    // 6. Embedded JSON tool-call envelope inside surrounding prose.
    if let Some((start, end)) = json_repair::find_json_span(&trimmed)
        && let Some(val) = json_repair::parse_json_lenient(&trimmed[start..end])
    {
        let calls = json_repair::parse_tool_calls_from_json_value(&val);
        if !calls.is_empty() {
            let before = trimmed[..start].trim();
            let after = trimmed[end..].trim();
            let text = [before, after]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            return (text, calls);
        }
    }

    // 7. Perl-style `tool => "name", args => { ... }` quirk.
    if let Some((text, calls)) = xml_formats::parse_perl_style_calls(&trimmed) {
        return (text, calls);
    }

    (trimmed, Vec::new())
}

static TOOL_RESULT_BLOCK_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?s)<tool_result[^>]*>.*?</tool_result>").ok());

static EXCESS_BLANK_LINES_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"\n{3,}").ok());

/// Strips leaked `<tool_result>...</tool_result>` blocks from model text.
#[must_use]
pub fn strip_tool_result_blocks(text: &str) -> String {
    let mut cleaned = strip_think_tags(text);
    if let Some(re) = TOOL_RESULT_BLOCK_RE.as_ref() {
        cleaned = re.replace_all(&cleaned, "").into_owned();
    }
    if let Some(re) = EXCESS_BLANK_LINES_RE.as_ref() {
        cleaned = re.replace_all(&cleaned, "\n\n").into_owned();
    }
    strip_trailing_terminal_markers(cleaned.trim())
}

/// Detects when a model attempted to emit a textual tool-call envelope (e.g.
/// `<tool_call>{bad json`, `<invoke`, `<|tool_call_start|>`, ```` ```tool_call ````)
/// that failed to parse into any valid [`ParsedToolCall`].
///
/// Returns an actionable retry hint for the agent loop's self-repair feedback.
#[must_use]
pub fn detect_tool_call_parse_issue(
    response: &str,
    known_tool_names: &HashSet<String>,
) -> Option<String> {
    if known_tool_names.is_empty() {
        return None;
    }

    let markers = [
        "<tool_call>",
        "<tool_calls>",
        "<toolcall>",
        "<tool-call>",
        "<function_call>",
        "<minimax:tool_call>",
        "<invoke",
        "<|tool_call_start|>",
        "```tool_call",
        "```tool-call",
        "\"tool_calls\"",
        "\"function_call\"",
    ];

    let matched_marker = markers.iter().find(|&&m| response.contains(m))?;
    let mentions_known = known_tool_names
        .iter()
        .any(|name| !name.is_empty() && response.contains(name.as_str()));

    if mentions_known || matched_marker.starts_with('<') || matched_marker.starts_with("```") {
        Some(format!(
            "Detected malformed tool call envelope near `{matched_marker}` that could not be parsed. \
             Emit valid structured tool calls or valid JSON inside `<tool_call>{{\"name\": \"...\", \"arguments\": {{...}}}}</tool_call>`."
        ))
    } else {
        None
    }
}
