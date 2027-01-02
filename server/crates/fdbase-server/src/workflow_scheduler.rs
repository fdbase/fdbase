//! Background Cron workflow scheduler daemon, startup orphan recovery, and asynchronous
//! space event dispatcher for Core Plugin `core.workflows`.
//!
//! Mirrors `bot_trigger_scheduler.rs` in L1 (`fdbase-server`) so L3 modules remain strictly
//! isolated (`no-cross-mod-dep`).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::events::{SequencedEvent, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::{OrgId, Principal, SpaceId, WorkflowTriggerKind};
use serde_json::{Value, json};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::routes::workflows::{handle_workflow_pending_approval, publish_workflow_run_event};
use crate::state::RuntimeServices;
use crate::workflow_executor::resolve_system_principal;

/// Default polling interval (in seconds) for due scheduled workflows.
pub const DEFAULT_WORKFLOW_POLL_SECS: u64 = 30;
/// Minimum allowed polling interval (in seconds) for due scheduled workflows.
pub const MIN_WORKFLOW_POLL_SECS: u64 = 5;
/// Environment variable overriding the scheduled workflow poll interval in seconds.
pub const ENV_WORKFLOW_POLL_SECS: &str = "FDBASE_WORKFLOW_SCHEDULER_POLL_SECS";

/// Default staleness threshold (in seconds) for startup orphaned-run recovery.
pub const DEFAULT_WORKFLOW_ORPHAN_STALE_SECS: u64 = 300;
/// Minimum staleness threshold (in seconds) for orphaned-run recovery.
pub const MIN_WORKFLOW_ORPHAN_STALE_SECS: u64 = 10;
/// Environment variable overriding the orphaned-run staleness threshold in seconds.
pub const ENV_WORKFLOW_ORPHAN_STALE_SECS: &str = "FDBASE_WORKFLOW_ORPHAN_STALE_SECS";

/// Runtime configuration for the background `core.workflows` scheduler & orphan recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkflowSchedulerConfig {
    /// Interval between consecutive due-schedule polling ticks (minimum 5s, default 30s).
    pub poll_interval: Duration,
    /// Age threshold in seconds after which stuck `running`/`pending` runs are marked failed on startup.
    pub orphan_stale_after_secs: u64,
}

impl Default for WorkflowSchedulerConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(DEFAULT_WORKFLOW_POLL_SECS),
            orphan_stale_after_secs: DEFAULT_WORKFLOW_ORPHAN_STALE_SECS,
        }
    }
}

impl WorkflowSchedulerConfig {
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
        let poll_secs = lookup(ENV_WORKFLOW_POLL_SECS)
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|v| v.max(MIN_WORKFLOW_POLL_SECS))
            .unwrap_or(DEFAULT_WORKFLOW_POLL_SECS);
        let orphan_secs = lookup(ENV_WORKFLOW_ORPHAN_STALE_SECS)
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|v| v.max(MIN_WORKFLOW_ORPHAN_STALE_SECS))
            .unwrap_or(DEFAULT_WORKFLOW_ORPHAN_STALE_SECS);
        Self {
            poll_interval: Duration::from_secs(poll_secs),
            orphan_stale_after_secs: orphan_secs,
        }
    }
}

/// Runs startup orphan recovery once, then polls due scheduled workflows periodically and
/// listens to `EventBus` for host-level `updater.*` lifecycle events until `shutdown` is cancelled.
pub async fn run_workflow_scheduler_loop(
    services: Arc<RuntimeServices>,
    config: WorkflowSchedulerConfig,
    shutdown: CancellationToken,
) {
    let events_rx = services.core.events.subscribe();
    run_workflow_scheduler_loop_with_rx(services, config, events_rx, shutdown).await;
}

