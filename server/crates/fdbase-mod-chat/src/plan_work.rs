//! Domain models and deterministic state machine for read-only `/plan` threads,
//! versioned plans (`save_plan`), and L1 HITL `propose_start_work` invalidation (C9).

use std::collections::{BTreeSet, HashMap};

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, ConversationId, OrgId, SpaceId, UserId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

pub use crate::service::work_capsule::{
    StoppedBy, TitleBy, WATCHDOG_APPROVAL_REMINDER_SECS, WATCHDOG_FAILING_THRESHOLD,
    WATCHDOG_INTERVAL_SECS, WATCHDOG_LOOPING_THRESHOLD, WATCHDOG_QUIET_SECS,
    WATCHDOG_SETTLE_DEADLINE_SECS, WORK_TASK_ARCHIVE_DAYS, WatchdogAction, WatchdogSignals,
    WorkCapsuleSummary, WorkCompletionReport, WorkPhase, WorkTaskRecord, build_completion_report,
    collect_undelivered_reports, evaluate_watchdog, schedule_runnable_tasks, should_archive_task,
    summarize_work_capsule,
};

/// Hard size ceiling per persisted plan version (64 KiB).
pub const MAX_PLAN_CONTENT_BYTES: usize = 64 * 1024;
/// Maximum number of derived work tasks proposed in a single `propose_start_work` card.
pub const MAX_PROPOSED_TASKS: usize = 6;
/// Prefix applied to read-only Plan thread titles so they remain recognizable across clients.
pub const PLAN_CONVERSATION_PREFIX: &str = "[Plan] ";
/// Built-in plan-thread tool name for persisting a new plan version.
pub const PLAN_TOOL_SAVE_PLAN: &str = "save_plan";
/// Built-in plan-thread tool name for proposing L1 HITL transition to execution tasks.
pub const PLAN_TOOL_PROPOSE_START_WORK: &str = "propose_start_work";
/// Canonical HITL approval `action_kind` for `propose_start_work`.
pub const APPROVAL_ACTION_PLAN_PROPOSE_START_WORK: &str = "plan.propose_start_work";

/// Parsed `/plan <topic>` command from user chat input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanCommand {
    pub topic: String,
    pub thread_title: String,
}

/// Lifecycle status of a persisted `chat_plans` version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Open,
    Proposed,
    Approved,
    Superseded,
    Archived,
}

impl PlanStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Proposed => "proposed",
            Self::Approved => "approved",
            Self::Superseded => "superseded",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "proposed" => Ok(Self::Proposed),
            "approved" => Ok(Self::Approved),
            "superseded" => Ok(Self::Superseded),
            "archived" => Ok(Self::Archived),
            other => Err(AppError::Internal(format!("invalid plan status: {other}"))),
        }
    }
}

/// Lifecycle status of the L1 HITL `propose_start_work` proposal card attached to a plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    None,
    Pending,
    Approved,
    Invalidated,
    Rejected,
}

impl ProposalStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Invalidated => "invalidated",
            Self::Rejected => "rejected",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" => Ok(Self::None),
            "pending" => Ok(Self::Pending),
            "approved" => Ok(Self::Approved),
            "invalidated" => Ok(Self::Invalidated),
            "rejected" => Ok(Self::Rejected),
            other => Err(AppError::Internal(format!(
                "invalid proposal status: {other}"
            ))),
        }
    }
}

/// Single proposed work item inside `propose_start_work`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProposedWorkTask {
    pub task_key: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_task_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
}

/// Persisted versioned plan record (`chat_plans`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatPlanVersion {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: ConversationId,
    pub parent_conversation_id: Option<ConversationId>,
    pub topic: String,
    pub version: i32,
    pub content: String,
    pub status: PlanStatus,
    pub plan_open: bool,
    pub proposal_id: Option<Uuid>,
    pub proposal_status: ProposalStatus,
    pub proposed_tasks: Vec<ProposedWorkTask>,
    pub invalidated_reason: Option<String>,
    pub spawned_task_ids: Vec<Uuid>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Derived execution task specification seeded strictly from the finalized plan text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnedWorkTaskSpec {
    pub task_key: String,
    pub title: String,
    pub after_task_key: Option<String>,
    pub worktree_branch: Option<String>,
    pub source_plan_id: Uuid,
    pub source_plan_version: i32,
    pub finalized_plan_text: String,
}

