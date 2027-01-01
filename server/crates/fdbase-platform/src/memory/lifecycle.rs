//! Pure memory lifecycle & self-healing planners (zero I/O):
//! - Hot-tier 90% auto-eviction (`moveOut`) planner honoring Red Line 3 (`author_kind == "user"`
//!   is never deleted or rewritten; only verbatim move to cold tier when near capacity).
//! - Daily lightweight temporal review analyzer for expired timestamps and relative time markers.
//! - Rolling 30-day version-snapshot `prune` planner that never deletes tombstones.

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

/// Hot-tier watermark ratio (90%) that triggers cold-tier eviction planning.
pub const HOT_TIER_EVICTION_TRIGGER_PCT: usize = 90;
/// Target hot-tier fill ratio (75%) after applying suggested cold-tier evictions.
pub const HOT_TIER_EVICTION_TARGET_PCT: usize = 75;

/// Minimal metadata of a hot-tier memory entry evaluated for cold-tier migration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LifecycleHotEntry {
    pub id: String,
    pub title: String,
    pub topic_path: Option<String>,
    pub author_kind: String,
    pub token_estimate: usize,
    pub access_count: u64,
    pub last_accessed_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// A single recommended `moveOut` action from `hot_index` to `cold_note`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvictionSuggestion {
    pub entry_id: String,
    pub target_topic_path: String,
    pub token_estimate: usize,
    /// Always `true` for `author_kind == "user"` entries (Red Line 3: verbatim move only).
    pub preserve_verbatim: bool,
    pub reason: String,
}

/// Result of [`plan_hot_tier_evictions`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HotTierEvictionPlan {
    pub total_tokens: usize,
    pub hot_token_cap: usize,
    pub trigger_tokens: usize,
    pub utilization_ratio: f64,
    pub triggered: bool,
    pub projected_tokens_after: usize,
    pub suggestions: Vec<EvictionSuggestion>,
}

/// Plans cold-tier `moveOut` suggestions when hot-tier usage reaches 90% of `hot_token_cap`.
///
/// Selection priority:
/// 1. Non-user entries (`author_kind != "user"`) sorted by lowest `access_count`, oldest
///    `last_accessed_at` (falling back to `updated_at`), and largest `token_estimate`.
/// 2. Red Line 3 protection: `author_kind == "user"` entries are never deleted or edited; they
///    are considered **only** if moving all non-user entries still leaves the hot tier at or above
///    the 90% watermark, and even then strictly with `preserve_verbatim = true`.
#[must_use]
pub fn plan_hot_tier_evictions(
    entries: &[LifecycleHotEntry],
    hot_token_cap: usize,
) -> HotTierEvictionPlan {
    let total_tokens: usize = entries
        .iter()
        .map(|e| e.token_estimate)
        .fold(0usize, usize::saturating_add);

    if hot_token_cap == 0 {
        return HotTierEvictionPlan {
            total_tokens,
            hot_token_cap,
            trigger_tokens: 0,
            utilization_ratio: 0.0,
            triggered: false,
            projected_tokens_after: total_tokens,
            suggestions: Vec::new(),
        };
    }

    let trigger_tokens = hot_token_cap
        .saturating_mul(HOT_TIER_EVICTION_TRIGGER_PCT)
        .div_ceil(100);
    let target_tokens = hot_token_cap.saturating_mul(HOT_TIER_EVICTION_TARGET_PCT) / 100;
    let utilization_ratio = total_tokens as f64 / hot_token_cap as f64;

    if total_tokens < trigger_tokens {
        return HotTierEvictionPlan {
            total_tokens,
            hot_token_cap,
            trigger_tokens,
            utilization_ratio,
            triggered: false,
            projected_tokens_after: total_tokens,
            suggestions: Vec::new(),
        };
    }

    let mut non_user: Vec<&LifecycleHotEntry> = entries
        .iter()
        .filter(|e| !is_user_authored(&e.author_kind))
        .collect();
    let mut user_authored: Vec<&LifecycleHotEntry> = entries
        .iter()
        .filter(|e| is_user_authored(&e.author_kind))
        .collect();

    sort_eviction_candidates(&mut non_user);
    sort_eviction_candidates(&mut user_authored);

    let mut remaining_tokens = total_tokens;
    let mut suggestions = Vec::new();

    for entry in non_user {
        if remaining_tokens <= target_tokens {
            break;
        }
        remaining_tokens = remaining_tokens.saturating_sub(entry.token_estimate);
        suggestions.push(EvictionSuggestion {
            entry_id: entry.id.clone(),
            target_topic_path: resolve_cold_topic_path(entry),
            token_estimate: entry.token_estimate,
            preserve_verbatim: false,
            reason: format!(
                "low-frequency/large hot entry (access_count={}, tokens={})",
                entry.access_count, entry.token_estimate
            ),
        });
    }

    // Red Line 3: Only touch user-authored entries if hot tier is STILL >= 90% after evicting all
    // non-user candidates, and strictly via verbatim moveOut to cold tier (never delete/modify).
    for entry in user_authored {
        if remaining_tokens < trigger_tokens {
            break;
        }
        remaining_tokens = remaining_tokens.saturating_sub(entry.token_estimate);
        suggestions.push(EvictionSuggestion {
            entry_id: entry.id.clone(),
            target_topic_path: resolve_cold_topic_path(entry),
            token_estimate: entry.token_estimate,
            preserve_verbatim: true,
            reason: "hot tier still >=90% full; verbatim moveOut to cold tier (user-authored content preserved unchanged)".to_string(),
        });
    }

    HotTierEvictionPlan {
        total_tokens,
        hot_token_cap,
        trigger_tokens,
        utilization_ratio,
        triggered: true,
        projected_tokens_after: remaining_tokens,
        suggestions,
    }
}

