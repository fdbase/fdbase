//! PostgreSQL 17 repository methods for P0.2 chat editing, regeneration, search, and compaction.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::chat::MessageView;
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, OrgId, Principal, Role, SpaceId,
};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::domain::make_preview;
use crate::p02::{
    ChatMessageSearchHit, CompactionRecord, SearchMessagesResult, apply_edit_metadata,
    build_regenerate_metadata, build_search_snippet, compute_next_rev, escape_like_pattern,
    extract_compaction_record,
};
use crate::repo::{ChatRepo, row_to_message_view};

impl ChatRepo {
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

        let conv_locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking conversation for edit: {err}"))
        })?;
        if conv_locked.is_none() {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }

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
            WHERE id = $1 AND conversation_id = $2 AND org_id = $3 AND rewound_at IS NULL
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

        let conv_locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking conversation for regenerate: {err}"))
        })?;
        if conv_locked.is_none() {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }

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
            WHERE id = $1 AND conversation_id = $2 AND org_id = $3 AND rewound_at IS NULL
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
                      AND rewound_at IS NULL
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
              AND m.rewound_at IS NULL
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
              AND m.rewound_at IS NULL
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
              AND rewound_at IS NULL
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
              AND rewound_at IS NULL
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

    /// Atomically updates a conversation title ONLY when its current title is still a generic
    /// placeholder (preventing auto-title from racing with and overwriting manual user renames).
    /// Returns `true` if the title was updated.
    pub(crate) async fn update_conversation_title_if_placeholder(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        title: &str,
    ) -> Result<bool, AppError> {
        let result = sqlx::query(
            r"
            UPDATE conversations
            SET title = $1,
                updated_at = now()
            WHERE id = $2
              AND org_id = $3
              AND (
                  btrim(title) = ''
                  OR lower(btrim(title)) IN ('new conversation', 'untitled', 'new chat')
                  OR btrim(title) IN ('新对话', '未命名对话')
              )
            ",
        )
        .bind(title)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed conditionally updating conversation title: {err}"
            ))
        })?;

        Ok(result.rows_affected() > 0)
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

    /// Deletes all messages strictly after `(anchor_created_at, anchor_id)` (or including the
    /// anchor message itself when `include_target` is `true`) under a parent conversation row lock.
    pub(crate) async fn truncate_messages_from(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        anchor_created_at: DateTime<Utc>,
        anchor_id: MessageId,
        include_target: bool,
    ) -> Result<u64, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting truncate tx: {err}")))?;
        let conv_locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking conversation for truncate: {err}"))
        })?;
        if conv_locked.is_none() {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        }
        let sql = if include_target {
            "DELETE FROM messages WHERE conversation_id = $1 AND org_id = $2 AND (created_at, id) >= ($3, $4)"
        } else {
            "DELETE FROM messages WHERE conversation_id = $1 AND org_id = $2 AND (created_at, id) > ($3, $4)"
        };
        let res = sqlx::query(sql)
            .bind(conversation_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(anchor_created_at)
            .bind(anchor_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed truncating messages: {err}")))?;
        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing truncate tx: {err}")))?;
        Ok(res.rows_affected())
    }
}
