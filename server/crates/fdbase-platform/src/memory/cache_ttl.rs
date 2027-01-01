//! Five-layer live Prompt Cache TTL engine (`Reported > Setting > Observed > Stated > Unknown`)
//! and break-even rebase economics (zero I/O).
//!
//! # Economics Invariant
//! Keep-warm pings are intentionally disabled (`KEEP_WARM_PING_ENABLED == false`): ~8 pings cost
//! as much as a single compaction rebase. Instead, callers use [`should_rebase_before_expiry`] to
//! decide whether summarizing on the warm prefix before expiry beats paying a cold cache rewrite.

use serde::{Deserialize, Serialize};

/// Keep-warm pings are strictly forbidden by FDBase cache economics (8 pings ≈ 1 compaction).
pub const KEEP_WARM_PING_ENABLED: bool = false;

/// Minimum cached prefix token count before idle pre-expiry compaction rebase can break even.
pub const MIN_REBASE_PREFIX_TOKENS: u64 = 100_000;
/// Assumed summary output token budget in the break-even equation.
pub const REBASE_SUMMARY_OUTPUT_TOKENS: u64 = 8_000;
/// Assumed post-rebase fresh prefix write token budget in the break-even equation.
pub const REBASE_NEW_PREFIX_WRITE_TOKENS: u64 = 50_000;
/// Minimum prefix size required to classify a post-pause call as `Kept`.
pub const MIN_OBSERVED_KEPT_BEFORE_TOKENS: u64 = 50_000;
/// Idle lead window before TTL expiry during which an idle rebase is considered (5 minutes).
pub const IDLE_REBASE_LEAD_SECS: u64 = 300;

/// Default Anthropic ephemeral cache TTL for 5-minute bucket (seconds).
pub const EPHEMERAL_5M_TTL_SECS: u64 = 300;
/// Default Anthropic ephemeral cache TTL for 1-hour bucket (seconds).
pub const EPHEMERAL_1H_TTL_SECS: u64 = 3_600;

const PROMPT_CACHES_JSON: &str = include_str!("prompt_caches.json");

/// Precedence layer that determined a [`CacheTtlResolution`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheTtlSource {
    /// Layer 1: Directly reported by the upstream provider response (e.g. Anthropic `ephemeral_1h`).
    Reported,
    /// Layer 2: Explicit environment or provider configuration override.
    Setting,
    /// Layer 3: Empirically observed from cache hit/miss behavior after an idle pause.
    Observed,
    /// Layer 4: Compiled-in static facts from `prompt_caches.json`.
    Stated,
    /// Layer 5: Unknown — never guessed to be cold.
    Unknown,
}

/// Cache write bucket reported by the upstream provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheBucketKind {
    Ephemeral5m,
    Ephemeral1h,
    Automatic,
}

/// Provider-reported cache write/read bucket counts (Layer 1: `Reported`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportedCacheSignal {
    pub cache_read_tokens: u64,
    pub ephemeral_5m_tokens: u64,
    pub ephemeral_1h_tokens: u64,
    pub is_using_overage: bool,
}

impl ReportedCacheSignal {
    /// Derives the reported TTL and bucket if the provider explicitly populated a write bucket.
    #[must_use]
    pub const fn resolve_ttl(&self) -> Option<(u64, CacheBucketKind)> {
        if self.ephemeral_1h_tokens > 0 {
            Some((EPHEMERAL_1H_TTL_SECS, CacheBucketKind::Ephemeral1h))
        } else if self.ephemeral_5m_tokens > 0 {
            Some((EPHEMERAL_5M_TTL_SECS, CacheBucketKind::Ephemeral5m))
        } else {
            None
        }
    }
}

/// Empirical classification of a post-pause call's cache behavior (Layer 3: `Observed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheObservationVerdict {
    /// Prefix remained warm across the pause (`before >= 50K` and uncached miss `<= 1/4`).
    Kept,
    /// Same prefix produced `cache_read == 0`, proving the cache expired during the pause.
    Gone,
    /// Sample was too small or prefix changed; no TTL inference can be made.
    Inconclusive,
}

/// Single post-pause observation used to bound empirical cache TTL.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachePauseSample {
    /// Prefix token size on the previous turn before the pause.
    pub before_tokens: u64,
    /// Cache read tokens reported on the first call after the pause.
    pub cache_read_tokens: u64,
    /// Elapsed idle seconds between the previous call and this call.
    pub idle_secs: u64,
    /// Whether the prompt prefix hash was byte-identical across the pause.
    pub same_prefix: bool,
}

