//! Background worker daemon for `core.bots` collaborative `bot_team_tasks`.
//!
//! Atomically claims eligible `pending` team tasks via PG17 `FOR UPDATE SKIP LOCKED`
//! (skipping tasks whose `payload->>'paused_reason'` is non-empty), executes `to_bot_id`
//! via the configured [`fdbase_mod_bots::BotReplyExecutor`], updates status to
//! `completed`/`failed`, appends the result to `thread_id` when present, and publishes
//! [`SystemEvent::BotActivity`].

use std::sync::Arc;
use std::time::Duration;

use fdbase_mod_bots::domain::{
    DEFAULT_BOT_REPLY_TIMEOUT_SECS, MAX_MESSAGE_CHARS, TEAM_TASK_STATUS_COMPLETED,
    TEAM_TASK_STATUS_FAILED,
};
use fdbase_mod_bots::{BotReplyContext, BotTeamTaskDto};
use fdbase_proto::dto::approvals::{TrustCeiling, TrustCeilingEvaluation};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_BOTS;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::state::RuntimeServices;

/// Default polling interval (in seconds) when no pending team tasks are queued.
pub const DEFAULT_BOT_TEAM_WORKER_POLL_SECS: u64 = 3;
/// Minimum allowed polling interval (in seconds) for the team task worker.
pub const MIN_BOT_TEAM_WORKER_POLL_SECS: u64 = 1;
/// Environment variable overriding the team task worker poll interval in seconds.
pub const ENV_BOT_TEAM_WORKER_POLL_SECS: &str = "FDBASE_BOT_TEAM_WORKER_POLL_SECS";
/// Maximum tasks drained consecutively before yielding back to the poll timer.
const MAX_BURST_TASKS_PER_TICK: usize = 16;

/// Runtime configuration for the background `core.bots` team task worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BotTeamWorkerConfig {
    /// Interval between consecutive polling ticks when the queue is idle (min 1s, default 3s).
    pub poll_interval: Duration,
    /// Per-task execution timeout (defaults to `DEFAULT_BOT_REPLY_TIMEOUT_SECS`).
    pub task_timeout: Duration,
}

impl Default for BotTeamWorkerConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(DEFAULT_BOT_TEAM_WORKER_POLL_SECS),
            task_timeout: Duration::from_secs(DEFAULT_BOT_REPLY_TIMEOUT_SECS),
        }
    }
}

impl BotTeamWorkerConfig {
    /// Loads worker configuration from process environment variables.
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Loads worker configuration using a custom environment lookup function.
    #[must_use]
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let secs = lookup(ENV_BOT_TEAM_WORKER_POLL_SECS)
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|v| v.max(MIN_BOT_TEAM_WORKER_POLL_SECS))
            .unwrap_or(DEFAULT_BOT_TEAM_WORKER_POLL_SECS);
        Self {
            poll_interval: Duration::from_secs(secs),
            task_timeout: Duration::from_secs(DEFAULT_BOT_REPLY_TIMEOUT_SECS),
        }
    }
}

/// Resolves the cross-trust-domain [`TrustCeiling`] propagated into a background team task turn.
///
/// External triggers, webhooks, or delegated team tasks are capped at `Ask` (or stricter if
/// `payload.trust_ceiling` / `payload.held_ceiling` / `payload.trigger_source` specifies `read`
/// or `deny`) so a delegated task can never escalate privileges on a higher-mode target bot.
#[must_use]
pub fn resolve_team_task_trust_ceiling(task: &BotTeamTaskDto) -> TrustCeiling {
    let explicit = task
        .payload
        .get("trust_ceiling")
        .or_else(|| task.payload.get("held_ceiling"))
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| raw.parse::<TrustCeiling>().ok());
    let from_source = task
        .payload
        .get("trigger_source")
        .and_then(serde_json::Value::as_str)
        .map(TrustCeiling::from_trigger_source);
    let base = TrustCeiling::from_trigger_source("team_task");
    let combined = match (explicit, from_source) {
        (Some(a), Some(b)) => a.min_ceiling(b).min_ceiling(base),
        (Some(a), None) => a.min_ceiling(base),
        (None, Some(b)) => b.min_ceiling(base),
        (None, None) => base,
    };
    TrustCeilingEvaluation::evaluate(combined, TrustCeiling::Allow, explicit).effective_ceiling
}

