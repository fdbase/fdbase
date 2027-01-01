//! Background Cron workflow scheduler daemon, startup orphan recovery, and asynchronous
//! space event dispatcher for Core Plugin `core.workflows`.
//!
//! Mirrors `bot_trigger_scheduler.rs` in L1 (`fdbase-server`) so L3 modules remain strictly
//! isolated (`no-cross-mod-dep`).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::{OrgId, Principal, SpaceId, WorkflowTriggerKind};
use serde_json::{Value, json};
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

/// Runs startup orphan recovery once, then polls due scheduled workflows periodically until
/// `shutdown` is cancelled.
pub async fn run_workflow_scheduler_loop(
    services: Arc<RuntimeServices>,
    config: WorkflowSchedulerConfig,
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
        "workflow cron scheduler started"
    );

    loop {
        tokio::select! {
            () = shutdown.cancelled() => {
                tracing::info!("workflow cron scheduler shutting down");
                break;
            }
            () = tokio::time::sleep(poll_interval) => {
                let _ = run_single_workflow_schedule_tick(&services, Utc::now()).await;
            }
        }
    }
}

/// Spawns the background `core.workflows` scheduler daemon (with startup orphan recovery),
/// stopping promptly when `shutdown` is cancelled.
#[must_use]
pub fn spawn_workflow_scheduler(
    services: Arc<RuntimeServices>,
    config: WorkflowSchedulerConfig,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    tokio::spawn(run_workflow_scheduler_loop(services, config, shutdown))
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
}
