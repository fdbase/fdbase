//! Per-turn repetition and safety-net recovery guard.
//!
//! Adapted from ZeroClaw (`zeroclaw-kernel/src/agent/turn/repetition.rs`, MIT OR Apache-2.0).
//! Tracks consecutive identical `(tool, args, outcome)` signatures without retaining
//! raw payloads, giving the model one recovery warning before closing out a stuck failure loop.

use std::collections::HashSet;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use super::loop_detector::hash_json_value;

const REPEATED_SUCCESS_ADVISORY: &str = "You have repeated the same successful tool call multiple times with identical results. Use the data you already have instead of re-fetching it.";
const REPEATED_FAILURE_RECOVERY: &str = "The same tool call has failed repeatedly with identical arguments and error output. Change your parameters, try a different tool, or explain the blocker to the user.";
const REPEATED_FAILURE_EXHAUSTED: &str = "Repeated failing tool calls did not recover after a warning; stopping tool execution to avoid an infinite loop.";

/// Evidence from one executed tool call fed into [`RepetitionGuard`].
#[derive(Debug, Clone)]
pub struct ToolRoundEvidence<'a> {
    pub tool_name: &'a str,
    pub arguments: &'a serde_json::Value,
    pub output: &'a str,
    pub success: bool,
}

/// Disposition returned after inspecting a completed tool round.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RepetitionDisposition {
    /// Advisory or error message to inject into the loop if present.
    pub advice: Option<&'static str>,
    /// When `true`, the turn should close out immediately with a summary.
    pub close: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Signature {
    call: u64,
    result: u64,
}

/// Computes a canonical hash for `(name, arguments)`.
#[must_use]
pub fn call_signature(name: &str, arguments: &serde_json::Value) -> u64 {
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    hash_json_value(arguments).hash(&mut hasher);
    hasher.finish()
}

fn round_signature(ev: &ToolRoundEvidence<'_>) -> Signature {
    let mut hasher = DefaultHasher::new();
    ev.success.hash(&mut hasher);
    ev.output.hash(&mut hasher);
    Signature {
        call: call_signature(ev.tool_name, ev.arguments),
        result: hasher.finish(),
    }
}

/// Stateful per-turn repetition safety-net guard.
#[derive(Debug, Default, Clone)]
pub struct RepetitionGuard {
    last: Option<(Signature, bool)>,
    repeats: usize,
    warned_failure: Option<Signature>,
    success_advised: bool,
    exhausted: bool,
    undelivered: Vec<&'static str>,
}

impl RepetitionGuard {
    #[must_use]
    pub const fn is_exhausted(&self) -> bool {
        self.exhausted
    }

    #[must_use]
    pub fn recovery_call_hash(&self) -> Option<u64> {
        self.warned_failure.map(|warned| warned.call)
    }

    /// Pending recovery advice that has not yet been delivered to the model.
    #[must_use]
    pub fn undelivered_advice(&self) -> Option<String> {
        self.undelivered
            .iter()
            .map(|msg| format!("Loop detection advisory: {msg}"))
            .reduce(|acc, note| format!("{acc}\n\n{note}"))
    }

    /// Clears pending advice once injected into the next prompt turn.
    pub fn mark_advice_delivered(&mut self) {
        self.undelivered.clear();
    }

    /// Inspects a completed tool round and returns any recovery or close-out disposition.
    pub fn observe_round(
        &mut self,
        evidence_items: &[ToolRoundEvidence<'_>],
        ignored: &HashSet<&str>,
        threshold: usize,
    ) -> RepetitionDisposition {
        let warned = self.warned_failure;
        let disposition = self.judge_round(evidence_items, ignored, threshold);

        if self.warned_failure != warned || disposition.advice == Some(REPEATED_FAILURE_RECOVERY) {
            self.undelivered
                .retain(|msg| *msg != REPEATED_FAILURE_RECOVERY);
        }
        if let Some(msg) = disposition.advice.filter(|_| !disposition.close) {
            self.undelivered.push(msg);
        }
        disposition
    }

    fn judge_round(
        &mut self,
        evidence_items: &[ToolRoundEvidence<'_>],
        ignored: &HashSet<&str>,
        threshold: usize,
    ) -> RepetitionDisposition {
        let evidence: Vec<(Signature, bool)> = evidence_items
            .iter()
            .filter(|ev| !ignored.contains(ev.tool_name))
            .map(|ev| (round_signature(ev), ev.success))
            .collect();

        if let Some(warned) = self.warned_failure {
            if evidence
                .iter()
                .any(|&(hash, success)| success || hash != warned)
            {
                self.warned_failure = None;
            } else if evidence.iter().any(|&(hash, _)| hash == warned) {
                self.exhausted = true;
                return RepetitionDisposition {
                    advice: Some(REPEATED_FAILURE_EXHAUSTED),
                    close: true,
                };
            }
        }

        let mut disposition = RepetitionDisposition::default();
        let min_repeats = threshold.max(1);
        for (hash, success) in evidence {
            if self.last == Some((hash, success)) {
                self.repeats = self.repeats.saturating_add(1);
            } else {
                self.last = Some((hash, success));
                self.repeats = 1;
                self.warned_failure = None;
            }
            if self.repeats < min_repeats {
                continue;
            }
            if success {
                if !self.success_advised {
                    self.success_advised = true;
                    disposition.advice = Some(REPEATED_SUCCESS_ADVISORY);
                }
            } else if self.warned_failure != Some(hash) {
                self.warned_failure = Some(hash);
                disposition.advice = Some(REPEATED_FAILURE_RECOVERY);
            }
        }

        if disposition.advice == Some(REPEATED_FAILURE_RECOVERY) && self.warned_failure.is_none() {
            disposition.advice = None;
        }
        disposition
    }
}
