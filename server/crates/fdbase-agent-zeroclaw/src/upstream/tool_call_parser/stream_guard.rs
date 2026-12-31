//! Streaming text guards: `<think>` tag extraction, terminal marker stripping,
//! and protocol-fragment buffering so raw XML/JSON tool markup does not leak into
//! user-visible text deltas.
//!
//! Adapted from ZeroClaw (`zeroclaw-tool-call-parser/src/stream_guard.rs`, MIT OR Apache-2.0).

use super::{TERMINAL_MARKERS, strip_trailing_terminal_markers};

/// Returns the length of the longest suffix of `text` that matches a proper
/// prefix of `pattern`.
#[must_use]
pub fn longest_suffix_matching_prefix(text: &str, pattern: &str) -> usize {
    let max_len = text.len().min(pattern.len().saturating_sub(1));
    for len in (1..=max_len).rev() {
        if text.is_char_boundary(text.len() - len)
            && pattern.is_char_boundary(len)
            && text.ends_with(&pattern[..len])
        {
            return len;
        }
    }
    0
}

/// Output from pushing one delta chunk into [`StreamThinkTagStripper`].
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ThinkSplitOutput {
    pub visible: String,
    pub thinking: String,
}

/// Streaming `<think>...</think>` and `<thinking>...</thinking>` splitter that
/// routes reasoning content to `thinking` and normal prose to `visible`.
#[derive(Debug, Default)]
pub struct StreamThinkTagStripper {
    pending: String,
    active_close: Option<&'static str>,
}

impl StreamThinkTagStripper {
    const OPEN_TAGS: [(&'static str, &'static str); 2] =
        [("<think>", "</think>"), ("<thinking>", "</thinking>")];

    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> ThinkSplitOutput {
        if chunk.is_empty() {
            return ThinkSplitOutput::default();
        }

        let mut input = std::mem::take(&mut self.pending);
        input.push_str(chunk);
        let mut out = ThinkSplitOutput::default();

        loop {
            if let Some(close_tag) = self.active_close {
                if let Some(end) = input.find(close_tag) {
                    out.thinking.push_str(&input[..end]);
                    input = input[end + close_tag.len()..].to_string();
                    self.active_close = None;
                    continue;
                }
                let keep_len = longest_suffix_matching_prefix(&input, close_tag);
                let emit_len = input.len().saturating_sub(keep_len);
                out.thinking.push_str(&input[..emit_len]);
                if keep_len > 0 {
                    self.pending = input[emit_len..].to_string();
                }
                return out;
            }

            let next_open = Self::OPEN_TAGS
                .iter()
                .filter_map(|&(open, close)| input.find(open).map(|idx| (idx, open, close)))
                .min_by_key(|(idx, _, _)| *idx);

            if let Some((start, open_tag, close_tag)) = next_open {
                out.visible.push_str(&input[..start]);
                input = input[start + open_tag.len()..].to_string();
                self.active_close = Some(close_tag);
                continue;
            }

            let keep_len = Self::OPEN_TAGS
                .iter()
                .map(|(open, _)| longest_suffix_matching_prefix(&input, open))
                .max()
                .unwrap_or(0);
            let emit_len = input.len().saturating_sub(keep_len);
            out.visible.push_str(&input[..emit_len]);
            if keep_len > 0 {
                self.pending = input[emit_len..].to_string();
            }
            return out;
        }
    }

    pub fn finish(&mut self) -> ThinkSplitOutput {
        let mut out = ThinkSplitOutput::default();
        if self.active_close.is_some() {
            out.thinking = std::mem::take(&mut self.pending);
            self.active_close = None;
        } else {
            out.visible = std::mem::take(&mut self.pending);
        }
        out
    }
}

/// Streaming-safe stripper for trailing provider terminal markers (`<eom>`, `<|eom|>`).
#[derive(Debug, Default)]
pub struct StreamTerminalMarkerStripper {
    pending: String,
}

fn longest_terminal_marker_prefix(text: &str) -> Option<usize> {
    TERMINAL_MARKERS
        .iter()
        .map(|marker| longest_suffix_matching_prefix(text, marker))
        .filter(|&len| len > 0)
        .max()
}

impl StreamTerminalMarkerStripper {
    #[must_use]
    pub fn new() -> Self {
        Self {
            pending: String::new(),
        }
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        self.pending.push_str(chunk);

        let mut hold_start = self.pending.len();
        loop {
            let before = hold_start;
            let ws_trimmed = self.pending[..hold_start].trim_end().len();

            let mut stripped = false;
            for marker in TERMINAL_MARKERS {
                if self.pending[..ws_trimmed].ends_with(marker) {
                    hold_start = ws_trimmed - marker.len();
                    stripped = true;
                    break;
                }
            }
            if !stripped
                && let Some(prefix_len) =
                    longest_terminal_marker_prefix(&self.pending[..ws_trimmed])
            {
                hold_start = ws_trimmed - prefix_len;
                stripped = true;
            }
            if !stripped {
                hold_start = before;
                break;
            }
            if hold_start == 0 {
                return String::new();
            }
        }

        if hold_start == self.pending.len() {
            return std::mem::take(&mut self.pending);
        }

        let result = self.pending[..hold_start].to_string();
        self.pending.drain(..hold_start);
        result
    }

    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let pending = std::mem::take(&mut self.pending);
        strip_trailing_terminal_markers(&pending)
    }
}

/// Streaming guard that suppresses forwarding once an inline tool-call protocol
/// opener (`<tool_call>`, `<minimax:tool_call>`, `<invoke `, `<|tool_call_start|>`,
/// ```` ```tool_call ````, or `{"tool_calls":`) begins arriving in text deltas.
#[derive(Debug, Default)]
pub struct StreamTextGuard {
    pending: String,
    pub suppress_forwarding: bool,
    pub suppressed_protocol: bool,
}

const PROTOCOL_OPENERS: &[&str] = &[
    "<tool_call>",
    "<tool_calls>",
    "<toolcall>",
    "<tool-call>",
    "<function_call>",
    "<minimax:tool_call>",
    "<minimax:toolcall>",
    "<invoke ",
    "<|tool_call_start|>",
    "```tool_call",
    "```tool-call",
    "```tool ",
    "{\"tool_calls\"",
    "{\"function_call\"",
];

impl StreamTextGuard {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds a visible-text delta and returns the safe prefix ready for streaming.
    pub fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() || self.suppress_forwarding {
            return String::new();
        }

        self.pending.push_str(chunk);

        if let Some(pos) = PROTOCOL_OPENERS
            .iter()
            .filter_map(|opener| self.pending.find(opener))
            .min()
        {
            self.suppress_forwarding = true;
            self.suppressed_protocol = true;
            let safe_prefix = self.pending[..pos].to_string();
            self.pending.clear();
            return safe_prefix;
        }

        let hold_len = PROTOCOL_OPENERS
            .iter()
            .map(|opener| longest_suffix_matching_prefix(&self.pending, opener))
            .max()
            .unwrap_or(0);

        if hold_len == 0 {
            return std::mem::take(&mut self.pending);
        }

        let emit_len = self.pending.len().saturating_sub(hold_len);
        if emit_len == 0 {
            return String::new();
        }
        let safe = self.pending[..emit_len].to_string();
        self.pending.drain(..emit_len);
        safe
    }

    /// Flushes any non-protocol buffered suffix at stream end.
    pub fn finish(&mut self) -> String {
        if self.suppress_forwarding {
            self.pending.clear();
            return String::new();
        }
        std::mem::take(&mut self.pending)
    }
}
