//! Organization-shared LLM provider cooldown state machine and pre-first-byte fallback routing.
//!
//! # Cooldown Ladder & Anti-Flap Doubling
//! - Escalation ladder: `1m -> 5m -> 25m -> 60m` (`[60, 300, 1500, 3600]` seconds).
//! - Anti-flap doubling: if a provider fails again within `10m` (`600s`) of recovering from a
//!   prior cooldown, `anti_flap_multiplier` doubles (capped so total cooldown never exceeds 7 days).
//! - Organization-shared: concurrent requests in the same org inspect [`OrgCooldownStore`] and
//!   skip cooled-down primary providers immediately without issuing a wasted upstream request.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use chrono::{DateTime, Duration, Utc};
use fdbase_proto::{OrgId, ProviderId};
use serde::{Deserialize, Serialize};

/// Cooldown escalation ladder in seconds: 1m, 5m, 25m, 60m.
pub const COOLDOWN_LADDER_SECS: [i64; 4] = [60, 300, 1_500, 3_600];
/// Window after cooldown expiry within which a repeat failure triggers anti-flap doubling (10m).
pub const ANTI_FLAP_WINDOW_SECS: i64 = 600;
/// Maximum cooldown duration after anti-flap doubling (7 days).
pub const MAX_COOLDOWN_SECS: i64 = 7 * 24 * 3_600;
/// Fixed cooldown for `OutOfCredits` (6 hours).
pub const OUT_OF_CREDITS_COOLDOWN_SECS: i64 = 6 * 3_600;
/// Fixed cooldown for `NotStarting` (5 minutes).
pub const NOT_STARTING_COOLDOWN_SECS: i64 = 300;

/// Entry in Space or Bot `fallback_chain_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FallbackChainEntry {
    pub provider_id: ProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Classification of a pre-first-byte upstream failure that triggers provider cooldown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CooldownReason {
    UsageLimit,
    RateLimited,
    Overloaded,
    OutOfCredits,
    SignedOut,
    NotStarting,
}

impl CooldownReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UsageLimit => "usage_limit",
            Self::RateLimited => "rate_limited",
            Self::Overloaded => "overloaded",
            Self::OutOfCredits => "out_of_credits",
            Self::SignedOut => "signed_out",
            Self::NotStarting => "not_starting",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "usage_limit" => Some(Self::UsageLimit),
            "rate_limited" => Some(Self::RateLimited),
            "overloaded" => Some(Self::Overloaded),
            "out_of_credits" => Some(Self::OutOfCredits),
            "signed_out" => Some(Self::SignedOut),
            "not_starting" => Some(Self::NotStarting),
            _ => None,
        }
    }
}

/// Persisted / in-memory cooldown record for `(org_id, provider_id, model)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderCooldownState {
    pub org_id: OrgId,
    pub provider_id: ProviderId,
    /// Empty string denotes a provider-wide cooldown; non-empty scopes to a specific model.
    pub model: String,
    pub reason: CooldownReason,
    pub escalation_step: i32,
    pub anti_flap_multiplier: i32,
    pub cooldown_until: DateTime<Utc>,
    pub last_failed_at: DateTime<Utc>,
    pub last_recovered_at: Option<DateTime<Utc>>,
}

impl ProviderCooldownState {
    #[must_use]
    pub fn is_active(&self, now: DateTime<Utc>) -> bool {
        self.cooldown_until > now
    }
}

/// Structured notice emitted whenever a request seamlessly switches to a backup provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelFallbackNotice {
    pub org_id: OrgId,
    pub from_provider_id: ProviderId,
    pub from_provider_name: String,
    pub from_model: String,
    pub to_provider_id: ProviderId,
    pub to_provider_name: String,
    pub to_model: String,
    pub reason: CooldownReason,
    pub cooldown_until: DateTime<Utc>,
    /// `true` when the primary was already in org-shared cooldown and skipped without network I/O.
    pub skipped_primary_from_cooldown: bool,
}

/// Classifies an upstream HTTP status + body into a [`CooldownReason`] when eligible for fallback.
#[must_use]
pub fn classify_http_failure(status: u16, body: &str) -> Option<CooldownReason> {
    let lower = body.to_ascii_lowercase();
    match status {
        429 => {
            if lower.contains("usage limit")
                || lower.contains("quota exceeded")
                || lower.contains("5-hour")
                || lower.contains("weekly limit")
                || lower.contains("resets at")
            {
                Some(CooldownReason::UsageLimit)
            } else {
                Some(CooldownReason::RateLimited)
            }
        }
        503 | 529 => Some(CooldownReason::Overloaded),
        402 => Some(CooldownReason::OutOfCredits),
        401 => Some(CooldownReason::SignedOut),
        502 | 504 => Some(CooldownReason::NotStarting),
        _ => None,
    }
}

