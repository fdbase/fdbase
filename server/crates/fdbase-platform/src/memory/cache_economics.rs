//! Prompt Cache economics, idle warm-window rebase planning, 24h LoopGuard circuit breaker,
//! `<handoff>` rollover rendering, and cache-hit breakdown telemetry (zero I/O).

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use super::secrets::redact_secrets;
use super::tokens::estimate_tokens;

/// LLM provider prompt-cache TTL tier presets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderCacheTtl {
    /// Standard 5-minute ephemeral prompt cache (e.g. Anthropic default / OpenAI / Gemini implicit).
    FiveMinutes,
    /// Extended 1-hour prompt cache tier (e.g. Anthropic extended TTL / Gemini explicit cache).
    OneHour,
    /// Custom provider-declared cache TTL in seconds.
    Custom { ttl_secs: u64 },
}

impl ProviderCacheTtl {
    /// Returns the cache TTL in seconds.
    #[must_use]
    pub const fn ttl_secs(self) -> u64 {
        match self {
            Self::FiveMinutes => 300,
            Self::OneHour => 3_600,
            Self::Custom { ttl_secs } => ttl_secs,
        }
    }

    /// Resolves a provider name and extended-TTL toggle to the matching preset.
    #[must_use]
    pub fn for_provider(provider: &str, extended_ttl: bool) -> Self {
        match provider.trim().to_ascii_lowercase().as_str() {
            "anthropic" | "claude" | "gemini" | "google" => {
                if extended_ttl {
                    Self::OneHour
                } else {
                    Self::FiveMinutes
                }
            }
            "openai" | "deepseek" => Self::FiveMinutes,
            _ => {
                if extended_ttl {
                    Self::OneHour
                } else {
                    Self::FiveMinutes
                }
            }
        }
    }
}

/// Configuration for the idle warm-cache Dream + Rebase window planner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdleRebaseWindow {
    /// Target lead time before cache expiry (default: 300s = 5 minutes for 1h caches).
    pub lead_before_expiry_secs: u64,
    /// Minimum session idle duration before background maintenance may run (default: 60s).
    pub min_idle_secs: u64,
    /// Context fill percentage threshold (0..=100) above which compaction rebase is warranted.
    pub rebase_context_pct: u8,
}

impl Default for IdleRebaseWindow {
    fn default() -> Self {
        Self {
            lead_before_expiry_secs: 300,
            min_idle_secs: 60,
            rebase_context_pct: 60,
        }
    }
}

/// Snapshot of a session's cache and activity state used to plan idle warm-window maintenance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdleRebaseInput {
    pub cache_last_hit_at: DateTime<Utc>,
    pub last_activity_at: DateTime<Utc>,
    pub now: DateTime<Utc>,
    pub ttl: ProviderCacheTtl,
    pub pending_dream_items: usize,
    pub context_tokens: usize,
    pub context_budget_tokens: usize,
}

/// Deterministic decision returned by [`IdleRebaseWindow::plan`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdleRebaseDecision {
    /// Session is still active; do not interrupt.
    SkipSessionActive { idle_secs: u64 },
    /// Prompt cache has already expired; warm-window advantage is gone.
    SkipCacheExpired,
    /// Cache still has plenty of time remaining before the warm rebase window.
    SkipWaitForWindow { secs_until_window: u64 },
    /// Nothing to dream or rebase right now.
    SkipNothingPending,
    /// Trigger lightweight background Dream and/or Rebase while the cache is still warm.
    TriggerWarmWindow {
        secs_until_expiry: u64,
        run_dream: bool,
        run_rebase: bool,
    },
}

