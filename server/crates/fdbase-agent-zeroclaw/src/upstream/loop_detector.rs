//! Loop detection guardrail for the agent tool-call loop.
//!
//! Adapted from ZeroClaw (`zeroclaw-kernel/src/agent/loop_detector.rs`, MIT OR Apache-2.0).
//! Detects three stuck-agent patterns with warning -> block -> circuit-breaker escalation:
//! 1. Exact consecutive repeats (identical tool + canonicalized arguments)
//! 2. Ping-pong alternation (`A -> B -> A -> B` cycles)
//! 3. No-progress calls (different arguments to the same tool yielding identical output)

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashSet, VecDeque};
use std::hash::{Hash, Hasher};

/// Configuration for [`LoopDetector`].
#[derive(Debug, Clone)]
pub struct LoopDetectorConfig {
    /// Master switch. When `false`, `record` and `check_before_call` always return `Ok`.
    pub enabled: bool,
    /// Recent-call lookback for exact-repeat and no-progress analysis.
    pub window_size: usize,
    /// How many consecutive exact-repeat calls before escalation starts.
    pub max_repeats: usize,
    /// How many same-tool/same-result calls before no-progress escalation starts.
    pub no_progress_min_calls: usize,
    /// Full `A <-> B` cycles before the first ping-pong Warning.
    /// Block triggers at `min_cycles + 1`, Break triggers at `min_cycles + 2`.
    pub ping_pong_min_cycles: usize,
}

impl Default for LoopDetectorConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            window_size: 20,
            max_repeats: 3,
            no_progress_min_calls: 5,
            ping_pong_min_cycles: 8,
        }
    }
}

/// Outcome of a loop-detection check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoopDetectionResult {
    /// No loop pattern detected — continue normally.
    Ok,
    /// A suspicious pattern was detected; pass advice to the model on the next step.
    Warning(String),
    /// Refuse this tool call and feed the refusal error back to the model.
    Block(String),
    /// Terminate the tool loop immediately and perform a graceful close-out.
    Break(String),
}

#[derive(Debug, Clone)]
struct ToolCallRecord {
    name: String,
    args_hash: u64,
    result_hash: u64,
}

/// Deterministic streaming hash for a JSON value invariant under object-key order.
pub(crate) fn hash_json_value(value: &serde_json::Value) -> u64 {
    let mut hasher = DefaultHasher::new();
    hash_value_into(value, &mut hasher);
    hasher.finish()
}

fn hash_value_into<H: Hasher>(value: &serde_json::Value, hasher: &mut H) {
    match value {
        serde_json::Value::Null => {
            "null".hash(hasher);
        }
        serde_json::Value::Bool(b) => {
            "bool".hash(hasher);
            b.hash(hasher);
        }
        serde_json::Value::Number(n) => {
            "num".hash(hasher);
            let text = n.to_string();
            text.len().hash(hasher);
            text.hash(hasher);
        }
        serde_json::Value::String(s) => {
            "str".hash(hasher);
            s.len().hash(hasher);
            s.hash(hasher);
        }
        serde_json::Value::Array(arr) => {
            "arr".hash(hasher);
            arr.len().hash(hasher);
            for item in arr {
                hash_value_into(item, hasher);
            }
        }
        serde_json::Value::Object(map) => {
            "obj".hash(hasher);
            map.len().hash(hasher);
            let mut sorted: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            sorted.sort_by_key(|(k, _)| *k);
            for (k, v) in sorted {
                0u8.hash(hasher);
                k.len().hash(hasher);
                k.hash(hasher);
                1u8.hash(hasher);
                hash_value_into(v, hasher);
            }
        }
    }
}

fn hash_str(s: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    s.hash(&mut hasher);
    hasher.finish()
}

/// Stateful loop detector living for the duration of one agent turn.
#[derive(Clone, Debug)]
pub struct LoopDetector {
    config: LoopDetectorConfig,
    window: VecDeque<ToolCallRecord>,
    retained_window_size: usize,
}

fn ping_pong_break_window_calls(min_cycles: usize) -> usize {
    2usize.saturating_mul(min_cycles.max(1).saturating_add(2))
}

impl LoopDetector {
    #[must_use]
    pub fn new(config: LoopDetectorConfig) -> Self {
        let min_window = ping_pong_break_window_calls(config.ping_pong_min_cycles);
        let retained_window_size = config.window_size.max(min_window).max(1);
        Self {
            window: VecDeque::new(),
            retained_window_size,
            config,
        }
    }

    fn configured_lookback(&self) -> impl Iterator<Item = &ToolCallRecord> {
        self.window
            .iter()
            .rev()
            .take(self.config.window_size.max(1))
    }

    /// Preflight check before dispatching a tool call.
    #[must_use]
    pub fn check_before_call(&self, name: &str, args: &serde_json::Value) -> LoopDetectionResult {
        if !self.config.enabled {
            return LoopDetectionResult::Ok;
        }
        let hash = hash_json_value(args);
        let repeats = self
            .configured_lookback()
            .take_while(|call| call.name == name && call.args_hash == hash)
            .count();
        if repeats >= self.config.max_repeats {
            LoopDetectionResult::Block(format!(
                "Refused repeated tool call '{name}': already invoked {repeats} consecutive times with identical arguments. Choose a different approach."
            ))
        } else {
            LoopDetectionResult::Ok
        }
    }

