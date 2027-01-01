//! Pure-Rust model/harness fallback router and local usage limits/ledger services.

use std::collections::HashSet;
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::discovery::home_dir_fallback;
use crate::fallback::{FallbackProfile, FallbackRouter, ProfileHealthSnapshot};
use crate::ipc::IpcAppState;
use crate::services::{ServiceError, ServiceResult};
use crate::usage_limits::{ProviderUsageSnapshot, UsageLedgerRecord};

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum SetFallbackProfilesRequest {
    Wrapped { profiles: Vec<FallbackProfile> },
    List(Vec<FallbackProfile>),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearFallbackHealthRequest {
    #[serde(alias = "profile_id")]
    pub profile_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordUsageRequest {
    #[serde(default, alias = "ts_ms")]
    pub ts_ms: Option<i64>,
    pub provider: String,
    #[serde(default, alias = "profile_id")]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, alias = "billing_mode")]
    pub billing_mode: Option<String>,
    #[serde(default, alias = "input_tokens")]
    pub input_tokens: u64,
    #[serde(default, alias = "output_tokens")]
    pub output_tokens: u64,
    #[serde(default, alias = "cache_read_tokens")]
    pub cache_read_tokens: u64,
    #[serde(default, alias = "cache_write_tokens")]
    pub cache_write_tokens: u64,
    #[serde(default, alias = "cost_usd")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackStatusSnapshot {
    pub profiles: Vec<ProfileHealthSnapshot>,
    pub primary_profile_id: Option<String>,
}

fn contains_secret_like_token(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "sk-ant-",
        "sk-",
        "ghp_",
        "github_pat_",
        "xoxb-",
        "bearer ",
        "api_key=",
        "apikey=",
        "token=",
        "password=",
        "secret=",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

/// Validates fallback profile entries, rejecting control chars, duplicate IDs, and raw secrets.
pub fn validate_fallback_profiles(profiles: &[FallbackProfile]) -> Result<(), String> {
    let mut seen_ids = HashSet::with_capacity(profiles.len());
    for (idx, profile) in profiles.iter().enumerate() {
        let id = profile.id.trim();
        if id.is_empty() || id.len() > 64 || id.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile[{idx}] has invalid or empty id"));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("duplicate fallback profile id '{id}'"));
        }
        let engine = profile.engine.trim();
        if engine.is_empty() || engine.len() > 64 || engine.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile '{id}' has invalid or empty engine"));
        }
        let label = profile.label.trim();
        if label.is_empty() || label.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("profile '{id}' has invalid or empty label"));
        }
        if let Ok(serialized) = serde_json::to_string(profile)
            && contains_secret_like_token(&serialized)
        {
            return Err(format!(
                "profile '{id}' must not contain raw secrets or credentials"
            ));
        }
    }
    Ok(())
}

/// Returns current fallback router profile health snapshot and active primary profile ID.
pub async fn get_fallback_status(state: &Arc<IpcAppState>) -> FallbackStatusSnapshot {
    let guard = state.fallback_router.read().await;
    let now = Utc::now();
    FallbackStatusSnapshot {
        profiles: guard.status_snapshot(now),
        primary_profile_id: guard.select_primary(now).map(|p| p.id.clone()),
    }
}

/// Validates and replaces the active fallback router profile list.
pub async fn set_fallback_profiles(
    state: &Arc<IpcAppState>,
    req: SetFallbackProfilesRequest,
) -> ServiceResult<FallbackStatusSnapshot> {
    let profiles = match req {
        SetFallbackProfilesRequest::Wrapped { profiles } => profiles,
        SetFallbackProfilesRequest::List(profiles) => profiles,
    };
    if let Err(msg) = validate_fallback_profiles(&profiles) {
        return Err(ServiceError::bad_request(msg));
    }
    let now = Utc::now();
    let (profiles, primary_profile_id) = {
        let mut guard = state.fallback_router.write().await;
        let store = guard.store().clone();
        let policy = guard.policy().clone();
        *guard = FallbackRouter::new(profiles, store, policy);
        (
            guard.status_snapshot(now),
            guard.select_primary(now).map(|p| p.id.clone()),
        )
    };
    Ok(FallbackStatusSnapshot {
        profiles,
        primary_profile_id,
    })
}

/// Clears cooldown/unhealthy status on a specific fallback router profile.
pub async fn clear_fallback_health(
    state: &Arc<IpcAppState>,
    profile_id: &str,
) -> ServiceResult<bool> {
    let clean = profile_id.trim();
    if clean.is_empty() || clean.len() > 64 {
        return Err(ServiceError::bad_request(
            "profileId must be a non-empty string",
        ));
    }
    let res = {
        let guard = state.fallback_router.read().await;
        guard.clear_profile_health(clean)
    };
    res.map_err(ServiceError::from_phase1_edge_error)
}

/// Collects local CLI/LLM provider usage limits and ledger snapshots on the blocking pool.
pub async fn get_usage_limits(
    state: &Arc<IpcAppState>,
) -> ServiceResult<Vec<ProviderUsageSnapshot>> {
    let collector = state.usage_collector.clone();
    tokio::task::spawn_blocking(move || {
        let home = home_dir_fallback();
        collector.collect_all(home.as_deref(), Utc::now())
    })
    .await
    .map_err(|err| ServiceError::internal(format!("usage collection failed: {err}")))
}

/// Validates and records a token usage ledger entry on the blocking pool.
pub async fn record_usage(state: &Arc<IpcAppState>, req: RecordUsageRequest) -> ServiceResult<()> {
    let provider = req.provider.trim().to_string();
    if provider.is_empty() || provider.len() > 64 || provider.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(ServiceError::bad_request(
            "provider must be a non-empty valid identifier",
        ));
    }
    if let Some(cost) = req.cost_usd
        && (!cost.is_finite() || cost < 0.0)
    {
        return Err(ServiceError::bad_request(
            "costUsd must be a finite non-negative number",
        ));
    }
    let record = UsageLedgerRecord {
        ts_ms: req.ts_ms.unwrap_or_else(|| Utc::now().timestamp_millis()),
        provider,
        profile_id: req.profile_id,
        model: req.model,
        billing_mode: req.billing_mode,
        input_tokens: req.input_tokens,
        output_tokens: req.output_tokens,
        cache_read_tokens: req.cache_read_tokens,
        cache_write_tokens: req.cache_write_tokens,
        cost_usd: req.cost_usd,
    };
    let ledger = state.usage_ledger.clone();
    match tokio::task::spawn_blocking(move || ledger.record(&record)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => Err(ServiceError::from_phase1_edge_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "usage record task failed: {err}"
        ))),
    }
}
