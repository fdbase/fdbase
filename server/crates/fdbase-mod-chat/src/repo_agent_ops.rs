//! PostgreSQL 17 repository operations for ADR-0008 mid-session executor hot-switching and
//! audit-preserving transactional rewind (`fdbase-mod-chat`).

use chrono::Utc;
use fdbase_proto::dto::agent::RewindConversationResponse;
use fdbase_proto::dto::chat::{ConversationKind, ConversationSummary, ExecutorTargetDto};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, OrgId, ProviderId, SpaceId, UserId,
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::agent_hub::parse_conversation_metadata;
use crate::domain::make_preview;
use crate::repo::{ChatRepo, row_to_message_view};

impl ChatRepo {
    /// Persists active executor metadata (`active_executor` + bounded `executor_history`) on a
    /// conversation and synchronizes `provider_id` / `model_override` columns.
    pub(crate) async fn update_conversation_executor_metadata(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        new_executor: &ExecutorTargetDto,
        reason: Option<&str>,
    ) -> Result<(Option<ExecutorTargetDto>, ConversationSummary), AppError> {
        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting switch-executor tx: {err}"))
        })?;

        let existing_row = sqlx::query(
            r"
            SELECT provider_id, model_override, metadata_json
            FROM conversations
            WHERE id = $1 AND org_id = $2
            FOR UPDATE
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed locking conversation: {err}")))?;

        let Some(existing_row) = existing_row else {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        };

        let existing_provider: Option<Uuid> = existing_row.try_get("provider_id").unwrap_or(None);
        let existing_model: Option<String> = existing_row.try_get("model_override").unwrap_or(None);
        let mut meta: Value = existing_row
            .try_get("metadata_json")
            .unwrap_or_else(|_| json!({}));

        let previous_executor = parse_conversation_metadata(&meta)
            .active_executor
            .or_else(|| {
                if existing_provider.is_some() || existing_model.is_some() {
                    Some(ExecutorTargetDto {
                        provider_id: existing_provider.map(ProviderId::from_uuid),
                        model: existing_model.clone(),
                        ..ExecutorTargetDto::default()
                    })
                } else {
                    None
                }
            });

        let exec_val = serde_json::to_value(new_executor).map_err(|err| {
            AppError::Internal(format!("failed serializing active_executor: {err}"))
        })?;

        if let Some(obj) = meta.as_object_mut() {
            obj.insert("active_executor".to_string(), exec_val.clone());
            let mut history = obj
                .get("executor_history")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            history.push(json!({
                "switched_at": Utc::now().to_rfc3339(),
                "from": previous_executor,
                "to": exec_val,
                "reason": reason,
            }));
            if history.len() > 10 {
                let drain_len = history.len() - 10;
                history.drain(..drain_len);
            }
            obj.insert("executor_history".to_string(), Value::Array(history));
        }

        let effective_provider = new_executor
            .provider_id
            .map(|id| id.as_uuid())
            .or(existing_provider);
        let effective_model = new_executor.model.as_deref().or(existing_model.as_deref());

        sqlx::query(
            r"
            UPDATE conversations
            SET provider_id = $1,
                model_override = $2,
                metadata_json = $3,
                updated_at = now()
            WHERE id = $4 AND org_id = $5
            ",
        )
        .bind(effective_provider)
        .bind(effective_model)
        .bind(&meta)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating conversation executor: {err}"))
        })?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing switch-executor tx: {err}"))
        })?;

        let updated = self.get_conversation(org_id, conversation_id).await?;
        Ok((previous_executor, updated))
    }

    /// Loads the most recent active user messages in chronological order (for Handoff Recap).
    pub(crate) async fn load_recent_user_messages(
        &self,
        org_id: OrgId,
        conversation_id: ConversationId,
        limit: i64,
    ) -> Result<Vec<String>, AppError> {
        let rows: Vec<String> = sqlx::query_scalar(
            r"
            SELECT content
            FROM messages
            WHERE conversation_id = $1
              AND org_id = $2
              AND role = 'user'
              AND rewound_at IS NULL
              AND content <> ''
            ORDER BY created_at DESC, id DESC
            LIMIT $3
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(limit.clamp(1, 20))
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading recent user messages: {err}")))?;

        Ok(rows.into_iter().rev().collect())
    }

    /// Transactionally rewinds a user-writable conversation back to `target_message_id` (a user
    /// message), marking it and all subsequent messages as rewound (`rewound_at = now()` + audit
    /// metadata) WITHOUT hard-deleting rows from `messages`.
    pub(crate) async fn rewind_conversation_to_message(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        conversation_id: ConversationId,
        target_message_id: MessageId,
        actor_user_id: UserId,
        existing_draft: Option<&str>,
    ) -> Result<RewindConversationResponse, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting rewind tx: {err}")))?;

        let conv_row = sqlx::query(
            "SELECT space_id, conversation_kind FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking conversation for rewind: {err}"))
        })?;

        let Some(conv_row) = conv_row else {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            )));
        };

        let conv_space_id: Uuid = conv_row
            .try_get("space_id")
            .map_err(|err| AppError::Internal(format!("invalid space_id: {err}")))?;
        if SpaceId::from_uuid(conv_space_id) != space_id {
            return Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found in space '{space_id}'"
            )));
        }
        let kind_raw: String = conv_row
            .try_get("conversation_kind")
            .unwrap_or_else(|_| "standard".to_string());
        let kind = ConversationKind::parse(&kind_raw)?;
        if !kind.is_user_writable() {
            return Err(AppError::Forbidden(format!(
                "conversation '{conversation_id}' of kind '{}' is read-only and cannot be rewound",
                kind.as_str()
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
            WHERE id = $1
              AND conversation_id = $2
              AND org_id = $3
              AND rewound_at IS NULL
            FOR UPDATE
            ",
        )
        .bind(target_message_id.as_uuid())
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed locking rewind target message: {err}"))
        })?;

        let Some(target_row) = target_row else {
            return Err(AppError::NotFound(format!(
                "active message '{target_message_id}' not found in conversation '{conversation_id}'"
            )));
        };
        let target = row_to_message_view(&target_row)?;
        if target.role != MessageRole::User {
            return Err(AppError::BadRequest(
                "rewind target_message_id must reference a user message".into(),
            ));
        }

        let target_turn_seq: i64 = target
            .metadata_json
            .get("turn_seq")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let now = Utc::now();
        let audit_patch = json!({
            "rewound": true,
            "rewound_at": now.to_rfc3339(),
            "rewound_by_user_id": actor_user_id,
            "rewind_anchor_message_id": target_message_id,
        });

        let rewound_uuids: Vec<Uuid> = sqlx::query_scalar(
            r"
            UPDATE messages
            SET rewound_at = $1,
                metadata_json = metadata_json || $2::jsonb
            WHERE conversation_id = $3
              AND org_id = $4
              AND rewound_at IS NULL
              AND (created_at > $5 OR (created_at = $5 AND id >= $6))
              AND COALESCE((metadata_json->>'turn_seq')::BIGINT, $7) >= $7
            RETURNING id
            ",
        )
        .bind(now)
        .bind(&audit_patch)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(target.created_at)
        .bind(target.id.as_uuid())
        .bind(target_turn_seq)
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed marking rewound messages: {err}")))?;

        let remaining_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::BIGINT FROM messages WHERE conversation_id = $1 AND org_id = $2 AND rewound_at IS NULL",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed counting remaining messages: {err}")))?;

        let latest_remaining = sqlx::query(
            r"
            SELECT content, created_at
            FROM messages
            WHERE conversation_id = $1 AND org_id = $2 AND rewound_at IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            ",
        )
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed loading latest remaining message: {err}"))
        })?;

        let (new_preview, new_last_at) = match latest_remaining {
            Some(r) => {
                let content: String = r.try_get("content").unwrap_or_default();
                let ts: chrono::DateTime<Utc> = r.try_get("created_at").unwrap_or(now);
                (make_preview(&content), Some(ts))
            }
            None => (String::new(), None),
        };

        sqlx::query(
            r"
            UPDATE conversations
            SET last_message_preview = $1,
                last_message_at = $2,
                updated_at = now()
            WHERE id = $3 AND org_id = $4
            ",
        )
        .bind(&new_preview)
        .bind(new_last_at)
        .bind(conversation_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed updating conversation after rewind: {err}"))
        })?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing rewind tx: {err}")))?;

        let recalled_content = target.content;
        let restored_draft = match existing_draft.map(str::trim).filter(|s| !s.is_empty()) {
            Some(draft) => format!("{recalled_content}\n\n{draft}"),
            None => recalled_content.clone(),
        };
        let rewound_message_ids: Vec<MessageId> = rewound_uuids
            .into_iter()
            .map(MessageId::from_uuid)
            .collect();
        let rewound_count = rewound_message_ids.len();

        Ok(RewindConversationResponse {
            conversation_id,
            target_message_id,
            recalled_content,
            restored_draft,
            rewound_message_ids,
            rewound_count,
            remaining_message_count: usize::try_from(remaining_count.max(0)).unwrap_or(0),
        })
    }
}