/// In-memory deterministic state machine tracking plan versions and proposal invalidation.
#[derive(Debug, Clone)]
pub struct PlanVersionLedger {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub conversation_id: ConversationId,
    pub parent_conversation_id: Option<ConversationId>,
    pub topic: String,
    pub versions: Vec<ChatPlanVersion>,
}

impl PlanVersionLedger {
    #[must_use]
    pub fn new(
        org_id: OrgId,
        space_id: SpaceId,
        conversation_id: ConversationId,
        parent_conversation_id: Option<ConversationId>,
        topic: impl Into<String>,
    ) -> Self {
        Self {
            org_id,
            space_id,
            conversation_id,
            parent_conversation_id,
            topic: topic.into(),
            versions: Vec::new(),
        }
    }

    #[must_use]
    pub fn latest(&self) -> Option<&ChatPlanVersion> {
        self.versions.last()
    }

    /// Saves a new plan version (`v1`, `v2`, `v3`, ...), marks previous versions superseded,
    /// and automatically invalidates any pending `propose_start_work` proposal card.
    pub fn save_plan(
        &mut self,
        content: impl Into<String>,
        created_by: Option<UserId>,
    ) -> Result<ChatPlanVersion, AppError> {
        let content = content.into();
        validate_plan_content(&content)?;
        let next_version = self
            .versions
            .last()
            .map_or(1, |v| v.version.saturating_add(1));
        let now = Utc::now();

        for prior in &mut self.versions {
            prior.status = PlanStatus::Superseded;
            if prior.proposal_status == ProposalStatus::Pending {
                prior.proposal_status = ProposalStatus::Invalidated;
                prior.invalidated_reason = Some(format!("superseded_by_plan_v{next_version}"));
            }
            prior.updated_at = now;
        }

        let record = ChatPlanVersion {
            id: Uuid::new_v4(),
            org_id: self.org_id,
            space_id: self.space_id,
            conversation_id: self.conversation_id,
            parent_conversation_id: self.parent_conversation_id,
            topic: self.topic.clone(),
            version: next_version,
            content,
            status: PlanStatus::Open,
            plan_open: true,
            proposal_id: None,
            proposal_status: ProposalStatus::None,
            proposed_tasks: Vec::new(),
            invalidated_reason: None,
            spawned_task_ids: Vec::new(),
            created_by,
            created_at: now,
            updated_at: now,
        };
        self.versions.push(record.clone());
        Ok(record)
    }

    /// Auto-invalidates any pending proposal card whenever a follow-up user message arrives.
    pub fn invalidate_pending_proposals(&mut self, reason: &str) -> usize {
        let now = Utc::now();
        let mut count = 0usize;
        for plan in &mut self.versions {
            if plan.proposal_status == ProposalStatus::Pending {
                plan.proposal_status = ProposalStatus::Invalidated;
                plan.invalidated_reason = Some(reason.to_string());
                if plan.status == PlanStatus::Proposed {
                    plan.status = PlanStatus::Open;
                }
                plan.updated_at = now;
                count += 1;
            }
        }
        count
    }

    /// Attaches an L1 HITL `propose_start_work` card to the latest plan version after validating
    /// that the proposed tasks form a bounded acyclic DAG.
    pub fn propose_start_work(
        &mut self,
        tasks: Vec<ProposedWorkTask>,
    ) -> Result<(Uuid, ChatPlanVersion), AppError> {
        validate_proposed_tasks(&tasks)?;
        self.invalidate_pending_proposals("replaced_by_newer_proposal");
        let latest = self.versions.last_mut().ok_or_else(|| {
            AppError::BadRequest(
                "cannot propose work before saving at least one plan version".into(),
            )
        })?;
        let proposal_id = Uuid::new_v4();
        let now = Utc::now();
        latest.proposal_id = Some(proposal_id);
        latest.proposal_status = ProposalStatus::Pending;
        latest.proposed_tasks = tasks;
        latest.invalidated_reason = None;
        latest.status = PlanStatus::Proposed;
        latest.updated_at = now;
        Ok((proposal_id, latest.clone()))
    }

