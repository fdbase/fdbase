//! PG17-native background calendar synchronization worker (`FOR UPDATE SKIP LOCKED`,
//! lease expiration, `429 Retry-After` Full-Jitter backoff, and graceful `CancellationToken` drain).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use fdbase_calendar_sync::{
    CalDavConnector, CalDavCredentials, CalendarConnector, ConnectorCtx, IcsUrlConnector,
    SyncApplyStats, SyncCursor, SyncError, SyncStateStore, compute_backoff_delay,
    run_connector_sync, sanitize_url_for_display,
};
use fdbase_mod_calendar::{ClaimedCalendarSyncJob, PgCalendarSyncStore};
use fdbase_proto::dto::calendar::CalendarSourceKind;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CALENDAR;
use fdbase_proto::{AppError, OrgId, SpaceId};
use rand::Rng as _;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroize as _;

use crate::state::RuntimeServices;

/// Default interval between due-job polling ticks (in seconds).
pub const DEFAULT_CALENDAR_SYNC_POLL_SECS: u64 = 15;
/// Minimum allowed polling interval (in seconds).
pub const MIN_CALENDAR_SYNC_POLL_SECS: u64 = 5;
/// Environment variable overriding the polling interval in seconds.
pub const ENV_CALENDAR_SYNC_POLL_SECS: &str = "FDBASE_CALENDAR_SYNC_POLL_SECS";

/// Default PG17 job lease duration (in seconds).
pub const DEFAULT_CALENDAR_SYNC_LEASE_SECS: i64 = 120;
/// Default number of due calendar jobs claimed per tick.
pub const DEFAULT_CALENDAR_SYNC_BATCH_SIZE: i64 = 8;
/// Default tombstone retention window in days before hard GC.
pub const DEFAULT_TOMBSTONE_RETENTION_DAYS: i64 = 90;
/// Minimum backoff base delay on failure (seconds).
const BACKOFF_BASE_SECS: u64 = 30;
/// Maximum backoff cap on repeated failures (6 hours).
const BACKOFF_MAX_SECS: u64 = 6 * 3_600;
/// Interval between tombstone GC sweeps (6 hours).
const TOMBSTONE_GC_INTERVAL_SECS: u64 = 6 * 3_600;

/// Runtime configuration for the background calendar synchronization worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalendarSyncWorkerConfig {
    pub poll_interval: Duration,
    pub lease_duration_secs: i64,
    pub batch_size: i64,
    pub tombstone_retention_days: i64,
    pub lease_owner: String,
    /// Must stay `false` in production; enabled only in local mock-server tests.
    pub allow_private_network: bool,
}

impl Default for CalendarSyncWorkerConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(DEFAULT_CALENDAR_SYNC_POLL_SECS),
            lease_duration_secs: DEFAULT_CALENDAR_SYNC_LEASE_SECS,
            batch_size: DEFAULT_CALENDAR_SYNC_BATCH_SIZE,
            tombstone_retention_days: DEFAULT_TOMBSTONE_RETENTION_DAYS,
            lease_owner: format!("fdbase-cal-worker-{}", Uuid::new_v4().simple()),
            allow_private_network: false,
        }
    }
}

impl CalendarSyncWorkerConfig {
    /// Loads worker configuration from process environment variables.
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Loads worker configuration using a custom lookup function.
    #[must_use]
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let poll_secs = lookup(ENV_CALENDAR_SYNC_POLL_SECS)
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|v| v.max(MIN_CALENDAR_SYNC_POLL_SECS))
            .unwrap_or(DEFAULT_CALENDAR_SYNC_POLL_SECS);
        Self {
            poll_interval: Duration::from_secs(poll_secs),
            ..Self::default()
        }
    }
}

