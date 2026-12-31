//! PostgreSQL 17 repository queries and row mappers for `project_projects`,
//! `project_milestones`, and `project_tasks`.
//!
//! Only touches Projects tables plus read-only kernel `spaces` / `space_members` checks.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::projects::{MilestoneSummary, ProjectSummary, TaskSummary};
use fdbase_proto::{
    AppError, MilestoneId, MilestoneStatus, OrgId, ProjectId, ProjectStatus, SpaceId, TaskId,
    TaskPriority, TaskStatus, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Executor, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::{ListTasksFilter, TaskSortOrder, validate_task_transition};

const PROJECT_COLS: &str = "p.id, p.org_id, p.space_id, p.key, p.name, p.description, p.status, \
    p.lead_name, p.color, p.created_by, p.created_at, p.updated_at, \
    (SELECT COUNT(*)::BIGINT FROM project_milestones m WHERE m.project_id = p.id) AS milestone_count, \
    (SELECT COUNT(*)::BIGINT FROM project_tasks t WHERE t.project_id = p.id) AS task_count, \
    (SELECT COUNT(*)::BIGINT FROM project_tasks t WHERE t.project_id = p.id AND t.status = 'done') AS done_task_count";

const MILESTONE_COLS: &str = "m.id, m.project_id, m.org_id, m.space_id, m.title, m.description, \
    m.status, m.due_at, m.position, m.created_by, m.created_at, m.updated_at, \
    (SELECT COUNT(*)::BIGINT FROM project_tasks t WHERE t.milestone_id = m.id) AS task_count, \
    (SELECT COUNT(*)::BIGINT FROM project_tasks t WHERE t.milestone_id = m.id AND t.status = 'done') AS done_task_count";

const TASK_COLS: &str = "t.id, t.project_id, t.milestone_id, t.org_id, t.space_id, t.sequence_no, \
    t.title, t.description, t.status, t.priority, t.assignee_name, t.due_at, \
    t.labels_json, t.linked_uris_json, t.position, t.created_by, t.created_at, t.updated_at";

const TASK_RETURNING: &str = "id, project_id, milestone_id, org_id, space_id, sequence_no, title, \
    description, status, priority, assignee_name, due_at, labels_json, linked_uris_json, position, \
    created_by, created_at, updated_at";

use crate::service::{
    AccessScope, InsertMilestoneParams, InsertProjectParams, InsertTaskParams, SearchTasksParams,
    UpdateMilestoneParams, UpdateProjectParams, UpdateTaskParams,
};

/// PostgreSQL 17 repository for `project_projects`, `project_milestones`, and `project_tasks`.
#[derive(Debug, Clone)]
pub(crate) struct ProjectsRepo {
    db: DbPool,
}

impl ProjectsRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let sql = "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
                   AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = s.id AND sm.user_id = $4)))";
        let exists: bool = sqlx::query_scalar(sql)
            .bind(space_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn ensure_milestone_in_project(
        &self,
        org_id: OrgId,
        project_id: ProjectId,
        milestone_id: MilestoneId,
    ) -> Result<(), AppError> {
        ensure_milestone_in_project_exec(self.db.pool(), org_id, project_id, milestone_id).await
    }

    // ---- Projects ----

    pub(crate) async fn list_projects(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
        status: Option<ProjectStatus>,
    ) -> Result<Vec<ProjectSummary>, AppError> {
        let sql = format!(
            "SELECT {PROJECT_COLS} FROM project_projects p \
             WHERE p.org_id = $1 AND ($2::UUID IS NULL OR p.space_id = $2) \
               AND ($3::TEXT IS NULL OR p.status = $3) \
               AND ($4::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = p.space_id AND sm.user_id = $5)) \
             ORDER BY p.updated_at DESC, p.created_at DESC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.map(|id| id.as_uuid()))
            .bind(status.map(|s| s.as_str()))
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing projects", e))?;
        rows.iter().map(row_to_project_summary).collect()
    }

    pub(crate) async fn get_project(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
    ) -> Result<ProjectSummary, AppError> {
        let sql = format!(
            "SELECT {PROJECT_COLS} FROM project_projects p \
             WHERE p.id = $1 AND p.org_id = $2 \
               AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = p.space_id AND sm.user_id = $4))"
        );
        let row = sqlx::query(&sql)
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching project", e))?;
        row.as_ref().map_or_else(
            || {
                Err(AppError::NotFound(format!(
                    "project '{project_id}' not found"
                )))
            },
            row_to_project_summary,
        )
    }

    pub(crate) async fn insert_project(
        &self,
        p: InsertProjectParams,
    ) -> Result<ProjectSummary, AppError> {
        let sql = "INSERT INTO project_projects \
                   (org_id, space_id, key, name, description, status, lead_name, color, created_by) \
                   VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8) \
                   RETURNING id, org_id, space_id, key, name, description, status, lead_name, color, \
                   created_by, created_at, updated_at, 0::BIGINT AS milestone_count, \
                   0::BIGINT AS task_count, 0::BIGINT AS done_task_count";
        let row = sqlx::query(sql)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.key)
            .bind(&p.name)
            .bind(&p.description)
            .bind(&p.lead_name)
            .bind(&p.color)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| map_unique_conflict(e, "project key already exists in this space"))?;
        row_to_project_summary(&row)
    }

    pub(crate) async fn update_project(
        &self,
        p: UpdateProjectParams,
    ) -> Result<ProjectSummary, AppError> {
        let sql = "UPDATE project_projects \
                   SET name = $1, description = $2, status = $3, lead_name = $4, color = $5, updated_at = now() \
                   WHERE id = $6 AND org_id = $7 \
                     AND ($8::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = project_projects.space_id AND sm.user_id = $9))";
        let res = sqlx::query(sql)
            .bind(&p.name)
            .bind(&p.description)
            .bind(p.status.as_str())
            .bind(&p.lead_name)
            .bind(&p.color)
            .bind(p.project_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("updating project", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "project '{}' not found",
                p.project_id
            )));
        }
        self.get_project(p.scope, p.project_id).await
    }

    pub(crate) async fn delete_project_returning_space(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
    ) -> Result<SpaceId, AppError> {
        let sql = "DELETE FROM project_projects WHERE id = $1 AND org_id = $2 \
                   AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                       WHERE sm.space_id = project_projects.space_id AND sm.user_id = $4)) \
                   RETURNING space_id";
        let row = sqlx::query(sql)
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting project", e))?;
        let Some(row) = row else {
            return Err(AppError::NotFound(format!(
                "project '{project_id}' not found"
            )));
        };
        Ok(SpaceId::from_uuid(col(
            &row,
            "project_projects",
            "space_id",
        )?))
    }

    pub(crate) async fn delete_space_projects(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let res = sqlx::query("DELETE FROM project_projects WHERE org_id = $1 AND space_id = $2")
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting space projects", e))?;
        Ok(res.rows_affected())
    }

    // ---- Milestones ----

    pub(crate) async fn list_milestones(
        &self,
        org_id: OrgId,
        project_id: ProjectId,
    ) -> Result<Vec<MilestoneSummary>, AppError> {
        let sql = format!(
            "SELECT {MILESTONE_COLS} FROM project_milestones m \
             WHERE m.project_id = $1 AND m.org_id = $2 \
             ORDER BY m.position ASC, m.created_at ASC LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(project_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing milestones", e))?;
        rows.iter().map(row_to_milestone_summary).collect()
    }

    pub(crate) async fn get_milestone(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
        milestone_id: MilestoneId,
    ) -> Result<MilestoneSummary, AppError> {
        let sql = format!(
            "SELECT {MILESTONE_COLS} FROM project_milestones m \
             WHERE m.id = $1 AND m.project_id = $2 AND m.org_id = $3 \
               AND ($4::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = m.space_id AND sm.user_id = $5))"
        );
        let row = sqlx::query(&sql)
            .bind(milestone_id.as_uuid())
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching milestone", e))?;
        row.as_ref().map_or_else(
            || Err(not_found_in_project("milestone", milestone_id, project_id)),
            row_to_milestone_summary,
        )
    }

    pub(crate) async fn insert_milestone(
        &self,
        p: InsertMilestoneParams,
    ) -> Result<MilestoneSummary, AppError> {
        let sql = "INSERT INTO project_milestones \
                   (project_id, org_id, space_id, title, description, status, due_at, position, created_by) \
                   VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8) \
                   RETURNING id, project_id, org_id, space_id, title, description, status, due_at, \
                   position, created_by, created_at, updated_at, 0::BIGINT AS task_count, \
                   0::BIGINT AS done_task_count";
        let row = sqlx::query(sql)
            .bind(p.project_id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(&p.title)
            .bind(&p.description)
            .bind(p.due_at)
            .bind(p.position)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("creating milestone", e))?;
        row_to_milestone_summary(&row)
    }

    pub(crate) async fn update_milestone(
        &self,
        p: UpdateMilestoneParams,
    ) -> Result<MilestoneSummary, AppError> {
        let sql = "UPDATE project_milestones \
                   SET title = $1, description = $2, status = $3, due_at = $4, position = $5, updated_at = now() \
                   WHERE id = $6 AND project_id = $7 AND org_id = $8 \
                     AND ($9::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = project_milestones.space_id AND sm.user_id = $10))";
        let res = sqlx::query(sql)
            .bind(&p.title)
            .bind(&p.description)
            .bind(p.status.as_str())
            .bind(p.due_at)
            .bind(p.position)
            .bind(p.milestone_id.as_uuid())
            .bind(p.project_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("updating milestone", e))?;
        if res.rows_affected() == 0 {
            return Err(not_found_in_project(
                "milestone",
                p.milestone_id,
                p.project_id,
            ));
        }
        self.get_milestone(p.scope, p.project_id, p.milestone_id)
            .await
    }

    pub(crate) async fn delete_milestone(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
        milestone_id: MilestoneId,
    ) -> Result<(), AppError> {
        let sql = "DELETE FROM project_milestones WHERE id = $1 AND project_id = $2 AND org_id = $3 \
                   AND ($4::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                       WHERE sm.space_id = project_milestones.space_id AND sm.user_id = $5))";
        let res = sqlx::query(sql)
            .bind(milestone_id.as_uuid())
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting milestone", e))?;
        if res.rows_affected() == 0 {
            return Err(not_found_in_project("milestone", milestone_id, project_id));
        }
        Ok(())
    }

    // ---- Tasks ----

    pub(crate) async fn list_tasks(
        &self,
        org_id: OrgId,
        project_id: ProjectId,
        filter: &ListTasksFilter,
    ) -> Result<Vec<TaskSummary>, AppError> {
        let order_clause = match filter.sort {
            TaskSortOrder::Position => "ORDER BY t.position ASC, t.created_at DESC",
            TaskSortOrder::Priority => {
                "ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 \
                 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END ASC, t.position ASC, t.created_at DESC"
            }
            TaskSortOrder::DueAt => {
                "ORDER BY t.due_at ASC NULLS LAST, t.position ASC, t.created_at DESC"
            }
            TaskSortOrder::UpdatedAt => "ORDER BY t.updated_at DESC, t.created_at DESC",
        };
        let sql = format!(
            "SELECT {TASK_COLS} FROM project_tasks t \
             WHERE t.project_id = $1 AND t.org_id = $2 \
               AND ($3::TEXT IS NULL OR t.status = $3) \
               AND ($4::TEXT IS NULL OR t.priority = $4) \
               AND ($5::UUID IS NULL OR t.milestone_id = $5) \
               AND ($6::TEXT IS NULL OR t.assignee_name ILIKE '%' || $6 || '%') \
               AND ($7::TEXT IS NULL \
                    OR to_tsvector('simple', coalesce(t.title, '') || ' ' || coalesce(t.description, '')) \
                       @@ plainto_tsquery('simple', $7) \
                    OR t.title ILIKE '%' || $7 || '%' OR t.description ILIKE '%' || $7 || '%') \
             {order_clause} LIMIT 500"
        );
        let assignee = filter
            .assignee
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let query = filter
            .query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let rows = sqlx::query(&sql)
            .bind(project_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(filter.status.map(|s| s.as_str()))
            .bind(filter.priority.map(|p| p.as_str()))
            .bind(filter.milestone_id.map(|id| id.as_uuid()))
            .bind(assignee)
            .bind(query)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing project tasks", e))?;
        rows.iter().map(row_to_task_summary).collect()
    }

    pub(crate) async fn get_task(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
        task_id: TaskId,
    ) -> Result<TaskSummary, AppError> {
        let sql = format!(
            "SELECT {TASK_COLS} FROM project_tasks t \
             WHERE t.id = $1 AND t.project_id = $2 AND t.org_id = $3 \
               AND ($4::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = t.space_id AND sm.user_id = $5))"
        );
        let row = sqlx::query(&sql)
            .bind(task_id.as_uuid())
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching project task", e))?;
        row.as_ref().map_or_else(
            || Err(not_found_in_project("task", task_id, project_id)),
            row_to_task_summary,
        )
    }

    pub(crate) async fn insert_task(&self, p: InsertTaskParams) -> Result<TaskSummary, AppError> {
        let labels_json = encode_json(&p.labels, "labels")?;
        let linked_uris_json = encode_json(&p.linked_uris, "linked_uris")?;
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting tx", e))?;

        let seq_sql = "UPDATE project_projects SET next_task_seq = next_task_seq + 1, updated_at = now() \
                       WHERE id = $1 AND org_id = $2 \
                         AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                             WHERE sm.space_id = project_projects.space_id AND sm.user_id = $4)) \
                       RETURNING space_id, (next_task_seq - 1) AS sequence_no";
        let seq_row = sqlx::query(seq_sql)
            .bind(p.project_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("reserving task sequence", e))?;
        let Some(seq_row) = seq_row else {
            return Err(AppError::NotFound(format!(
                "project '{}' not found",
                p.project_id
            )));
        };

        let space_id = SpaceId::from_uuid(col(&seq_row, "project_projects", "space_id")?);
        let sequence_no: i32 = col(&seq_row, "project_projects", "sequence_no")?;
        if let Some(mid) = p.milestone_id {
            ensure_milestone_in_project_exec(&mut *tx, p.scope.org_id, p.project_id, mid).await?;
        }

        let insert_sql = format!(
            "INSERT INTO project_tasks (project_id, milestone_id, org_id, space_id, sequence_no, \
             title, description, status, priority, assignee_name, due_at, labels_json, \
             linked_uris_json, position, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) \
             RETURNING {TASK_RETURNING}"
        );
        let row = sqlx::query(&insert_sql)
            .bind(p.project_id.as_uuid())
            .bind(p.milestone_id.map(|id| id.as_uuid()))
            .bind(p.scope.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(sequence_no)
            .bind(&p.title)
            .bind(&p.description)
            .bind(p.status.as_str())
            .bind(p.priority.as_str())
            .bind(&p.assignee_name)
            .bind(p.due_at)
            .bind(labels_json)
            .bind(linked_uris_json)
            .bind(p.position)
            .bind(p.created_by.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("inserting project task", e))?;
        tx.commit()
            .await
            .map_err(|e| db_err("committing task creation", e))?;
        row_to_task_summary(&row)
    }

    pub(crate) async fn update_task(&self, p: UpdateTaskParams) -> Result<TaskSummary, AppError> {
        let labels_json = encode_json(&p.labels, "labels")?;
        let linked_uris_json = encode_json(&p.linked_uris, "linked_uris")?;
        let sql = format!(
            "UPDATE project_tasks SET milestone_id = $1, title = $2, description = $3, status = $4, \
             priority = $5, assignee_name = $6, due_at = $7, labels_json = $8, linked_uris_json = $9, \
             position = $10, updated_at = now() \
             WHERE id = $11 AND project_id = $12 AND org_id = $13 \
               AND ($14::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = project_tasks.space_id AND sm.user_id = $15)) \
             RETURNING {TASK_RETURNING}"
        );
        let row = sqlx::query(&sql)
            .bind(p.milestone_id.map(|id| id.as_uuid()))
            .bind(&p.title)
            .bind(&p.description)
            .bind(p.status.as_str())
            .bind(p.priority.as_str())
            .bind(&p.assignee_name)
            .bind(p.due_at)
            .bind(labels_json)
            .bind(linked_uris_json)
            .bind(p.position)
            .bind(p.task_id.as_uuid())
            .bind(p.project_id.as_uuid())
            .bind(p.scope.org_id.as_uuid())
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating project task", e))?;
        row.as_ref().map_or_else(
            || Err(not_found_in_project("task", p.task_id, p.project_id)),
            row_to_task_summary,
        )
    }

    pub(crate) async fn batch_transition_tasks(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
        task_ids: &[TaskId],
        target_status: TaskStatus,
    ) -> Result<Vec<TaskSummary>, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting batch tx", e))?;
        let access_sql = "SELECT EXISTS(SELECT 1 FROM project_projects p WHERE p.id = $1 AND p.org_id = $2 \
                          AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                              WHERE sm.space_id = p.space_id AND sm.user_id = $4)))";
        let accessible: bool = sqlx::query_scalar(access_sql)
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_err("verifying project access", e))?;
        if !accessible {
            return Err(AppError::NotFound(format!(
                "project '{project_id}' not found"
            )));
        }

        let raw_ids: Vec<Uuid> = task_ids.iter().map(TaskId::as_uuid).collect();
        let locked = sqlx::query(
            "SELECT id, status FROM project_tasks WHERE project_id = $1 AND org_id = $2 AND id = ANY($3) FOR UPDATE",
        )
        .bind(project_id.as_uuid())
        .bind(scope.org_id.as_uuid())
        .bind(&raw_ids)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_err("locking tasks for batch transition", e))?;

        let mut status_by_id: HashMap<Uuid, TaskStatus> = HashMap::with_capacity(locked.len());
        for row in &locked {
            let id: Uuid = col(row, "project_tasks", "id")?;
            let status_raw: String = col(row, "project_tasks", "status")?;
            status_by_id.insert(id, status_raw.parse::<TaskStatus>()?);
        }
        for task_id in task_ids {
            let Some(&cur) = status_by_id.get(&task_id.as_uuid()) else {
                return Err(not_found_in_project("task", *task_id, project_id));
            };
            validate_task_transition(cur, target_status)?;
        }

        let update_sql = format!(
            "UPDATE project_tasks SET status = $1, updated_at = now() \
             WHERE project_id = $2 AND org_id = $3 AND id = ANY($4) RETURNING {TASK_RETURNING}"
        );
        let updated = sqlx::query(&update_sql)
            .bind(target_status.as_str())
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(&raw_ids)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_err("updating tasks in batch", e))?;
        tx.commit()
            .await
            .map_err(|e| db_err("committing batch transition", e))?;

        let mut by_id: HashMap<TaskId, TaskSummary> = HashMap::with_capacity(updated.len());
        for row in &updated {
            let task = row_to_task_summary(row)?;
            by_id.insert(task.id, task);
        }
        Ok(task_ids.iter().filter_map(|id| by_id.remove(id)).collect())
    }

    pub(crate) async fn delete_task(
        &self,
        scope: AccessScope,
        project_id: ProjectId,
        task_id: TaskId,
    ) -> Result<(), AppError> {
        let sql = "DELETE FROM project_tasks WHERE id = $1 AND project_id = $2 AND org_id = $3 \
                   AND ($4::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                       WHERE sm.space_id = project_tasks.space_id AND sm.user_id = $5))";
        let res = sqlx::query(sql)
            .bind(task_id.as_uuid())
            .bind(project_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|e| db_err("deleting project task", e))?;
        if res.rows_affected() == 0 {
            return Err(not_found_in_project("task", task_id, project_id));
        }
        Ok(())
    }

    pub(crate) async fn search_tasks(
        &self,
        p: SearchTasksParams<'_>,
    ) -> Result<Vec<TaskSummary>, AppError> {
        let sql = format!(
            "SELECT {TASK_COLS}, \
                    (ts_rank(to_tsvector('simple', coalesce(t.title, '') || ' ' || coalesce(t.description, '')), \
                             plainto_tsquery('simple', $3)) \
                     + CASE WHEN t.title ILIKE '%' || $3 || '%' THEN 1.0 ELSE 0.0 END \
                     + CASE WHEN t.description ILIKE '%' || $3 || '%' THEN 0.4 ELSE 0.0 END)::REAL AS rank \
             FROM project_tasks t \
             WHERE t.org_id = $1 AND ($2::UUID IS NULL OR t.space_id = $2) \
               AND ($5::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = t.space_id AND sm.user_id = $6)) \
               AND (to_tsvector('simple', coalesce(t.title, '') || ' ' || coalesce(t.description, '')) \
                        @@ plainto_tsquery('simple', $3) \
                    OR t.title ILIKE '%' || $3 || '%' OR t.description ILIKE '%' || $3 || '%') \
             ORDER BY rank DESC, t.updated_at DESC LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(p.scope.org_id.as_uuid())
            .bind(p.space_id.map(|id| id.as_uuid()))
            .bind(p.query)
            .bind(p.limit)
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("searching project tasks", e))?;
        rows.iter().map(row_to_task_summary).collect()
    }
}

