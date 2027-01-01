//! Plan thread, Work Capsule, and background work-task orchestration methods on [`ChatService`].

use std::collections::HashMap;
use std::sync::Arc;

use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::chat::ConversationSummary;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{AppError, ConversationId, Principal, SpaceId};
use uuid::Uuid;

use super::ChatService;
use super::plan_work::{
    ChatPlanVersion, PLAN_CONVERSATION_PREFIX, ProposedWorkTask, StoppedBy, WatchdogAction,
    WatchdogSignals, WorkCapsuleSummary, WorkCompletionReport, WorkPhase, WorkTaskRecord,
    collect_undelivered_reports, detect_plan_command, evaluate_watchdog,
    is_plan_conversation_title, summarize_work_capsule, validate_proposed_tasks,
};
use crate::bridge::{ChatApprovalBridge, ChatEventBridge, ChatToolBridge};
use crate::domain::{build_plan_proposal_approval_request, normalize_optional_str};
use crate::zeroclaw_adapters::PlanReadOnlyToolBridge;

impl ChatService {
    /// Resolves effective tools for a chat turn, enforcing read-only plan mode and invalidating
    /// pending plan proposals whenever the conversation is a `/plan` thread.
    pub(super) async fn resolve_plan_mode_tools(
        &self,
        principal: &Principal,
        conv: &ConversationSummary,
        content: &str,
        tools: Option<Arc<dyn ChatToolBridge>>,
    ) -> Option<Arc<dyn ChatToolBridge>> {
        let plan_cmd = detect_plan_command(content);
        let is_plan_thread = plan_cmd.is_some()
            || is_plan_conversation_title(&conv.title)
            || self
                .repo
                .plan_work()
                .is_plan_conversation(principal.org_id, conv.id)
                .await
                .unwrap_or(false);

        if is_plan_thread {
            if let Err(err) = self
                .repo
                .plan_work()
                .invalidate_pending_proposals(
                    principal.org_id,
                    conv.id,
                    "invalidated_by_followup_message",
                )
                .await
            {
                tracing::warn!(
                    conversation_id = %conv.id,
                    error = format!("{err:#}"),
                    "failed invalidating pending plan proposals on follow-up message"
                );
            }
            let topic = plan_cmd
                .as_ref()
                .map(|c| c.topic.clone())
                .unwrap_or_else(|| {
                    conv.title
                        .strip_prefix(PLAN_CONVERSATION_PREFIX)
                        .unwrap_or(&conv.title)
                        .to_string()
                });
            Some(Arc::new(PlanReadOnlyToolBridge::new_persistent(
                tools,
                self.repo.plan_work(),
                conv.id,
                None,
                topic,
            )))
        } else {
            tools
        }
    }