/// Entry inspected by the daily lightweight temporal review analyzer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemporalReviewEntry {
    pub id: String,
    pub content: String,
    pub expires_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// Recommended lifecycle follow-up action from [`analyze_temporal_review`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TemporalReviewAction {
    /// Entry passed its explicit `expires_at` timestamp; mark for archive/retire.
    ArchiveExpired,
    /// Entry contains relative time phrases whose horizon has elapsed; rewrite into dated fact.
    RewriteAsHistoricalFact,
}

/// A single temporal review finding for a memory entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemporalReviewSuggestion {
    pub entry_id: String,
    pub action: TemporalReviewAction,
    pub matched_markers: Vec<String>,
    pub reason: String,
}

/// Relative time markers paired with the minimum elapsed hours before they are considered stale.
const RELATIVE_TEMPORAL_MARKERS: &[(&str, i64)] = &[
    ("明天", 24),
    ("今晚", 24),
    ("今天", 24),
    ("后天", 48),
    ("tomorrow", 24),
    ("tonight", 24),
    ("today", 24),
    ("本周", 168),
    ("这周", 168),
    ("下周", 168),
    ("下星期", 168),
    ("this week", 168),
    ("next week", 168),
    ("本月", 720),
    ("这个月", 720),
    ("下月", 720),
    ("下个月", 720),
    ("this month", 720),
    ("next month", 720),
];

/// Analyzes entries for expired `expires_at` timestamps or elapsed relative temporal expressions.
#[must_use]
pub fn analyze_temporal_review(
    entries: &[TemporalReviewEntry],
    now: DateTime<Utc>,
) -> Vec<TemporalReviewSuggestion> {
    let mut findings = Vec::new();

    for entry in entries {
        if let Some(exp) = entry.expires_at {
            if exp <= now {
                findings.push(TemporalReviewSuggestion {
                    entry_id: entry.id.clone(),
                    action: TemporalReviewAction::ArchiveExpired,
                    matched_markers: vec![format!("expires_at:{}", exp.to_rfc3339())],
                    reason: format!("entry expired at {}", exp.to_rfc3339()),
                });
                continue;
            }
        }

        let elapsed_hours = now.signed_duration_since(entry.updated_at).num_hours();
        let lower = entry.content.to_ascii_lowercase();
        let mut matched = Vec::new();

        for &(marker, horizon_hours) in RELATIVE_TEMPORAL_MARKERS {
            if elapsed_hours >= horizon_hours && contains_marker(&lower, marker) {
                matched.push(marker.to_string());
            }
        }

        if !matched.is_empty() {
            findings.push(TemporalReviewSuggestion {
                entry_id: entry.id.clone(),
                action: TemporalReviewAction::RewriteAsHistoricalFact,
                matched_markers: matched.clone(),
                reason: format!(
                    "relative temporal marker(s) [{}] elapsed ({elapsed_hours}h since last update)",
                    matched.join(", ")
                ),
            });
        }
    }

    findings
}

/// Snapshot/version record metadata evaluated by [`plan_rolling_prune`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionSnapshotMeta {
    pub version_id: String,
    pub entry_id: String,
    pub created_at: DateTime<Utc>,
    pub is_latest_version: bool,
    /// Tombstone fingerprint records are permanently protected from pruning.
    pub is_tombstone: bool,
}

