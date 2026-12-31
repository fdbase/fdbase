//! Background Cron trigger scheduler daemon and asynchronous space event dispatcher for
//! Core Plugin `core.bots`.
//!
//! All cross-module event wiring lives here in `fdbase-server` (L1) so L3 modules remain
//! strictly isolated (`no-cross-mod-dep`).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::plugins::CORE_PLUGIN_BOTS;
use fdbase_proto::{OrgId, Principal, SpaceId};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::state::RuntimeServices;

/// Default polling interval (in seconds) for due Cron bot triggers.
pub const DEFAULT_BOT_TRIGGER_POLL_SECS: u64 = 30;
/// Minimum allowed polling interval (in seconds) for due Cron bot triggers.
pub const MIN_BOT_TRIGGER_POLL_SECS: u64 = 5;
/// Environment variable overriding the Cron trigger poll interval in seconds.
pub const ENV_BOT_TRIGGER_POLL_SECS: &str = "FDBASE_BOT_TRIGGER_POLL_SECS";

/// Runtime configuration for the background `core.bots` Cron trigger scheduler.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BotTriggerSchedulerConfig {
    /// Interval between consecutive Cron polling ticks (minimum 5s, default 30s).
    pub poll_interval: Duration,
}

impl Default for BotTriggerSchedulerConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(DEFAULT_BOT_TRIGGER_POLL_SECS),
        }
    }
}

impl BotTriggerSchedulerConfig {
    /// Loads scheduler configuration from process environment variables.
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Loads scheduler configuration using a custom environment lookup function.
    #[must_use]
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let secs = lookup(ENV_BOT_TRIGGER_POLL_SECS)
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|v| v.max(MIN_BOT_TRIGGER_POLL_SECS))
            .unwrap_or(DEFAULT_BOT_TRIGGER_POLL_SECS);
        Self {
            poll_interval: Duration::from_secs(secs),
        }
    }
}

/// Executes a single idempotent polling tick for due Cron bot triggers at timestamp `now`.
///
/// - Skips any space where Core Plugin `core.bots` is currently disabled.
/// - Isolates individual trigger failures (logged via `tracing::warn!`) so one bad trigger
///   never aborts subsequent triggers or crashes the scheduler loop.
/// - Returns the number of triggers successfully executed during this tick.
pub async fn run_single_bot_trigger_tick(services: &RuntimeServices, now: DateTime<Utc>) -> usize {
    let space_enabled_cache: Arc<tokio::sync::Mutex<HashMap<(OrgId, SpaceId), bool>>> =
        Arc::new(tokio::sync::Mutex::new(HashMap::new()));
    let plugins = services.core.plugins.clone();

    match services
        .bots
        .poll_due_cron_triggers_filtered(now, move |org_id, space_id| {
            let cache = Arc::clone(&space_enabled_cache);
            let plugins = plugins.clone();
            async move {
                if let Some(enabled) = cache.lock().await.get(&(org_id, space_id)).copied() {
                    return enabled;
                }
                let enabled = match plugins
                    .is_plugin_enabled(org_id, Some(space_id), CORE_PLUGIN_BOTS)
                    .await
                {
                    Ok(enabled) => enabled,
                    Err(err) => {
                        tracing::warn!(
                            %org_id,
                            %space_id,
                            error = format!("{err:#}"),
                            "failed checking core.bots plugin status during cron tick; skipping space"
                        );
                        false
                    }
                };
                cache.lock().await.insert((org_id, space_id), enabled);
                enabled
            }
        })
        .await
    {
        Ok(executed) => {
            if !executed.is_empty() {
                tracing::info!(
                    executed_count = executed.len(),
                    "bot trigger cron scheduler tick completed"
                );
            }
            executed.len()
        }
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                "bot trigger cron scheduler tick failed"
            );
            0
        }
    }
}

/// Spawns the 7x24 background Cron trigger scheduler daemon, stopping promptly when `shutdown`
/// is cancelled.
#[must_use]
pub fn spawn_bot_trigger_scheduler(
    services: Arc<RuntimeServices>,
    config: BotTriggerSchedulerConfig,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    let poll_interval = config
        .poll_interval
        .max(Duration::from_secs(MIN_BOT_TRIGGER_POLL_SECS));
    tokio::spawn(async move {
        tracing::info!(
            poll_secs = poll_interval.as_secs(),
            "bot trigger cron scheduler started"
        );
        loop {
            tokio::select! {
                () = shutdown.cancelled() => {
                    tracing::info!("bot trigger cron scheduler shutting down");
                    break;
                }
                () = tokio::time::sleep(poll_interval) => {
                    let _ = run_single_bot_trigger_tick(&services, Utc::now()).await;
                }
            }
        }
    })
}

/// Asynchronously dispatches `core.bots` event triggers for `space_id` without blocking the
/// calling HTTP request handler.
///
/// Immediately exits with zero trigger queries if `core.bots` is disabled for `space_id`.
/// All errors are isolated and logged via `tracing::warn!`.
pub fn fire_bot_event_triggers_async(
    services: Arc<RuntimeServices>,
    principal: Principal,
    space_id: SpaceId,
    event_type: &'static str,
    summary: String,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        match services
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_BOTS)
            .await
        {
            Ok(true) => {}
            Ok(false) => return,
            Err(err) => {
                tracing::warn!(
                    %space_id,
                    event_type,
                    error = format!("{err:#}"),
                    "failed checking core.bots plugin state before async event dispatch"
                );
                return;
            }
        }

        match services
            .bots
            .dispatch_event_triggers(&principal, space_id, event_type, Some(summary))
            .await
        {
            Ok(runs) if !runs.is_empty() => {
                tracing::info!(
                    %space_id,
                    event_type,
                    executed_count = runs.len(),
                    "dispatched async bot event triggers"
                );
            }
            Ok(_) => {}
            Err(err) => {
                tracing::warn!(
                    %space_id,
                    event_type,
                    error = format!("{err:#}"),
                    "async bot event trigger dispatch failed"
                );
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheduler_config_defaults_and_clamps_minimum_poll_interval() {
        assert_eq!(
            BotTriggerSchedulerConfig::default().poll_interval,
            Duration::from_secs(30)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|_| None).poll_interval,
            Duration::from_secs(30)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|_| Some("  ".to_string())).poll_interval,
            Duration::from_secs(30)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|_| Some("not-a-number".to_string()))
                .poll_interval,
            Duration::from_secs(30)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|k| {
                (k == ENV_BOT_TRIGGER_POLL_SECS).then(|| "1".to_string())
            })
            .poll_interval,
            Duration::from_secs(MIN_BOT_TRIGGER_POLL_SECS)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|k| {
                (k == ENV_BOT_TRIGGER_POLL_SECS).then(|| "0".to_string())
            })
            .poll_interval,
            Duration::from_secs(MIN_BOT_TRIGGER_POLL_SECS)
        );
        assert_eq!(
            BotTriggerSchedulerConfig::from_lookup(|k| {
                (k == ENV_BOT_TRIGGER_POLL_SECS).then(|| "45".to_string())
            })
            .poll_interval,
            Duration::from_secs(45)
        );
    }
}
