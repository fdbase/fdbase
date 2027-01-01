//! Pure-decision conversation summary compaction within a token budget (zero I/O).

use serde::{Deserialize, Serialize};

use crate::memory::secrets::redact_secrets;
use crate::memory::tokens::{estimate_message_tokens, estimate_tokens};

/// Token budget constraints controlling when and how prefix messages are compacted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenBudget {
    pub max_context_tokens: usize,
    pub reserve_reply_tokens: usize,
    pub min_recent_messages: usize,
}

/// A single conversation message considered for context compaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionMessage {
    pub role: String,
    pub content: String,
}

/// Deterministic decision returned by [`plan_compaction`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CompactionDecision {
    /// Existing summary + all messages fit within the available token budget (or no prefix can be
    /// compacted while honoring `min_recent_messages`).
    KeepAll { total_tokens: usize },
    /// Prefix messages were folded into a secret-redacted, budget-bounded `summary_text`, while
    /// keeping the recent tail in `kept_messages`.
    CompactPrefix {
        compacted_count: usize,
        kept_messages: Vec<CompactionMessage>,
        summary_text: String,
        summary_tokens: usize,
        kept_tokens: usize,
        redaction_count: usize,
    },
}

/// Session prefix state tracked across hot-cache turns and compaction rebases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RebaseSessionState {
    pub compaction_epoch: u64,
    pub system_prefix: String,
    pub tools_fingerprint: String,
    pub pending_warm_patches: Vec<String>,
}

impl RebaseSessionState {
    /// Records an out-of-band `<warm_patch>` during the hot cache period without mutating
    /// `system_prefix` or `tools_fingerprint`.
    pub fn push_warm_patch(&mut self, patch: String) {
        if !patch.trim().is_empty() {
            self.pending_warm_patches.push(patch);
        }
    }
}

/// Output of a strict summarize-first rebase cycle via [`execute_rebase`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RebaseOutcome {
    pub previous_epoch: u64,
    pub new_epoch: u64,
    pub summary_text: String,
    pub folded_patch_count: usize,
}

/// Executes the strict "summarize on warm old prefix FIRST -> then bump `compaction_epoch` and
/// rebuild new prefix" rebase sequence.
///
/// 1. Calls `summarize_on_warm_prefix(&old_prefix, old_epoch, keep_list)` while `state` still
///    holds the warm pre-rebase `<system>` prefix and epoch (preserving 0.05x–0.1x cache reads).
/// 2. Only if summarization succeeds: increments `compaction_epoch`, calls
///    `rebuild_prefix(new_epoch, &summary)` to assemble the fresh prefix + tools fingerprint, and
///    folds/clears accumulated `pending_warm_patches`.
/// 3. If summarization fails, `state` remains completely unchanged.
pub fn execute_rebase<F, G, E>(
    state: &mut RebaseSessionState,
    keep_list: &[String],
    summarize_on_warm_prefix: F,
    rebuild_prefix: G,
) -> Result<RebaseOutcome, E>
where
    F: FnOnce(&str, u64, &[String]) -> Result<String, E>,
    G: FnOnce(u64, &str) -> Result<(String, String), E>,
{
    let previous_epoch = state.compaction_epoch;
    let summary_text = summarize_on_warm_prefix(&state.system_prefix, previous_epoch, keep_list)?;

    let new_epoch = previous_epoch.saturating_add(1);
    let (new_system_prefix, new_tools_fingerprint) = rebuild_prefix(new_epoch, &summary_text)?;

    let folded_patch_count = state.pending_warm_patches.len();
    state.compaction_epoch = new_epoch;
    state.system_prefix = new_system_prefix;
    state.tools_fingerprint = new_tools_fingerprint;
    state.pending_warm_patches.clear();

    Ok(RebaseOutcome {
        previous_epoch,
        new_epoch,
        summary_text,
        folded_patch_count,
    })
}

