//! E7 North-Star memory health metrics and reply explainability citation model (zero I/O).

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

/// Memory storage tier label used in explainable reply citations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryCitationTier {
    /// Loaded directly into the frozen session opening (`hot_index`).
    HotIndex,
    /// Recalled on demand from the cold topic store (`cold_note`).
    ColdNote,
}

/// Per-Space hot-tier token utilization sample for North-Star aggregation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HotTierUtilizationSample {
    pub space_id: String,
    pub hot_tokens: usize,
    pub hot_token_cap: usize,
    pub truncation_events: u64,
}

/// Raw counters feeding [`compute_north_star_metrics`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryNorthStarInput {
    /// Benchmark or labeled recall hits (Top-5).
    pub recall_top5_hits: u64,
    pub recall_eval_total: u64,
    /// Turns where the user had to re-ask for previously stored context.
    pub follow_up_reask_turns: u64,
    pub total_memory_assisted_turns: u64,
    /// Legitimate business texts falsely rejected by `secrets`/`check`.
    pub prewrite_false_rejects: u64,
    pub prewrite_total_checks: u64,
    /// Hot-tier utilization snapshots across Spaces.
    pub space_hot_samples: Vec<HotTierUtilizationSample>,
    /// Multi-turn prompt-cache read tokens vs total prompt tokens.
    pub cache_read_tokens: u64,
    pub prompt_tokens: u64,
    /// Team HITL proposal acceptance counters.
    pub dream_proposals_accepted: u64,
    pub dream_proposals_total: u64,
    /// Personal Space auto-add dream run undo counters.
    pub dream_runs_undone: u64,
    pub dream_runs_total: u64,
}

/// The 5 North-Star metrics quantifying real Space memory value (E7).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryNorthStarMetrics {
    /// 1a. Top-5 retrieval hit rate in `[0.0, 1.0]`.
    pub recall_top5_hit_rate: f64,
    /// 1b. Real-conversation follow-up re-ask rate in `[0.0, 1.0]` (lower is better).
    pub follow_up_reask_rate: f64,
    /// 2. Pre-write false rejection rate in `[0.0, 1.0]` (lower is better).
    pub prewrite_false_reject_rate: f64,
    /// 3a. Mean hot-tier token utilization ratio across Spaces.
    pub avg_hot_tier_utilization: f64,
    /// 3b. Peak hot-tier token utilization ratio across Spaces.
    pub max_hot_tier_utilization: f64,
    /// 3c. Number of Spaces currently exceeding `hot_token_cap`.
    pub hot_tier_over_cap_spaces: usize,
    /// 3d. Total over-cap truncation events across sampled Spaces.
    pub hot_tier_truncation_events: u64,
    /// 4. Multi-turn Prompt Cache read ratio (`cache_read_tokens / prompt_tokens`).
    pub prompt_cache_hit_rate: f64,
    /// 5a. Dream proposal acceptance rate in `[0.0, 1.0]`.
    pub dream_proposal_acceptance_rate: f64,
    /// 5b. Dream run undo rate in `[0.0, 1.0]` (lower is better).
    pub dream_run_undo_rate: f64,
}

/// Pure aggregator computing all 5 North-Star memory metrics with safe zero-division guards.
#[must_use]
pub fn compute_north_star_metrics(input: &MemoryNorthStarInput) -> MemoryNorthStarMetrics {
    let recall_top5_hit_rate = safe_ratio(input.recall_top5_hits, input.recall_eval_total);
    let follow_up_reask_rate = safe_ratio(
        input.follow_up_reask_turns,
        input.total_memory_assisted_turns,
    );
    let prewrite_false_reject_rate =
        safe_ratio(input.prewrite_false_rejects, input.prewrite_total_checks);
    let prompt_cache_hit_rate = safe_ratio(input.cache_read_tokens, input.prompt_tokens);
    let dream_proposal_acceptance_rate =
        safe_ratio(input.dream_proposals_accepted, input.dream_proposals_total);
    let dream_run_undo_rate = safe_ratio(input.dream_runs_undone, input.dream_runs_total);

    let mut util_sum = 0.0f64;
    let mut util_count = 0usize;
    let mut max_util = 0.0f64;
    let mut over_cap_spaces = 0usize;
    let mut truncation_events = 0u64;

    for sample in &input.space_hot_samples {
        truncation_events = truncation_events.saturating_add(sample.truncation_events);
        if sample.hot_token_cap > 0 {
            let ratio = sample.hot_tokens as f64 / sample.hot_token_cap as f64;
            util_sum += ratio;
            util_count += 1;
            if ratio > max_util {
                max_util = ratio;
            }
            if sample.hot_tokens > sample.hot_token_cap {
                over_cap_spaces += 1;
            }
        }
    }

    let avg_hot_tier_utilization = if util_count == 0 {
        0.0
    } else {
        util_sum / util_count as f64
    };

    MemoryNorthStarMetrics {
        recall_top5_hit_rate,
        follow_up_reask_rate,
        prewrite_false_reject_rate,
        avg_hot_tier_utilization,
        max_hot_tier_utilization: max_util,
        hot_tier_over_cap_spaces: over_cap_spaces,
        hot_tier_truncation_events: truncation_events,
        prompt_cache_hit_rate,
        dream_proposal_acceptance_rate,
        dream_run_undo_rate,
    }
}