/// Runs the background PG17 calendar sync loop until `shutdown` is cancelled.
pub async fn run_calendar_sync_worker_loop(
    services: Arc<RuntimeServices>,
    config: CalendarSyncWorkerConfig,
    shutdown: CancellationToken,
) {
    let connector = IcsUrlConnector::new();
    let poll_interval = config
        .poll_interval
        .max(Duration::from_secs(MIN_CALENDAR_SYNC_POLL_SECS));

    tracing::info!(
        poll_secs = poll_interval.as_secs(),
        lease_owner = %config.lease_owner,
        "calendar sync worker started"
    );

    if let Err(err) = services
        .calendar
        .sync_store()
        .seed_missing_poll_jobs()
        .await
    {
        tracing::warn!(
            error = format!("{err:#}"),
            "failed seeding initial calendar sync poll jobs"
        );
    }

    let mut poll_timer = tokio::time::interval(poll_interval);
    poll_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    poll_timer.tick().await;

    let mut gc_timer = tokio::time::interval(Duration::from_secs(TOMBSTONE_GC_INTERVAL_SECS));
    gc_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    gc_timer.tick().await;

    loop {
        tokio::select! {
            () = shutdown.cancelled() => {
                tracing::info!(lease_owner = %config.lease_owner, "calendar sync worker shutting down");
                break;
            }
            _ = poll_timer.tick() => {
                let _ = run_single_calendar_sync_tick(&services, &connector, &config, Utc::now()).await;
            }
            _ = gc_timer.tick() => {
                let cutoff = Utc::now() - ChronoDuration::days(config.tombstone_retention_days.max(1));
                match services.calendar.sync_store().gc_tombstones(cutoff).await {
                    Ok(removed) if removed > 0 => {
                        tracing::info!(removed, "purged expired calendar soft-delete tombstones");
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::warn!(error = %err, "calendar tombstone GC failed");
                    }
                }
            }
        }
    }
}

/// Spawns the background calendar sync worker daemon, stopping cleanly when `shutdown` is cancelled.
#[must_use]
pub fn spawn_calendar_sync_worker(
    services: Arc<RuntimeServices>,
    config: CalendarSyncWorkerConfig,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    tokio::spawn(run_calendar_sync_worker_loop(services, config, shutdown))
}

/// Executes a single claim-and-sync tick at timestamp `now`.
///
/// Uses PG17 `FOR UPDATE SKIP LOCKED` with lease expiration, honors per-space `core.calendar`
/// plugin toggles, isolates per-calendar errors (Stale-while-error), and applies Full-Jitter
/// backoff honoring `429 Retry-After`. Returns the number of jobs processed.
pub async fn run_single_calendar_sync_tick<C>(
    services: &RuntimeServices,
    connector: &C,
    config: &CalendarSyncWorkerConfig,
    now: DateTime<Utc>,
) -> usize
where
    C: CalendarConnector + ?Sized,
{
    let store = services.calendar.sync_store();
    let jobs = match store
        .claim_due_sync_jobs(
            &config.lease_owner,
            config.lease_duration_secs,
            config.batch_size,
            now,
        )
        .await
    {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                "calendar sync tick failed claiming due jobs"
            );
            return 0;
        }
    };
    if jobs.is_empty() {
        return 0;
    }

    let mut plugin_cache: HashMap<(OrgId, SpaceId), bool> = HashMap::new();
    let mut processed = 0usize;

    for job in jobs {
        let key = (job.org_id, job.space_id);
        let enabled = match plugin_cache.get(&key).copied() {
            Some(flag) => flag,
            None => {
                let flag = match services
                    .core
                    .plugins
                    .is_plugin_enabled(job.org_id, Some(job.space_id), CORE_PLUGIN_CALENDAR)
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        tracing::warn!(
                            org_id = %job.org_id,
                            space_id = %job.space_id,
                            error = format!("{err:#}"),
                            "failed checking core.calendar plugin status; deferring sync job"
                        );
                        false
                    }
                };
                plugin_cache.insert(key, flag);
                flag
            }
        };

        if !enabled {
            let defer_until =
                now + ChronoDuration::seconds(i64::from(job.sync_interval_secs.max(60)));
            let _ = store.mark_job_succeeded(job.calendar_id, defer_until).await;
            continue;
        }

        if !matches!(
            job.source_kind,
            CalendarSourceKind::IcsSubscription | CalendarSourceKind::Caldav
        ) {
            let defer_until =
                now + ChronoDuration::seconds(i64::from(job.sync_interval_secs.max(60)));
            let _ = store
                .mark_job_failed(
                    job.calendar_id,
                    &format!(
                        "no active connector registered for source_kind '{}'",
                        job.source_kind
                    ),
                    false,
                    defer_until,
                )
                .await;
            continue;
        }

        let ctx = ConnectorCtx {
            calendar_id: job.calendar_id,
            primary_url: job.sync_url.clone(),
            fallback_urls: job.fallback_urls.clone(),
            default_timezone: job.timezone.clone(),
            allow_private_network: config.allow_private_network,
        };
        let cursor = job.current_cursor();
        let sync_time = Utc::now();

        let sync_result = if job.source_kind == CalendarSourceKind::Caldav {
            run_caldav_sync_job(services, store, &job, &ctx, cursor.as_ref(), sync_time).await
        } else {
            run_connector_sync(connector, store, &ctx, cursor.as_ref(), sync_time).await
        };

        match sync_result {
            Ok((stats, _)) => {
                let next_run =
                    sync_time + ChronoDuration::seconds(i64::from(job.sync_interval_secs.max(60)));
                if let Err(err) = store.mark_job_succeeded(job.calendar_id, next_run).await {
                    tracing::warn!(
                        calendar_id = %job.calendar_id,
                        error = format!("{err:#}"),
                        "failed releasing succeeded calendar sync lease"
                    );
                } else {
                    tracing::debug!(
                        calendar_id = %job.calendar_id,
                        not_modified = stats.not_modified,
                        upserted = stats.upserted,
                        soft_deleted = stats.soft_deleted,
                        item_errors = stats.item_errors,
                        "calendar subscription synced"
                    );
                }
                processed += 1;
            }
            Err(sync_err) => {
                let attempt = u32::try_from(job.attempt.max(0)).unwrap_or(0);
                let jitter: f64 = rand::thread_rng().gen_range(0.0..=1.0);
                let (retry_after, reauth) = match &sync_err {
                    SyncError::RateLimited(dur) => (Some(*dur), false),
                    SyncError::AuthRevoked(_) => (None, true),
                    _ => (None, false),
                };
                let delay = compute_backoff_delay(
                    attempt,
                    retry_after,
                    BACKOFF_BASE_SECS,
                    BACKOFF_MAX_SECS,
                    jitter,
                );
                let next_run = sync_time
                    + ChronoDuration::seconds(i64::try_from(delay.as_secs()).unwrap_or(60));
                let sanitized_url = sanitize_url_for_display(&job.sync_url);
                tracing::warn!(
                    calendar_id = %job.calendar_id,
                    url = %sanitized_url,
                    attempt,
                    backoff_secs = delay.as_secs(),
                    error = %sync_err,
                    "calendar sync failed (stale-while-error retained)"
                );
                if let Err(err) = store
                    .mark_job_failed(job.calendar_id, &sync_err.to_string(), reauth, next_run)
                    .await
                {
                    tracing::warn!(
                        calendar_id = %job.calendar_id,
                        error = format!("{err:#}"),
                        "failed persisting calendar sync error state"
                    );
                }
                processed += 1;
            }
        }
    }

    processed
}