    /// Fetches the latest saved version of a plan conversation, if any exists.
    pub async fn get_latest_plan(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
    ) -> Result<Option<ChatPlanVersion>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .plan_work()
            .get_latest_plan(principal.org_id, conversation_id)
            .await
    }

    /// Opens a read-only `/plan <topic>` sub-thread immediately without occupying a work seat.
    pub async fn open_plan_thread(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        parent_conversation_id: Option<ConversationId>,
        topic: &str,
        initial_outline: Option<&str>,
    ) -> Result<(ConversationSummary, ChatPlanVersion), AppError> {
        self.repo
            .ensure_space_in_org(principal.org_id, space_id)
            .await?;
        let clean_topic = normalize_optional_str(Some(topic)).unwrap_or("未命名规划");
        let thread_title = format!("{PLAN_CONVERSATION_PREFIX}{clean_topic}");
        let conv = self
            .repo
            .insert_conversation(
                principal.org_id,
                space_id,
                &thread_title,
                "Plan Architect",
                "#0ea5e9",
                None,
                None,
                principal.user_id,
            )
            .await?;
        let seed_content = normalize_optional_str(initial_outline)
            .map(str::to_string)
            .unwrap_or_else(|| format!("# Plan: {clean_topic}\n\n- 状态：只读调研中\n"));
        let plan = self
            .repo
            .plan_work()
            .save_plan_version(
                principal.org_id,
                space_id,
                conv.id,
                parent_conversation_id,
                clean_topic,
                &seed_content,
                Some(principal.user_id),
            )
            .await?;
        Ok((conv, plan))
    }

    /// Persists a new plan version (`vN`) and automatically invalidates prior pending proposals.
    pub async fn save_plan_version(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        content: &str,
    ) -> Result<ChatPlanVersion, AppError> {
        let conv = self.get_conversation(principal, conversation_id).await?;
        let latest = self
            .repo
            .plan_work()
            .get_latest_plan(principal.org_id, conversation_id)
            .await?;
        let topic = latest.as_ref().map(|p| p.topic.clone()).unwrap_or_else(|| {
            conv.title
                .strip_prefix(PLAN_CONVERSATION_PREFIX)
                .unwrap_or(&conv.title)
                .to_string()
        });
        let parent_id = latest.and_then(|p| p.parent_conversation_id);
        self.repo
            .plan_work()
            .save_plan_version(
                principal.org_id,
                conv.space_id,
                conversation_id,
                parent_id,
                &topic,
                content,
                Some(principal.user_id),
            )
            .await
    }

    /// Creates an L1 HITL `propose_start_work` approval card bound to the latest plan version.
    pub async fn propose_start_work(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        tasks: Vec<ProposedWorkTask>,
        approvals: Arc<dyn ChatApprovalBridge>,
    ) -> Result<(ChatPlanVersion, ApprovalSummary), AppError> {
        validate_proposed_tasks(&tasks)?;
        let conv = self.get_conversation(principal, conversation_id).await?;
        let latest = self
            .repo
            .plan_work()
            .get_latest_plan(principal.org_id, conversation_id)
            .await?
            .ok_or_else(|| {
                AppError::BadRequest("save_plan must be called before propose_start_work".into())
            })?;
        let proposal_id = Uuid::new_v4();
        let tasks_json = serde_json::to_value(&tasks).map_err(|err| {
            AppError::Internal(format!("failed serializing proposed tasks: {err}"))
        })?;
        let approval_req = build_plan_proposal_approval_request(
            &conv,
            latest.id,
            latest.version,
            proposal_id,
            &latest.topic,
            tasks_json,
        );
        let approval = approvals.request_approval(principal, approval_req).await?;
        let updated = self
            .repo
            .plan_work()
            .record_plan_proposal(principal.org_id, conversation_id, proposal_id, &tasks)
            .await?;
        Ok((updated, approval))
    }

    /// Confirms an active L1 HITL plan proposal and derives 1..=N execution work tasks seeded
    /// strictly with the finalized plan text.
    pub async fn confirm_plan_start_work(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        to_bot_id: Uuid,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .plan_work()
            .approve_plan_and_spawn_tasks(
                principal.org_id,
                conversation_id,
                proposal_id,
                to_bot_id,
                principal.user_id,
            )
            .await
    }

    /// Rejects an active L1 HITL plan proposal without spawning work tasks, keeping the plan open.
    pub async fn reject_plan_proposal(
        &self,
        principal: &Principal,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        reason: Option<&str>,
    ) -> Result<ChatPlanVersion, AppError> {
        let _ = self.get_conversation(principal, conversation_id).await?;
        self.repo
            .plan_work()
            .reject_plan_proposal(principal.org_id, conversation_id, proposal_id, reason)
            .await
    }

    /// Lists non-archived work tasks in a space for Work Capsule inspection.
    pub async fn list_active_work_tasks(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        self.repo
            .plan_work()
            .list_active_work_tasks(principal.org_id, space_id)
            .await
    }

    /// Returns the 1-line Work Capsule summary for the active space.
    pub async fn get_work_capsule(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        pending_approvals: usize,
    ) -> Result<WorkCapsuleSummary, AppError> {
        let tasks = self
            .repo
            .plan_work()
            .list_active_work_tasks(principal.org_id, space_id)
            .await?;
        Ok(summarize_work_capsule(&tasks, pending_approvals))
    }

    /// Delivers completion reports for finished background work tasks (including restart catch-up)
    /// and stamps `report_delivered_at` in PG17.
    pub async fn deliver_pending_work_reports(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        events: &Arc<dyn ChatEventBridge>,
    ) -> Result<Vec<WorkCompletionReport>, AppError> {
        let repo = self.repo.plan_work();
        let undelivered = repo
            .list_undelivered_reports(principal.org_id, space_id)
            .await?;
        let reports = collect_undelivered_reports(&undelivered);
        for report in &reports {
            let dot = if report.status == "failed" {
                AttentionDot::Failed
            } else {
                AttentionDot::Unread
            };
            events.emit(SystemEvent::BotActivity {
                org_id: principal.org_id,
                space_id: report.space_id,
                thread_id: report.thread_id,
                bot_id: Some(report.bot_id),
                action: "work_task_report_delivered".to_string(),
                summary: format!("{}：{}", report.title, report.summary),
                attention_dot: dot,
            });
            repo.mark_report_delivered(principal.org_id, report.task_id)
                .await?;
        }
        let _ = repo.archive_stale_tasks(principal.org_id, space_id).await;
        Ok(reports)
    }

    /// Runs a 5-minute Watchdog sweep across active work tasks in a space, failing tasks whose
    /// `Settling` phase exceeds 15 minutes (`NoReport`) and returning per-task actions.
    pub async fn run_work_watchdog_sweep(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        signals_by_task: &HashMap<Uuid, WatchdogSignals>,
    ) -> Result<Vec<(Uuid, WatchdogAction)>, AppError> {
        let repo = self.repo.plan_work();
        let tasks = repo
            .list_active_work_tasks(principal.org_id, space_id)
            .await?;
        let mut actions = Vec::new();
        for task in tasks {
            if task.status != "running" {
                continue;
            }
            let signals = signals_by_task.get(&task.id).copied().unwrap_or_default();
            let action = evaluate_watchdog(task.phase, signals);
            if action == WatchdogAction::FailNoReport {
                repo.update_work_task_phase(
                    principal.org_id,
                    task.id,
                    WorkPhase::Settling,
                    Some("failed"),
                    Some(StoppedBy::Watchdog),
                    Some("Watchdog timeout: task failed to deliver final report within 15 minutes (NoReport)"),
                )
                .await?;
            }
            actions.push((task.id, action));
        }
        Ok(actions)
    }
}