/// Explainable memory provenance citation attached to an AI reply (E7 explainability loop).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryCitation {
    pub entry_id: String,
    pub summary_line: String,
    pub topic_path: Option<String>,
    pub tier: MemoryCitationTier,
    pub source_uri: Option<String>,
    pub score: f64,
}

/// Deduplicates citations by `entry_id` (keeping the highest-scoring occurrence), sorts by
/// descending `score` with deterministic `entry_id` tie-breaking, and caps at `max_items`.
#[must_use]
pub fn rank_memory_citations(
    mut citations: Vec<MemoryCitation>,
    max_items: usize,
) -> Vec<MemoryCitation> {
    if max_items == 0 || citations.is_empty() {
        return Vec::new();
    }

    citations.sort_by(|a, b| {
        let sa = if a.score.is_finite() { a.score } else { 0.0 };
        let sb = if b.score.is_finite() { b.score } else { 0.0 };
        sb.total_cmp(&sa).then_with(|| a.entry_id.cmp(&b.entry_id))
    });

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(max_items.min(citations.len()));
    for c in citations {
        if seen.insert(c.entry_id.clone()) {
            out.push(c);
            if out.len() >= max_items {
                break;
            }
        }
    }
    out
}

fn safe_ratio(numerator: u64, denominator: u64) -> f64 {
    if denominator == 0 {
        return 0.0;
    }
    (numerator as f64 / denominator as f64).clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_all_five_north_star_metrics_and_handles_zero_denominators() {
        let empty = compute_north_star_metrics(&MemoryNorthStarInput::default());
        assert_eq!(empty.recall_top5_hit_rate, 0.0);
        assert_eq!(empty.prompt_cache_hit_rate, 0.0);
        assert_eq!(empty.hot_tier_over_cap_spaces, 0);

        let metrics = compute_north_star_metrics(&MemoryNorthStarInput {
            recall_top5_hits: 54,
            recall_eval_total: 60,
            follow_up_reask_turns: 4,
            total_memory_assisted_turns: 100,
            prewrite_false_rejects: 1,
            prewrite_total_checks: 200,
            space_hot_samples: vec![
                HotTierUtilizationSample {
                    space_id: "s1".to_string(),
                    hot_tokens: 600,
                    hot_token_cap: 1_200,
                    truncation_events: 0,
                },
                HotTierUtilizationSample {
                    space_id: "s2".to_string(),
                    hot_tokens: 1_500,
                    hot_token_cap: 1_200,
                    truncation_events: 2,
                },
            ],
            cache_read_tokens: 85_000,
            prompt_tokens: 100_000,
            dream_proposals_accepted: 18,
            dream_proposals_total: 20,
            dream_runs_undone: 1,
            dream_runs_total: 25,
        });

        assert!((metrics.recall_top5_hit_rate - 0.90).abs() < 1e-6);
        assert!((metrics.follow_up_reask_rate - 0.04).abs() < 1e-6);
        assert!((metrics.prewrite_false_reject_rate - 0.005).abs() < 1e-6);
        assert!((metrics.avg_hot_tier_utilization - 0.875).abs() < 1e-6);
        assert!((metrics.max_hot_tier_utilization - 1.25).abs() < 1e-6);
        assert_eq!(metrics.hot_tier_over_cap_spaces, 1);
        assert_eq!(metrics.hot_tier_truncation_events, 2);
        assert!((metrics.prompt_cache_hit_rate - 0.85).abs() < 1e-6);
        assert!((metrics.dream_proposal_acceptance_rate - 0.90).abs() < 1e-6);
        assert!((metrics.dream_run_undo_rate - 0.04).abs() < 1e-6);
    }

    #[test]
    fn ranks_and_deduplicates_memory_citations() {
        let citations = vec![
            MemoryCitation {
                entry_id: "m1".to_string(),
                summary_line: "Lower duplicate".to_string(),
                topic_path: Some("decisions/pg17".to_string()),
                tier: MemoryCitationTier::HotIndex,
                source_uri: Some("fdb://chat/1".to_string()),
                score: 0.4,
            },
            MemoryCitation {
                entry_id: "m1".to_string(),
                summary_line: "Higher duplicate".to_string(),
                topic_path: Some("decisions/pg17".to_string()),
                tier: MemoryCitationTier::HotIndex,
                source_uri: Some("fdb://chat/1".to_string()),
                score: 0.95,
            },
            MemoryCitation {
                entry_id: "m2".to_string(),
                summary_line: "Secondary fact".to_string(),
                topic_path: Some("security/secrets".to_string()),
                tier: MemoryCitationTier::ColdNote,
                source_uri: None,
                score: 0.72,
            },
        ];

        let ranked = rank_memory_citations(citations, 5);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].entry_id, "m1");
        assert_eq!(ranked[0].summary_line, "Higher duplicate");
        assert_eq!(ranked[1].entry_id, "m2");
    }
}