impl IdleRebaseWindow {
    /// Evaluates whether the session is idle and inside the pre-expiry warm-cache window.
    #[must_use]
    pub fn plan(&self, input: &IdleRebaseInput) -> IdleRebaseDecision {
        let ttl_secs = input.ttl.ttl_secs();
        if ttl_secs == 0 {
            return IdleRebaseDecision::SkipCacheExpired;
        }

        let idle_secs = non_negative_elapsed_secs(input.last_activity_at, input.now);
        if idle_secs < self.min_idle_secs {
            return IdleRebaseDecision::SkipSessionActive { idle_secs };
        }

        let cache_age_secs = non_negative_elapsed_secs(input.cache_last_hit_at, input.now);
        if cache_age_secs >= ttl_secs {
            return IdleRebaseDecision::SkipCacheExpired;
        }

        let secs_until_expiry = ttl_secs.saturating_sub(cache_age_secs);
        // For short 5-minute TTLs, scale the lead window proportionally so the session has a real
        // warm window before expiry while honoring ~5 minutes for 1-hour caches.
        let effective_lead = self
            .lead_before_expiry_secs
            .min(ttl_secs.saturating_mul(2) / 3)
            .max(1);

        if secs_until_expiry > effective_lead {
            return IdleRebaseDecision::SkipWaitForWindow {
                secs_until_window: secs_until_expiry.saturating_sub(effective_lead),
            };
        }

        let run_dream = input.pending_dream_items > 0;
        let run_rebase = input.context_budget_tokens > 0
            && input.context_tokens.saturating_mul(100)
                >= input
                    .context_budget_tokens
                    .saturating_mul(usize::from(self.rebase_context_pct));

        if !run_dream && !run_rebase {
            return IdleRebaseDecision::SkipNothingPending;
        }

        IdleRebaseDecision::TriggerWarmWindow {
            secs_until_expiry,
            run_dream,
            run_rebase,
        }
    }
}

/// Record of a past compaction attempt in the same session, evaluated by [`LoopGuard`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionAttempt {
    pub occurred_at: DateTime<Utc>,
    pub tokens_before: usize,
    pub tokens_after: usize,
}

impl CompactionAttempt {
    /// Returns the fractional token reduction `(before - after) / before`, or `0.0` if `before == 0`.
    #[must_use]
    pub fn savings_ratio(&self) -> f64 {
        if self.tokens_before == 0 {
            return 0.0;
        }
        let saved = self.tokens_before.saturating_sub(self.tokens_after);
        saved as f64 / self.tokens_before as f64
    }
}

/// 24-hour anti-thrashing circuit breaker for repeated context compactions.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LoopGuard {
    /// Rolling lookback window in hours (default: 24).
    pub window_hours: i64,
    /// Maximum allowed compactions within `window_hours` before tripping (default: 3).
    pub max_compactions_in_window: usize,
    /// Minimum required token reduction ratio per compaction (default: 0.15 = 15%).
    pub min_token_savings_ratio: f64,
}

impl Default for LoopGuard {
    fn default() -> Self {
        Self {
            window_hours: 24,
            max_compactions_in_window: 3,
            min_token_savings_ratio: 0.15,
        }
    }
}

/// Reason why [`LoopGuard`] tripped the circuit breaker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopGuardTripReason {
    /// Compaction count within the rolling 24h window reached or exceeded the cap.
    CompactionFrequencyExceeded,
    /// Most recent compaction yielded token savings below the configured floor.
    LowTokenSavingsRatio,
    /// Both frequency cap and low savings floor were violated.
    FrequencyAndLowSavings,
}

/// Decision returned by [`LoopGuard::evaluate`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum LoopGuardDecision {
    /// Compaction may proceed normally.
    Allow { compactions_in_window: usize },
    /// Circuit breaker tripped; stop compacting and guide a structured `<handoff>` rollover.
    Trip {
        reason: LoopGuardTripReason,
        compactions_in_window: usize,
        last_savings_ratio: Option<f64>,
        rotate_prompt_nonce: bool,
    },
}

