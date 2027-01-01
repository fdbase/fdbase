//! Asynchronous Event Box seat scheduler, 4-state `WorkPhase`, 5-minute Watchdog,
//! 1-line Work Capsule summary, and automatic completion report delivery (C9).

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

/// Watchdog sweep cadence (5 minutes).
pub const WATCHDOG_INTERVAL_SECS: i64 = 5 * 60;
/// Repeated identical tool+output calls in `Turn` phase before looping alert.
pub const WATCHDOG_LOOPING_THRESHOLD: u32 = 6;
/// Consecutive tool/step failures in `Turn` phase before failing alert.
pub const WATCHDOG_FAILING_THRESHOLD: u32 = 5;
/// Active quiet duration (60 minutes, excluding host sleep) before quiet alert.
pub const WATCHDOG_QUIET_SECS: i64 = 60 * 60;
/// Pending user approval reminder window (2 hours).
pub const WATCHDOG_APPROVAL_REMINDER_SECS: i64 = 2 * 60 * 60;
/// `Settling` phase deadline (15 minutes) before failing with `NoReport`.
pub const WATCHDOG_SETTLE_DEADLINE_SECS: i64 = 15 * 60;
/// Cold archive age for delivered terminal work tasks (7 days).
pub const WORK_TASK_ARCHIVE_DAYS: i64 = 7;

/// Four-state asynchronous work thread phase (Playbook §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkPhase {
    Turn,
    Background,
    AwaitingUser,
    AwaitingExternal,
    Settling,
}

impl WorkPhase {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Turn => "turn",
            Self::Background => "background",
            Self::AwaitingUser => "awaiting_user",
            Self::AwaitingExternal => "awaiting_external",
            Self::Settling => "settling",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "turn" => Ok(Self::Turn),
            "background" => Ok(Self::Background),
            "awaiting_user" => Ok(Self::AwaitingUser),
            "awaiting_external" => Ok(Self::AwaitingExternal),
            "settling" => Ok(Self::Settling),
            other => Err(AppError::Internal(format!("invalid work phase: {other}"))),
        }
    }

    /// Waiting on an external party releases the concurrency seat (`false`); active turns,
    /// background processes, settling, and user approvals retain their seat.
    #[must_use]
    pub const fn occupies_seat(self) -> bool {
        !matches!(self, Self::AwaitingExternal)
    }
}

/// Who stopped a work task (enforces user sovereignty: bots cannot restart user-stopped tasks).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StoppedBy {
    User,
    Bot,
    System,
    Watchdog,
}

impl StoppedBy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Bot => "bot",
            Self::System => "system",
            Self::Watchdog => "watchdog",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "user" => Ok(Self::User),
            "bot" => Ok(Self::Bot),
            "system" => Ok(Self::System),
            "watchdog" => Ok(Self::Watchdog),
            other => Err(AppError::Internal(format!("invalid stopped_by: {other}"))),
        }
    }
}

/// Who authored a task's title (enforces user sovereignty: bots cannot overwrite user-edited titles).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TitleBy {
    User,
    Bot,
}

impl TitleBy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Bot => "bot",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "user" => Ok(Self::User),
            "bot" => Ok(Self::Bot),
            other => Err(AppError::Internal(format!("invalid title_by: {other}"))),
        }
    }
}

/// Persisted asynchronous Event Box work task record (`bot_team_tasks`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkTaskRecord {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub thread_id: Option<Uuid>,
    pub from_bot_id: Option<Uuid>,
    pub to_bot_id: Uuid,
    pub title: String,
    pub title_by: TitleBy,
    pub payload: Value,
    pub status: String,
    pub phase: WorkPhase,
    pub after_task_id: Option<Uuid>,
    pub worktree_branch: Option<String>,
    pub stopped_by: Option<StoppedBy>,
    pub source_plan_id: Option<Uuid>,
    pub result_text: Option<String>,
    pub report_delivered_at: Option<DateTime<Utc>>,
    pub archived_at: Option<DateTime<Utc>>,
    pub last_activity_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Observed runtime signals inspected on each 5-minute Watchdog sweep.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WatchdogSignals {
    pub repeated_same_tool_outputs: u32,
    pub consecutive_failures: u32,
    pub active_quiet_secs: i64,
    pub awaiting_user_secs: i64,
    pub settling_secs: i64,
}

/// Deterministic decision produced by the 5-minute Watchdog evaluator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchdogAction {
    Healthy,
    WarnLooping,
    WarnFailing,
    WarnQuiet,
    RemindPendingApproval,
    FailNoReport,
}

/// Compact 1-line Work Capsule summary displayed above the composer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkCapsuleSummary {
    pub pending_approvals: usize,
    pub running_count: usize,
    pub queued_count: usize,
    pub undelivered_reports: usize,
    pub active_task_title: Option<String>,
    pub headline: String,
}

/// Automatic completion report payload emitted to main chat (and replayed on restart).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkCompletionReport {
    pub task_id: Uuid,
    pub space_id: SpaceId,
    pub thread_id: Option<Uuid>,
    pub bot_id: Uuid,
    pub title: String,
    pub status: String,
    pub summary: String,
    pub worktree_branch: Option<String>,
    pub source_plan_id: Option<Uuid>,
}

