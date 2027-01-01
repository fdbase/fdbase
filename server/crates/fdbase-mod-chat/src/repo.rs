//! PostgreSQL 17 repository for `fdbase-mod-chat`.
//!
//! Strictly owns `conversations` and `messages` persistence plus read-only kernel
//! existence/access checks (`spaces`, `space_members`, `llm_providers`, `approvals` read join).

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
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
use crate::p02::{
    ChatMessageSearchHit, CompactionRecord, SearchMessagesResult, apply_edit_metadata,
    build_regenerate_metadata, build_search_snippet, compute_next_rev, escape_like_pattern,
    extract_compaction_record,
};
use crate::service::{DEFAULT_HISTORY_TOKEN_BUDGET, compact_history_with_report};

/// Wider bounded fetch window (200 messages) fed into `plan_compaction` instead of naive
/// 50-message hard truncation.
const HISTORY_COMPACTION_WINDOW: i64 = HISTORY_CONTEXT_LIMIT * 4;

/// PostgreSQL 17 data-access repository for conversations and messages.
#[derive(Debug, Clone)]
pub(crate) struct ChatRepo {
    db: DbPool,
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

    /// Lists conversations scoped to `principal.org_id` (and optionally `space_id` and `search`),
    /// aggregated with pending HITL approval counts and the latest pending approval title.
    pub(crate) async fn list_conversations(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        search_filter: Option<&str>,
    ) -> Result<Vec<ConversationSummary>, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);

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
                  OR c.title ILIKE '%' || $3 || '%'
                  OR c.last_message_preview ILIKE '%' || $3 || '%'
                  OR c.agent_name ILIKE '%' || $3 || '%'
              )
            ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.created_at DESC
            LIMIT 500
            ",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.map(|id| id.as_uuid()))
        .bind(search_filter)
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
            WHERE m.conversation_id = $1
              AND m.org_id = $2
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

    /// Verifies that `message_id` belongs to `(org_id, conversation_id)`.
    pub(crate) async fn ensure_message_in_conversation(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        message_id: MessageId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2 AND org_id = $3)",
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
    /// chronological order and compacts overflowing prefixes via [`compact_history_with_report`].
    pub(crate) async fn load_history_for_llm(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        exclude_message_id: Option<MessageId>,
    ) -> Result<Vec<ChatHistoryMessage>, AppError> {
        let (history, _) = self
            .load_history_for_llm_with_compaction(org_id, conversation_id, exclude_message_id)
            .await?;
        Ok(history)
    }

    /// Loads recent messages and returns both the compacted LLM history and an optional
    /// [`CompactionRecord`] whenever prefix compaction was triggered.
    pub(crate) async fn load_history_for_llm_with_compaction(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        exclude_message_id: Option<MessageId>,
    ) -> Result<(Vec<ChatHistoryMessage>, Option<CompactionRecord>), AppError> {
        let rows = sqlx::query(
            r"
            SELECT role, content
            FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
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
        Ok(compact_history_with_report(
            history,
            &DEFAULT_HISTORY_TOKEN_BUDGET,
        ))
    }

    /// Returns the content of the earliest user message in a conversation, if any.
    pub(crate) async fn get_first_user_message(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
    ) -> Result<Option<String>, AppError> {
        let content: Option<String> = sqlx::query_scalar(
            r"
            SELECT content
            FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
              AND role = 'user'
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching first user message: {err}")))?;

        Ok(content)
    }

    /// Updates only the title of a conversation scoped to `org_id`.
    pub(crate) async fn update_conversation_title(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        title: &str,
    ) -> Result<(), AppError> {
        let result = sqlx::query(
            r"
            UPDATE conversations
            SET title = $1,
                updated_at = now()
            WHERE id = $2 AND org_id = $3
            ",
        )
        .bind(title)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating conversation title: {err}")))?;

        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }
        Ok(())
    }

    /// Atomically edits a user message, truncates all subsequent turns in the conversation,
    /// increments monotonic `rev`, and inserts a fresh streaming assistant placeholder.
    #[allow(clippy::too_many_arguments)] // reason: transactional edit-and-resend requires message, metadata, and assistant author context
    pub(crate) async fn truncate_for_edit_and_insert_assistant(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        space_id: SpaceId,
        target_message_id: MessageId,
        new_content: &str,
        extra_user_metadata: Option<&Value>,
        agent_name: &str,
    ) -> Result<(MessageView, MessageView, i64), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting edit tx: {err}")))?;

        let target_row = sqlx::query(
            r"
            SELECT
                id, conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status,
                metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            FROM messages
            WHERE id = $1 AND conversation_id = $2 AND org_id = $3
            FOR UPDATE
            ",
        )
        .bind(target_message_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed locking target message: {err}")))?;

        let Some(target_row) = target_row else {
            return Err(AppError::NotFound(format!(
                "message '{target_message_id}' not found in conversation '{conversation_id}'"
            )));
        };
        let target = row_to_message_view(&target_row)?;
        if target.role != MessageRole::User {
            return Err(AppError::BadRequest(
                "only user messages can be edited and resent".into(),
            ));
        }

        let current_max_rev: i64 = sqlx::query_scalar(
            r"
            SELECT COALESCE(
                MAX(
                    CASE
                        WHEN (metadata_json->>'rev') ~ '^[0-9]+$'
                        THEN (metadata_json->>'rev')::BIGINT
                        ELSE 0
                    END
                ),
                0
            )
            FROM messages
            WHERE conversation_id = $1 AND org_id = $2
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed computing conversation rev: {err}")))?;

        let user_rev = compute_next_rev(current_max_rev);
        let assistant_rev = compute_next_rev(user_rev);
        let now = Utc::now();

        sqlx::query(
            r"
            DELETE FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
              AND (created_at > $3 OR (created_at = $3 AND id > $4))
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(target.created_at)
        .bind(target.id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed truncating subsequent messages: {err}"))
        })?;

        let mut updated_meta = target.metadata_json.clone();
        if let Some(extra) = extra_user_metadata.and_then(Value::as_object)
            && let Some(obj) = updated_meta.as_object_mut()
        {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        apply_edit_metadata(&mut updated_meta, user_rev, now);

        let updated_user_row = sqlx::query(
            r"
            UPDATE messages
            SET content = $1,
                metadata_json = $2,
                status = 'completed'
            WHERE id = $3 AND conversation_id = $4 AND org_id = $5
            RETURNING
                id, conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status,
                metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            ",
        )
        .bind(new_content)
        .bind(&updated_meta)
        .bind(target.id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating edited message: {err}")))?;
        let updated_user = row_to_message_view(&updated_user_row)?;

        let assistant_meta = build_regenerate_metadata(assistant_rev, target.id, now);
        let assistant_row = sqlx::query(
            r"
            INSERT INTO messages (
                conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status, metadata_json
            )
            VALUES ($1, $2, $3, 'assistant', NULL, $4, '', NULL, NULL, 'streaming', $5)
            RETURNING
                id, conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status,
                metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(agent_name)
        .bind(&assistant_meta)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed inserting assistant placeholder: {err}"))
        })?;
        let assistant_msg = row_to_message_view(&assistant_row)?;

        let preview = make_preview(new_content);
        sqlx::query(
            r"
            UPDATE conversations
            SET last_message_preview = $1,
                last_message_at = $2,
                updated_at = now()
            WHERE id = $3 AND org_id = $4
            ",
        )
        .bind(&preview)
        .bind(updated_user.created_at)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed touching conversation on edit: {err}"))
        })?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing edit tx: {err}")))?;

        Ok((updated_user, assistant_msg, assistant_rev))
    }

    /// Atomically truncates from a target message (either an assistant message or a user message)
    /// and inserts a fresh streaming assistant placeholder with an incremented monotonic `rev`.
    pub(crate) async fn truncate_for_regenerate_and_insert_assistant(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        space_id: SpaceId,
        target_message_id: MessageId,
        agent_name: &str,
    ) -> Result<(MessageView, MessageView, i64), AppError> {
        let mut tx =
            self.db.pool().begin().await.map_err(|err| {
                AppError::Internal(format!("failed starting regenerate tx: {err}"))
            })?;

        let target_row = sqlx::query(
            r"
            SELECT
                id, conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status,
                metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            FROM messages
            WHERE id = $1 AND conversation_id = $2 AND org_id = $3
            FOR UPDATE
            ",
        )
        .bind(target_message_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed locking regenerate target: {err}")))?;

        let Some(target_row) = target_row else {
            return Err(AppError::NotFound(format!(
                "message '{target_message_id}' not found in conversation '{conversation_id}'"
            )));
        };
        let target = row_to_message_view(&target_row)?;

        let current_max_rev: i64 = sqlx::query_scalar(
            r"
            SELECT COALESCE(
                MAX(
                    CASE
                        WHEN (metadata_json->>'rev') ~ '^[0-9]+$'
                        THEN (metadata_json->>'rev')::BIGINT
                        ELSE 0
                    END
                ),
                0
            )
            FROM messages
            WHERE conversation_id = $1 AND org_id = $2
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed computing conversation rev: {err}")))?;
        let next_rev = compute_next_rev(current_max_rev);

        let anchor_user = match target.role {
            MessageRole::User => {
                sqlx::query(
                    r"
                    DELETE FROM messages
                    WHERE conversation_id = $1
                      AND org_id = $2
                      AND (created_at > $3 OR (created_at = $3 AND id > $4))
                    ",
                )
                .bind(conversation_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(target.created_at)
                .bind(target.id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed truncating after user message: {err}"))
                })?;
                target
            }
            MessageRole::Assistant => {
                let prev_user_row = sqlx::query(
                    r"
                    SELECT
                        id, conversation_id, org_id, space_id, role, author_user_id,
                        author_name, content, reply_to_id, approval_id, status,
                        metadata_json, created_at,
                        NULL::TEXT AS reply_author_name,
                        NULL::TEXT AS reply_role,
                        NULL::TEXT AS reply_content
                    FROM messages
                    WHERE conversation_id = $1
                      AND org_id = $2
                      AND role = 'user'
                      AND (created_at < $3 OR (created_at = $3 AND id < $4))
                    ORDER BY created_at DESC, id DESC
                    LIMIT 1
                    ",
                )
                .bind(conversation_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(target.created_at)
                .bind(target.id.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed finding preceding user message: {err}"))
                })?;

                let Some(prev_user_row) = prev_user_row else {
                    return Err(AppError::BadRequest(
                        "cannot regenerate assistant message without a preceding user message"
                            .into(),
                    ));
                };
                let prev_user = row_to_message_view(&prev_user_row)?;

                sqlx::query(
                    r"
                    DELETE FROM messages
                    WHERE conversation_id = $1
                      AND org_id = $2
                      AND (created_at > $3 OR (created_at = $3 AND id > $4))
                    ",
                )
                .bind(conversation_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(prev_user.created_at)
                .bind(prev_user.id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed truncating assistant turn: {err}"))
                })?;

                prev_user
            }
            MessageRole::System | MessageRole::Tool => {
                return Err(AppError::BadRequest(
                    "only user or assistant messages can be regenerated".into(),
                ));
            }
        };

        let now = Utc::now();
        let assistant_meta = build_regenerate_metadata(next_rev, anchor_user.id, now);
        let assistant_row = sqlx::query(
            r"
            INSERT INTO messages (
                conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status, metadata_json
            )
            VALUES ($1, $2, $3, 'assistant', NULL, $4, '', NULL, NULL, 'streaming', $5)
            RETURNING
                id, conversation_id, org_id, space_id, role, author_user_id,
                author_name, content, reply_to_id, approval_id, status,
                metadata_json, created_at,
                NULL::TEXT AS reply_author_name,
                NULL::TEXT AS reply_role,
                NULL::TEXT AS reply_content
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(agent_name)
        .bind(&assistant_meta)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed inserting regenerated assistant row: {err}"))
        })?;
        let assistant_msg = row_to_message_view(&assistant_row)?;

        let preview = make_preview(&anchor_user.content);
        sqlx::query(
            r"
            UPDATE conversations
            SET last_message_preview = $1,
                last_message_at = $2,
                updated_at = now()
            WHERE id = $3 AND org_id = $4
            ",
        )
        .bind(&preview)
        .bind(anchor_user.created_at)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating conversation on regenerate: {err}"))
        })?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing regenerate tx: {err}")))?;

        Ok((anchor_user, assistant_msg, next_rev))
    }

    /// Searches messages and conversation titles within a single Space using portable PG17
    /// `to_tsvector('simple', ...)` with safe `ILIKE` fallback (no external extensions required).
    pub(crate) async fn search_messages(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        query: &str,
        conversation_id: Option<ConversationId>,
        limit: i64,
        offset: i64,
    ) -> Result<SearchMessagesResult, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);
        let escaped_like = escape_like_pattern(query);
        let like_pattern = format!("%{escaped_like}%");

        let total: i64 = sqlx::query_scalar(
            r"
            SELECT COUNT(*)::BIGINT
            FROM messages m
            INNER JOIN conversations c
              ON c.id = m.conversation_id
             AND c.org_id = m.org_id
            WHERE m.org_id = $1
              AND m.space_id = $2
              AND ($3::UUID IS NULL OR m.conversation_id = $3)
              AND (
                  $4::BOOLEAN
                  OR EXISTS (
                      SELECT 1
                      FROM space_members sm
                      WHERE sm.space_id = m.space_id AND sm.user_id = $5
                  )
              )
              AND (
                  to_tsvector('simple', m.content || ' ' || c.title) @@ plainto_tsquery('simple', $6)
                  OR m.content ILIKE $7 ESCAPE '\'
                  OR c.title ILIKE $7 ESCAPE '\'
              )
            ",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(conversation_id.map(|id| id.as_uuid()))
        .bind(is_org_admin)
        .bind(principal.user_id.as_uuid())
        .bind(query)
        .bind(&like_pattern)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed counting search messages: {err}")))?;

        let rows = sqlx::query(
            r"
            SELECT
                m.id AS message_id,
                m.conversation_id,
                m.space_id,
                c.title AS conversation_title,
                m.role,
                m.author_name,
                m.content,
                m.created_at,
                (
                    ts_rank(
                        to_tsvector('simple', m.content || ' ' || c.title),
                        plainto_tsquery('simple', $6)
                    )
                    + CASE WHEN m.content ILIKE $7 ESCAPE '\' THEN 0.25 ELSE 0.0 END
                    + CASE WHEN c.title ILIKE $7 ESCAPE '\' THEN 0.15 ELSE 0.0 END
                )::REAL AS rank
            FROM messages m
            INNER JOIN conversations c
              ON c.id = m.conversation_id
             AND c.org_id = m.org_id
            WHERE m.org_id = $1
              AND m.space_id = $2
              AND ($3::UUID IS NULL OR m.conversation_id = $3)
              AND (
                  $4::BOOLEAN
                  OR EXISTS (
                      SELECT 1
                      FROM space_members sm
                      WHERE sm.space_id = m.space_id AND sm.user_id = $5
                  )
              )
              AND (
                  to_tsvector('simple', m.content || ' ' || c.title) @@ plainto_tsquery('simple', $6)
                  OR m.content ILIKE $7 ESCAPE '\'
                  OR c.title ILIKE $7 ESCAPE '\'
              )
            ORDER BY rank DESC, m.created_at DESC
            LIMIT $8 OFFSET $9
            ",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(conversation_id.map(|id| id.as_uuid()))
        .bind(is_org_admin)
        .bind(principal.user_id.as_uuid())
        .bind(query)
        .bind(&like_pattern)
        .bind(limit)
        .bind(offset)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed searching messages: {err}")))?;

        let mut hits = Vec::with_capacity(rows.len());
        for row in &rows {
            let message_id: Uuid = row
                .try_get("message_id")
                .map_err(|err| AppError::Internal(format!("invalid message_id: {err}")))?;
            let conv_id: Uuid = row
                .try_get("conversation_id")
                .map_err(|err| AppError::Internal(format!("invalid conversation_id: {err}")))?;
            let hit_space_id: Uuid = row
                .try_get("space_id")
                .map_err(|err| AppError::Internal(format!("invalid space_id: {err}")))?;
            let conversation_title: String = row
                .try_get("conversation_title")
                .map_err(|err| AppError::Internal(format!("invalid conversation_title: {err}")))?;
            let role_raw: String = row
                .try_get("role")
                .map_err(|err| AppError::Internal(format!("invalid role: {err}")))?;
            let role: MessageRole = role_raw.parse()?;
            let author_name: String = row
                .try_get("author_name")
                .map_err(|err| AppError::Internal(format!("invalid author_name: {err}")))?;
            let content: String = row
                .try_get("content")
                .map_err(|err| AppError::Internal(format!("invalid content: {err}")))?;
            let created_at: DateTime<Utc> = row
                .try_get("created_at")
                .map_err(|err| AppError::Internal(format!("invalid created_at: {err}")))?;
            let rank: f32 = row.try_get("rank").unwrap_or(0.0);

            let snippet = build_search_snippet(&content, query, 160);
            hits.push(ChatMessageSearchHit {
                message_id: MessageId::from_uuid(message_id),
                conversation_id: ConversationId::from_uuid(conv_id),
                space_id: SpaceId::from_uuid(hit_space_id),
                conversation_title,
                role,
                author_name,
                snippet,
                content,
                created_at,
                rank,
            });
        }

        Ok(SearchMessagesResult {
            query: query.to_string(),
            total,
            hits,
        })
    }

    /// Lists structured compaction divider records persisted on messages in a conversation.
    pub(crate) async fn list_compaction_records(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        limit: i64,
    ) -> Result<Vec<CompactionRecord>, AppError> {
        let rows = sqlx::query(
            r"
            SELECT id, metadata_json
            FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
              AND metadata_json ? 'compaction'
            ORDER BY created_at ASC, id ASC
            LIMIT $3
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(limit)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing compaction records: {err}")))?;

        let mut records = Vec::with_capacity(rows.len());
        for row in &rows {
            let id: Uuid = row
                .try_get("id")
                .map_err(|err| AppError::Internal(format!("invalid compaction msg id: {err}")))?;
            let metadata_json: Value = row
                .try_get("metadata_json")
                .map_err(|err| AppError::Internal(format!("invalid compaction metadata: {err}")))?;
            if let Some(mut rec) = extract_compaction_record(&metadata_json) {
                if rec.anchor_message_id.is_none() {
                    rec.anchor_message_id = Some(MessageId::from_uuid(id));
                }
                records.push(rec);
            }
        }
        Ok(records)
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

fn row_to_message_view(row: &PgRow) -> Result<MessageView, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("invalid messages.id: {err}")))?;
    let conversation_id: Uuid = row
        .try_get("conversation_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.conversation_id: {err}")))?;
    let org_id: Uuid = row
        .try_get("org_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.org_id: {err}")))?;
    let space_id: Uuid = row
        .try_get("space_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.space_id: {err}")))?;
    let role_raw: String = row
        .try_get("role")
        .map_err(|err| AppError::Internal(format!("invalid messages.role: {err}")))?;
    let role: MessageRole = role_raw.parse()?;
    let author_user_id: Option<Uuid> = row
        .try_get("author_user_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.author_user_id: {err}")))?;
    let author_name: String = row
        .try_get("author_name")
        .map_err(|err| AppError::Internal(format!("invalid messages.author_name: {err}")))?;
    let content: String = row
        .try_get("content")
        .map_err(|err| AppError::Internal(format!("invalid messages.content: {err}")))?;
    let reply_to_id: Option<Uuid> = row
        .try_get("reply_to_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.reply_to_id: {err}")))?;
    let approval_id: Option<Uuid> = row
        .try_get("approval_id")
        .map_err(|err| AppError::Internal(format!("invalid messages.approval_id: {err}")))?;
    let status_raw: String = row
        .try_get("status")
        .map_err(|err| AppError::Internal(format!("invalid messages.status: {err}")))?;
    let status: MessageStatus = status_raw.parse()?;
    let mut metadata_json: Value = row
        .try_get("metadata_json")
        .map_err(|err| AppError::Internal(format!("invalid messages.metadata_json: {err}")))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(|err| AppError::Internal(format!("invalid messages.created_at: {err}")))?;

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