/// Builds a bounded, structured prompt for executing a delegated `bot_team_tasks` item.
#[must_use]
pub fn build_team_task_prompt(task: &BotTeamTaskDto) -> String {
    let mut prompt = format!(
        "你收到一条来自团队协同队列的任务，请直接执行并给出清晰结果：\n\n任务标题：{}\n任务 ID：{}",
        task.title, task.id
    );
    if let Some(from_bot) = task.from_bot_id {
        prompt.push_str(&format!("\n委派来源 Bot ID：{from_bot}"));
    }
    let has_payload = task.payload.as_object().is_some_and(|map| !map.is_empty());
    if has_payload && let Ok(pretty) = serde_json::to_string_pretty(&task.payload) {
        let bounded: String = pretty.chars().take(4_000).collect();
        prompt.push_str(&format!("\n\n任务参数（JSON）：\n```json\n{bounded}\n```"));
    }
    prompt
}

/// Formats a bounded thread message summarizing a finished (completed or failed) team task.
#[must_use]
pub fn format_team_task_thread_message(task_title: &str, ok: bool, body: &str) -> String {
    let header = if ok {
        format!("📋 协同任务「{task_title}」已完成")
    } else {
        format!("⚠️ 协同任务「{task_title}」执行失败")
    };
    let combined = if body.trim().is_empty() {
        header
    } else {
        format!("{header}\n\n{}", body.trim())
    };
    let max_chars = MAX_MESSAGE_CHARS.saturating_sub(64);
    if combined.chars().count() <= max_chars {
        combined
    } else {
        let prefix: String = combined.chars().take(max_chars).collect();
        format!("{prefix}\n\n…（输出过长已截断）")
    }
}

/// Claims and executes at most one eligible pending team task.
///
/// Returns `true` if a task was claimed and processed (caller may immediately poll again),
/// or `false` if no eligible pending task was available (or claiming failed).
pub async fn run_single_bot_team_task_tick(
    services: &RuntimeServices,
    shutdown: &CancellationToken,
    task_timeout: Duration,
) -> bool {
    let task = match services.bots.claim_next_pending_team_task().await {
        Ok(Some(task)) => task,
        Ok(None) => return false,
        Err(err) => {
            tracing::warn!(
                error = format!("{err:#}"),
                "failed claiming next pending bot team task"
            );
            return false;
        }
    };

    execute_claimed_team_task(services, task, shutdown, task_timeout).await;
    true
}