/// Pure Event Box seat scheduler: returns ordered IDs of pending tasks eligible to start now.
#[must_use]
pub fn schedule_runnable_tasks(tasks: &[WorkTaskRecord], max_concurrent_tasks: usize) -> Vec<Uuid> {
    let cap = max_concurrent_tasks.max(1);
    let occupied = tasks
        .iter()
        .filter(|t| t.status == "running" && t.phase.occupies_seat())
        .count();
    let mut available_seats = cap.saturating_sub(occupied);
    if available_seats == 0 {
        return Vec::new();
    }

    let status_by_id: HashMap<Uuid, &str> =
        tasks.iter().map(|t| (t.id, t.status.as_str())).collect();
    let mut runnable = Vec::new();
    for task in tasks {
        if available_seats == 0 {
            break;
        }
        if task.status != "pending" || task.stopped_by == Some(StoppedBy::User) {
            continue;
        }
        if let Some(dep_id) = task.after_task_id
            && status_by_id.get(&dep_id).copied() != Some("completed")
        {
            continue;
        }
        runnable.push(task.id);
        available_seats = available_seats.saturating_sub(1);
    }
    runnable
}

/// Evaluates 5-minute Watchdog health for an active work task according to its `WorkPhase`.
#[must_use]
pub fn evaluate_watchdog(phase: WorkPhase, signals: WatchdogSignals) -> WatchdogAction {
    match phase {
        WorkPhase::Turn => {
            if signals.repeated_same_tool_outputs >= WATCHDOG_LOOPING_THRESHOLD {
                WatchdogAction::WarnLooping
            } else if signals.consecutive_failures >= WATCHDOG_FAILING_THRESHOLD {
                WatchdogAction::WarnFailing
            } else if signals.active_quiet_secs >= WATCHDOG_QUIET_SECS {
                WatchdogAction::WarnQuiet
            } else {
                WatchdogAction::Healthy
            }
        }
        WorkPhase::Background | WorkPhase::AwaitingExternal => WatchdogAction::Healthy,
        WorkPhase::AwaitingUser => {
            if signals.awaiting_user_secs >= WATCHDOG_APPROVAL_REMINDER_SECS {
                WatchdogAction::RemindPendingApproval
            } else {
                WatchdogAction::Healthy
            }
        }
        WorkPhase::Settling => {
            if signals.settling_secs >= WATCHDOG_SETTLE_DEADLINE_SECS {
                WatchdogAction::FailNoReport
            } else {
                WatchdogAction::Healthy
            }
        }
    }
}

/// Returns `true` when a delivered terminal task has aged past the 7-day cold archive threshold.
#[must_use]
pub fn should_archive_task(task: &WorkTaskRecord, now: DateTime<Utc>) -> bool {
    let is_terminal = matches!(task.status.as_str(), "completed" | "failed" | "stopped");
    is_terminal
        && task.archived_at.is_none()
        && task.report_delivered_at.is_some()
        && now.signed_duration_since(task.updated_at) >= Duration::days(WORK_TASK_ARCHIVE_DAYS)
}

/// Builds automatic completion reports for all terminal tasks whose report has not yet been
/// delivered (used both on immediate completion and server restart catch-up).
#[must_use]
pub fn collect_undelivered_reports(tasks: &[WorkTaskRecord]) -> Vec<WorkCompletionReport> {
    tasks
        .iter()
        .filter(|t| {
            t.report_delivered_at.is_none() && matches!(t.status.as_str(), "completed" | "failed")
        })
        .map(build_completion_report)
        .collect()
}

/// Builds a concise completion report from a finished work task.
#[must_use]
pub fn build_completion_report(task: &WorkTaskRecord) -> WorkCompletionReport {
    let fallback_summary = if task.status == "completed" {
        format!("后台任务「{}」已完成", task.title)
    } else {
        format!("后台任务「{}」执行失败", task.title)
    };
    let summary = task
        .result_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or(fallback_summary, str::to_string);
    WorkCompletionReport {
        task_id: task.id,
        space_id: task.space_id,
        thread_id: task.thread_id,
        bot_id: task.to_bot_id,
        title: task.title.clone(),
        status: task.status.clone(),
        summary,
        worktree_branch: task.worktree_branch.clone(),
        source_plan_id: task.source_plan_id,
    }
}

/// Summarizes active work tasks into the 1-line Work Capsule above the composer.
#[must_use]
pub fn summarize_work_capsule(
    tasks: &[WorkTaskRecord],
    pending_approvals: usize,
) -> WorkCapsuleSummary {
    let active: Vec<&WorkTaskRecord> = tasks.iter().filter(|t| t.archived_at.is_none()).collect();
    let running: Vec<&WorkTaskRecord> = active
        .iter()
        .copied()
        .filter(|t| t.status == "running")
        .collect();
    let queued_count = active.iter().filter(|t| t.status == "pending").count();
    let undelivered_reports = collect_undelivered_reports(tasks).len();
    let active_task_title = running.first().map(|t| t.title.clone());

    let headline = if pending_approvals > 0 {
        format!("待审批 · {pending_approvals}")
    } else if let Some(first) = running.first() {
        if running.len() > 1 {
            format!("运行中 · {} 等 {} 项", first.title, running.len())
        } else {
            format!("运行中 · {}", first.title)
        }
    } else if queued_count > 0 {
        format!("排队中 · {queued_count} 项任务")
    } else if undelivered_reports > 0 {
        format!("待收简报 · {undelivered_reports}")
    } else {
        "工作箱空闲".to_string()
    };

    WorkCapsuleSummary {
        pending_approvals,
        running_count: running.len(),
        queued_count,
        undelivered_reports,
        active_task_title,
        headline,
    }
}