async fn run_workflow_scheduler_loop_with_rx(
    services: Arc<RuntimeServices>,
    config: WorkflowSchedulerConfig,
    mut events_rx: broadcast::Receiver<SequencedEvent>,
    shutdown: CancellationToken,
) {
    match services
        .workflows
        .recover_orphaned_runs(config.orphan_stale_after_secs)
        .await
    {
        Ok(recovered) if recovered > 0 => {
            tracing::warn!(
                recovered_runs = recovered,
                stale_after_secs = config.orphan_stale_after_secs,
                "recovered orphaned workflow runs on startup"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                "workflow startup orphan recovery failed"
            );
        }
    }

    let poll_interval = config
        .poll_interval
        .max(Duration::from_secs(MIN_WORKFLOW_POLL_SECS));
    tracing::info!(
        poll_secs = poll_interval.as_secs(),
        "workflow cron scheduler & system event dispatcher started"
    );

    let mut poll_timer = tokio::time::interval(poll_interval);
    poll_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so the first schedule poll runs after `poll_interval`.
    poll_timer.tick().await;

    loop {
        tokio::select! {
            () = shutdown.cancelled() => {
                tracing::info!("workflow cron scheduler & system event dispatcher shutting down");
                break;
            }
            _ = poll_timer.tick() => {
                let _ = run_single_workflow_schedule_tick(&services, Utc::now()).await;
            }
            recv_res = events_rx.recv() => {
                match recv_res {
                    Ok(sequenced) => {
                        let _ = dispatch_system_event_to_workflows(&services, &sequenced.event).await;
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            skipped,
                            "workflow system-event dispatcher lagged on EventBus; continuing with live stream"
                        );
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        tracing::info!("EventBus closed; continuing schedule polling until shutdown");
                        events_rx = services.core.events.subscribe();
                    }
                }
            }
        }
    }
}

/// Spawns the background `core.workflows` scheduler daemon (with startup orphan recovery and
/// live `EventBus` `updater.*` dispatch), stopping promptly when `shutdown` is cancelled.
#[must_use]
pub fn spawn_workflow_scheduler(
    services: Arc<RuntimeServices>,
    config: WorkflowSchedulerConfig,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    let events_rx = services.core.events.subscribe();
    tokio::spawn(run_workflow_scheduler_loop_with_rx(
        services, config, events_rx, shutdown,
    ))
}

/// Extracts the canonical `updater.*` workflow event name and read-only JSON payload from a
/// [`SystemEvent`]. Returns `None` for non-updater system events so space-scoped events are not
/// double-dispatched.
#[must_use]
pub fn extract_updater_workflow_event(event: &SystemEvent) -> Option<(&'static str, Value)> {
    match event {
        SystemEvent::UpdaterAvailable { .. }
        | SystemEvent::UpdaterDownloading { .. }
        | SystemEvent::UpdaterVerified { .. }
        | SystemEvent::UpdaterCompleted { .. }
        | SystemEvent::UpdaterRolledBack { .. }
        | SystemEvent::UpdaterFailed { .. } => {
            let payload = serde_json::to_value(event).ok()?;
            Some((event.event_type_name(), payload))
        }
        _ => None,
    }
}