#[cfg(test)]
mod tests {
    use chrono::{DateTime, Utc};
    use serde_json::json;

    use super::super::plan_work::{
        PlanVersionLedger, ProposalStatus, TitleBy, WATCHDOG_APPROVAL_REMINDER_SECS,
        WATCHDOG_LOOPING_THRESHOLD, WATCHDOG_QUIET_SECS, WATCHDOG_SETTLE_DEADLINE_SECS,
        schedule_runnable_tasks,
    };
    use super::*;

    #[test]
    fn save_plan_v3_auto_invalidates_v2_proposal_and_derives_finalized_only_tasks()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut ledger = PlanVersionLedger::new(
            fdbase_proto::OrgId::new(),
            SpaceId::new(),
            ConversationId::new(),
            None,
            "迁移 PG17 工作箱",
        );
        let v1 = ledger.save_plan("# v1 草案\n初步调研", None)?;
        assert_eq!(v1.version, 1);

        let v2 = ledger.save_plan("# v2 方案\n增加异步队列", None)?;
        assert_eq!(v2.version, 2);

        let (v2_proposal_id, proposed_v2) = ledger.propose_start_work(vec![
            ProposedWorkTask {
                task_key: "migration".to_string(),
                title: "编写 0032 迁移".to_string(),
                after_task_key: None,
                worktree_branch: Some("feat/c9-migration".to_string()),
            },
            ProposedWorkTask {
                task_key: "runtime".to_string(),
                title: "落地 Event Box 调度".to_string(),
                after_task_key: Some("migration".to_string()),
                worktree_branch: Some("feat/c9-runtime".to_string()),
            },
        ])?;
        assert_eq!(proposed_v2.proposal_status, ProposalStatus::Pending);

        // Saving v3 MUST automatically invalidate v2's pending proposal card.
        let v3 = ledger.save_plan("# v3 定稿\n含 5m Watchdog 与重启补发简报", None)?;
        assert_eq!(v3.version, 3);
        assert_eq!(
            ledger.versions[1].proposal_status,
            ProposalStatus::Invalidated
        );
        assert_eq!(
            ledger.versions[1].invalidated_reason.as_deref(),
            Some("superseded_by_plan_v3")
        );
        assert!(
            ledger.confirm_start_work(v2_proposal_id).is_err(),
            "stale v2 proposal MUST be rejected after save_plan v3"
        );

        // Follow-up user message ALSO invalidates a pending v3 proposal.
        let (v3_first_proposal, _) = ledger.propose_start_work(vec![ProposedWorkTask {
            task_key: "t1".to_string(),
            title: "执行定稿".to_string(),
            after_task_key: None,
            worktree_branch: None,
        }])?;
        assert_eq!(
            ledger.invalidate_pending_proposals("invalidated_by_followup_message"),
            1
        );
        assert!(ledger.confirm_start_work(v3_first_proposal).is_err());

        // Cyclic dependency is deterministically rejected.
        let cycle_err = ledger.propose_start_work(vec![
            ProposedWorkTask {
                task_key: "a".to_string(),
                title: "A".to_string(),
                after_task_key: Some("b".to_string()),
                worktree_branch: None,
            },
            ProposedWorkTask {
                task_key: "b".to_string(),
                title: "B".to_string(),
                after_task_key: Some("a".to_string()),
                worktree_branch: None,
            },
        ]);
        assert!(cycle_err.is_err());