impl LoopGuard {
    /// Evaluates compaction history within the rolling window ending at `now`.
    #[must_use]
    pub fn evaluate(&self, history: &[CompactionAttempt], now: DateTime<Utc>) -> LoopGuardDecision {
        let cutoff = now - Duration::hours(self.window_hours.max(1));
        let mut recent: Vec<&CompactionAttempt> = history
            .iter()
            .filter(|ev| ev.occurred_at >= cutoff && ev.occurred_at <= now)
            .collect();
        recent.sort_by_key(|ev| ev.occurred_at);

        let count = recent.len();
        let last_ratio = recent.last().map(|ev| ev.savings_ratio());

        let freq_tripped = count >= self.max_compactions_in_window;
        let savings_tripped = last_ratio.is_some_and(|r| r < self.min_token_savings_ratio);

        match (freq_tripped, savings_tripped) {
            (false, false) => LoopGuardDecision::Allow {
                compactions_in_window: count,
            },
            (true, false) => LoopGuardDecision::Trip {
                reason: LoopGuardTripReason::CompactionFrequencyExceeded,
                compactions_in_window: count,
                last_savings_ratio: last_ratio,
                rotate_prompt_nonce: true,
            },
            (false, true) => LoopGuardDecision::Trip {
                reason: LoopGuardTripReason::LowTokenSavingsRatio,
                compactions_in_window: count,
                last_savings_ratio: last_ratio,
                rotate_prompt_nonce: true,
            },
            (true, true) => LoopGuardDecision::Trip {
                reason: LoopGuardTripReason::FrequencyAndLowSavings,
                compactions_in_window: count,
                last_savings_ratio: last_ratio,
                rotate_prompt_nonce: true,
            },
        }
    }
}

/// Input payload for rendering a user-editable `<handoff>` rollover summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffRolloverInput {
    pub session_id: String,
    pub reason: String,
    pub active_goal: String,
    pub completed_items: Vec<String>,
    pub open_questions: Vec<String>,
    pub referenced_memory_ids: Vec<String>,
    pub rotate_prompt_nonce: bool,
}

/// Rendered `<handoff>` rollover summary and `PromptNonce` rotation signal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffRolloverOutput {
    pub handoff_xml: String,
    pub rotate_prompt_nonce: bool,
    pub redaction_count: usize,
    pub estimated_tokens: usize,
}

/// Renders a structured, secret-redacted `<handoff>` rollover block for lossless session handoff.
#[must_use]
pub fn render_handoff_rollover(input: &HandoffRolloverInput) -> HandoffRolloverOutput {
    let mut redaction_count = 0usize;

    let clean_reason = redact_and_escape(&input.reason, &mut redaction_count);
    let clean_goal = redact_and_escape(&input.active_goal, &mut redaction_count);
    let clean_session = escape_xml_attr(&input.session_id);

    let mut lines = Vec::new();
    lines.push(format!(
        "<handoff session_id=\"{clean_session}\" rotate_prompt_nonce=\"{}\">",
        input.rotate_prompt_nonce
    ));
    lines.push(format!("  <reason>{clean_reason}</reason>"));
    lines.push(format!("  <goal>{clean_goal}</goal>"));

    if !input.completed_items.is_empty() {
        lines.push("  <completed>".to_string());
        for item in &input.completed_items {
            let clean = redact_and_escape(item, &mut redaction_count);
            lines.push(format!("    <item>{clean}</item>"));
        }
        lines.push("  </completed>".to_string());
    }

    if !input.open_questions.is_empty() {
        lines.push("  <open_questions>".to_string());
        for q in &input.open_questions {
            let clean = redact_and_escape(q, &mut redaction_count);
            lines.push(format!("    <question>{clean}</question>"));
        }
        lines.push("  </open_questions>".to_string());
    }

    if !input.referenced_memory_ids.is_empty() {
        let ids = input
            .referenced_memory_ids
            .iter()
            .map(|id| escape_xml_text(id.trim()))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("  <memory_refs>{ids}</memory_refs>"));
    }

    lines.push("</handoff>".to_string());

    let handoff_xml = lines.join("\n");
    let estimated_tokens = estimate_tokens(&handoff_xml);

    HandoffRolloverOutput {
        handoff_xml,
        rotate_prompt_nonce: input.rotate_prompt_nonce,
        redaction_count,
        estimated_tokens,
    }
}

/// Telemetry sample of prompt-cache hit performance for a single Space/session turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheHitObservation {
    pub space_id: String,
    pub session_id: String,
    pub prompt_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
}

/// Health classification for prompt-cache hit efficiency.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheHitHealth {
    /// Prompt is too small to judge cache effectiveness.
    InsufficientVolume,
    /// Cache read ratio meets or exceeds target.
    Healthy,
    /// Cache read ratio dropped below target (possible dynamic prompt drift).
    CacheBreakdownAlert,
}