async fn run_caldav_sync_job(
    services: &RuntimeServices,
    store: &PgCalendarSyncStore,
    job: &ClaimedCalendarSyncJob,
    ctx: &ConnectorCtx,
    cursor: Option<&SyncCursor>,
    sync_time: DateTime<Utc>,
) -> Result<(SyncApplyStats, Option<SyncCursor>), SyncError> {
    let secret_id = job
        .sync_secret_id
        .ok_or_else(|| SyncError::AuthRevoked("CalDAV missing Vault secret".into()))?;
    let mut pt = services
        .core
        .secrets
        .get_secret_plaintext(job.org_id, secret_id)
        .await
        .map_err(|e| match e {
            AppError::NotFound(_) => SyncError::AuthRevoked("CalDAV Vault secret missing".into()),
            other => SyncError::Storage(format!("Vault secret error: {other}")),
        })?;
    let parsed = serde_json::from_slice::<CalDavCredentials>(&pt)
        .map_err(|e| SyncError::Storage(format!("corrupt CalDAV secret: {e}")));
    pt.zeroize();
    let known = store
        .load_caldav_known_resources(job.calendar_id)
        .await
        .map_err(|e| SyncError::Storage(e.to_string()))?;
    let conn = CalDavConnector::with_known_resources(parsed?, known);
    run_connector_sync(&conn, store, ctx, cursor, sync_time).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_config_clamps_minimum_poll_interval() {
        let def = CalendarSyncWorkerConfig::default();
        assert_eq!(
            def.poll_interval,
            Duration::from_secs(DEFAULT_CALENDAR_SYNC_POLL_SECS)
        );
        assert!(!def.allow_private_network);

        let clamped = CalendarSyncWorkerConfig::from_lookup(|key| {
            (key == ENV_CALENDAR_SYNC_POLL_SECS).then(|| "1".to_string())
        });
        assert_eq!(
            clamped.poll_interval,
            Duration::from_secs(MIN_CALENDAR_SYNC_POLL_SECS)
        );

        let custom = CalendarSyncWorkerConfig::from_lookup(|key| {
            (key == ENV_CALENDAR_SYNC_POLL_SECS).then(|| "45".to_string())
        });
        assert_eq!(custom.poll_interval, Duration::from_secs(45));
    }
}