async fn execute_claimed_team_task(
    services: &RuntimeServices,
    task: BotTeamTaskDto,
    shutdown: &CancellationToken,
    task_timeout: Duration,
) {
    let plugin_enabled = match services
        .core
        .plugins
        .is_plugin_enabled(task.org_id, Some(task.space_id), CORE_PLUGIN_BOTS)
        .await
    {
        Ok(enabled) => enabled,
        Err(err) => {
            tracing::warn!(
                task_id = %task.id,
                space_id = %task.space_id,
                error = format!("{err:#}"),
                "failed checking core.bots plugin status for claimed team task"
            );
            false
        }
    };
    if !plugin_enabled {
        finalize_team_task(
            services,
            &task,
            false,
            "当前空间未启用 core.bots 插件，协同任务已终止。".to_string(),
        )
        .await;
        return;
    }

    let (target_bot, allowed_plugins, recent_history) = match services
        .bots
        .load_bot_execution_context_for_task(
            task.org_id,
            task.space_id,
            task.to_bot_id,
            task.thread_id,
        )
        .await
    {
        Ok(ctx) => ctx,
        Err(err) => {
            finalize_team_task(
                services,
                &task,
                false,
                format!("加载目标 Bot 执行上下文失败：{err}"),
            )
            .await;
            return;
        }
    };

    if !target_bot.enabled {
        finalize_team_task(
            services,
            &task,
            false,
            format!(
                "目标 Bot @{} 当前已禁用，无法执行协同任务。",
                target_bot.slug
            ),
        )
        .await;
        return;
    }

    let cancel_token = shutdown.child_token();
    let ctx = BotReplyContext {
        org_id: task.org_id,
        space_id: task.space_id,
        thread_id: task.thread_id.unwrap_or(task.id),
        bot: target_bot.clone(),
        user_prompt: build_team_task_prompt(&task),
        recent_history,
        allowed_plugins,
        reasoning_effort: None,
        sop_graph_json: None,
        acting_user_id: Some(task.created_by),
        model_override: None,
        attachments: Vec::new(),
        cancel_token,
        trust_ceiling: Some(resolve_team_task_trust_ceiling(&task)),
    };

    let executor = services.bots.executor();
    let (ok, result_text) = tokio::select! {
        biased;
        () = shutdown.cancelled() => (
            false,
            "服务器正在关闭，协同任务已中断（可稍后重试）。".to_string(),
        ),
        res = tokio::time::timeout(task_timeout, executor.generate_bot_reply(ctx)) => match res {
            Ok(Ok(reply)) => (true, reply),
            Ok(Err(err)) => (false, format!("执行失败：{err}")),
            Err(_) => (
                false,
                format!("执行超时（超过 {}s 未完成）。", task_timeout.as_secs()),
            ),
        }
    };

    finalize_team_task(services, &task, ok, result_text).await;
}

async fn finalize_team_task(
    services: &RuntimeServices,
    task: &BotTeamTaskDto,
    ok: bool,
    result_text: String,
) {
    let status = if ok {
        TEAM_TASK_STATUS_COMPLETED
    } else {
        TEAM_TASK_STATUS_FAILED
    };
    if let Err(err) = services
        .bots
        .complete_claimed_team_task(
            task.org_id,
            task.space_id,
            task.id,
            status,
            Some(result_text.clone()),
        )
        .await
    {
        tracing::warn!(
            task_id = %task.id,
            space_id = %task.space_id,
            status,
            error = format!("{err:#}"),
            "failed updating claimed bot team task terminal status"
        );
    }

    if let Some(thread_id) = task.thread_id {
        let msg = format_team_task_thread_message(&task.title, ok, &result_text);
        if let Err(err) = services
            .bots
            .append_thread_message(
                task.org_id,
                task.space_id,
                thread_id,
                "bot",
                None,
                Some(task.to_bot_id),
                msg,
                false,
            )
            .await
        {
            tracing::warn!(
                task_id = %task.id,
                %thread_id,
                error = format!("{err:#}"),
                "failed appending team task result message to bot thread"
            );
        }
    }

    services.core.events.publish(SystemEvent::BotActivity {
        org_id: task.org_id,
        space_id: task.space_id,
        thread_id: task.thread_id,
        bot_id: Some(task.to_bot_id),
        action: if ok {
            "team_task_completed".to_string()
        } else {
            "team_task_failed".to_string()
        },
        summary: if ok {
            format!("协同任务「{}」已完成", task.title)
        } else {
            format!("协同任务「{}」执行失败", task.title)
        },
        attention_dot: if ok {
            AttentionDot::Unread
        } else {
            AttentionDot::Failed
        },
    });
}

