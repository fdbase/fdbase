//! PostgreSQL 17 repository for `chat_plans` and asynchronous Event Box columns on `bot_team_tasks` (C9).

use std::collections::HashMap;

use chrono::Utc;
use fdbase_platform::db::DbPool;
use fdbase_proto::{AppError, ConversationId, OrgId, SpaceId, UserId};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::service::plan_work::{
    ChatPlanVersion, PlanStatus, ProposalStatus, ProposedWorkTask, SpawnedWorkTaskSpec, StoppedBy,
    TitleBy, WORK_TASK_ARCHIVE_DAYS, WorkPhase, WorkTaskRecord, build_plan_task_payload,
    topo_sort_proposed_tasks, validate_plan_content, validate_proposed_tasks,
};

const PLAN_COLS: &str = "id, org_id, space_id, conversation_id, parent_conversation_id, \
    topic, version, content, status, plan_open, proposal_id, proposal_status, \
    proposed_tasks_json, invalidated_reason, spawned_task_ids_json, created_by, created_at, updated_at";

const WORK_TASK_COLS: &str = "id, org_id, space_id, thread_id, from_bot_id, to_bot_id, \
    title, title_by, payload, status, phase, after_task_id, worktree_branch, stopped_by, \
    source_plan_id, result_text, report_delivered_at, archived_at, last_activity_at, created_at, updated_at";

/// PG17 data-access repository for Plan threads and asynchronous Event Box work tasks.
#[derive(Debug, Clone)]
pub struct PlanWorkRepo {
    db: DbPool,
}