/// Evaluation result returned by [`CacheHitObservation::evaluate`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CacheHitReport {
    pub hit_ratio: f64,
    pub health: CacheHitHealth,
    pub alert: bool,
    pub alert_reason: Option<String>,
}

impl CacheHitObservation {
    /// Computes `cache_read_tokens / prompt_tokens` clamped to `[0.0, 1.0]`.
    #[must_use]
    pub fn hit_ratio(&self) -> f64 {
        if self.prompt_tokens == 0 {
            return 0.0;
        }
        (self.cache_read_tokens as f64 / self.prompt_tokens as f64).clamp(0.0, 1.0)
    }

    /// Evaluates whether this observation indicates a prompt-cache breakdown.
    ///
    /// Alerts only when `prompt_tokens >= min_prompt_tokens` and `hit_ratio < min_expected_ratio`.
    #[must_use]
    pub fn evaluate(&self, min_expected_ratio: f64, min_prompt_tokens: u64) -> CacheHitReport {
        let hit_ratio = self.hit_ratio();
        if self.prompt_tokens < min_prompt_tokens {
            return CacheHitReport {
                hit_ratio,
                health: CacheHitHealth::InsufficientVolume,
                alert: false,
                alert_reason: None,
            };
        }

        if hit_ratio < min_expected_ratio {
            return CacheHitReport {
                hit_ratio,
                health: CacheHitHealth::CacheBreakdownAlert,
                alert: true,
                alert_reason: Some(format!(
                    "cache hit ratio {:.1}% fell below threshold {:.1}% for space={} session={} (cache_read={}, prompt={})",
                    hit_ratio * 100.0,
                    min_expected_ratio * 100.0,
                    self.space_id,
                    self.session_id,
                    self.cache_read_tokens,
                    self.prompt_tokens
                )),
            };
        }

        CacheHitReport {
            hit_ratio,
            health: CacheHitHealth::Healthy,
            alert: false,
            alert_reason: None,
        }
    }
}

fn non_negative_elapsed_secs(earlier: DateTime<Utc>, later: DateTime<Utc>) -> u64 {
    let delta = later.signed_duration_since(earlier).num_seconds();
    u64::try_from(delta.max(0)).unwrap_or(0)
}

fn redact_and_escape(raw: &str, redaction_count: &mut usize) -> String {
    let res = redact_secrets(raw);
    *redaction_count = redaction_count.saturating_add(res.redactions.len());
    escape_xml_text(&res.text)
}