/// Plans whether and how to compact conversation history into a structured summary.
///
/// Pure logic only — performs no I/O, no model calls, and unconditionally runs [`redact_secrets`]
/// over the generated `summary_text` so credentials from historical messages never leak into
/// compacted summaries.
#[must_use]
pub fn plan_compaction(
    existing_summary: Option<&str>,
    messages: &[CompactionMessage],
    budget: &TokenBudget,
) -> CompactionDecision {
    let available_tokens = budget
        .max_context_tokens
        .saturating_sub(budget.reserve_reply_tokens);

    let trimmed_existing = existing_summary
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let existing_summary_tokens = trimmed_existing.map_or(0, estimate_tokens);

    let msg_tokens: Vec<usize> = messages
        .iter()
        .map(|m| estimate_message_tokens(&m.role, &m.content))
        .collect();
    let messages_total_tokens: usize = msg_tokens.iter().copied().sum();
    let total_tokens = existing_summary_tokens.saturating_add(messages_total_tokens);

    if total_tokens <= available_tokens || messages.is_empty() {
        return CompactionDecision::KeepAll { total_tokens };
    }

    let min_keep = budget.min_recent_messages.min(messages.len());
    if min_keep == messages.len() && trimmed_existing.is_none() {
        // Cannot compact any message without violating `min_recent_messages`, and there is no
        // existing summary to shrink. Return deterministically without looping.
        return CompactionDecision::KeepAll { total_tokens };
    }

    // Reserve a share of the available budget for the folded summary so we keep as many recent
    // messages as possible while leaving room for a useful prefix summary.
    let summary_reserve = if available_tokens >= 64 {
        (available_tokens / 4).clamp(32, 512)
    } else {
        available_tokens / 2
    };

    let mut split_idx = messages.len().saturating_sub(min_keep);
    let mut kept_tokens: usize = msg_tokens[split_idx..].iter().copied().sum();

    // Greedily pull additional recent messages into the kept tail while staying within budget,
    // leaving at least 1 message in the compacted prefix whenever `split_idx > 0`.
    while split_idx > 1 {
        let candidate_idx = split_idx - 1;
        let candidate_tokens = msg_tokens[candidate_idx];
        if kept_tokens
            .saturating_add(candidate_tokens)
            .saturating_add(summary_reserve)
            <= available_tokens
        {
            split_idx = candidate_idx;
            kept_tokens = kept_tokens.saturating_add(candidate_tokens);
        } else {
            break;
        }
    }

    let compacted_prefix = &messages[..split_idx];
    let kept_messages = messages[split_idx..].to_vec();

    let raw_summary = build_raw_summary(trimmed_existing, compacted_prefix);
    // Unconditionally redact secrets BEFORE budget truncation so no partial secret leaks.
    let redacted = redact_secrets(&raw_summary);
    let redaction_count = redacted.redactions.len();

    let summary_budget = if kept_tokens < available_tokens {
        available_tokens.saturating_sub(kept_tokens)
    } else {
        // Even when the mandatory recent messages alone exceed `available_tokens`, cap the summary
        // tightly so compaction always makes bounded progress without looping.
        (available_tokens / 4).min(64)
    };

    let summary_text = truncate_to_token_budget(&redacted.text, summary_budget);
    let summary_tokens = estimate_tokens(&summary_text);

    CompactionDecision::CompactPrefix {
        compacted_count: split_idx,
        kept_messages,
        summary_text,
        summary_tokens,
        kept_tokens,
        redaction_count,
    }
}

fn build_raw_summary(
    existing_summary: Option<&str>,
    compacted_prefix: &[CompactionMessage],
) -> String {
    let mut sections = Vec::new();
    if let Some(prev) = existing_summary {
        sections.push(format!("[Prior Summary]\n{prev}"));
    }
    if !compacted_prefix.is_empty() {
        let mut lines = Vec::with_capacity(compacted_prefix.len() + 1);
        lines.push("[Compacted History]".to_string());
        for msg in compacted_prefix {
            let role = msg.role.trim();
            let role_label = if role.is_empty() { "unknown" } else { role };
            let collapsed = collapse_whitespace(&msg.content);
            lines.push(format!("- {role_label}: {collapsed}"));
        }
        sections.push(lines.join("\n"));
    }
    sections.join("\n\n")
}

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(256));
    let mut prev_ws = false;
    for ch in input.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