/// Dispatches a single host-level [`SystemEvent`] (specifically the 6 read-only ADR-0010
/// `updater.*` events) to all enabled `core.workflows` definitions subscribed to that event name.
///
/// Respects per-space `core.workflows` plugin toggles and resolves each workflow's real author
/// principal without privilege escalation.
pub async fn dispatch_system_event_to_workflows(
    services: &RuntimeServices,
    event: &SystemEvent,
) -> usize {
    let Some((event_type, payload)) = extract_updater_workflow_event(event) else {
        return 0;
    };

    let workflows = match services
        .workflows
        .list_all_enabled_event_workflows(event_type)
        .await
    {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!(
                event_type,
                error = format!("{err:#}"),
                "failed listing enabled event workflows for system event"
            );
            return 0;
        }
    };
    if workflows.is_empty() {
        return 0;
    }

    let mut plugin_cache: HashMap<(OrgId, SpaceId), bool> = HashMap::new();
    let mut triggered_count = 0usize;

    for wf in workflows {
        let key = (wf.org_id, wf.space_id);
        let enabled = match plugin_cache.get(&key).copied() {
            Some(cached) => cached,
            None => {
                let state = match services
                    .core
                    .plugins
                    .is_plugin_enabled(wf.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
                    .await
                {
                    Ok(flag) => flag,
                    Err(err) => {
                        tracing::warn!(
                            org_id = %wf.org_id,
                            space_id = %wf.space_id,
                            event_type,
                            error = format!("{err:#}"),
                            "failed checking core.workflows plugin status for system event; skipping space"
                        );
                        false
                    }
                };
                plugin_cache.insert(key, state);
                state
            }
        };
        if !enabled {
            continue;
        }

        let actor = match resolve_system_principal(&services.core, wf.org_id, wf.created_by).await {
            Ok(p) => p,
            Err(err) => {
                tracing::warn!(
                    workflow_id = %wf.id,
                    event_type,
                    error = format!("{err:#}"),
                    "failed resolving actor principal for system-event workflow"
                );
                continue;
            }
        };

        let input = json!({
            "event_type": event_type,
            "space_id": wf.space_id,
            "payload": payload,
        });
        match services
            .workflows
            .trigger_workflow_system(
                wf.org_id,
                wf.id,
                WorkflowTriggerKind::Event,
                input,
                None,
                Some(&actor),
            )
            .await
        {
            Ok(exec) => match handle_workflow_pending_approval(services, &actor, exec).await {
                Ok(detail) => {
                    publish_workflow_run_event(services, &detail);
                    triggered_count += 1;
                }
                Err(err) => {
                    tracing::warn!(
                        workflow_id = %wf.id,
                        event_type,
                        error = format!("{err:#}"),
                        "failed attaching pending approval for system-event workflow run"
                    );
                }
            },
            Err(err) => {
                tracing::warn!(
                    workflow_id = %wf.id,
                    space_id = %wf.space_id,
                    event_type,
                    error = format!("{err:#}"),
                    "system-event workflow execution failed"
                );
            }
        }
    }

    if triggered_count > 0 {
        tracing::info!(
            event_type,
            triggered_count,
            "dispatched system event to subscribed workflows"
        );
    }
    triggered_count
}

/// Spawns a dedicated `EventBus` listener that dispatches read-only `updater.*` lifecycle events
/// to subscribed `core.workflows` definitions until `shutdown` is cancelled.
///
/// Subscribes synchronously before spawning so callers never race with subsequent `publish()` calls.
#[must_use]
pub fn spawn_system_event_workflow_dispatcher(
    services: Arc<RuntimeServices>,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    let mut rx = services.core.events.subscribe();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = shutdown.cancelled() => break,
                recv_res = rx.recv() => {
                    match recv_res {
                        Ok(sequenced) => {
                            let _ = dispatch_system_event_to_workflows(&services, &sequenced.event).await;
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!(
                                skipped,
                                "system-event workflow dispatcher lagged on EventBus"
                            );
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    })
}

/// Executes a single idempotent polling tick for due scheduled workflows at timestamp `now`.
///
/// - Skips any space where Core Plugin `core.workflows` is disabled (with per-tick cache).
/// - Isolates individual workflow execution errors so one failing workflow never aborts others.
/// - Returns the number of scheduled workflows triggered during this tick.
pub async fn run_single_workflow_schedule_tick(
    services: &RuntimeServices,
    now: DateTime<Utc>,
) -> usize {
    let due = match services.workflows.poll_due_scheduled_workflows(now).await {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                "workflow cron scheduler tick failed polling due definitions"
            );
            return 0;
        }
    };
    if due.is_empty() {
        return 0;
    }

    let mut plugin_cache: HashMap<(OrgId, SpaceId), bool> = HashMap::new();
    let mut triggered_count = 0usize;

    for wf in due {
        let key = (wf.org_id, wf.space_id);
        let enabled = match plugin_cache.get(&key).copied() {
            Some(cached) => cached,
            None => {
                let state = match services
                    .core
                    .plugins
                    .is_plugin_enabled(wf.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
                    .await
                {
                    Ok(flag) => flag,
                    Err(err) => {
                        tracing::warn!(
                            org_id = %wf.org_id,
                            space_id = %wf.space_id,
                            error = format!("{err:#}"),
                            "failed checking core.workflows plugin status during cron tick; skipping space"
                        );
                        false
                    }
                };
                plugin_cache.insert(key, state);
                state
            }
        };
        if !enabled {
            continue;
        }

        let actor = match resolve_system_principal(&services.core, wf.org_id, wf.created_by).await {
            Ok(p) => p,
            Err(err) => {
                tracing::warn!(
                    workflow_id = %wf.id,
                    error = format!("{err:#}"),
                    "failed resolving actor principal for scheduled workflow"
                );
                continue;
            }
        };

        let input = json!({
            "scheduled_at": now.to_rfc3339(),
            "workflow_id": wf.id,
            "workflow_name": wf.name,
        });
        match services
            .workflows
            .trigger_workflow_system(
                wf.org_id,
                wf.id,
                WorkflowTriggerKind::Schedule,
                input,
                None,
                Some(&actor),
            )
            .await
        {
            Ok(exec) => match handle_workflow_pending_approval(services, &actor, exec).await {
                Ok(detail) => {
                    publish_workflow_run_event(services, &detail);
                    triggered_count += 1;
                }
                Err(err) => {
                    tracing::warn!(
                        workflow_id = %wf.id,
                        error = format!("{err:#}"),
                        "failed attaching pending approval for scheduled workflow run"
                    );
                }
            },
            Err(err) => {
                tracing::warn!(
                    workflow_id = %wf.id,
                    space_id = %wf.space_id,
                    error = format!("{err:#}"),
                    "scheduled workflow execution failed"
                );
            }
        }
    }

    if triggered_count > 0 {
        tracing::info!(triggered_count, "workflow cron scheduler tick completed");
    }
    triggered_count
}

