//! PostgreSQL 17 repository for `fdbase-mod-chat`.
//!
//! Strictly owns `conversations` and `messages` persistence plus read-only kernel
//! existence/access checks (`spaces`, `space_members`, `llm_providers`, `approvals` read join).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::memory::compaction::TokenBudget;
use fdbase_proto::dto::chat::{ConversationSummary, MessageView};
use fdbase_proto::{
    AppError, ApprovalId, ConversationId, MessageId, MessageRole, MessageStatus, OrgId, Principal,
    ProviderId, Role, SpaceId, UserId,
};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::bridge::ChatHistoryMessage;
use crate::domain::{HISTORY_CONTEXT_LIMIT, make_preview};
use crate::p02::{CompactionRecord, escape_like_pattern};
use crate::service::{DEFAULT_HISTORY_TOKEN_BUDGET, compact_history_with_report};

/// Wider bounded fetch window (200 messages) fed into `plan_compaction` instead of naive
/// 50-message hard truncation.
const HISTORY_COMPACTION_WINDOW: i64 = HISTORY_CONTEXT_LIMIT * 4;

/// PostgreSQL 17 data-access repository for conversations and messages.
#[derive(Debug, Clone)]
pub(crate) struct ChatRepo {
    pub(super) db: DbPool,
}

impl ChatRepo {
    /// Creates a new `ChatRepo` backed by the provided PG17 connection pool.
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    /// Returns a PG17 repository handle for read-only `/plan` versions and Event Box work tasks.
    #[must_use]
    pub(crate) fn plan_work(&self) -> crate::service::plan_work_repo::PlanWorkRepo {
        crate::service::plan_work_repo::PlanWorkRepo::new(self.db.clone())
    }

