//! Thinking / reasoning level directives and `<think>` block extraction.
//!
//! Adapted from ZeroClaw (`zeroclaw-kernel/src/agent/thinking.rs` and
//! `zeroclaw-api/src/model_provider.rs::strip_think_tags`, MIT OR Apache-2.0).

use std::borrow::Cow;

use serde::{Deserialize, Serialize};

/// Neutral reasoning effort level selectable inline via `/think:<level>` or config.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingLevel {
    Off,
    Minimal,
    Low,
    #[default]
    Medium,
    High,
    Max,
}

impl ThinkingLevel {
    /// Case-insensitive parser for inline `/think:<level>` directives.
    #[must_use]
    pub fn from_str_insensitive(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "off" | "none" | "0" => Some(Self::Off),
            "minimal" | "min" => Some(Self::Minimal),
            "low" | "1" => Some(Self::Low),
            "medium" | "med" | "default" | "2" => Some(Self::Medium),
            "high" | "3" => Some(Self::High),
            "max" | "maximum" | "4" => Some(Self::Max),
            _ => None,
        }
    }
}

/// Parameters derived from a [`ThinkingLevel`].
#[derive(Debug, Clone, PartialEq)]
pub struct ThinkingParams {
    pub temperature_adjustment: f64,
    pub max_tokens_adjustment: i64,
    pub reasoning_effort: Option<&'static str>,
}

/// Parses a leading `/think:<level> <rest>` directive from a user message.
#[must_use]
pub fn parse_thinking_directive(message: &str) -> Option<(ThinkingLevel, String)> {
    let trimmed = message.trim_start();
    let after_prefix = trimmed.strip_prefix("/think:")?;
    let (level_str, rest) = after_prefix
        .split_once(char::is_whitespace)
        .unwrap_or((after_prefix, ""));
    let level = ThinkingLevel::from_str_insensitive(level_str)?;
    Some((level, rest.trim_start().to_string()))
}

/// Strips a leading `/think:<level>` directive if present.
#[must_use]
pub fn strip_thinking_directive(message: &str) -> Cow<'_, str> {
    match parse_thinking_directive(message) {
        Some((_, remaining)) => Cow::Owned(remaining),
        None => Cow::Borrowed(message),
    }
}

/// Converts a [`ThinkingLevel`] into numeric tuning adjustments.
#[must_use]
pub const fn apply_thinking_level(level: ThinkingLevel) -> ThinkingParams {
    match level {
        ThinkingLevel::Off => ThinkingParams {
            temperature_adjustment: -0.2,
            max_tokens_adjustment: -1000,
            reasoning_effort: None,
        },
        ThinkingLevel::Minimal => ThinkingParams {
            temperature_adjustment: -0.1,
            max_tokens_adjustment: -500,
            reasoning_effort: Some("minimal"),
        },
        ThinkingLevel::Low => ThinkingParams {
            temperature_adjustment: -0.05,
            max_tokens_adjustment: 0,
            reasoning_effort: Some("low"),
        },
        ThinkingLevel::Medium => ThinkingParams {
            temperature_adjustment: 0.0,
            max_tokens_adjustment: 0,
            reasoning_effort: Some("medium"),
        },
        ThinkingLevel::High => ThinkingParams {
            temperature_adjustment: 0.05,
            max_tokens_adjustment: 1000,
            reasoning_effort: Some("high"),
        },
        ThinkingLevel::Max => ThinkingParams {
            temperature_adjustment: 0.1,
            max_tokens_adjustment: 2000,
            reasoning_effort: Some("high"),
        },
    }
}

/// Strips `<think>...</think>` and `<thinking>...</thinking>` blocks from `text`,
/// returning only visible text.
#[must_use]
pub fn strip_think_tags(text: &str) -> String {
    extract_thinking_blocks(text).0
}

/// Splits `text` into `(visible_text, extracted_thinking)` by extracting all
/// `<think>...</think>` and `<thinking>...</thinking>` blocks.
#[must_use]
pub fn extract_thinking_blocks(text: &str) -> (String, Option<String>) {
    let mut visible = String::with_capacity(text.len());
    let mut thoughts: Vec<String> = Vec::new();
    let mut remaining = text;

    while !remaining.is_empty() {
        let next_think = remaining.find("<think>");
        let next_thinking = remaining.find("<thinking>");

        let chosen = match (next_think, next_thinking) {
            (Some(a), Some(b)) if a <= b => Some((a, "<think>", "</think>")),
            (Some(_), Some(b)) => Some((b, "<thinking>", "</thinking>")),
            (Some(a), None) => Some((a, "<think>", "</think>")),
            (None, Some(b)) => Some((b, "<thinking>", "</thinking>")),
            (None, None) => None,
        };

        let Some((open_idx, open_tag, close_tag)) = chosen else {
            visible.push_str(remaining);
            break;
        };

        visible.push_str(&remaining[..open_idx]);
        let after_open = &remaining[open_idx + open_tag.len()..];
        if let Some(close_idx) = after_open.find(close_tag) {
            let inner = after_open[..close_idx].trim();
            if !inner.is_empty() {
                thoughts.push(inner.to_string());
            }
            remaining = &after_open[close_idx + close_tag.len()..];
        } else {
            let inner = after_open.trim();
            if !inner.is_empty() {
                thoughts.push(inner.to_string());
            }
            break;
        }
    }

    let thinking = if thoughts.is_empty() {
        None
    } else {
        Some(thoughts.join("\n\n"))
    };

    (visible.trim().to_string(), thinking)
}