/// Asynchronously dispatches matching `core.workflows` event triggers for `space_id` without
/// blocking the calling HTTP mutation handler.
///
/// Immediately exits with zero workflow queries if `core.workflows` is disabled for `space_id`.
/// All errors are isolated and logged via `tracing::warn!`.
pub fn fire_workflow_event_triggers_async(
    services: Arc<RuntimeServices>,
    principal: Principal,
    space_id: SpaceId,
    event_type: &'static str,
    payload: Value,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        match services
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
            .await
        {
            Ok(true) => {}
            Ok(false) => return,
            Err(err) => {
                tracing::warn!(
                    %space_id,
                    event_type,
                    error = format!("{err:#}"),
                    "failed checking core.workflows plugin status before async event dispatch"
                );
                return;
            }
        }

        let workflows = match services
            .workflows
            .list_enabled_event_workflows(principal.org_id, space_id, event_type)
            .await
        {
            Ok(list) => list,
            Err(err) => {
                tracing::warn!(
                    %space_id,
                    event_type,
                    error = format!("{err:#}"),
                    "failed listing event-triggered workflows"
                );
                return;
            }
        };
        if workflows.is_empty() {
            return;
        }

        let mut executed_count = 0usize;
        for wf in workflows {
            let input = json!({
                "event_type": event_type,
                "space_id": space_id,
                "payload": payload,
            });
            match services
                .workflows
                .trigger_workflow_system(
                    principal.org_id,
                    wf.id,
                    WorkflowTriggerKind::Event,
                    input,
                    None,
                    Some(&principal),
                )
                .await
            {
                Ok(exec) => {
                    match handle_workflow_pending_approval(&services, &principal, exec).await {
                        Ok(detail) => {
                            publish_workflow_run_event(&services, &detail);
                            executed_count += 1;
                        }
                        Err(err) => {
                            tracing::warn!(
                                workflow_id = %wf.id,
                                %space_id,
                                event_type,
                                error = format!("{err:#}"),
                                "failed attaching pending approval for event-triggered workflow"
                            );
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(
                        workflow_id = %wf.id,
                        %space_id,
                        event_type,
                        error = format!("{err:#}"),
                        "event-triggered workflow execution failed"
                    );
                }
            }
        }

        if executed_count > 0 {
            tracing::info!(
                %space_id,
                event_type,
                executed_count,
                "dispatched async workflow event triggers"
            );
        }
    })
}

