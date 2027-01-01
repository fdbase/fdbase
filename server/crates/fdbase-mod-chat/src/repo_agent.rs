//! PostgreSQL 17 repository operations for ADR-0008 unified `core.agent` runtime:
//! - Idempotent single-supervisor conversation per Space
//! - Isomorphic worker conversations + atomic batch fan-in barrier (`FOR UPDATE`)
//! - Mid-session executor metadata persistence
//! - Audit-preserving transactional rewind (`rewound_at` + metadata without hard-delete)

use chrono::Utc;
use fdbase_proto::dto::agent::WorkerConversationSummary;
use fdbase_proto::dto::chat::{ConversationSummary, ExecutorTargetDto, WorkerConversationStatus};
use fdbase_proto::{AppError, ConversationId, OrgId, ProviderId, SpaceId, UserId};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::agent_hub::{
    SUPERVISOR_DEFAULT_AGENT_COLOR, SUPERVISOR_DEFAULT_AGENT_NAME, SUPERVISOR_DEFAULT_TITLE,
    build_initial_worker_metadata, derive_conversation_dot, parse_conversation_metadata,
};
use crate::repo::{ChatRepo, row_to_conversation_summary};

/// Outcome of atomically recording a worker's settlement (`Completed`/`Blocked`) and checking
/// whether all siblings in its `batch_id` have now settled.
#[derive(Debug, Clone)]
pub(crate) struct WorkerSettlementOutcome {
    pub worker: WorkerConversationSummary,
    pub parent_conversation_id: ConversationId,
    pub batch_id: Option<Uuid>,
    /// Populated ONCE when all siblings in `batch_id` have settled and the batch has not yet
    /// reported back to the supervisor.
    pub settled_batch_workers: Option<Vec<WorkerConversationSummary>>,
}