    /// Records a completed tool invocation and evaluates all loop patterns.
    pub fn record(
        &mut self,
        name: &str,
        args: &serde_json::Value,
        result: &str,
    ) -> LoopDetectionResult {
        if !self.config.enabled {
            return LoopDetectionResult::Ok;
        }

        let record = ToolCallRecord {
            name: name.to_string(),
            args_hash: hash_json_value(args),
            result_hash: hash_str(result),
        };

        if self.window.len() >= self.retained_window_size {
            self.window.pop_front();
        }
        self.window.push_back(record);

        if let Some(res) = self.detect_exact_repeat() {
            return res;
        }
        if let Some(res) = self.detect_ping_pong() {
            return res;
        }
        if let Some(res) = self.detect_no_progress() {
            return res;
        }

        LoopDetectionResult::Ok
    }

    fn detect_exact_repeat(&self) -> Option<LoopDetectionResult> {
        let max = self.config.max_repeats;
        if max == 0 || self.window.len() < max {
            return None;
        }

        let last = self.window.back()?;
        let consecutive = self
            .configured_lookback()
            .take_while(|r| r.name == last.name && r.args_hash == last.args_hash)
            .count();

        if consecutive >= max.saturating_add(2) {
            Some(LoopDetectionResult::Break(format!(
                "Circuit breaker: tool '{}' called {} times consecutively with identical arguments",
                last.name, consecutive
            )))
        } else if consecutive > max {
            Some(LoopDetectionResult::Block(format!(
                "Blocked: tool '{}' called {} times consecutively with identical arguments",
                last.name, consecutive
            )))
        } else if consecutive >= max {
            Some(LoopDetectionResult::Warning(format!(
                "Warning: tool '{}' has been called {} times consecutively with identical arguments. Try a different approach.",
                last.name, consecutive
            )))
        } else {
            None
        }
    }

    fn detect_ping_pong(&self) -> Option<LoopDetectionResult> {
        let min_cycles = self.config.ping_pong_min_cycles.max(1);
        let needed = min_cycles.checked_mul(2)?;

        if self.window.len() < needed {
            return None;
        }

        let tail: Vec<&ToolCallRecord> = self.window.iter().rev().take(needed).collect();
        let a_name = &tail.first()?.name;
        let b_name = &tail.get(1)?.name;

        if a_name == b_name {
            return None;
        }

        let is_ping_pong = tail.iter().enumerate().all(|(i, r)| {
            if i % 2 == 0 {
                &r.name == a_name
            } else {
                &r.name == b_name
            }
        });

        if !is_ping_pong {
            return None;
        }

        let mut cycles = min_cycles;
        let extended: Vec<&ToolCallRecord> = self.window.iter().rev().collect();
        for extra_pair in extended.chunks(2).skip(min_cycles) {
            if let [first, second] = extra_pair
                && &first.name == a_name
                && &second.name == b_name
            {
                cycles = cycles.saturating_add(1);
            } else {
                break;
            }
        }

        if cycles >= min_cycles.saturating_add(2) {
            Some(LoopDetectionResult::Break(format!(
                "Circuit breaker: tools '{}' and '{}' have been alternating for {} cycles",
                a_name, b_name, cycles
            )))
        } else if cycles > min_cycles {
            Some(LoopDetectionResult::Block(format!(
                "Blocked: tools '{}' and '{}' have been alternating for {} cycles",
                a_name, b_name, cycles
            )))
        } else {
            Some(LoopDetectionResult::Warning(format!(
                "Warning: tools '{}' and '{}' appear to be alternating ({} cycles). Consider a different strategy.",
                a_name, b_name, cycles
            )))
        }
    }

    fn detect_no_progress(&self) -> Option<LoopDetectionResult> {
        let min_calls = self.config.no_progress_min_calls;
        if min_calls == 0 || self.window.len() < min_calls {
            return None;
        }

        let last = self.window.back()?;
        let same_tool_same_result: Vec<&ToolCallRecord> = self
            .configured_lookback()
            .filter(|r| r.name == last.name && r.result_hash == last.result_hash)
            .collect();

        let count = same_tool_same_result.len();
        if count < min_calls {
            return None;
        }

        let unique_args: HashSet<u64> = same_tool_same_result.iter().map(|r| r.args_hash).collect();
        if unique_args.len() < 2 {
            return None;
        }

        if count > min_calls {
            Some(LoopDetectionResult::Block(format!(
                "Blocked: tool '{}' called {} times with different arguments but identical results",
                last.name, count
            )))
        } else {
            Some(LoopDetectionResult::Warning(format!(
                "Warning: tool '{}' called {} times with different arguments but identical results. The current approach may not be making progress.",
                last.name, count
            )))
        }
    }
}