        // Re-propose on v3 and confirm -> spawns tasks containing ONLY v3 finalized text.
        let (v3_final_proposal, _) = ledger.propose_start_work(vec![ProposedWorkTask {
            task_key: "impl".to_string(),
            title: "执行 v3 定稿".to_string(),
            after_task_key: None,
            worktree_branch: Some("feat/c9-final".to_string()),
        }])?;
        let spawned = ledger.confirm_start_work(v3_final_proposal)?;
        assert_eq!(spawned.len(), 1);
        assert_eq!(spawned[0].source_plan_version, 3);
        assert_eq!(
            spawned[0].finalized_plan_text,
            "# v3 定稿\n含 5m Watchdog 与重启补发简报"
        );
        assert!(!ledger.versions[2].plan_open);
        Ok(())
    }

    #[test]
    fn background_work_task_completion_report_watchdog_and_capsule_behave_deterministically() {
        let org_id = fdbase_proto::OrgId::new();
        let space_id = SpaceId::new();
        let bot_id = Uuid::new_v4();
        let now = Utc::now();

        let mk_task = |title: &str,
                       status: &str,
                       phase: WorkPhase,
                       after: Option<Uuid>,
                       stopped_by: Option<StoppedBy>,
                       result: Option<&str>,
                       delivered: Option<DateTime<Utc>>| WorkTaskRecord {
            id: Uuid::new_v4(),
            org_id,
            space_id,
            thread_id: Some(Uuid::new_v4()),
            from_bot_id: None,
            to_bot_id: bot_id,
            title: title.to_string(),
            title_by: TitleBy::Bot,
            payload: json!({}),
            status: status.to_string(),
            phase,
            after_task_id: after,
            worktree_branch: Some("feat/c9-bg".to_string()),
            stopped_by,
            source_plan_id: None,
            result_text: result.map(str::to_string),
            report_delivered_at: delivered,
            archived_at: None,
            last_activity_at: now,
            created_at: now,
            updated_at: now,
        };

        // Completed task with report_delivered_at = None MUST be collected (including restart catch-up).
        let completed_undelivered = mk_task(
            "编译并跑单测",
            "completed",
            WorkPhase::Settling,
            None,
            None,
            Some("全部 42 个单测通过"),
            None,
        );
        let running_external = mk_task(
            "等待外部 Webhook",
            "running",
            WorkPhase::AwaitingExternal,
            None,
            None,
            None,
            None,
        );
        let pending_dep = mk_task(
            "打包发布",
            "pending",
            WorkPhase::Turn,
            Some(completed_undelivered.id),
            None,
            None,
            None,
        );
        let user_stopped = mk_task(
            "用户手动停止的任务",
            "pending",
            WorkPhase::Turn,
            None,
            Some(StoppedBy::User),
            None,
            None,
        );

        let all = vec![
            completed_undelivered.clone(),
            running_external,
            pending_dep.clone(),
            user_stopped,
        ];

        // AwaitingExternal yields seat, so cap=1 still allows pending_dep (whose dep is completed),
        // while user_stopped MUST NOT be scheduled by bot.
        let runnable = schedule_runnable_tasks(&all, 1);
        assert_eq!(runnable, vec![pending_dep.id]);

        // Automatic completion report delivery picks up undelivered completed tasks.
        let reports = collect_undelivered_reports(&all);
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].task_id, completed_undelivered.id);
        assert_eq!(reports[0].summary, "全部 42 个单测通过");

        // 1-line Work Capsule summary prioritizes pending approvals > running > queued.
        let capsule_running = summarize_work_capsule(&all, 0);
        assert_eq!(capsule_running.running_count, 1);
        assert_eq!(capsule_running.undelivered_reports, 1);
        assert!(capsule_running.headline.contains("运行中"));
        let capsule_approval = summarize_work_capsule(&all, 2);
        assert_eq!(capsule_approval.headline, "待审批 · 2");

        // 5m Watchdog four-state rules.
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Turn,
                WatchdogSignals {
                    repeated_same_tool_outputs: WATCHDOG_LOOPING_THRESHOLD,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::WarnLooping
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Background,
                WatchdogSignals {
                    active_quiet_secs: WATCHDOG_QUIET_SECS * 2,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::Healthy
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::AwaitingUser,
                WatchdogSignals {
                    awaiting_user_secs: WATCHDOG_APPROVAL_REMINDER_SECS,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::RemindPendingApproval
        );
        assert_eq!(
            evaluate_watchdog(
                WorkPhase::Settling,
                WatchdogSignals {
                    settling_secs: WATCHDOG_SETTLE_DEADLINE_SECS,
                    ..WatchdogSignals::default()
                }
            ),
            WatchdogAction::FailNoReport
        );
    }
}