/// Compact helper for dispatching table row mutation events (`tables.row.created` / `tables.row.updated`).
pub fn fire_table_row_workflow_event(
    services: Arc<RuntimeServices>,
    principal: Principal,
    table: &fdbase_proto::dto::tables::TableSummary,
    event_type: &'static str,
    record: &fdbase_proto::dto::tables::TableRecordView,
) -> JoinHandle<()> {
    let payload = json!({
        "table_id": table.id,
        "table_name": table.name,
        "record_id": record.id,
        "data": record.data,
    });
    fire_workflow_event_triggers_async(services, principal, table.space_id, event_type, payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_scheduler_config_defaults_and_clamps_minimums() {
        let def = WorkflowSchedulerConfig::default();
        assert_eq!(def.poll_interval, Duration::from_secs(30));
        assert_eq!(def.orphan_stale_after_secs, 300);

        let clamped = WorkflowSchedulerConfig::from_lookup(|key| match key {
            ENV_WORKFLOW_POLL_SECS => Some("1".to_string()),
            ENV_WORKFLOW_ORPHAN_STALE_SECS => Some("2".to_string()),
            _ => None,
        });
        assert_eq!(
            clamped.poll_interval,
            Duration::from_secs(MIN_WORKFLOW_POLL_SECS)
        );
        assert_eq!(
            clamped.orphan_stale_after_secs,
            MIN_WORKFLOW_ORPHAN_STALE_SECS
        );

        let custom = WorkflowSchedulerConfig::from_lookup(|key| match key {
            ENV_WORKFLOW_POLL_SECS => Some("45".to_string()),
            ENV_WORKFLOW_ORPHAN_STALE_SECS => Some("600".to_string()),
            _ => None,
        });
        assert_eq!(custom.poll_interval, Duration::from_secs(45));
        assert_eq!(custom.orphan_stale_after_secs, 600);
    }

    #[test]
    fn extract_updater_workflow_event_matches_all_six_and_ignores_others() {
        let cases = vec![
            (
                SystemEvent::UpdaterAvailable {
                    target: "server".to_string(),
                    channel: "stable".to_string(),
                    current_version: "1.0.0".to_string(),
                    latest_version: "1.1.0".to_string(),
                    published_at: None,
                    notes_summary: "New release".to_string(),
                },
                "updater.available",
            ),
            (
                SystemEvent::UpdaterDownloading {
                    job_id: "job-1".to_string(),
                    target_version: "1.1.0".to_string(),
                    source_url: "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz".to_string(),
                    size_bytes: Some(2048),
                },
                "updater.downloading",
            ),
            (
                SystemEvent::UpdaterVerified {
                    job_id: "job-1".to_string(),
                    target_version: "1.1.0".to_string(),
                    verified_sha256: "b".repeat(64),
                },
                "updater.verified",
            ),
            (
                SystemEvent::UpdaterCompleted {
                    job_id: "job-1".to_string(),
                    from_version: "1.0.0".to_string(),
                    to_version: "1.1.0".to_string(),
                    duration_ms: 900,
                },
                "updater.completed",
            ),
            (
                SystemEvent::UpdaterRolledBack {
                    job_id: "job-2".to_string(),
                    from_version: "1.1.0".to_string(),
                    to_version: "1.0.0".to_string(),
                    reason: "health probe failed".to_string(),
                    backup_ref: "fdbased.bak".to_string(),
                },
                "updater.rolled_back",
            ),
            (
                SystemEvent::UpdaterFailed {
                    job_id: None,
                    phase: "checking".to_string(),
                    error_code: "check_failed".to_string(),
                    sanitized_message: "manifest unavailable".to_string(),
                },
                "updater.failed",
            ),
        ];

        for (ev, expected_name) in cases {
            let extracted = extract_updater_workflow_event(&ev);
            assert!(
                extracted.is_some(),
                "expected updater event {expected_name} to extract"
            );
            if let Some((name, payload)) = extracted {
                assert_eq!(name, expected_name);
                assert_eq!(payload["type"], expected_name);
            }
        }

        assert!(
            extract_updater_workflow_event(&SystemEvent::Heartbeat {
                timestamp: Utc::now(),
            })
            .is_none()
        );
        assert!(
            extract_updater_workflow_event(&SystemEvent::UpdateAvailable {
                version: "1.1.0".to_string(),
            })
            .is_none()
        );
    }
}