/// Accumulated empirical bounds for Layer 3 (`Observed`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservedCacheTtl {
    /// Longest idle pause where the cache was observed `Kept`.
    pub kept_lower_bound_secs: Option<u64>,
    /// Shortest idle pause where the cache was observed `Gone`.
    pub gone_upper_bound_secs: Option<u64>,
}

impl ObservedCacheTtl {
    /// Classifies `sample` and updates the empirical lower/upper TTL bounds.
    pub fn record_sample(&mut self, sample: CachePauseSample) -> CacheObservationVerdict {
        let verdict = classify_pause_sample(sample);
        match verdict {
            CacheObservationVerdict::Kept => {
                self.kept_lower_bound_secs = Some(
                    self.kept_lower_bound_secs
                        .map_or(sample.idle_secs, |prev| prev.max(sample.idle_secs)),
                );
            }
            CacheObservationVerdict::Gone => {
                self.gone_upper_bound_secs = Some(
                    self.gone_upper_bound_secs
                        .map_or(sample.idle_secs, |prev| prev.min(sample.idle_secs)),
                );
            }
            CacheObservationVerdict::Inconclusive => {}
        }
        verdict
    }

    /// Returns the conservative observed TTL estimate in seconds, if any bound was recorded.
    ///
    /// When both `kept_lower_bound_secs` and `gone_upper_bound_secs` exist and are ordered,
    /// returns `kept_lower_bound_secs` so pre-expiry decisions stay conservative.
    #[must_use]
    pub const fn estimated_ttl_secs(&self) -> Option<u64> {
        match (self.kept_lower_bound_secs, self.gone_upper_bound_secs) {
            (Some(kept), Some(gone)) if kept <= gone => Some(kept),
            (Some(kept), Some(_)) => Some(kept),
            (Some(kept), None) => Some(kept),
            (None, Some(gone)) => Some(gone),
            (None, None) => None,
        }
    }
}

/// Static fact entry loaded from `prompt_caches.json` (Layer 4: `Stated`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatedCacheFact {
    pub provider: String,
    pub model_prefix: String,
    pub default_ttl_secs: u64,
    pub extended_ttl_secs: Option<u64>,
    pub read_cost_multiplier: f64,
    pub write_cost_multiplier: f64,
    pub output_cost_multiplier: f64,
}

#[derive(Debug, Deserialize)]
struct PromptCachesCatalog {
    models: Vec<StatedCacheFact>,
}

/// Resolved cache TTL with provenance layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheTtlResolution {
    pub ttl_secs: Option<u64>,
    pub source: CacheTtlSource,
    pub bucket: Option<CacheBucketKind>,
}

impl CacheTtlResolution {
    /// Returns `true` only when TTL is known AND `idle_secs >= ttl_secs`.
    ///
    /// When `source == CacheTtlSource::Unknown`, this ALWAYS returns `false` — never guess cold.
    #[must_use]
    pub const fn is_definitely_cold(&self, idle_secs: u64) -> bool {
        match (self.source, self.ttl_secs) {
            (CacheTtlSource::Unknown, _) | (_, None) => false,
            (_, Some(ttl)) => idle_secs >= ttl,
        }
    }

    /// Returns `true` when the cache is within `IDLE_REBASE_LEAD_SECS` (5 minutes) of expiry
    /// while still warm (eligible for an idle pre-expiry rebase).
    #[must_use]
    pub const fn in_pre_expiry_window(&self, idle_secs: u64) -> bool {
        match (self.source, self.ttl_secs) {
            (CacheTtlSource::Unknown, _) | (_, None) => false,
            (_, Some(ttl)) => {
                if idle_secs >= ttl {
                    return false;
                }
                let remaining = ttl - idle_secs;
                remaining <= IDLE_REBASE_LEAD_SECS
            }
        }
    }
}

/// Relative token pricing multipliers used by the break-even rebase formula.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CachePricingRates {
    /// Cached prefix read price relative to base input token price (e.g. `0.1` or `0.05`).
    pub read_rate: f64,
    /// Cache write price relative to base input token price (e.g. `1.25` or `1.0`).
    pub write_rate: f64,
    /// Output token price relative to base input token price (e.g. `5.0`).
    pub output_rate: f64,
}

impl Default for CachePricingRates {
    fn default() -> Self {
        Self {
            read_rate: 0.1,
            write_rate: 1.25,
            output_rate: 5.0,
        }
    }
}

/// Inputs to the five-layer [`resolve_cache_ttl`] engine.
#[derive(Debug, Default, Clone)]
pub struct CacheTtlInputs<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub reported: Option<ReportedCacheSignal>,
    pub setting_ttl_secs: Option<u64>,
    pub observed: Option<ObservedCacheTtl>,
}