/// Computes the next [`ProviderCooldownState`] following the `1/5/25/60m` ladder and `10m`
/// anti-flap doubling rules.
#[must_use]
pub fn compute_next_cooldown(
    org_id: OrgId,
    provider_id: ProviderId,
    model: &str,
    reason: CooldownReason,
    prev: Option<&ProviderCooldownState>,
    now: DateTime<Utc>,
    explicit_reset_at: Option<DateTime<Utc>>,
) -> ProviderCooldownState {
    let (next_step, next_mult) = match prev {
        Some(existing) => {
            let within_anti_flap = if existing.cooldown_until <= now {
                let since_expiry = now
                    .signed_duration_since(existing.cooldown_until)
                    .num_seconds();
                (0..=ANTI_FLAP_WINDOW_SECS).contains(&since_expiry)
            } else {
                false
            };

            let step = if existing.cooldown_until > now || within_anti_flap {
                existing
                    .escalation_step
                    .saturating_add(1)
                    .min(i32::try_from(COOLDOWN_LADDER_SECS.len() - 1).unwrap_or(3))
            } else {
                0
            };

            let mult = if within_anti_flap {
                existing.anti_flap_multiplier.saturating_mul(2).min(1024)
            } else if existing.cooldown_until > now {
                existing.anti_flap_multiplier.max(1)
            } else {
                1
            };

            (step, mult)
        }
        None => (0, 1),
    };

    let cooldown_until = match reason {
        CooldownReason::UsageLimit => {
            if let Some(reset) = explicit_reset_at
                && reset > now
            {
                reset
            } else {
                now + Duration::seconds(COOLDOWN_LADDER_SECS[COOLDOWN_LADDER_SECS.len() - 1])
            }
        }
        CooldownReason::OutOfCredits => now + Duration::seconds(OUT_OF_CREDITS_COOLDOWN_SECS),
        CooldownReason::NotStarting => now + Duration::seconds(NOT_STARTING_COOLDOWN_SECS),
        CooldownReason::SignedOut => now + Duration::seconds(COOLDOWN_LADDER_SECS[3]),
        CooldownReason::RateLimited | CooldownReason::Overloaded => {
            let idx = usize::try_from(next_step)
                .unwrap_or(0)
                .min(COOLDOWN_LADDER_SECS.len() - 1);
            let base_secs = COOLDOWN_LADDER_SECS[idx];
            let scaled_secs = base_secs
                .saturating_mul(i64::from(next_mult.max(1)))
                .min(MAX_COOLDOWN_SECS);
            now + Duration::seconds(scaled_secs)
        }
    };

    ProviderCooldownState {
        org_id,
        provider_id,
        model: model.to_string(),
        reason,
        escalation_step: next_step,
        anti_flap_multiplier: next_mult,
        cooldown_until,
        last_failed_at: now,
        last_recovered_at: prev.and_then(|p| p.last_recovered_at),
    }
}

type CooldownKey = (OrgId, ProviderId, String);

/// Lock-free-read in-process mirror of PG17 `gateway_provider_cooldowns` for instant org-shared
/// visibility across concurrent requests.
#[derive(Debug, Clone, Default)]
pub struct OrgCooldownStore {
    entries: Arc<RwLock<HashMap<CooldownKey, ProviderCooldownState>>>,
}

impl OrgCooldownStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the active cooldown for `(org_id, provider_id, model)` or a provider-wide cooldown
    /// `(org_id, provider_id, "")` if either is currently active at `now`.
    #[must_use]
    pub fn active_cooldown(
        &self,
        org_id: OrgId,
        provider_id: ProviderId,
        model: &str,
        now: DateTime<Utc>,
    ) -> Option<ProviderCooldownState> {
        let guard = match self.entries.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(specific) = guard.get(&(org_id, provider_id, model.to_string()))
            && specific.is_active(now)
        {
            return Some(specific.clone());
        }
        if !model.is_empty()
            && let Some(wide) = guard.get(&(org_id, provider_id, String::new()))
            && wide.is_active(now)
        {
            return Some(wide.clone());
        }
        None
    }

    /// Records a failure using the `1/5/25/60m` ladder + `10m` anti-flap doubling rules and
    /// returns the updated [`ProviderCooldownState`].
    pub fn record_failure(
        &self,
        org_id: OrgId,
        provider_id: ProviderId,
        model: &str,
        reason: CooldownReason,
        now: DateTime<Utc>,
        explicit_reset_at: Option<DateTime<Utc>>,
    ) -> ProviderCooldownState {
        let key = (org_id, provider_id, model.to_string());
        let mut guard = match self.entries.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let next = compute_next_cooldown(
            org_id,
            provider_id,
            model,
            reason,
            guard.get(&key),
            now,
            explicit_reset_at,
        );
        guard.insert(key, next.clone());
        next
    }

    /// Seeds or refreshes a state loaded from PostgreSQL `gateway_provider_cooldowns`.
    pub fn upsert_from_db(&self, state: ProviderCooldownState) {
        let key = (state.org_id, state.provider_id, state.model.clone());
        let mut guard = match self.entries.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let should_replace = guard
            .get(&key)
            .is_none_or(|existing| state.last_failed_at >= existing.last_failed_at);
        if should_replace {
            guard.insert(key, state);
        }
    }

    /// Marks a provider healthy after a successful response (retaining `last_recovered_at` so a
    /// rapid relapse within 10 minutes still triggers anti-flap protection).
    pub fn mark_recovered(
        &self,
        org_id: OrgId,
        provider_id: ProviderId,
        model: &str,
        now: DateTime<Utc>,
    ) {
        let mut guard = match self.entries.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        for key_model in [model.to_string(), String::new()] {
            if let Some(entry) = guard.get_mut(&(org_id, provider_id, key_model)) {
                entry.cooldown_until = now;
                entry.last_recovered_at = Some(now);
            }
        }
    }
}