/// Truncates `text` to fit within `max_tokens` using binary search over UTF-8 char boundaries.
fn truncate_to_token_budget(text: &str, max_tokens: usize) -> String {
    if max_tokens == 0 || text.is_empty() {
        return String::new();
    }
    if estimate_tokens(text) <= max_tokens {
        return text.to_string();
    }

    const ELLIPSIS: &str = "...";
    let ellipsis_tokens = estimate_tokens(ELLIPSIS);
    let target_tokens = max_tokens.saturating_sub(ellipsis_tokens);
    if target_tokens == 0 {
        return ELLIPSIS.to_string();
    }

    let boundaries: Vec<usize> = text
        .char_indices()
        .map(|(idx, _)| idx)
        .chain(std::iter::once(text.len()))
        .collect();

    let mut lo = 0usize;
    let mut hi = boundaries.len().saturating_sub(1);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let byte_end = boundaries[mid];
        let candidate = &text[..byte_end];
        if estimate_tokens(candidate) <= target_tokens {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }

    let cut = boundaries[lo];
    let mut result = text[..cut].trim_end().to_string();
    if !result.is_empty() {
        result.push_str(ELLIPSIS);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> CompactionMessage {
        CompactionMessage {
            role: role.to_string(),
            content: content.to_string(),
        }
    }

    #[test]
    fn keeps_all_when_within_budget() {
        let messages = vec![
            msg("user", "Hello"),
            msg("assistant", "Hi there, how can I help?"),
        ];
        let budget = TokenBudget {
            max_context_tokens: 1_000,
            reserve_reply_tokens: 200,
            min_recent_messages: 2,
        };

        let decision = plan_compaction(None, &messages, &budget);
        assert!(
            matches!(decision, CompactionDecision::KeepAll { total_tokens } if total_tokens > 0 && total_tokens <= 800)
        );
    }

    #[test]
    fn compacts_prefix_and_keeps_recent_window_within_budget() {
        let messages = vec![
            msg("user", &"alpha context ".repeat(40)),
            msg("assistant", &"beta analysis ".repeat(40)),
            msg("user", &"gamma follow up ".repeat(40)),
            msg("assistant", "recent reply one"),
            msg("user", "recent question two"),
        ];
        let budget = TokenBudget {
            max_context_tokens: 300,
            reserve_reply_tokens: 60,
            min_recent_messages: 2,
        };

        let decision = plan_compaction(Some("Earlier summary note"), &messages, &budget);
        match decision {
            CompactionDecision::CompactPrefix {
                compacted_count,
                kept_messages,
                summary_text,
                summary_tokens,
                kept_tokens,
                redaction_count,
            } => {
                assert!(compacted_count >= 1);
                assert!(kept_messages.len() >= 2);
                assert_eq!(compacted_count + kept_messages.len(), messages.len());
                assert_eq!(
                    kept_messages.last().map(|m| m.content.as_str()),
                    Some("recent question two")
                );
                assert!(!summary_text.is_empty());
                assert!(summary_tokens + kept_tokens <= 240);
                assert_eq!(redaction_count, 0);
            }
            CompactionDecision::KeepAll { .. } => {
                panic!("expected CompactPrefix when messages exceed budget");
            }
        }
    }

    #[test]
    fn single_oversized_message_terminates_without_infinite_loop() {
        let huge = msg("user", &"超长上下文测试内容 ".repeat(5_000));

        // Case 1: min_recent_messages = 1 -> cannot drop the sole message, returns KeepAll cleanly.
        let budget_keep_one = TokenBudget {
            max_context_tokens: 200,
            reserve_reply_tokens: 50,
            min_recent_messages: 1,
        };
        let d1 = plan_compaction(None, std::slice::from_ref(&huge), &budget_keep_one);
        assert!(matches!(d1, CompactionDecision::KeepAll { total_tokens } if total_tokens > 150));

        // Case 2: min_recent_messages = 0 -> folds and truncates the single huge message to budget.
        let budget_allow_zero = TokenBudget {
            max_context_tokens: 200,
            reserve_reply_tokens: 50,
            min_recent_messages: 0,
        };
        let d2 = plan_compaction(None, &[huge], &budget_allow_zero);
        match d2 {
            CompactionDecision::CompactPrefix {
                compacted_count,
                kept_messages,
                summary_tokens,
                ..
            } => {
                assert_eq!(compacted_count, 1);
                assert!(kept_messages.is_empty());
                assert!(summary_tokens <= 150);
            }
            CompactionDecision::KeepAll { .. } => {
                panic!(
                    "expected CompactPrefix for single oversized message when min_recent_messages=0"
                );
            }
        }
    }

    #[test]
    fn compaction_summary_automatically_redacts_secrets() {
        let openai = concat!("sk-proj-", "CompactionSecretTest1234567890abcdef");
        let aws = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let messages = vec![
            msg(
                "user",
                &format!("My keys are {openai} and {aws} {}", "padding ".repeat(60)),
            ),
            msg("assistant", &"noted ".repeat(60)),
            msg("user", "latest question"),
        ];
        let budget = TokenBudget {
            max_context_tokens: 220,
            reserve_reply_tokens: 40,
            min_recent_messages: 1,
        };

        let decision = plan_compaction(None, &messages, &budget);
        match decision {
            CompactionDecision::CompactPrefix {
                summary_text,
                redaction_count,
                ..
            } => {
                assert!(redaction_count >= 2);
                assert!(!summary_text.contains(openai));
                assert!(!summary_text.contains(aws));
                assert!(summary_text.contains("[REDACTED:openai_api_key]"));
                assert!(summary_text.contains("[REDACTED:aws_access_key]"));
            }
            CompactionDecision::KeepAll { .. } => {
                panic!("expected CompactPrefix when messages exceed budget");
            }
        }
    }

    #[test]
    fn hot_period_mcp_and_node_changes_do_not_mutate_system_or_tools_bytes() {
        use crate::memory::opening::{WarmPatchItem, WarmPatchKind, render_warm_patch_for_kind};

        let mut state = RebaseSessionState {
            compaction_epoch: 1,
            system_prefix: "<system>frozen opening</system>".to_string(),
            tools_fingerprint: "tools-sha256-v1".to_string(),
            pending_warm_patches: Vec::new(),
        };
        let system_before = state.system_prefix.clone();
        let tools_before = state.tools_fingerprint.clone();

        if let Some(mcp_patch) = render_warm_patch_for_kind(
            WarmPatchKind::Connectors,
            &[WarmPatchItem {
                id: "mcp-linear".to_string(),
                topic_path: None,
                summary: "Added Linear MCP connector".to_string(),
            }],
        ) {
            state.push_warm_patch(mcp_patch);
        }
        if let Some(node_patch) = render_warm_patch_for_kind(
            WarmPatchKind::ComputeNodes,
            &[WarmPatchItem {
                id: "macbook-pro".to_string(),
                topic_path: None,
                summary: "Compute node came online".to_string(),
            }],
        ) {
            state.push_warm_patch(node_patch);
        }

        assert_eq!(state.system_prefix.as_bytes(), system_before.as_bytes());
        assert_eq!(state.tools_fingerprint.as_bytes(), tools_before.as_bytes());
        assert_eq!(state.pending_warm_patches.len(), 2);
        assert!(state.pending_warm_patches[0].contains("kind=\"connectors\""));
        assert!(state.pending_warm_patches[1].contains("kind=\"compute_nodes\""));
    }

    #[test]
    fn rebase_runs_summarize_on_old_warm_prefix_strictly_before_rebuilding_new_prefix() {
        let mut state = RebaseSessionState {
            compaction_epoch: 3,
            system_prefix: "<system>warm-prefix-v3</system>".to_string(),
            tools_fingerprint: "tools-v3".to_string(),
            pending_warm_patches: vec![
                "<warm_patch kind=\"connectors\">Updated connectors: mcp-1</warm_patch>"
                    .to_string(),
            ],
        };
        let keep_list = vec!["<memory>".to_string(), "<replying_to>".to_string()];
        let trace: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());

        let outcome = execute_rebase(
            &mut state,
            &keep_list,
            |old_prefix, old_epoch, kept_tags| -> Result<String, &'static str> {
                trace
                    .borrow_mut()
                    .push(format!("summarize:{old_epoch}:{old_prefix}"));
                assert_eq!(old_epoch, 3);
                assert_eq!(old_prefix, "<system>warm-prefix-v3</system>");
                assert_eq!(kept_tags, &["<memory>", "<replying_to>"]);
                Ok("compacted-summary-v3".to_string())
            },
            |new_epoch, summary| -> Result<(String, String), &'static str> {
                trace
                    .borrow_mut()
                    .push(format!("rebuild:{new_epoch}:{summary}"));
                assert_eq!(new_epoch, 4);
                assert_eq!(summary, "compacted-summary-v3");
                Ok((
                    "<system>fresh-prefix-v4-with-mcp-1</system>".to_string(),
                    "tools-v4".to_string(),
                ))
            },
        );

        let ok = outcome.unwrap_or_else(|e| panic!("unexpected rebase error: {e}"));
        assert_eq!(
            trace.into_inner(),
            vec![
                "summarize:3:<system>warm-prefix-v3</system>".to_string(),
                "rebuild:4:compacted-summary-v3".to_string(),
            ]
        );
        assert_eq!(ok.previous_epoch, 3);
        assert_eq!(ok.new_epoch, 4);
        assert_eq!(ok.folded_patch_count, 1);
        assert_eq!(state.compaction_epoch, 4);
        assert_eq!(
            state.system_prefix,
            "<system>fresh-prefix-v4-with-mcp-1</system>"
        );
        assert_eq!(state.tools_fingerprint, "tools-v4");
        assert!(state.pending_warm_patches.is_empty());
    }
}