    /// Lists conversations scoped to `principal.org_id` (and optionally `space_id` and `search`),
    /// aggregated with pending HITL approval counts and the latest pending approval title.
    pub(crate) async fn list_conversations(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        search_filter: Option<&str>,
    ) -> Result<Vec<ConversationSummary>, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);
        let like_pattern = search_filter.map(|q| format!("%{}%", escape_like_pattern(q)));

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
                c.updated_at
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
              AND ($2::UUID IS NULL OR c.space_id = $2)
              AND (
                  $4::BOOLEAN
                  OR EXISTS (
                      SELECT 1
                      FROM space_members sm
                      WHERE sm.space_id = c.space_id AND sm.user_id = $5
                  )
              )
              AND (
                  $3::TEXT IS NULL
                  OR c.title ILIKE $3 ESCAPE '\'
                  OR c.last_message_preview ILIKE $3 ESCAPE '\'
                  OR c.agent_name ILIKE $3 ESCAPE '\'
              )
            ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.created_at DESC
            LIMIT 500
            ",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.map(|id| id.as_uuid()))
        .bind(like_pattern.as_deref())
        .bind(is_org_admin)
        .bind(principal.user_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing conversations: {err}")))?;

        rows.iter().map(row_to_conversation_summary).collect()
    }

    /// Fetches a single conversation scoped to `org_id`, including pending approvals.
    pub(crate) async fn get_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<ConversationSummary, AppError> {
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
                c.updated_at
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
            WHERE c.id = $1 AND c.org_id = $2
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching conversation: {err}")))?;

        match row {
            Some(r) => row_to_conversation_summary(&r),
            None => Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            ))),
        }
    }

    /// Inserts a new conversation row and returns its initial [`ConversationSummary`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn insert_conversation(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        title: &str,
        agent_name: &str,
        agent_color: &str,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
        created_by: UserId,
    ) -> Result<ConversationSummary, AppError> {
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
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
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
                updated_at
            ",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(title)
        .bind(agent_name)
        .bind(agent_color)
        .bind(provider_id.map(|id| id.as_uuid()))
        .bind(model_override)
        .bind(created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating conversation: {err}")))?;

        row_to_conversation_summary(&row)
    }

    /// Updates mutable fields of a conversation scoped to `org_id`.
    pub(crate) async fn update_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        title: &str,
        provider_id: Option<ProviderId>,
        model_override: Option<&str>,
    ) -> Result<(), AppError> {
        let result = sqlx::query(
            r"
            UPDATE conversations
            SET title = $1,
                provider_id = $2,
                model_override = $3,
                updated_at = now()
            WHERE id = $4 AND org_id = $5
            ",
        )
        .bind(title)
        .bind(provider_id.map(|id| id.as_uuid()))
        .bind(model_override)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating conversation: {err}")))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }
        Ok(())
    }

    /// Deletes a conversation (and cascades its messages) scoped to `org_id`.
    pub(crate) async fn delete_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<(), AppError> {
        let result = sqlx::query("DELETE FROM conversations WHERE id = $1 AND org_id = $2")
            .bind(conversation_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed deleting conversation: {err}")))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }
        Ok(())
    }

    /// Lists messages in a conversation in chronological order (`created_at ASC`) with optional
    /// cursor pagination (`before`) and joined `reply_to_preview` enrichment.
    pub(crate) async fn list_messages(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        effective_limit: i64,
        before: Option<DateTime<Utc>>,
    ) -> Result<Vec<MessageView>, AppError> {
        let rows = sqlx::query(
            r"
            SELECT
                m.id,
                m.conversation_id,
                m.org_id,
                m.space_id,
                m.role,
                m.author_user_id,
                m.author_name,
                m.content,
                m.reply_to_id,
                m.approval_id,
                m.status,
                m.metadata_json,
                m.created_at,
                r.author_name AS reply_author_name,
                r.role AS reply_role,
                r.content AS reply_content
            FROM messages m
            LEFT JOIN messages r
              ON r.id = m.reply_to_id
             AND r.conversation_id = m.conversation_id
             AND r.rewound_at IS NULL
            WHERE m.conversation_id = $1
              AND m.org_id = $2
              AND m.rewound_at IS NULL
              AND ($3::TIMESTAMPTZ IS NULL OR m.created_at < $3)
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT $4
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(before)
        .bind(effective_limit)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing messages: {err}")))?;

        let mut messages = Vec::with_capacity(rows.len());
        for row in rows.iter().rev() {
            messages.push(row_to_message_view(row)?);
        }
        Ok(messages)
    }

    /// Verifies that `space_id` belongs to `org_id`.
    pub(crate) async fn ensure_space_in_org(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed checking space ownership: {err}"))
                })?;

        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    /// Verifies that `provider_id` belongs to `org_id`.
    pub(crate) async fn ensure_provider_in_org(
        &self,
        org_id: OrgId,
        provider_id: ProviderId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM llm_providers WHERE id = $1 AND org_id = $2)",
        )
        .bind(provider_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking provider ownership: {err}")))?;

        if !exists {
            return Err(AppError::NotFound(format!(
                "provider '{provider_id}' not found"
            )));
        }
        Ok(())
    }

    /// Verifies that `message_id` belongs to `(org_id, conversation_id)` and is not rewound.
    pub(crate) async fn ensure_message_in_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        message_id: MessageId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2 AND org_id = $3 AND rewound_at IS NULL)",
        )
        .bind(message_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed validating reply_to_id: {err}")))?;

        if !exists {
            return Err(AppError::BadRequest(format!(
                "reply_to_id '{message_id}' does not belong to conversation '{conversation_id}'"
            )));
        }
        Ok(())
    }

    /// Fetches a single active (non-rewound) message within `(org_id, conversation_id)`.
    pub(crate) async fn get_message_in_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        message_id: MessageId,
    ) -> Result<MessageView, AppError> {
        let row = sqlx::query(
            r"
            SELECT
                id, conversation_id, org_id, space_id, role, author_user_id, author_name,
                content, reply_to_id, approval_id, status, metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            FROM messages
            WHERE id = $1
              AND conversation_id = $2
              AND org_id = $3
              AND rewound_at IS NULL
            ",
        )
        .bind(message_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching message: {err}")))?;

        match row {
            Some(r) => row_to_message_view(&r),
            None => Err(AppError::NotFound(format!(
                "message '{message_id}' not found in conversation '{conversation_id}'"
            ))),
        }
    }

    /// Inserts a new message row into `messages`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn insert_message(
        &self,
        conversation_id: ConversationId,
        org_id: OrgId,
        space_id: SpaceId,
        role: MessageRole,
        author_user_id: Option<UserId>,
        author_name: &str,
        content: &str,
        reply_to_id: Option<MessageId>,
        approval_id: Option<ApprovalId>,
        status: MessageStatus,
        metadata_json: Value,
    ) -> Result<MessageView, AppError> {
        let row = sqlx::query(
            r"
            INSERT INTO messages (
                conversation_id,
                org_id,
                space_id,
                role,
                author_user_id,
                author_name,
                content,
                reply_to_id,
                approval_id,
                status,
                metadata_json
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING
                id,
                conversation_id,
                org_id,
                space_id,
                role,
                author_user_id,
                author_name,
                content,
                reply_to_id,
                approval_id,
                status,
                metadata_json,
                created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(role.as_str())
        .bind(author_user_id.map(|id| id.as_uuid()))
        .bind(author_name)
        .bind(content)
        .bind(reply_to_id.map(|id| id.as_uuid()))
        .bind(approval_id.map(|id| id.as_uuid()))
        .bind(status.as_str())
        .bind(metadata_json)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed inserting message: {err}")))?;

        row_to_message_view(&row)
    }

    /// Updates a streaming assistant message row with its final content, status, and metadata.
    pub(crate) async fn finalize_assistant_message(
        &self,
        message_id: MessageId,
        org_id: OrgId,
        content: &str,
        approval_id: Option<ApprovalId>,
        status: MessageStatus,
        metadata_json: Value,
    ) -> Result<MessageView, AppError> {
        let row = sqlx::query(
            r"
            UPDATE messages
            SET content = $1,
                approval_id = COALESCE($2, approval_id),
                status = $3,
                metadata_json = $4
            WHERE id = $5 AND org_id = $6
            RETURNING
                id,
                conversation_id,
                org_id,
                space_id,
                role,
                author_user_id,
                author_name,
                content,
                reply_to_id,
                approval_id,
                status,
                metadata_json,
                created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            ",
        )
        .bind(content)
        .bind(approval_id.map(|id| id.as_uuid()))
        .bind(status.as_str())
        .bind(metadata_json)
        .bind(message_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed finalizing assistant message: {err}")))?;

        row_to_message_view(&row)
    }

    /// Updates a conversation's roster preview snippet and `last_message_at` timestamp.
    pub(crate) async fn touch_conversation_preview(
        &self,
        conversation_id: ConversationId,
        org_id: OrgId,
        preview: &str,
        last_message_at: DateTime<Utc>,
    ) -> Result<(), AppError> {
        sqlx::query(
            r"
            UPDATE conversations
            SET last_message_preview = $1,
                last_message_at = $2,
                updated_at = now()
            WHERE id = $3 AND org_id = $4
            ",
        )
        .bind(preview)
        .bind(last_message_at)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating conversation preview: {err}"))
        })?;
        Ok(())
    }

    /// Loads up to [`HISTORY_COMPACTION_WINDOW`] recent completed/cancelled messages in
    /// chronological order without running static prefix compaction (used by ZeroClaw, which
    /// owns unified dynamic-budget LLM compaction).
    pub(crate) async fn load_raw_history_for_llm(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        exclude_message_id: Option<MessageId>,
    ) -> Result<Vec<ChatHistoryMessage>, AppError> {
        let rows = sqlx::query(
            r"
            SELECT role, content
            FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
              AND rewound_at IS NULL
              AND ($3::UUID IS NULL OR id <> $3)
              AND status IN ('completed', 'cancelled')
              AND content <> ''
            ORDER BY created_at DESC, id DESC
            LIMIT $4
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(exclude_message_id.map(|id| id.as_uuid()))
        .bind(HISTORY_COMPACTION_WINDOW)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading chat history: {err}")))?;

        let mut history = Vec::with_capacity(rows.len());
        for row in rows.iter().rev() {
            let role_raw: String = row
                .try_get("role")
                .map_err(|err| AppError::Internal(format!("invalid role column: {err}")))?;
            let content: String = row
                .try_get("content")
                .map_err(|err| AppError::Internal(format!("invalid content column: {err}")))?;
            let role: MessageRole = role_raw.parse()?;
            history.push(ChatHistoryMessage { role, content });
        }
        Ok(history)
    }

    /// Loads up to [`HISTORY_COMPACTION_WINDOW`] recent completed/cancelled messages in
    /// chronological order and compacts overflowing prefixes using `budget`.
    pub(crate) async fn load_history_for_llm_with_budget(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        exclude_message_id: Option<MessageId>,
        budget: &TokenBudget,
    ) -> Result<(Vec<ChatHistoryMessage>, Option<CompactionRecord>), AppError> {
        let history = self
            .load_raw_history_for_llm(org_id, conversation_id, exclude_message_id)
            .await?;
        Ok(compact_history_with_report(history, budget))
    }

    /// Loads up to [`HISTORY_COMPACTION_WINDOW`] recent completed/cancelled messages in
    /// chronological order and compacts overflowing prefixes via [`compact_history_with_report`].
    #[allow(dead_code)] // reason: retained for lightweight default-budget history reads and unit tests
    pub(crate) async fn load_history_for_llm(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        exclude_message_id: Option<MessageId>,
    ) -> Result<Vec<ChatHistoryMessage>, AppError> {
        let (history, _) = self
            .load_history_for_llm_with_budget(
                org_id,
                conversation_id,
                exclude_message_id,
                &DEFAULT_HISTORY_TOKEN_BUDGET,
            )
            .await?;
        Ok(history)
    }
    /// Finds the most recent user message in `(org_id, conversation_id)`.
    pub(crate) async fn find_last_user_message(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<Option<MessageView>, AppError> {
        let row = sqlx::query(
            r"
            SELECT
                id, conversation_id, org_id, space_id, role, author_user_id, author_name,
                content, reply_to_id, approval_id, status, metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            FROM messages
            WHERE conversation_id = $1 AND org_id = $2 AND role = 'user' AND rewound_at IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed finding last user message: {err}")))?;

        row.as_ref().map(row_to_message_view).transpose()
    }

    /// Recomputes `conversations.last_message_preview` and `last_message_at` from the latest
    /// remaining message in the conversation.
    pub(crate) async fn refresh_conversation_preview(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<Option<MessageView>, AppError> {
        let row = sqlx::query(
            r"
            SELECT
                id, conversation_id, org_id, space_id, role, author_user_id, author_name,
                content, reply_to_id, approval_id, status, metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            FROM messages
            WHERE conversation_id = $1 AND org_id = $2 AND rewound_at IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading latest message: {err}")))?;

        let latest = row.as_ref().map(row_to_message_view).transpose()?;
        let (preview, last_at) = match latest.as_ref() {
            Some(msg) => (make_preview(&msg.content), Some(msg.created_at)),
            None => (String::new(), None),
        };

        sqlx::query(
            r"
            UPDATE conversations
            SET last_message_preview = $1, last_message_at = $2, updated_at = now()
            WHERE id = $3 AND org_id = $4
            ",
        )
        .bind(&preview)
        .bind(last_at)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed refreshing conversation preview: {err}"))
        })?;

        Ok(latest)
    }
}

fn row_to_conversation_summary(row: &PgRow) -> Result<ConversationSummary, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid conversations.id: {err}")))?;
    let org_id: Uuid = row
        .try_get("org_id")
        .map_err(|err| AppError::Internal(format!("invalid conversations.org_id: {err}")))?;
    let space_id: Uuid = row
        .try_get("space_id")
        .map_err(|err| AppError::Internal(format!("invalid conversations.space_id: {err}")))?;
    let title: String = row
        .try_get("title")
        .map_err(|err| AppError::Internal(format!("invalid conversations.title: {err}")))?;
    let agent_name: String = row
        .try_get("agent_name")
        .map_err(|err| AppError::Internal(format!("invalid conversations.agent_name: {err}")))?;
    let agent_color: String = row
        .try_get("agent_color")
        .map_err(|err| AppError::Internal(format!("invalid conversations.agent_color: {err}")))?;
    let provider_id: Option<Uuid> = row
        .try_get("provider_id")
        .map_err(|err| AppError::Internal(format!("invalid conversations.provider_id: {err}")))?;
    let model_override: Option<String> = row.try_get("model_override").map_err(|err| {
        AppError::Internal(format!("invalid conversations.model_override: {err}"))
    })?;
    let last_message_preview: String = row.try_get("last_message_preview").map_err(|err| {
        AppError::Internal(format!("invalid conversations.last_message_preview: {err}"))
    })?;
    let last_message_at: Option<DateTime<Utc>> = row.try_get("last_message_at").map_err(|err| {
        AppError::Internal(format!("invalid conversations.last_message_at: {err}"))
    })?;
    let pending_approval_count: i64 = row
        .try_get("pending_approval_count")
        .map_err(|err| AppError::Internal(format!("invalid pending_approval_count: {err}")))?;
    let pending_approval_title: Option<String> = row
        .try_get("pending_approval_title")
        .map_err(|err| AppError::Internal(format!("invalid pending_approval_title: {err}")))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(|err| AppError::Internal(format!("invalid conversations.created_at: {err}")))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(|err| AppError::Internal(format!("invalid conversations.updated_at: {err}")))?;

    Ok(ConversationSummary {
        id: ConversationId::from_uuid(id),
        org_id: OrgId::from_uuid(org_id),
        space_id: SpaceId::from_uuid(space_id),
        title,
        agent_name,
        agent_color,
        provider_id: provider_id.map(ProviderId::from_uuid),
        model_override,
        last_message_preview,
        last_message_at,
        pending_approval_count,
        pending_approval_title,
        created_at,
        updated_at,
    })
}

pub(super) fn row_to_message_view(row: &PgRow) -> Result<MessageView, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid messages.id: {err}")))?;
    let conversation_id: Uuid = row
        .try_get("conversation_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.conversation_id: {err}")))?;
    let col = |name: &'static str| {
        move |err: sqlx::Error| AppError::Internal(format!("invalid messages.{name}: {err}"))
    };
    let org_id: Uuid = row.try_get("org_id").map_err(col("org_id"))?;
    let space_id: Uuid = row.try_get("space_id").map_err(col("space_id"))?;
    let role_raw: String = row.try_get("role").map_err(col("role"))?;
    let role: MessageRole = role_raw.parse()?;
    let author_user_id: Option<Uuid> = row
        .try_get("author_user_id")
        .map_err(col("author_user_id"))?;
    let author_name: String = row.try_get("author_name").map_err(col("author_name"))?;
    let content: String = row.try_get("content").map_err(col("content"))?;
    let reply_to_id: Option<Uuid> = row.try_get("reply_to_id").map_err(col("reply_to_id"))?;
    let approval_id: Option<Uuid> = row.try_get("approval_id").map_err(col("approval_id"))?;
    let status_raw: String = row.try_get("status").map_err(col("status"))?;
    let status: MessageStatus = status_raw.parse()?;
    let mut metadata_json: Value = row.try_get("metadata_json").map_err(col("metadata_json"))?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(col("created_at"))?;

    let reply_author_name: Option<String> = row.try_get("reply_author_name").unwrap_or(None);
    let reply_role: Option<String> = row.try_get("reply_role").unwrap_or(None);
    let reply_content: Option<String> = row.try_get("reply_content").unwrap_or(None);

    if let (Some(rid), Some(r_author), Some(r_role), Some(r_content)) =
        (reply_to_id, reply_author_name, reply_role, reply_content)
        && let Some(obj) = metadata_json.as_object_mut()
    {
        obj.entry("reply_to_preview".to_string())
            .or_insert_with(|| {
                json!({
                    "id": rid,
                    "author_name": r_author,
                    "role": r_role,
                    "content_preview": make_preview(&r_content),
                })
            });
    }

    Ok(MessageView {
        id: MessageId::from_uuid(id),
        conversation_id: ConversationId::from_uuid(conversation_id),
        org_id: OrgId::from_uuid(org_id),
        space_id: SpaceId::from_uuid(space_id),
        role,
        author_user_id: author_user_id.map(UserId::from_uuid),
        author_name,
        content,
        reply_to_id: reply_to_id.map(MessageId::from_uuid),
        approval_id: approval_id.map(ApprovalId::from_uuid),
        status,
        metadata_json,
        created_at,
    })
}