/// Parses a `fallback_chain_json` JSONB value into validated [`FallbackChainEntry`] items.
#[must_use]
pub fn parse_fallback_chain_json(raw: &serde_json::Value) -> Vec<FallbackChainEntry> {
    serde_json::from_value::<Vec<FallbackChainEntry>>(raw.clone()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn fixed_time(mins: i64) -> DateTime<Utc> {
        let base = Utc
            .with_ymd_and_hms(2027, 1, 1, 12, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);
        base + Duration::minutes(mins)
    }

    #[test]
    fn cooldown_ladder_escalates_1_5_25_60m_and_doubles_within_10m_anti_flap() {
        let org = OrgId::new();
        let pid = ProviderId::new();
        let store = OrgCooldownStore::new();

        // Failure 1 -> 1m (step 0, mult 1)
        let s1 = store.record_failure(
            org,
            pid,
            "",
            CooldownReason::RateLimited,
            fixed_time(0),
            None,
        );
        assert_eq!(s1.escalation_step, 0);
        assert_eq!(s1.anti_flap_multiplier, 1);
        assert_eq!(s1.cooldown_until, fixed_time(1));

        // Failure 2 while still cooled -> 5m (step 1, mult 1)
        let s2 = store.record_failure(
            org,
            pid,
            "",
            CooldownReason::RateLimited,
            fixed_time(0) + Duration::seconds(30),
            None,
        );
        assert_eq!(s2.escalation_step, 1);
        assert_eq!(s2.anti_flap_multiplier, 1);
        assert_eq!(s2.cooldown_until, fixed_time(5) + Duration::seconds(30));

        // Failure 3 within 10m after expiry -> step 2 (25m) * anti_flap_multiplier 2 = 50m
        let after_expiry = s2.cooldown_until + Duration::minutes(2);
        let s3 = store.record_failure(
            org,
            pid,
            "",
            CooldownReason::RateLimited,
            after_expiry,
            None,
        );
        assert_eq!(s3.escalation_step, 2);
        assert_eq!(s3.anti_flap_multiplier, 2);
        assert_eq!(s3.cooldown_until, after_expiry + Duration::minutes(50));

        // Failure 4 within 10m after expiry -> step 3 (60m) * mult 4 = 240m
        let after_s3 = s3.cooldown_until + Duration::minutes(5);
        let s4 = store.record_failure(org, pid, "", CooldownReason::RateLimited, after_s3, None);
        assert_eq!(s4.escalation_step, 3);
        assert_eq!(s4.anti_flap_multiplier, 4);
        assert_eq!(s4.cooldown_until, after_s3 + Duration::minutes(240));

        // Failure 5 well after 10m window (>10m since expiry) resets to step 0, mult 1 (1m)
        let long_after = s4.cooldown_until + Duration::minutes(30);
        let s5 = store.record_failure(org, pid, "", CooldownReason::RateLimited, long_after, None);
        assert_eq!(s5.escalation_step, 0);
        assert_eq!(s5.anti_flap_multiplier, 1);
        assert_eq!(s5.cooldown_until, long_after + Duration::minutes(1));
    }

    #[test]
    fn classify_http_failure_prioritizes_usage_limit_before_generic_429() {
        assert_eq!(
            classify_http_failure(429, "You have reached your 5-hour usage limit"),
            Some(CooldownReason::UsageLimit)
        );
        assert_eq!(
            classify_http_failure(429, "Too many requests"),
            Some(CooldownReason::RateLimited)
        );
        assert_eq!(
            classify_http_failure(529, "Overloaded"),
            Some(CooldownReason::Overloaded)
        );
        assert_eq!(classify_http_failure(400, "Invalid argument"), None);
    }
}
