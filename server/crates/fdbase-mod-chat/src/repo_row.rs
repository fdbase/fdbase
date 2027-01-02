//! PostgreSQL 17 row mappers for `conversations` and `messages` (`fdbase-mod-chat`).

use chrono::{DateTime, Utc};
use fdbase_proto::dto::chat::{ConversationKind, ConversationSummary, MessageView};
use fdbase_proto::dto::comm::{CommProtocol, CommSpaceKind, MessageVisibility};
use fdbase_proto::{
    AppError, ApprovalId, ConversationId, MessageId, MessageRole, MessageStatus, OrgId, ProviderId,
    SpaceId, UserId,
};
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use crate::agent_hub::{derive_conversation_dot, parse_conversation_metadata};
use crate::domain::make_preview;

pub(crate) fn row_to_conversation_summary(row: &PgRow) -> Result<ConversationSummary, AppError> {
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
    let kind_raw: String = row
        .try_get("conversation_kind")
        .unwrap_or_else(|_| "standard".to_string());
    let conversation_kind =
        ConversationKind::parse(&kind_raw).unwrap_or(ConversationKind::Standard);
    let parent_conversation_id: Option<ConversationId> = row
        .try_get::<Option<Uuid>, _>("parent_conversation_id")
        .unwrap_or(None)
        .map(ConversationId::from_uuid);
    let metadata_json: Value = row.try_get("metadata_json").unwrap_or_else(|_| json!({}));
    let parsed_meta = parse_conversation_metadata(&metadata_json);
    let attention_dot = derive_conversation_dot(
        pending_approval_count,
        parsed_meta.worker_status,
        parsed_meta.has_unread,
    );
    let space_kind = row
        .try_get::<String, _>("space_kind")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(CommSpaceKind::Direct);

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
        conversation_kind,
        parent_conversation_id,
        worker_status: parsed_meta.worker_status,
        batch_id: parsed_meta.batch_id,
        bot_id: parsed_meta.bot_id,
        active_executor: parsed_meta.active_executor.map(Box::new),
        attention_dot,
        space_kind,
        topic_slug: row.try_get("topic_slug").unwrap_or(None),
        pinned: row.try_get("pinned").unwrap_or(false),
        muted_folded: row.try_get("muted_folded").unwrap_or(false),
    })
}

pub(crate) fn row_to_message_view(row: &PgRow) -> Result<MessageView, AppError> {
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
        sender_identity_id: row.try_get("sender_identity_id").unwrap_or(None),
        thread_root_id: row
            .try_get::<Option<Uuid>, _>("thread_root_id")
            .unwrap_or(None)
            .map(MessageId::from_uuid),
        protocol: row
            .try_get::<String, _>("protocol")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(CommProtocol::Native),
        adapter_id: row
            .try_get("adapter_id")
            .unwrap_or_else(|_| "native".to_string()),
        visibility: row
            .try_get::<String, _>("visibility")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(MessageVisibility::Public),
        external_message_id: row.try_get("external_message_id").unwrap_or(None),
    })
}