impl ChatRepo {
    /// Idempotently gets or creates the Space's single pinned Super Agent conversation
    /// (`conversation_kind = 'supervisor'`), protected by PG17 partial unique index
    /// `idx_conversations_single_supervisor_per_space`.
    pub(crate) async fn get_or_create_supervisor_conversation(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: UserId,
    ) -> Result<ConversationSummary, AppError> {
        self.ensure_space_in_org(org_id, space_id).await?;

        let insert_res = sqlx::query(
            r"
            INSERT INTO conversations (
                org_id,
                space_id,
                title,
                agent_name,
                agent_color,
                conversation_kind,
                metadata_json,
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, 'supervisor', '{}'::jsonb, $6)
            ON CONFLICT (org_id, space_id) WHERE conversation_kind = 'supervisor'
            DO NOTHING
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(SUPERVISOR_DEFAULT_TITLE)
        .bind(SUPERVISOR_DEFAULT_AGENT_NAME)
        .bind(SUPERVISOR_DEFAULT_AGENT_COLOR)
        .bind(created_by.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed upserting space supervisor conversation: {err}"
            ))
        })?;
        let _ = insert_res;

        let row = sqlx::query(
            r"
            SELECT
                c.id,
                c.org_id,
                c.space_id,
                c.title,
                c.agent_name,
                c.agent_color,
                c.provider_id,
                c.model_override,
                c.last_message_preview,
                c.last_message_at,
                COALESCE(a.pending_count, 0) AS pending_approval_count,
                a.latest_title AS pending_approval_title,
                c.created_at,
                c.updated_at,
                c.conversation_kind,
                c.parent_conversation_id,
                c.metadata_json
            FROM conversations c
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*)::BIGINT AS pending_count,
                    (
                        SELECT ap2.title
                        FROM approvals ap2
                        WHERE ap2.conversation_id = c.id
                          AND ap2.org_id = c.org_id
                          AND ap2.status = 'pending'
                        ORDER BY ap2.created_at DESC
                        LIMIT 1
                    ) AS latest_title
                FROM approvals ap
                WHERE ap.conversation_id = c.id
                  AND ap.org_id = c.org_id
                  AND ap.status = 'pending'
            ) a ON TRUE
            WHERE c.org_id = $1
              AND c.space_id = $2
              AND c.conversation_kind = 'supervisor'
            LIMIT 1
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed loading space supervisor conversation: {err}"
            ))
        })?;

        match row {
            Some(r) => row_to_conversation_summary(&r),
            None => Err(AppError::Internal(format!(
                "supervisor conversation missing after upsert for space '{space_id}'"
            ))),
        }
    }

    /// Inserts an isomorphic worker conversation (`conversation_kind = 'worker'`) bound to
    /// `parent_conversation_id` and `batch_id`.
    #[allow(clippy::too_many_arguments)]
    // reason: worker creation binds hierarchy, batch, optional bot preset, and executor target
    pub(crate) async fn insert_worker_conversation(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        parent_conversation_id: ConversationId,
        batch_id: Uuid,
        title: &str,
        agent_name: &str,
        agent_color: &str,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        bot_id: Option<Uuid>,
        executor: Option<&ExecutorTargetDto>,
        created_by: UserId,
    ) -> Result<WorkerConversationSummary, AppError> {
        let metadata = build_initial_worker_metadata(batch_id, bot_id, executor);
        let row = sqlx::query(
            r"
            INSERT INTO conversations (
                org_id,
                space_id,
                title,
                agent_name,
                agent_color,
                provider_id,
                model_override,
                conversation_kind,
                parent_conversation_id,
                metadata_json,
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'worker', $8, $9, $10)
            RETURNING
                id,
                org_id,
                space_id,
                title,
                agent_name,
                agent_color,
                provider_id,
                model_override,
                last_message_preview,
                last_message_at,
                0::BIGINT AS pending_approval_count,
                NULL::TEXT AS pending_approval_title,
                created_at,
                updated_at,
                conversation_kind,
                parent_conversation_id,
                metadata_json
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(title)
        .bind(agent_name)
        .bind(agent_color)
        .bind(provider_id.map(|id| id.as_uuid()))
        .bind(model_override)
        .bind(parent_conversation_id.as_uuid())
        .bind(&metadata)
        .bind(created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating worker conversation: {err}")))?;

        let conv = row_to_conversation_summary(&row)?;
        Ok(build_worker_summary(
            conv,
            parent_conversation_id,
            &metadata,
        ))
    }

    /// Lists recent worker conversations spawned under `parent_conversation_id`.
    pub(crate) async fn list_worker_conversations_for_parent(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        parent_conversation_id: ConversationId,
        limit: i64,
    ) -> Result<Vec<WorkerConversationSummary>, AppError> {
        let rows = sqlx::query(
            r"
            SELECT
                c.id,
                c.org_id,
                c.space_id,
                c.title,
                c.agent_name,
                c.agent_color,
                c.provider_id,
                c.model_override,
                c.last_message_preview,
                c.last_message_at,
                COALESCE(a.pending_count, 0) AS pending_approval_count,
                a.latest_title AS pending_approval_title,
                c.created_at,
                c.updated_at,
                c.conversation_kind,
                c.parent_conversation_id,
                c.metadata_json
            FROM conversations c
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*)::BIGINT AS pending_count,
                    (
                        SELECT ap2.title
                        FROM approvals ap2
                        WHERE ap2.conversation_id = c.id
                          AND ap2.org_id = c.org_id
                          AND ap2.status = 'pending'
                        ORDER BY ap2.created_at DESC
                        LIMIT 1
                    ) AS latest_title
                FROM approvals ap
                WHERE ap.conversation_id = c.id
                  AND ap.org_id = c.org_id
                  AND ap.status = 'pending'
            ) a ON TRUE
            WHERE c.org_id = $1
              AND c.space_id = $2
              AND c.conversation_kind = 'worker'
              AND c.parent_conversation_id = $3
            ORDER BY c.updated_at DESC, c.created_at DESC
            LIMIT $4
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(parent_conversation_id.as_uuid())
        .bind(limit.clamp(1, 100))
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing worker conversations: {err}")))?;

        let mut workers = Vec::with_capacity(rows.len());
        for row in &rows {
            let meta: Value = row.try_get("metadata_json").unwrap_or_else(|_| json!({}));
            let conv = row_to_conversation_summary(row)?;
            workers.push(build_worker_summary(conv, parent_conversation_id, &meta));
        }
        Ok(workers)
    }

    /// Lists all blocked worker conversations across a space (for Needs You aggregator).
    pub(crate) async fn list_blocked_worker_conversations(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<WorkerConversationSummary>, AppError> {
        let rows = sqlx::query(
            r"
            SELECT
                c.id,
                c.org_id,
                c.space_id,
                c.title,
                c.agent_name,
                c.agent_color,
                c.provider_id,
                c.model_override,
                c.last_message_preview,
                c.last_message_at,
                COALESCE(a.pending_count, 0) AS pending_approval_count,
                a.latest_title AS pending_approval_title,
                c.created_at,
                c.updated_at,
                c.conversation_kind,
                c.parent_conversation_id,
                c.metadata_json
            FROM conversations c
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*)::BIGINT AS pending_count,
                    (
                        SELECT ap2.title
                        FROM approvals ap2
                        WHERE ap2.conversation_id = c.id
                          AND ap2.org_id = c.org_id
                          AND ap2.status = 'pending'
                        ORDER BY ap2.created_at DESC
                        LIMIT 1
                    ) AS latest_title
                FROM approvals ap
                WHERE ap.conversation_id = c.id
                  AND ap.org_id = c.org_id
                  AND ap.status = 'pending'
            ) a ON TRUE
            WHERE c.org_id = $1
              AND c.space_id = $2
              AND c.conversation_kind = 'worker'
              AND c.metadata_json->>'worker_status' = 'blocked'
            ORDER BY c.updated_at DESC
            LIMIT $3
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(limit.clamp(1, 100))
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing blocked workers: {err}")))?;

        let mut workers = Vec::with_capacity(rows.len());
        for row in &rows {
            let meta: Value = row.try_get("metadata_json").unwrap_or_else(|_| json!({}));
            let conv = row_to_conversation_summary(row)?;
            let parent_id = conv.parent_conversation_id.unwrap_or(conv.id);
            workers.push(build_worker_summary(conv, parent_id, &meta));
        }
        Ok(workers)
    }

    /// Atomically updates a worker conversation to `Completed` or `Blocked` under a PG17
    /// transaction that locks the parent supervisor conversation (`FOR UPDATE`) to evaluate the
    /// batch fan-in barrier. Returns `settled_batch_workers: Some(...)` ONCE when all siblings in
    /// `batch_id` have reached a settled state.
    pub(crate) async fn settle_worker_and_check_batch_barrier(
        &self,
        org_id: OrgId,
        worker_conversation_id: ConversationId,
        status: WorkerConversationStatus,
        closure_summary: Option<&str>,
        blocked_reason: Option<&str>,
    ) -> Result<WorkerSettlementOutcome, AppError> {
        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting worker settlement tx: {err}"))
        })?;

        let worker_row = sqlx::query(
            r"
            SELECT parent_conversation_id, metadata_json
            FROM conversations
            WHERE id = $1 AND org_id = $2 AND conversation_kind = 'worker'
            FOR UPDATE
            ",
        )
        .bind(worker_conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed locking worker conversation: {err}")))?;

        let Some(worker_row) = worker_row else {
            return Err(AppError::NotFound(format!(
                "worker conversation '{worker_conversation_id}' not found"
            )));
        };

        let parent_uuid: Option<Uuid> = worker_row
            .try_get("parent_conversation_id")
            .map_err(|err| AppError::Internal(format!("invalid parent_conversation_id: {err}")))?;
        let parent_conversation_id = parent_uuid
            .map(ConversationId::from_uuid)
            .unwrap_or(worker_conversation_id);
        let mut meta: Value = worker_row
            .try_get("metadata_json")
            .unwrap_or_else(|_| json!({}));

        // Lock parent supervisor row to serialize batch fan-in barrier checks cleanly.
        if parent_conversation_id != worker_conversation_id {
            let _ = sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
            )
            .bind(parent_conversation_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed locking supervisor conversation: {err}"))
            })?;
        }

        let now = Utc::now();
        if let Some(obj) = meta.as_object_mut() {
            obj.insert("worker_status".to_string(), json!(status.as_str()));
            obj.insert("settled_at".to_string(), json!(now.to_rfc3339()));
            if let Some(summary) = closure_summary.map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("closure_summary".to_string(), json!(summary));
            }
            if let Some(reason) = blocked_reason.map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("blocked_reason".to_string(), json!(reason));
            } else if status == WorkerConversationStatus::Completed {
                obj.remove("blocked_reason");
            }
        }

        let updated_row = sqlx::query(
            r"
            UPDATE conversations
            SET metadata_json = $1,
                updated_at = now()
            WHERE id = $2 AND org_id = $3
            RETURNING
                id,
                org_id,
                space_id,
                title,
                agent_name,
                agent_color,
                provider_id,
                model_override,
                last_message_preview,
                last_message_at,
                0::BIGINT AS pending_approval_count,
                NULL::TEXT AS pending_approval_title,
                created_at,
                updated_at,
                conversation_kind,
                parent_conversation_id,
                metadata_json
            ",
        )
        .bind(&meta)
        .bind(worker_conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating worker settlement: {err}")))?;

        let updated_conv = row_to_conversation_summary(&updated_row)?;
        let worker_summary = build_worker_summary(updated_conv, parent_conversation_id, &meta);
        let parsed = parse_conversation_metadata(&meta);

        let settled_batch_workers = if let Some(batch_id) = parsed.batch_id {
            let sibling_rows = sqlx::query(
                r"
                SELECT
                    c.id,
                    c.org_id,
                    c.space_id,
                    c.title,
                    c.agent_name,
                    c.agent_color,
                    c.provider_id,
                    c.model_override,
                    c.last_message_preview,
                    c.last_message_at,
                    0::BIGINT AS pending_approval_count,
                    NULL::TEXT AS pending_approval_title,
                    c.created_at,
                    c.updated_at,
                    c.conversation_kind,
                    c.parent_conversation_id,
                    c.metadata_json
                FROM conversations c
                WHERE c.org_id = $1
                  AND c.parent_conversation_id = $2
                  AND c.conversation_kind = 'worker'
                  AND c.metadata_json->>'batch_id' = $3
                ORDER BY c.created_at ASC
                ",
            )
            .bind(org_id.as_uuid())
            .bind(parent_conversation_id.as_uuid())
            .bind(batch_id.to_string())
            .fetch_all(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed loading batch worker siblings: {err}"))
            })?;

            let mut all_settled = !sibling_rows.is_empty();
            let mut already_reported = true;
            let mut summaries = Vec::with_capacity(sibling_rows.len());
            for row in &sibling_rows {
                let smeta: Value = row.try_get("metadata_json").unwrap_or_else(|_| json!({}));
                let sconv = row_to_conversation_summary(row)?;
                let w = build_worker_summary(sconv, parent_conversation_id, &smeta);
                if !w.status.is_settled() {
                    all_settled = false;
                }
                if !smeta
                    .get("closure_reported")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    already_reported = false;
                }
                summaries.push(w);
            }

            if all_settled && !already_reported {
                sqlx::query(
                    r#"
                    UPDATE conversations
                    SET metadata_json = metadata_json || '{"closure_reported": true}'::jsonb,
                        updated_at = now()
                    WHERE org_id = $1
                      AND parent_conversation_id = $2
                      AND conversation_kind = 'worker'
                      AND metadata_json->>'batch_id' = $3
                    "#,
                )
                .bind(org_id.as_uuid())
                .bind(parent_conversation_id.as_uuid())
                .bind(batch_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed marking batch closure_reported: {err}"))
                })?;
                Some(summaries)
            } else {
                None
            }
        } else {
            None
        };

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing worker settlement tx: {err}"))
        })?;

        Ok(WorkerSettlementOutcome {
            worker: worker_summary,
            parent_conversation_id,
            batch_id: parsed.batch_id,
            settled_batch_workers,
        })
    }
}

fn build_worker_summary(
    conversation: ConversationSummary,
    parent_conversation_id: ConversationId,
    meta: &Value,
) -> WorkerConversationSummary {
    let parsed = parse_conversation_metadata(meta);
    let status = parsed
        .worker_status
        .unwrap_or(WorkerConversationStatus::Running);
    let dot_priority = derive_conversation_dot(
        conversation.pending_approval_count,
        Some(status),
        parsed.has_unread,
    );
    WorkerConversationSummary {
        conversation,
        parent_conversation_id,
        status,
        batch_id: parsed.batch_id,
        bot_id: parsed.bot_id,
        executor: parsed.active_executor,
        closure_summary: parsed.closure_summary,
        blocked_reason: parsed.blocked_reason,
        dot_priority,
    }
}