    /// Confirms an active L1 HITL proposal card and derives 1..=N execution task specs containing
    /// ONLY the finalized plan text (never raw exploratory chat history).
    pub fn confirm_start_work(
        &mut self,
        proposal_id: Uuid,
    ) -> Result<Vec<SpawnedWorkTaskSpec>, AppError> {
        let latest_version = self.versions.last().map(|v| v.version);
        let plan = self
            .versions
            .iter_mut()
            .find(|v| v.proposal_id == Some(proposal_id))
            .ok_or_else(|| {
                AppError::NotFound(format!("plan proposal '{proposal_id}' not found"))
            })?;

        if plan.proposal_status != ProposalStatus::Pending {
            let reason = plan
                .invalidated_reason
                .as_deref()
                .unwrap_or(plan.proposal_status.as_str());
            return Err(AppError::Conflict(format!(
                "plan proposal '{proposal_id}' is no longer active ({reason})"
            )));
        }
        if Some(plan.version) != latest_version {
            return Err(AppError::Conflict(format!(
                "plan proposal '{proposal_id}' belongs to stale version v{}",
                plan.version
            )));
        }

        let now = Utc::now();
        plan.proposal_status = ProposalStatus::Approved;
        plan.status = PlanStatus::Approved;
        plan.plan_open = false;
        plan.updated_at = now;

        let finalized_text = plan.content.clone();
        let source_plan_id = plan.id;
        let source_plan_version = plan.version;
        Ok(plan
            .proposed_tasks
            .iter()
            .map(|task| SpawnedWorkTaskSpec {
                task_key: task.task_key.clone(),
                title: task.title.clone(),
                after_task_key: task.after_task_key.clone(),
                worktree_branch: task.worktree_branch.clone(),
                source_plan_id,
                source_plan_version,
                finalized_plan_text: finalized_text.clone(),
            })
            .collect())
    }
}

/// Detects `/plan <topic>` commands in user chat input.
#[must_use]
pub fn detect_plan_command(content: &str) -> Option<PlanCommand> {
    let trimmed = content.trim();
    if trimmed.len() < 5 {
        return None;
    }
    let prefix = trimmed.get(..5)?;
    if !prefix.eq_ignore_ascii_case("/plan") {
        return None;
    }
    let rest = trimmed.get(5..)?;
    if !rest.is_empty() && !rest.chars().next().is_some_and(char::is_whitespace) {
        return None;
    }
    let topic = rest.trim();
    let resolved_topic = if topic.is_empty() {
        "未命名规划".to_string()
    } else {
        topic.to_string()
    };
    let thread_title = format!("{PLAN_CONVERSATION_PREFIX}{resolved_topic}");
    Some(PlanCommand {
        topic: resolved_topic,
        thread_title,
    })
}

/// Returns `true` when a conversation title carries the read-only Plan thread prefix.
#[must_use]
pub fn is_plan_conversation_title(title: &str) -> bool {
    title.trim_start().starts_with(PLAN_CONVERSATION_PREFIX)
}

/// Validates plan markdown content is non-empty and within the 64 KiB ceiling.
pub fn validate_plan_content(content: &str) -> Result<(), AppError> {
    if content.trim().is_empty() {
        return Err(AppError::BadRequest(
            "plan content must not be empty".into(),
        ));
    }
    if content.len() > MAX_PLAN_CONTENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "plan content exceeds 64 KiB limit ({} > {MAX_PLAN_CONTENT_BYTES} bytes)",
            content.len()
        )));
    }
    Ok(())
}

