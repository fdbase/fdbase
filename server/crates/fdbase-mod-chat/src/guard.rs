//! Repeat-tool-call loop guard for multi-step ReAct agent execution.
//!
//! Prevents runaway token burn when an LLM repeatedly invokes the same tool with
//! semantically identical arguments (including JSON objects with reordered keys)
//! or exceeds the maximum per-turn ReAct step budget.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

/// Maximum number of ReAct tool-execution steps allowed in a single chat turn.
pub const MAX_REACT_STEPS: usize = 8;

/// Consecutive identical `(tool_name, canonical_args)` calls that trigger the guard.
pub const MAX_CONSECUTIVE_REPEAT: usize = 2;

/// Total identical `(tool_name, canonical_args)` calls within one turn that trigger the guard.
pub const MAX_TOTAL_REPEAT: usize = 3;

/// Result of evaluating a candidate tool call against [`RepeatToolGuard`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardDecision {
    /// Tool execution may proceed normally.
    Allow,
    /// Loop or step-budget threshold tripped; stop calling tools and force a final answer.
    Trip { reason: String },
}

/// Canonicalizes a JSON [`Value`] by recursively sorting all object keys in
/// lexicographical order and serializing compactly so `{"a":1,"b":2}` and
/// `{"b":2,"a":1}` produce identical fingerprints.
#[must_use]
pub fn canonical_json(value: &Value) -> String {
    let normalized = normalize_json_value(value);
    serde_json::to_string(&normalized).unwrap_or_else(|_| "null".to_string())
}

fn normalize_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: BTreeMap<&str, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.as_str(), normalize_json_value(v));
            }
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k.to_string(), v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(normalize_json_value).collect()),
        other => other.clone(),
    }
}

/// Per-turn stateful guard that detects repeated tool calls and enforces [`MAX_REACT_STEPS`].
#[derive(Debug, Default, Clone)]
pub struct RepeatToolGuard {
    last_fingerprint: Option<String>,
    consecutive_count: usize,
    total_counts: HashMap<String, usize>,
    total_steps: usize,
}

impl RepeatToolGuard {
    /// Creates a fresh [`RepeatToolGuard`] for a new chat turn.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the total number of tool calls evaluated so far in this turn.
    #[must_use]
    pub const fn total_steps(&self) -> usize {
        self.total_steps
    }

    /// Records a tool invocation fingerprint and evaluates whether the ReAct loop
    /// should be allowed to execute it or tripped to force a final answer.
    pub fn check_and_record(&mut self, tool_name: &str, arguments: &Value) -> GuardDecision {
        self.total_steps = self.total_steps.saturating_add(1);

        let clean_name = tool_name.trim();
        let fingerprint = format!("{clean_name}\0{}", canonical_json(arguments));

        if self.last_fingerprint.as_deref() == Some(fingerprint.as_str()) {
            self.consecutive_count = self.consecutive_count.saturating_add(1);
        } else {
            self.last_fingerprint = Some(fingerprint.clone());
            self.consecutive_count = 1;
        }

        let total_for_fp = {
            let entry = self.total_counts.entry(fingerprint).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        };

        if self.consecutive_count >= MAX_CONSECUTIVE_REPEAT {
            return GuardDecision::Trip {
                reason: format!(
                    "Tool '{clean_name}' was called {} consecutive times with identical arguments. Stop invoking tools and provide a final answer based on the results already collected.",
                    self.consecutive_count
                ),
            };
        }

        if total_for_fp >= MAX_TOTAL_REPEAT {
            return GuardDecision::Trip {
                reason: format!(
                    "Tool '{clean_name}' was called {total_for_fp} times in this turn with identical arguments. Stop invoking tools and provide a final answer based on the results already collected."
                ),
            };
        }

        if self.total_steps >= MAX_REACT_STEPS {
            return GuardDecision::Trip {
                reason: format!(
                    "Reached the maximum ReAct tool step limit ({MAX_REACT_STEPS}). Stop invoking tools and provide a final answer based on the results already collected."
                ),
            };
        }

        GuardDecision::Allow
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn canonical_json_normalizes_nested_key_order() {
        let a = json!({ "b": 2, "a": { "z": true, "m": [1, { "y": "hi", "x": "lo" }] } });
        let b = json!({ "a": { "m": [1, { "x": "lo", "y": "hi" }], "z": true }, "b": 2 });
        assert_eq!(canonical_json(&a), canonical_json(&b));
    }

    #[test]
    fn repeat_tool_guard_trips_on_consecutive_and_canonical_duplicate_args() {
        let mut guard = RepeatToolGuard::new();

        // First call is allowed.
        assert_eq!(
            guard.check_and_record("kb_search", &json!({ "query": "rust", "limit": 5 })),
            GuardDecision::Allow
        );

        // Consecutive duplicate with reordered JSON keys must trip immediately.
        let decision = guard.check_and_record("kb_search", &json!({ "limit": 5, "query": "rust" }));
        assert!(
            matches!(decision, GuardDecision::Trip { ref reason } if reason.contains("consecutive")),
            "expected consecutive trip, got {decision:?}"
        );
    }

    #[test]
    fn repeat_tool_guard_allows_distinct_args_and_trips_on_cumulative_three() {
        let mut guard = RepeatToolGuard::new();

        // Distinct arguments are allowed.
        assert_eq!(
            guard.check_and_record("kb_search", &json!({ "query": "alpha" })),
            GuardDecision::Allow
        );
        assert_eq!(
            guard.check_and_record("kb_search", &json!({ "query": "beta" })),
            GuardDecision::Allow
        );
        // Second non-consecutive call to alpha is still allowed (< 3).
        assert_eq!(
            guard.check_and_record("kb_search", &json!({ "query": "alpha" })),
            GuardDecision::Allow
        );
        assert_eq!(
            guard.check_and_record("tables_query", &json!({ "table": "tasks" })),
            GuardDecision::Allow
        );
        // Third cumulative call to alpha must trip.
        let decision = guard.check_and_record("kb_search", &json!({ "query": "alpha" }));
        assert!(
            matches!(decision, GuardDecision::Trip { ref reason } if reason.contains("3 times")),
            "expected cumulative trip, got {decision:?}"
        );
    }

    #[test]
    fn repeat_tool_guard_trips_at_max_react_steps() {
        let mut guard = RepeatToolGuard::new();
        for i in 1..MAX_REACT_STEPS {
            assert_eq!(
                guard.check_and_record("kb_search", &json!({ "step": i })),
                GuardDecision::Allow
            );
        }
        let decision = guard.check_and_record("kb_search", &json!({ "step": MAX_REACT_STEPS }));
        assert!(
            matches!(decision, GuardDecision::Trip { ref reason } if reason.contains("maximum ReAct")),
            "expected max-step trip, got {decision:?}"
        );
    }
}