impl PlanWorkRepo {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self { db }
    }

    /// Returns `true` if the conversation has at least one row in `chat_plans`.
    pub async fn is_plan_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<bool, AppError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM chat_plans WHERE org_id = $1 AND conversation_id = $2)",
        )
        .bind(org_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking plan conversation: {err}")))
    }

    /// Persists the next version of a plan inside a single PG17 transaction, superseding
    /// prior versions and automatically invalidating any pending `propose_start_work` card.
    #[allow(clippy::too_many_arguments)] // reason: versioned plan insertion captures org/space/thread/parent/topic/content/actor
    pub async fn save_plan_version(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        conversation_id: ConversationId,
        parent_conversation_id: Option<ConversationId>,
        topic: &str,
        content: &str,
        created_by: Option<UserId>,
    ) -> Result<ChatPlanVersion, AppError> {
        validate_plan_content(content)?;
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting plan tx: {err}")))?;

        // Serialize concurrent version allocations on the parent conversation row so two
        // simultaneous `save_plan` calls never collide on `UNIQUE (conversation_id, version)`.
        let locked_conv: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking conversation for plan: {err}"))
        })?;
        if locked_conv.is_none() {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }

        let latest_ver: Option<i32> = sqlx::query_scalar(
            "SELECT MAX(version) FROM chat_plans WHERE org_id = $1 AND conversation_id = $2",
        )
        .bind(org_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed reading max plan version: {err}")))?;

        let next_version = latest_ver.unwrap_or(0).saturating_add(1);
        let invalidation_reason = format!("superseded_by_plan_v{next_version}");

        sqlx::query(
            r"
            UPDATE chat_plans
            SET status = CASE WHEN status IN ('open', 'proposed') THEN 'superseded' ELSE status END,
                proposal_status = CASE WHEN proposal_status = 'pending' THEN 'invalidated' ELSE proposal_status END,
                invalidated_reason = CASE WHEN proposal_status = 'pending' THEN $3 ELSE invalidated_reason END,
                updated_at = NOW()
            WHERE org_id = $1 AND conversation_id = $2
            ",
        )
        .bind(org_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(&invalidation_reason)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed superseding prior plans: {err}")))?;

        let sql = format!(
            "INSERT INTO chat_plans (org_id, space_id, conversation_id, parent_conversation_id, \
             topic, version, content, status, plan_open, proposal_status, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', TRUE, 'none', $8) RETURNING {PLAN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(conversation_id.as_uuid())
            .bind(parent_conversation_id.map(|id| id.as_uuid()))
            .bind(topic)
            .bind(next_version)
            .bind(content)
            .bind(created_by.map(|id| id.as_uuid()))
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed inserting plan version: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing plan version: {err}")))?;
        row_to_plan_version(&row)
    }

    /// Invalidates all pending `propose_start_work` cards on a plan conversation.
    pub async fn invalidate_pending_proposals(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        reason: &str,
    ) -> Result<u64, AppError> {
        let res = sqlx::query(
            r"
            UPDATE chat_plans
            SET proposal_status = 'invalidated',
                invalidated_reason = $3,
                status = CASE WHEN status = 'proposed' THEN 'open' ELSE status END,
                updated_at = NOW()
            WHERE org_id = $1 AND conversation_id = $2 AND proposal_status = 'pending'
            ",
        )
        .bind(org_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(reason)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed invalidating plan proposals: {err}")))?;
        Ok(res.rows_affected())
    }

    /// Fetches the latest saved version of a plan conversation.
    pub async fn get_latest_plan(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<Option<ChatPlanVersion>, AppError> {
        let sql = format!(
            "SELECT {PLAN_COLS} FROM chat_plans WHERE org_id = $1 AND conversation_id = $2 \
             ORDER BY version DESC LIMIT 1"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(conversation_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed loading latest plan: {err}")))?;
        row.as_ref().map(row_to_plan_version).transpose()
    }

    /// Attaches a validated L1 HITL `propose_start_work` proposal to the latest plan version.
    pub async fn record_plan_proposal(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        tasks: &[ProposedWorkTask],
    ) -> Result<ChatPlanVersion, AppError> {
        validate_proposed_tasks(tasks)?;
        let latest = self
            .get_latest_plan(org_id, conversation_id)
            .await?
            .ok_or_else(|| AppError::NotFound("no saved plan version found".into()))?;
        let tasks_json = serde_json::to_value(tasks)
            .map_err(|err| AppError::Internal(format!("failed serializing tasks: {err}")))?;
        let sql = format!(
            "UPDATE chat_plans SET proposal_id = $3, proposal_status = 'pending', \
             proposed_tasks_json = $4, invalidated_reason = NULL, status = 'proposed', \
             updated_at = NOW() WHERE id = $1 AND org_id = $2 RETURNING {PLAN_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(latest.id)
            .bind(org_id.as_uuid())
            .bind(proposal_id)
            .bind(tasks_json)
            .fetch_one(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed recording plan proposal: {err}")))?;
        row_to_plan_version(&row)
    }

    /// Atomically approves a pending latest-version plan proposal and spawns 1..=N execution
    /// rows into `bot_team_tasks` seeded solely with the finalized plan text.
    pub async fn approve_plan_and_spawn_tasks(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        to_bot_id: Uuid,
        created_by: UserId,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting approve tx: {err}")))?;

        let lock_sql = format!(
            "SELECT {PLAN_COLS} FROM chat_plans WHERE org_id = $1 AND conversation_id = $2 \
             ORDER BY version DESC LIMIT 1 FOR UPDATE"
        );
        let latest_row = sqlx::query(&lock_sql)
            .bind(org_id.as_uuid())
            .bind(conversation_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed locking latest plan: {err}")))?;

        let plan = latest_row
            .as_ref()
            .map(row_to_plan_version)
            .transpose()?
            .ok_or_else(|| AppError::NotFound("plan not found".into()))?;

        if plan.proposal_id != Some(proposal_id) || plan.proposal_status != ProposalStatus::Pending
        {
            return Err(AppError::Conflict(format!(
                "plan proposal '{proposal_id}' is invalidated or stale"
            )));
        }

        let ordered_tasks = topo_sort_proposed_tasks(&plan.proposed_tasks)?;
        let insert_sql = format!(
            "INSERT INTO bot_team_tasks (org_id, space_id, to_bot_id, title, title_by, payload, \
             status, phase, after_task_id, worktree_branch, source_plan_id, created_by) \
             VALUES ($1, $2, $3, $4, 'bot', $5, 'pending', 'turn', $6, $7, $8, $9) \
             RETURNING {WORK_TASK_COLS}"
        );
        let mut spawned = Vec::with_capacity(ordered_tasks.len());
        let mut id_by_key: HashMap<String, Uuid> = HashMap::with_capacity(ordered_tasks.len());

        for task in &ordered_tasks {
            let trimmed_key = task.task_key.trim();
            let after_task_id = match task
                .after_task_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
            {
                Some(dep_key) => {
                    let dep_id = id_by_key.get(dep_key).copied().ok_or_else(|| {
                        AppError::BadRequest(format!(
                            "proposed task '{trimmed_key}' dependency '{dep_key}' was not resolved in topological order"
                        ))
                    })?;
                    Some(dep_id)
                }
                None => None,
            };
            let spec = SpawnedWorkTaskSpec {
                task_key: trimmed_key.to_string(),
                title: task.title.clone(),
                after_task_key: task.after_task_key.clone(),
                worktree_branch: task.worktree_branch.clone(),
                source_plan_id: plan.id,
                source_plan_version: plan.version,
                finalized_plan_text: plan.content.clone(),
            };
            let task_row = sqlx::query(&insert_sql)
                .bind(plan.org_id.as_uuid())
                .bind(plan.space_id.as_uuid())
                .bind(to_bot_id)
                .bind(&task.title)
                .bind(build_plan_task_payload(&spec))
                .bind(after_task_id)
                .bind(task.worktree_branch.as_deref())
                .bind(plan.id)
                .bind(created_by.as_uuid())
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| AppError::Internal(format!("failed spawning work task: {err}")))?;
            let record = row_to_work_task(&task_row)?;
            id_by_key.insert(trimmed_key.to_string(), record.id);
            spawned.push(record);
        }

        let spawned_ids: Vec<Uuid> = spawned.iter().map(|t| t.id).collect();
        sqlx::query(
            "UPDATE chat_plans SET status = 'approved', plan_open = FALSE, \
             proposal_status = 'approved', spawned_task_ids_json = $3, updated_at = NOW() \
             WHERE id = $1 AND org_id = $2",
        )
        .bind(plan.id)
        .bind(org_id.as_uuid())
        .bind(json!(spawned_ids))
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed finalizing approved plan: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing spawned tasks: {err}")))?;
        Ok(spawned)
    }

    /// Marks a pending latest-version plan proposal as rejected and re-opens the plan for
    /// further editing without spawning any work tasks.
    pub async fn reject_plan_proposal(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        proposal_id: Uuid,
        reason: Option<&str>,
    ) -> Result<ChatPlanVersion, AppError> {
        let mut tx =
            self.db.pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed starting reject plan tx: {err}"))
            })?;

        let lock_sql = format!(
            "SELECT {PLAN_COLS} FROM chat_plans WHERE org_id = $1 AND conversation_id = $2 \
             ORDER BY version DESC LIMIT 1 FOR UPDATE"
        );
        let latest_row = sqlx::query(&lock_sql)
            .bind(org_id.as_uuid())
            .bind(conversation_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed locking latest plan: {err}")))?;

        let plan = latest_row
            .as_ref()
            .map(row_to_plan_version)
            .transpose()?
            .ok_or_else(|| AppError::NotFound("plan not found".into()))?;

        if plan.proposal_id != Some(proposal_id) || plan.proposal_status != ProposalStatus::Pending
        {
            return Err(AppError::Conflict(format!(
                "plan proposal '{proposal_id}' is not pending"
            )));
        }

        let clean_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("rejected_by_reviewer");
        let update_sql = format!(
            "UPDATE chat_plans SET status = 'open', plan_open = TRUE, \
             proposal_status = 'rejected', invalidated_reason = $3, updated_at = NOW() \
             WHERE id = $1 AND org_id = $2 RETURNING {PLAN_COLS}"
        );
        let updated_row = sqlx::query(&update_sql)
            .bind(plan.id)
            .bind(org_id.as_uuid())
            .bind(clean_reason)
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed rejecting plan proposal: {err}")))?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing plan rejection: {err}"))
        })?;
        row_to_plan_version(&updated_row)
    }

    /// Lists non-archived work tasks in a space for Work Capsule & Event Box scheduling.
    pub async fn list_active_work_tasks(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        let sql = format!(
            "SELECT {WORK_TASK_COLS} FROM bot_team_tasks \
             WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL \
             ORDER BY created_at ASC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed listing work tasks: {err}")))?;
        rows.iter().map(row_to_work_task).collect()
    }

    /// Lists completed/failed tasks whose completion report has not yet been delivered.
    pub async fn list_undelivered_reports(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<WorkTaskRecord>, AppError> {
        let sql = format!(
            "SELECT {WORK_TASK_COLS} FROM bot_team_tasks \
             WHERE org_id = $1 AND space_id = $2 AND report_delivered_at IS NULL \
               AND status IN ('completed', 'failed') \
             ORDER BY updated_at ASC LIMIT 100"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed listing undelivered reports: {err}"))
            })?;
        rows.iter().map(row_to_work_task).collect()
    }

    /// Marks a work task's completion report as delivered.
    pub async fn mark_report_delivered(
        &self,
        org_id: OrgId,
        task_id: Uuid,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE bot_team_tasks SET report_delivered_at = NOW(), updated_at = NOW() \
             WHERE id = $1 AND org_id = $2 AND report_delivered_at IS NULL",
        )
        .bind(task_id)
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed marking report delivered: {err}")))?;
        Ok(())
    }

    /// Updates a task's `phase` and optional `status` / `stopped_by` / `result_text`.
    pub async fn update_work_task_phase(
        &self,
        org_id: OrgId,
        task_id: Uuid,
        phase: WorkPhase,
        status: Option<&str>,
        stopped_by: Option<StoppedBy>,
        result_text: Option<&str>,
    ) -> Result<(), AppError> {
        sqlx::query(
            "UPDATE bot_team_tasks SET phase = $3, status = COALESCE($4, status), \
             stopped_by = COALESCE($5, stopped_by), result_text = COALESCE($6, result_text), \
             last_activity_at = NOW(), updated_at = NOW() WHERE id = $1 AND org_id = $2",
        )
        .bind(task_id)
        .bind(org_id.as_uuid())
        .bind(phase.as_str())
        .bind(status)
        .bind(stopped_by.map(StoppedBy::as_str))
        .bind(result_text)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating work task phase: {err}")))?;
        Ok(())
    }

    /// Moves delivered terminal tasks older than 7 days into cold archive.
    pub async fn archive_stale_tasks(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let cutoff = Utc::now() - chrono::Duration::days(WORK_TASK_ARCHIVE_DAYS);
        let res = sqlx::query(
            "UPDATE bot_team_tasks SET archived_at = NOW(), updated_at = NOW() \
             WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL \
               AND report_delivered_at IS NOT NULL \
               AND status IN ('completed', 'failed', 'stopped') AND updated_at <= $3",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(cutoff)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed archiving stale tasks: {err}")))?;
        Ok(res.rows_affected())
    }
}