/// Classifies a single post-pause call sample into `Kept`, `Gone`, or `Inconclusive`.
///
/// Rules:
/// - `same_prefix && cache_read_tokens == 0` -> `Gone`
/// - `before_tokens >= 50_000` and missed tokens `<= before_tokens / 4` -> `Kept`
/// - otherwise -> `Inconclusive`
#[must_use]
pub const fn classify_pause_sample(sample: CachePauseSample) -> CacheObservationVerdict {
    if sample.same_prefix && sample.cache_read_tokens == 0 && sample.before_tokens > 0 {
        return CacheObservationVerdict::Gone;
    }
    if sample.before_tokens >= MIN_OBSERVED_KEPT_BEFORE_TOKENS {
        let missed = sample
            .before_tokens
            .saturating_sub(sample.cache_read_tokens);
        if missed.saturating_mul(4) <= sample.before_tokens {
            return CacheObservationVerdict::Kept;
        }
    }
    CacheObservationVerdict::Inconclusive
}

/// Looks up the compiled-in `prompt_caches.json` static fact for `(provider, model)`.
#[must_use]
pub fn lookup_stated_cache_fact(provider: &str, model: &str) -> Option<StatedCacheFact> {
    let catalog: PromptCachesCatalog = serde_json::from_str(PROMPT_CACHES_JSON).ok()?;
    let norm_provider = provider.trim().to_ascii_lowercase();
    let norm_model = model.trim().to_ascii_lowercase();

    catalog.models.into_iter().find(|entry| {
        let provider_ok = norm_provider.is_empty()
            || entry.provider == norm_provider
            || (norm_provider == "openai_compatible" && entry.provider == "openai");
        provider_ok && norm_model.starts_with(&entry.model_prefix)
    })
}

/// Resolves cache TTL strictly in the 5-layer priority order:
/// `Reported > Setting > Observed > Stated > Unknown`.
#[must_use]
pub fn resolve_cache_ttl(inputs: &CacheTtlInputs<'_>) -> CacheTtlResolution {
    // 1. Reported
    if let Some((ttl_secs, bucket)) = inputs.reported.and_then(|r| r.resolve_ttl()) {
        return CacheTtlResolution {
            ttl_secs: Some(ttl_secs),
            source: CacheTtlSource::Reported,
            bucket: Some(bucket),
        };
    }

    // 2. Setting
    if let Some(ttl_secs) = inputs.setting_ttl_secs.filter(|&s| s > 0) {
        let bucket = match ttl_secs {
            EPHEMERAL_1H_TTL_SECS => Some(CacheBucketKind::Ephemeral1h),
            EPHEMERAL_5M_TTL_SECS => Some(CacheBucketKind::Ephemeral5m),
            _ => Some(CacheBucketKind::Automatic),
        };
        return CacheTtlResolution {
            ttl_secs: Some(ttl_secs),
            source: CacheTtlSource::Setting,
            bucket,
        };
    }

    // 3. Observed
    if let Some(ttl_secs) = inputs
        .observed
        .and_then(|obs| obs.estimated_ttl_secs())
        .filter(|&s| s > 0)
    {
        return CacheTtlResolution {
            ttl_secs: Some(ttl_secs),
            source: CacheTtlSource::Observed,
            bucket: Some(CacheBucketKind::Automatic),
        };
    }

    // 4. Stated
    if let Some(fact) = lookup_stated_cache_fact(inputs.provider, inputs.model) {
        return CacheTtlResolution {
            ttl_secs: Some(fact.default_ttl_secs),
            source: CacheTtlSource::Stated,
            bucket: Some(CacheBucketKind::Automatic),
        };
    }

    // 5. Unknown — never guess cold.
    CacheTtlResolution {
        ttl_secs: None,
        source: CacheTtlSource::Unknown,
        bucket: None,
    }
}