/// Validates `propose_start_work` task list (1..=6 tasks, unique keys, valid dependencies,
/// acyclic DAG) and returns tasks in deterministic topological order (Kahn's algorithm preserving
/// original relative order among ready tasks) so every dependency precedes its dependents.
pub fn topo_sort_proposed_tasks(
    tasks: &[ProposedWorkTask],
) -> Result<Vec<ProposedWorkTask>, AppError> {
    if tasks.is_empty() || tasks.len() > MAX_PROPOSED_TASKS {
        return Err(AppError::BadRequest(format!(
            "proposed tasks must contain between 1 and {MAX_PROPOSED_TASKS} items"
        )));
    }
    let mut index_by_key: HashMap<&str, usize> = HashMap::with_capacity(tasks.len());
    for (idx, task) in tasks.iter().enumerate() {
        let key = task.task_key.trim();
        let title = task.title.trim();
        if key.is_empty() || title.is_empty() {
            return Err(AppError::BadRequest(
                "every proposed task requires non-empty task_key and title".into(),
            ));
        }
        if index_by_key.insert(key, idx).is_some() {
            return Err(AppError::BadRequest(format!(
                "duplicate proposed task_key '{key}'"
            )));
        }
    }

    let mut indegree = vec![0usize; tasks.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); tasks.len()];
    for (idx, task) in tasks.iter().enumerate() {
        let key = task.task_key.trim();
        if let Some(after) = task
            .after_task_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let Some(&dep_idx) = index_by_key.get(after) else {
                return Err(AppError::BadRequest(format!(
                    "proposed task '{key}' references unknown dependency '{after}'"
                )));
            };
            if dep_idx == idx {
                return Err(AppError::BadRequest(format!(
                    "proposed task '{key}' cannot depend on itself"
                )));
            }
            indegree[idx] += 1;
            dependents[dep_idx].push(idx);
        }
    }

    let mut ready: BTreeSet<usize> = indegree
        .iter()
        .enumerate()
        .filter_map(|(idx, &deg)| (deg == 0).then_some(idx))
        .collect();
    let mut ordered = Vec::with_capacity(tasks.len());
    while let Some(idx) = ready.pop_first() {
        ordered.push(tasks[idx].clone());
        for &child in &dependents[idx] {
            indegree[child] = indegree[child].saturating_sub(1);
            if indegree[child] == 0 {
                ready.insert(child);
            }
        }
    }
    if ordered.len() != tasks.len() {
        return Err(AppError::BadRequest(
            "proposed tasks contain a dependency cycle".into(),
        ));
    }
    Ok(ordered)
}

/// Validates `propose_start_work` task list: 1..=6 tasks, unique keys, valid references, acyclic DAG.
pub fn validate_proposed_tasks(tasks: &[ProposedWorkTask]) -> Result<(), AppError> {
    topo_sort_proposed_tasks(tasks).map(|_| ())
}

/// Builds the JSON payload stored in a derived `bot_team_tasks` row seeded strictly from a finalized plan.
#[must_use]
pub fn build_plan_task_payload(spec: &SpawnedWorkTaskSpec) -> Value {
    json!({
        "source_plan_id": spec.source_plan_id,
        "source_plan_version": spec.source_plan_version,
        "task_key": spec.task_key,
        "after_task_key": spec.after_task_key,
        "finalized_plan_text": spec.finalized_plan_text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_task(key: &str, after: Option<&str>) -> ProposedWorkTask {
        ProposedWorkTask {
            task_key: key.to_string(),
            title: format!("Task {key}"),
            after_task_key: after.map(str::to_string),
            worktree_branch: None,
        }
    }

    #[test]
    fn topo_sort_orders_reverse_dependencies_before_dependents()
    -> Result<(), Box<dyn std::error::Error>> {
        let tasks = vec![
            mk_task("deploy", Some("build")),
            mk_task("build", Some("migrate")),
            mk_task("migrate", None),
            mk_task("docs", None),
        ];
        let ordered = topo_sort_proposed_tasks(&tasks)?;
        let keys: Vec<&str> = ordered.iter().map(|t| t.task_key.as_str()).collect();
        assert_eq!(keys, vec!["migrate", "build", "deploy", "docs"]);
        Ok(())
    }

    #[test]
    fn topo_sort_rejects_cycles_and_unknown_dependencies() {
        let cycle = vec![
            mk_task("a", Some("b")),
            mk_task("b", Some("c")),
            mk_task("c", Some("a")),
        ];
        let err = topo_sort_proposed_tasks(&cycle);
        assert!(err.is_err());

        let unknown = vec![mk_task("a", Some("missing"))];
        assert!(topo_sort_proposed_tasks(&unknown).is_err());

        let self_dep = vec![mk_task("a", Some("a"))];
        assert!(topo_sort_proposed_tasks(&self_dep).is_err());
    }
}