fn escape_xml_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_xml_attr(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn ts(hour: u32, min: u32, sec: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2027, 1, 1, hour, min, sec)
            .single()
            .unwrap_or_else(Utc::now)
    }

    #[test]
    fn idle_rebase_window_triggers_inside_five_minute_pre_expiry_window() {
        let planner = IdleRebaseWindow::default();
        // 1-hour cache hit at 10:00:00 -> expires at 11:00:00.
        // At 10:56:00 (240s remaining <= 300s lead), idle since 10:50:00 (360s >= 60s).
        let input = IdleRebaseInput {
            cache_last_hit_at: ts(10, 0, 0),
            last_activity_at: ts(10, 50, 0),
            now: ts(10, 56, 0),
            ttl: ProviderCacheTtl::for_provider("anthropic", true),
            pending_dream_items: 3,
            context_tokens: 80_000,
            context_budget_tokens: 100_000,
        };

        assert_eq!(
            planner.plan(&input),
            IdleRebaseDecision::TriggerWarmWindow {
                secs_until_expiry: 240,
                run_dream: true,
                run_rebase: true,
            }
        );

        // Too early (10:30:00 -> 1800s remaining > 300s lead).
        let early = IdleRebaseInput {
            now: ts(10, 30, 0),
            last_activity_at: ts(10, 20, 0),
            ..input.clone()
        };
        assert_eq!(
            planner.plan(&early),
            IdleRebaseDecision::SkipWaitForWindow {
                secs_until_window: 1_500
            }
        );

        // Still active (only 20s idle).
        let active = IdleRebaseInput {
            last_activity_at: ts(10, 55, 40),
            ..input
        };
        assert_eq!(
            planner.plan(&active),
            IdleRebaseDecision::SkipSessionActive { idle_secs: 20 }
        );
    }

    #[test]
    fn loop_guard_trips_on_24h_frequency_or_low_savings_ratio() {
        let guard = LoopGuard::default();
        let now = ts(20, 0, 0);

        let healthy = vec![
            CompactionAttempt {
                occurred_at: ts(10, 0, 0),
                tokens_before: 10_000,
                tokens_after: 5_000,
            },
            CompactionAttempt {
                occurred_at: ts(15, 0, 0),
                tokens_before: 12_000,
                tokens_after: 6_000,
            },
        ];
        assert_eq!(
            guard.evaluate(&healthy, now),
            LoopGuardDecision::Allow {
                compactions_in_window: 2
            }
        );

        let low_yield = vec![CompactionAttempt {
            occurred_at: ts(19, 0, 0),
            tokens_before: 10_000,
            tokens_after: 9_200, // 8% < 15%
        }];
        assert!(matches!(
            guard.evaluate(&low_yield, now),
            LoopGuardDecision::Trip {
                reason: LoopGuardTripReason::LowTokenSavingsRatio,
                rotate_prompt_nonce: true,
                ..
            }
        ));

        let thrashing = vec![
            CompactionAttempt {
                occurred_at: ts(8, 0, 0),
                tokens_before: 10_000,
                tokens_after: 6_000,
            },
            CompactionAttempt {
                occurred_at: ts(12, 0, 0),
                tokens_before: 10_000,
                tokens_after: 6_000,
            },
            CompactionAttempt {
                occurred_at: ts(18, 0, 0),
                tokens_before: 10_000,
                tokens_after: 6_000,
            },
        ];
        assert!(matches!(
            guard.evaluate(&thrashing, now),
            LoopGuardDecision::Trip {
                reason: LoopGuardTripReason::CompactionFrequencyExceeded,
                compactions_in_window: 3,
                rotate_prompt_nonce: true,
                ..
            }
        ));
    }

    #[test]
    fn handoff_rollover_redacts_secrets_and_escapes_xml() {
        let secret = concat!("sk-proj-", "HandoffSecret1234567890abcdefgh");
        let output = render_handoff_rollover(&HandoffRolloverInput {
            session_id: "sess-\"42\"".to_string(),
            reason: "LoopGuard tripped after 3 compactions in 24h".to_string(),
            active_goal: format!("Ship M1 policy engine & rotate {secret}"),
            completed_items: vec!["Implemented <policy> parser".to_string()],
            open_questions: vec!["Confirm enterprise default retention?".to_string()],
            referenced_memory_ids: vec!["mem-1".to_string(), "mem-2".to_string()],
            rotate_prompt_nonce: true,
        });

        assert!(output.rotate_prompt_nonce);
        assert_eq!(output.redaction_count, 1);
        assert!(output.estimated_tokens > 0);
        assert!(!output.handoff_xml.contains(secret));
        assert!(output.handoff_xml.contains("[REDACTED:openai_api_key]"));
        assert!(output.handoff_xml.contains("&lt;policy&gt;"));
        assert!(output.handoff_xml.contains("rotate_prompt_nonce=\"true\""));
    }

    #[test]
    fn cache_hit_observation_flags_cache_breakdown() {
        let healthy = CacheHitObservation {
            space_id: "sp-1".to_string(),
            session_id: "s-1".to_string(),
            prompt_tokens: 10_000,
            cache_read_tokens: 8_200,
            cache_creation_tokens: 500,
        };
        let r1 = healthy.evaluate(0.5, 2_000);
        assert!(!r1.alert);
        assert_eq!(r1.health, CacheHitHealth::Healthy);
        assert!((r1.hit_ratio - 0.82).abs() < 1e-6);

        let broken = CacheHitObservation {
            cache_read_tokens: 1_000,
            ..healthy
        };
        let r2 = broken.evaluate(0.5, 2_000);
        assert!(r2.alert);
        assert_eq!(r2.health, CacheHitHealth::CacheBreakdownAlert);
        assert!(r2.alert_reason.is_some());
    }
}