/// Evaluates the break-even rebase formula:
/// `size * read + 8K * output + 50K * write <= size * write` with hard floor `size >= 100K`.
#[must_use]
pub fn should_rebase_before_expiry(prefix_tokens: u64, rates: CachePricingRates) -> bool {
    if prefix_tokens < MIN_REBASE_PREFIX_TOKENS {
        return false;
    }
    if !rates.read_rate.is_finite()
        || !rates.write_rate.is_finite()
        || !rates.output_rate.is_finite()
        || rates.write_rate <= 0.0
    {
        return false;
    }

    let size = prefix_tokens as f64;
    let rebase_cost = size * rates.read_rate
        + (REBASE_SUMMARY_OUTPUT_TOKENS as f64) * rates.output_rate
        + (REBASE_NEW_PREFIX_WRITE_TOKENS as f64) * rates.write_rate;
    let cold_rewrite_cost = size * rates.write_rate;
    rebase_cost <= cold_rewrite_cost
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn five_layer_precedence_orders_reported_setting_observed_stated_unknown() {
        let mut observed = ObservedCacheTtl::default();
        observed.record_sample(CachePauseSample {
            before_tokens: 60_000,
            cache_read_tokens: 55_000,
            idle_secs: 420,
            same_prefix: true,
        });

        // Layer 1: Reported beats Setting, Observed, and Stated.
        let r1 = resolve_cache_ttl(&CacheTtlInputs {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            reported: Some(ReportedCacheSignal {
                cache_read_tokens: 0,
                ephemeral_5m_tokens: 0,
                ephemeral_1h_tokens: 12_000,
                is_using_overage: false,
            }),
            setting_ttl_secs: Some(600),
            observed: Some(observed),
        });
        assert_eq!(r1.source, CacheTtlSource::Reported);
        assert_eq!(r1.ttl_secs, Some(3_600));
        assert_eq!(r1.bucket, Some(CacheBucketKind::Ephemeral1h));

        // Layer 2: Setting beats Observed and Stated.
        let r2 = resolve_cache_ttl(&CacheTtlInputs {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            reported: None,
            setting_ttl_secs: Some(900),
            observed: Some(observed),
        });
        assert_eq!(r2.source, CacheTtlSource::Setting);
        assert_eq!(r2.ttl_secs, Some(900));

        // Layer 3: Observed beats Stated.
        let r3 = resolve_cache_ttl(&CacheTtlInputs {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            reported: None,
            setting_ttl_secs: None,
            observed: Some(observed),
        });
        assert_eq!(r3.source, CacheTtlSource::Observed);
        assert_eq!(r3.ttl_secs, Some(420));

        // Layer 4: Stated from compiled prompt_caches.json.
        let r4 = resolve_cache_ttl(&CacheTtlInputs {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            reported: None,
            setting_ttl_secs: None,
            observed: None,
        });
        assert_eq!(r4.source, CacheTtlSource::Stated);
        assert_eq!(r4.ttl_secs, Some(300));

        // Layer 5: Unknown never guesses cold.
        let r5 = resolve_cache_ttl(&CacheTtlInputs {
            provider: "custom",
            model: "mystery-model-1",
            reported: None,
            setting_ttl_secs: None,
            observed: None,
        });
        assert_eq!(r5.source, CacheTtlSource::Unknown);
        assert_eq!(r5.ttl_secs, None);
        assert!(!r5.is_definitely_cold(999_999));
        assert!(!r5.in_pre_expiry_window(250));
    }

    #[test]
    fn observed_classifier_distinguishes_kept_gone_and_inconclusive() {
        // Kept: before >= 50K and miss <= 1/4 (10K / 60K = 16.7% <= 25%).
        assert_eq!(
            classify_pause_sample(CachePauseSample {
                before_tokens: 60_000,
                cache_read_tokens: 50_000,
                idle_secs: 240,
                same_prefix: true,
            }),
            CacheObservationVerdict::Kept
        );

        // Gone: same prefix and read == 0.
        assert_eq!(
            classify_pause_sample(CachePauseSample {
                before_tokens: 60_000,
                cache_read_tokens: 0,
                idle_secs: 400,
                same_prefix: true,
            }),
            CacheObservationVerdict::Gone
        );

        // Inconclusive: before < 50K and non-zero read.
        assert_eq!(
            classify_pause_sample(CachePauseSample {
                before_tokens: 20_000,
                cache_read_tokens: 18_000,
                idle_secs: 120,
                same_prefix: true,
            }),
            CacheObservationVerdict::Inconclusive
        );
    }

    #[test]
    fn breakeven_rebase_formula_enforces_100k_floor_and_cost_inequality() {
        let anthropic = CachePricingRates {
            read_rate: 0.1,
            write_rate: 1.25,
            output_rate: 5.0,
        };
        const {
            assert!(!KEEP_WARM_PING_ENABLED);
        }

        // Below 100K floor -> never rebase.
        assert!(!should_rebase_before_expiry(99_999, anthropic));
        // At 100K: 100K*0.1 + 8K*5 + 50K*1.25 = 10K + 40K + 62.5K = 112.5K <= 125K -> true.
        assert!(should_rebase_before_expiry(100_000, anthropic));

        // High output multiplier where 100K does not break even, but 250K does.
        let expensive_output = CachePricingRates {
            read_rate: 0.1,
            write_rate: 1.0,
            output_rate: 20.0,
        };
        assert!(!should_rebase_before_expiry(100_000, expensive_output));
        assert!(should_rebase_before_expiry(250_000, expensive_output));
    }
}