/// Result of [`plan_rolling_prune`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrunePlan {
    pub prune_version_ids: Vec<String>,
    pub retained_count: usize,
    pub protected_tombstone_count: usize,
    pub cutoff_at: DateTime<Utc>,
}

/// Plans rolling cleanup of historical version snapshots older than `retention_days`.
///
/// Guarantees:
/// - Tombstone fingerprint records (`is_tombstone == true`) are **never** pruned.
/// - Latest active versions (`is_latest_version == true`) are **never** pruned.
#[must_use]
pub fn plan_rolling_prune(
    versions: &[VersionSnapshotMeta],
    retention_days: u32,
    now: DateTime<Utc>,
) -> PrunePlan {
    let effective_days = i64::from(retention_days.max(1));
    let cutoff_at = now - Duration::days(effective_days);

    let mut prune_version_ids = Vec::new();
    let mut retained_count = 0usize;
    let mut protected_tombstone_count = 0usize;

    for v in versions {
        if v.is_tombstone {
            protected_tombstone_count += 1;
            retained_count += 1;
            continue;
        }
        if v.is_latest_version || v.created_at >= cutoff_at {
            retained_count += 1;
            continue;
        }
        prune_version_ids.push(v.version_id.clone());
    }

    PrunePlan {
        prune_version_ids,
        retained_count,
        protected_tombstone_count,
        cutoff_at,
    }
}

fn is_user_authored(author_kind: &str) -> bool {
    author_kind.trim().eq_ignore_ascii_case("user")
}