async fn ensure_milestone_in_project_exec<'e, E>(
    exec: E,
    org_id: OrgId,
    project_id: ProjectId,
    milestone_id: MilestoneId,
) -> Result<(), AppError>
where
    E: Executor<'e, Database = Postgres>,
{
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM project_milestones WHERE id = $1 AND project_id = $2 AND org_id = $3)",
    )
    .bind(milestone_id.as_uuid())
    .bind(project_id.as_uuid())
    .bind(org_id.as_uuid())
    .fetch_one(exec)
    .await
    .map_err(|e| db_err("verifying milestone", e))?;
    if !exists {
        return Err(AppError::BadRequest(format!(
            "milestone '{milestone_id}' does not belong to project '{project_id}'"
        )));
    }
    Ok(())
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn not_found_in_project(kind: &str, id: impl std::fmt::Display, project_id: ProjectId) -> AppError {
    AppError::NotFound(format!("{kind} '{id}' not found in project '{project_id}'"))
}

fn encode_json(values: &[String], field: &str) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(values)
        .map_err(|e| AppError::Internal(format!("failed serializing {field}: {e}")))
}

fn map_unique_conflict(err: sqlx::Error, message: &str) -> AppError {
    if let sqlx::Error::Database(ref db_err) = err
        && db_err.code().as_deref() == Some("23505")
    {
        return AppError::Conflict(message.to_string());
    }
    AppError::Internal(format!("database error: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn decode_string_vec(value: serde_json::Value, field: &str) -> Result<Vec<String>, AppError> {
    serde_json::from_value(value)
        .map_err(|e| AppError::Internal(format!("invalid project_tasks.{field}: {e}")))
}

fn row_to_project_summary(row: &PgRow) -> Result<ProjectSummary, AppError> {
    let status_raw: String = col(row, "project_projects", "status")?;
    Ok(ProjectSummary {
        id: ProjectId::from_uuid(col(row, "project_projects", "id")?),
        org_id: OrgId::from_uuid(col(row, "project_projects", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "project_projects", "space_id")?),
        key: col(row, "project_projects", "key")?,
        name: col(row, "project_projects", "name")?,
        description: col(row, "project_projects", "description")?,
        status: status_raw.parse::<ProjectStatus>()?,
        lead_name: col(row, "project_projects", "lead_name")?,
        color: col(row, "project_projects", "color")?,
        milestone_count: col(row, "project_projects", "milestone_count")?,
        task_count: col(row, "project_projects", "task_count")?,
        done_task_count: col(row, "project_projects", "done_task_count")?,
        created_by: col::<Option<Uuid>>(row, "project_projects", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "project_projects", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "project_projects", "updated_at")?,
    })
}

fn row_to_milestone_summary(row: &PgRow) -> Result<MilestoneSummary, AppError> {
    let status_raw: String = col(row, "project_milestones", "status")?;
    Ok(MilestoneSummary {
        id: MilestoneId::from_uuid(col(row, "project_milestones", "id")?),
        project_id: ProjectId::from_uuid(col(row, "project_milestones", "project_id")?),
        org_id: OrgId::from_uuid(col(row, "project_milestones", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "project_milestones", "space_id")?),
        title: col(row, "project_milestones", "title")?,
        description: col(row, "project_milestones", "description")?,
        status: status_raw.parse::<MilestoneStatus>()?,
        due_at: col(row, "project_milestones", "due_at")?,
        task_count: col(row, "project_milestones", "task_count")?,
        done_task_count: col(row, "project_milestones", "done_task_count")?,
        position: col(row, "project_milestones", "position")?,
        created_by: col::<Option<Uuid>>(row, "project_milestones", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "project_milestones", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "project_milestones", "updated_at")?,
    })
}

fn row_to_task_summary(row: &PgRow) -> Result<TaskSummary, AppError> {
    let status_raw: String = col(row, "project_tasks", "status")?;
    let priority_raw: String = col(row, "project_tasks", "priority")?;
    let labels_val: serde_json::Value = col(row, "project_tasks", "labels_json")?;
    let linked_uris_val: serde_json::Value = col(row, "project_tasks", "linked_uris_json")?;
    Ok(TaskSummary {
        id: TaskId::from_uuid(col(row, "project_tasks", "id")?),
        project_id: ProjectId::from_uuid(col(row, "project_tasks", "project_id")?),
        milestone_id: col::<Option<Uuid>>(row, "project_tasks", "milestone_id")?
            .map(MilestoneId::from_uuid),
        org_id: OrgId::from_uuid(col(row, "project_tasks", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "project_tasks", "space_id")?),
        sequence_no: col(row, "project_tasks", "sequence_no")?,
        title: col(row, "project_tasks", "title")?,
        description: col(row, "project_tasks", "description")?,
        status: status_raw.parse::<TaskStatus>()?,
        priority: priority_raw.parse::<TaskPriority>()?,
        assignee_name: col(row, "project_tasks", "assignee_name")?,
        due_at: col(row, "project_tasks", "due_at")?,
        labels: decode_string_vec(labels_val, "labels_json")?,
        linked_uris: decode_string_vec(linked_uris_val, "linked_uris_json")?,
        position: col(row, "project_tasks", "position")?,
        created_by: col::<Option<Uuid>>(row, "project_tasks", "created_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "project_tasks", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "project_tasks", "updated_at")?,
    })
}