/// Spawns the background `bot_team_tasks` worker loop, stopping promptly on `shutdown`.
#[must_use]
pub fn spawn_bot_team_worker(
    services: Arc<RuntimeServices>,
    config: BotTeamWorkerConfig,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    let poll_interval = config
        .poll_interval
        .max(Duration::from_secs(MIN_BOT_TEAM_WORKER_POLL_SECS));
    let task_timeout = config.task_timeout;
    tokio::spawn(async move {
        tracing::info!(
            poll_secs = poll_interval.as_secs(),
            "bot team task worker started"
        );
        loop {
            let mut processed = 0usize;
            while processed < MAX_BURST_TASKS_PER_TICK && !shutdown.is_cancelled() {
                if !run_single_bot_team_task_tick(&services, &shutdown, task_timeout).await {
                    break;
                }
                processed += 1;
            }
            tokio::select! {
                () = shutdown.cancelled() => {
                    tracing::info!("bot team task worker shutting down");
                    break;
                }
                () = tokio::time::sleep(poll_interval) => {}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{OrgId, SpaceId, UserId};
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn team_worker_config_defaults_and_clamps_minimum_poll_interval() {
        assert_eq!(
            BotTeamWorkerConfig::default().poll_interval,
            Duration::from_secs(DEFAULT_BOT_TEAM_WORKER_POLL_SECS)
        );
        assert_eq!(
            BotTeamWorkerConfig::from_lookup(|_| None).poll_interval,
            Duration::from_secs(3)
        );
        assert_eq!(
            BotTeamWorkerConfig::from_lookup(|k| {
                (k == ENV_BOT_TEAM_WORKER_POLL_SECS).then(|| "0".to_string())
            })
            .poll_interval,
            Duration::from_secs(MIN_BOT_TEAM_WORKER_POLL_SECS)
        );
        assert_eq!(
            BotTeamWorkerConfig::from_lookup(|k| {
                (k == ENV_BOT_TEAM_WORKER_POLL_SECS).then(|| "10".to_string())
            })
            .poll_interval,
            Duration::from_secs(10)
        );
    }

    #[test]
    fn team_task_prompt_and_thread_message_include_context_and_bound_length() {
        let now = Utc::now();
        let task = BotTeamTaskDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            thread_id: Some(Uuid::new_v4()),
            from_bot_id: Some(Uuid::new_v4()),
            to_bot_id: Uuid::new_v4(),
            title: "生成周报摘要".to_string(),
            payload: json!({ "period": "2026-W12", "focus": "release" }),
            status: "in_progress".to_string(),
            result_text: None,
            created_by: UserId::new(),
            created_at: now,
            updated_at: now,
        };

        let prompt = build_team_task_prompt(&task);
        assert!(prompt.contains("生成周报摘要"));
        assert!(prompt.contains("2026-W12"));
        assert!(prompt.contains("```json"));

        let ok_msg = format_team_task_thread_message(&task.title, true, "一切顺利");
        assert!(ok_msg.contains("已完成"));
        assert!(ok_msg.contains("一切顺利"));

        let huge = "a".repeat(MAX_MESSAGE_CHARS + 500);
        let bounded = format_team_task_thread_message(&task.title, false, &huge);
        assert!(bounded.chars().count() <= MAX_MESSAGE_CHARS);
        assert!(bounded.contains("已截断"));
    }

    #[test]
    fn team_task_trust_ceiling_caps_delegated_and_external_tasks_at_ask_or_stricter() {
        let now = Utc::now();
        let make_task = |payload: serde_json::Value| BotTeamTaskDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            thread_id: None,
            from_bot_id: Some(Uuid::new_v4()),
            to_bot_id: Uuid::new_v4(),
            title: "Delegated task".to_string(),
            payload,
            status: "pending".to_string(),
            result_text: None,
            created_by: UserId::new(),
            created_at: now,
            updated_at: now,
        };

        assert_eq!(
            resolve_team_task_trust_ceiling(&make_task(json!({}))),
            TrustCeiling::Ask
        );
        assert_eq!(
            resolve_team_task_trust_ceiling(&make_task(json!({ "trust_ceiling": "allow" }))),
            TrustCeiling::Ask
        );
        assert_eq!(
            resolve_team_task_trust_ceiling(&make_task(json!({ "trust_ceiling": "read" }))),
            TrustCeiling::Read
        );
        assert_eq!(
            resolve_team_task_trust_ceiling(&make_task(json!({ "trigger_source": "untrusted" }))),
            TrustCeiling::Read
        );
        assert_eq!(
            resolve_team_task_trust_ceiling(&make_task(json!({ "held_ceiling": "deny" }))),
            TrustCeiling::Deny
        );
    }
}