fn col<'r, T>(row: &'r PgRow, name: &str) -> Result<T, AppError>
where
    T: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid column '{name}': {e}")))
}

fn row_to_plan_version(row: &PgRow) -> Result<ChatPlanVersion, AppError> {
    let status_raw: String = col(row, "status")?;
    let proposal_status_raw: String = col(row, "proposal_status")?;
    let proposed_tasks: Vec<ProposedWorkTask> =
        serde_json::from_value(col::<Value>(row, "proposed_tasks_json")?).unwrap_or_default();
    let spawned_task_ids: Vec<Uuid> =
        serde_json::from_value(col::<Value>(row, "spawned_task_ids_json")?).unwrap_or_default();
    Ok(ChatPlanVersion {
        id: col(row, "id")?,
        org_id: OrgId::from_uuid(col(row, "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "space_id")?),
        conversation_id: ConversationId::from_uuid(col(row, "conversation_id")?),
        parent_conversation_id: col::<Option<Uuid>>(row, "parent_conversation_id")?
            .map(ConversationId::from_uuid),
        topic: col(row, "topic")?,
        version: col(row, "version")?,
        content: col(row, "content")?,
        status: PlanStatus::parse(&status_raw)?,
        plan_open: col(row, "plan_open")?,
        proposal_id: col(row, "proposal_id")?,
        proposal_status: ProposalStatus::parse(&proposal_status_raw)?,
        proposed_tasks,
        invalidated_reason: col(row, "invalidated_reason")?,
        spawned_task_ids,
        created_by: col::<Option<Uuid>>(row, "created_by")?.map(UserId::from_uuid),
        created_at: col(row, "created_at")?,
        updated_at: col(row, "updated_at")?,
    })
}

fn row_to_work_task(row: &PgRow) -> Result<WorkTaskRecord, AppError> {
    let phase_raw: String = col(row, "phase")?;
    let title_by_raw: String = col(row, "title_by")?;
    let stopped_by_raw: Option<String> = col(row, "stopped_by")?;
    Ok(WorkTaskRecord {
        id: col(row, "id")?,
        org_id: OrgId::from_uuid(col(row, "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "space_id")?),
        thread_id: col(row, "thread_id")?,
        from_bot_id: col(row, "from_bot_id")?,
        to_bot_id: col(row, "to_bot_id")?,
        title: col(row, "title")?,
        title_by: TitleBy::parse(&title_by_raw)?,
        payload: col(row, "payload")?,
        status: col(row, "status")?,
        phase: WorkPhase::parse(&phase_raw)?,
        after_task_id: col(row, "after_task_id")?,
        worktree_branch: col(row, "worktree_branch")?,
        stopped_by: stopped_by_raw
            .as_deref()
            .map(StoppedBy::parse)
            .transpose()?,
        source_plan_id: col(row, "source_plan_id")?,
        result_text: col(row, "result_text")?,
        report_delivered_at: col(row, "report_delivered_at")?,
        archived_at: col(row, "archived_at")?,
        last_activity_at: col(row, "last_activity_at")?,
        created_at: col(row, "created_at")?,
        updated_at: col(row, "updated_at")?,
    })
}