fn sort_eviction_candidates(candidates: &mut Vec<&LifecycleHotEntry>) {
    candidates.sort_by(|a, b| {
        let a_last = a.last_accessed_at.unwrap_or(a.updated_at);
        let b_last = b.last_accessed_at.unwrap_or(b.updated_at);
        a.access_count
            .cmp(&b.access_count)
            .then_with(|| a_last.cmp(&b_last))
            .then_with(|| b.token_estimate.cmp(&a.token_estimate))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn resolve_cold_topic_path(entry: &LifecycleHotEntry) -> String {
    match entry
        .topic_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(path) => path.to_string(),
        None => "archive/general".to_string(),
    }
}

fn contains_marker(lower_text: &str, marker: &str) -> bool {
    if !marker.is_ascii() {
        return lower_text.contains(marker);
    }
    let bytes = lower_text.as_bytes();
    let needle = marker.as_bytes();
    let mut i = 0usize;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let right_ok =
                i + needle.len() == bytes.len() || !bytes[i + needle.len()].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn ts(year: i32, month: u32, day: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, 12, 0, 0)
            .single()
            .unwrap_or_else(Utc::now)
    }

    #[test]
    fn hot_tier_eviction_prefers_low_freq_non_user_and_protects_user_entries() {
        let entries = vec![
            LifecycleHotEntry {
                id: "u1".to_string(),
                title: "User pinned rule".to_string(),
                topic_path: Some("rules/personal".to_string()),
                author_kind: "user".to_string(),
                token_estimate: 500,
                access_count: 0,
                last_accessed_at: None,
                updated_at: ts(2027, 1, 1),
            },
            LifecycleHotEntry {
                id: "a1".to_string(),
                title: "Verbose dream summary".to_string(),
                topic_path: Some("notes/meetings".to_string()),
                author_kind: "dreamer".to_string(),
                token_estimate: 400,
                access_count: 1,
                last_accessed_at: Some(ts(2027, 1, 2)),
                updated_at: ts(2027, 1, 2),
            },
            LifecycleHotEntry {
                id: "a2".to_string(),
                title: "Frequent fact".to_string(),
                topic_path: Some("facts/arch".to_string()),
                author_kind: "agent".to_string(),
                token_estimate: 250,
                access_count: 15,
                last_accessed_at: Some(ts(2027, 1, 10)),
                updated_at: ts(2027, 1, 10),
            },
        ];

        // Total = 1150, cap = 1200 -> 95.8% >= 90%, target = 900.
        // Evicting a1 (400 tokens) brings total to 750 <= 900; user entry u1 is untouched!
        let plan = plan_hot_tier_evictions(&entries, 1_200);
        assert!(plan.triggered);
        assert_eq!(plan.suggestions.len(), 1);
        assert_eq!(plan.suggestions[0].entry_id, "a1");
        assert!(!plan.suggestions[0].preserve_verbatim);
        assert_eq!(plan.projected_tokens_after, 750);
    }

    #[test]
    fn hot_tier_eviction_only_moves_user_entry_verbatim_when_still_over_90_pct() {
        let entries = vec![
            LifecycleHotEntry {
                id: "u1".to_string(),
                title: "Large user note".to_string(),
                topic_path: Some("rules/core".to_string()),
                author_kind: "user".to_string(),
                token_estimate: 600,
                access_count: 1,
                last_accessed_at: Some(ts(2027, 1, 1)),
                updated_at: ts(2027, 1, 1),
            },
            LifecycleHotEntry {
                id: "u2".to_string(),
                title: "Active user note".to_string(),
                topic_path: Some("rules/active".to_string()),
                author_kind: "user".to_string(),
                token_estimate: 550,
                access_count: 20,
                last_accessed_at: Some(ts(2027, 1, 10)),
                updated_at: ts(2027, 1, 10),
            },
        ];

        // Total = 1150 / 1200 (95.8%). No non-user entries exist; must move u1 verbatim.
        let plan = plan_hot_tier_evictions(&entries, 1_200);
        assert!(plan.triggered);
        assert_eq!(plan.suggestions.len(), 1);
        assert_eq!(plan.suggestions[0].entry_id, "u1");
        assert!(plan.suggestions[0].preserve_verbatim);
    }

    #[test]
    fn temporal_review_detects_expired_and_elapsed_relative_markers() {
        let now = ts(2027, 2, 15);
        let entries = vec![
            TemporalReviewEntry {
                id: "e1".to_string(),
                content: "Temporary promo ends soon".to_string(),
                expires_at: Some(ts(2027, 2, 10)),
                updated_at: ts(2027, 2, 1),
            },
            TemporalReviewEntry {
                id: "e2".to_string(),
                content: "我们计划下周三发布 v2.4 版本".to_string(),
                expires_at: None,
                updated_at: ts(2027, 2, 1), // 14 days ago > 7 days
            },
            TemporalReviewEntry {
                id: "e3".to_string(),
                content: "Shipped next week milestone check".to_string(),
                expires_at: None,
                updated_at: ts(2027, 2, 14), // only 1 day ago < 7 days -> not stale yet
            },
            TemporalReviewEntry {
                id: "e4".to_string(),
                content: "Call vendor tomorrow morning".to_string(),
                expires_at: None,
                updated_at: ts(2027, 2, 13), // 48h ago >= 24h -> stale
            },
        ];

        let suggestions = analyze_temporal_review(&entries, now);
        assert_eq!(suggestions.len(), 3);
        assert_eq!(suggestions[0].entry_id, "e1");
        assert_eq!(suggestions[0].action, TemporalReviewAction::ArchiveExpired);
        assert_eq!(suggestions[1].entry_id, "e2");
        assert_eq!(
            suggestions[1].action,
            TemporalReviewAction::RewriteAsHistoricalFact
        );
        assert!(suggestions[1].matched_markers.contains(&"下周".to_string()));
        assert_eq!(suggestions[2].entry_id, "e4");
        assert!(
            suggestions[2]
                .matched_markers
                .contains(&"tomorrow".to_string())
        );
    }

    #[test]
    fn rolling_prune_never_deletes_tombstones_or_latest_versions() {
        let now = ts(2027, 3, 1);
        let versions = vec![
            VersionSnapshotMeta {
                version_id: "v-old-snap".to_string(),
                entry_id: "e1".to_string(),
                created_at: ts(2027, 1, 10), // 50 days old -> prune
                is_latest_version: false,
                is_tombstone: false,
            },
            VersionSnapshotMeta {
                version_id: "v-old-latest".to_string(),
                entry_id: "e1".to_string(),
                created_at: ts(2027, 1, 10), // latest -> keep
                is_latest_version: true,
                is_tombstone: false,
            },
            VersionSnapshotMeta {
                version_id: "v-old-tombstone".to_string(),
                entry_id: "e2".to_string(),
                created_at: ts(2026, 6, 1), // tombstone -> NEVER prune
                is_latest_version: false,
                is_tombstone: true,
            },
            VersionSnapshotMeta {
                version_id: "v-recent-snap".to_string(),
                entry_id: "e3".to_string(),
                created_at: ts(2027, 2, 20), // 9 days old -> keep
                is_latest_version: false,
                is_tombstone: false,
            },
        ];

        let plan = plan_rolling_prune(&versions, 30, now);
        assert_eq!(plan.prune_version_ids, vec!["v-old-snap".to_string()]);
        assert_eq!(plan.retained_count, 3);
        assert_eq!(plan.protected_tombstone_count, 1);
    }
}
