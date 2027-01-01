//! P0.2 chat HTTP routes: edit-and-resend, regenerate, auto-title, full-text search,
//! compaction records, and stream stop.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::{DateTime, Utc};
use fdbase_mod_chat::{
    ChatCitationContext, ChatMessageSearchHit, CompactionRecord, RichMessageContext,
    SearchMessagesResult,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary,
    RegenerateMessageRequest as ProtoRegenerateMessageRequest, SendMessageRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::{
    AppError, ConversationId, DocumentId, ErrorBody, MessageId, MessageRole, ProviderId, SpaceId,
    SpaceRole,
};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::chat::{
    COMPACTION_CHANNEL_CAPACITY, ChatAttachmentInput, DEFAULT_MESSAGE_LIMIT, DEFAULT_SEARCH_LIMIT,
    STREAM_CHANNEL_CAPACITY, StreamCancelGuard, build_chat_sse_stream, resolve_workspace_refs,
};
use crate::state::AppState;

/// Response returned by `POST /api/v1/conversations/{id}/stop`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StopStreamResponse {
    pub stopped: bool,
}

/// Request payload for `POST /api/v1/conversations/{id}/messages/{message_id}/edit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EditMessageAndResendRequest {
    pub content: String,
    #[serde(default)]
    pub provider_id: Option<ProviderId>,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub referenced_doc_ids: Vec<DocumentId>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachmentInput>,
    #[serde(default, alias = "referenced_uris")]
    pub workspace_refs: Vec<String>,
}

/// Request payload for `POST /api/v1/conversations/{id}/messages/{message_id}/regenerate`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RegenerateMessageRequest {
    #[serde(default)]
    pub provider_id: Option<ProviderId>,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Request payload for `POST /api/v1/conversations/{id}/auto-title`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AutoTitleRequest {
    /// When `true`, overwrites even custom non-placeholder titles.
    #[serde(default)]
    pub force: bool,
}

/// Query parameters for `GET /api/v1/chat/search`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct SearchMessagesQuery {
    /// Space ID to scope the search to (mandatory Space boundary).
    pub space_id: SpaceId,
    /// Full-text / substring query string.
    pub q: String,
    /// Optional conversation ID filter within the space.
    pub conversation_id: Option<ConversationId>,
    /// Maximum hits to return (1..=100, default 20).
    pub limit: Option<i64>,
    /// Pagination offset (default 0).
    pub offset: Option<i64>,
}

/// Single full-text search hit returned by `GET /api/v1/chat/search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ChatMessageSearchHitDto {
    pub message_id: MessageId,
    pub conversation_id: ConversationId,
    pub conversation_title: String,
    pub space_id: SpaceId,
    pub role: MessageRole,
    pub snippet: String,
    pub rank: f32,
    pub created_at: DateTime<Utc>,
}

impl From<ChatMessageSearchHit> for ChatMessageSearchHitDto {
    fn from(hit: ChatMessageSearchHit) -> Self {
        Self {
            message_id: hit.message_id,
            conversation_id: hit.conversation_id,
            conversation_title: hit.conversation_title,
            space_id: hit.space_id,
            role: hit.role,
            snippet: hit.snippet,
            rank: hit.rank,
            created_at: hit.created_at,
        }
    }
}

/// Paginated full-text message search response for `GET /api/v1/chat/search`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SearchMessagesResponse {
    pub hits: Vec<ChatMessageSearchHitDto>,
    pub total: i64,
}

impl From<SearchMessagesResult> for SearchMessagesResponse {
    fn from(res: SearchMessagesResult) -> Self {
        Self {
            hits: res.hits.into_iter().map(Into::into).collect(),
            total: res.total,
        }
    }
}

/// Structured long-context compaction divider & summary review payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CompactionRecordDto {
    pub summary: String,
    pub compacted_count: usize,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_after: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redaction_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_message_id: Option<MessageId>,
}

impl From<CompactionRecord> for CompactionRecordDto {
    fn from(rec: CompactionRecord) -> Self {
        Self {
            summary: rec.summary,
            compacted_count: rec.compacted_count,
            created_at: rec.created_at,
            tokens_before: rec.tokens_before,
            tokens_after: rec.tokens_after,
            redaction_count: rec.redaction_count,
            anchor_message_id: rec.anchor_message_id,
        }
    }
}

/// Transactionally edits an existing user message, truncates all subsequent turns with a monotonic
/// `rev` bump, and streams a regenerated assistant reply as SSE (`event: chat` / `event: compaction`).
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/{message_id}/edit",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConversationId, Path, description = "Conversation ID"),
        ("message_id" = MessageId, Path, description = "Target user message ID to edit")
    ),
    request_body = EditMessageAndResendRequest,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads after edit-and-resend", content_type = "text/event-stream"),
        (status = 400, description = "Invalid edit request or non-user target message", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation or message not found", body = ErrorBody)
    )
)]
pub async fn edit_message_and_resend(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, message_id)): Path<(ConversationId, MessageId)>,
    Json(req): Json<EditMessageAndResendRequest>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    if req.content.trim().is_empty() {
        return Err(AppError::BadRequest("message content must not be empty".into()).into());
    }

    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Editor)
        .await?;

    let citations = if req.referenced_doc_ids.is_empty() {
        Vec::new()
    } else {
        services
            .kb
            .resolve_citations_with_context(&principal, conv.space_id, &req.referenced_doc_ids)
            .await?
            .into_iter()
            .map(|resolved| ChatCitationContext {
                citation: resolved.citation,
                prompt_content: resolved.prompt_content,
            })
            .collect()
    };

    let workspace_refs =
        resolve_workspace_refs(services, &principal, conv.space_id, &req.workspace_refs).await?;
    let rich_context = RichMessageContext {
        citations: Vec::new(),
        attachments: req.attachments.into_iter().map(Into::into).collect(),
        workspace_refs,
    };

    let _ = state.cancel_stream(id).await;
    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let (compaction_tx, compaction_rx) =
        mpsc::channel::<CompactionRecord>(COMPACTION_CHANNEL_CAPACITY);

    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services
            .chat
            .edit_message_and_resend(
                &principal,
                id,
                message_id,
                req.content,
                req.provider_id,
                req.model_override,
                req.reasoning_effort,
                citations,
                rich_context,
                task_cancel,
                bridge.clone(),
                bridge.clone(),
                bridge.clone(),
                Some(bridge),
                tx.clone(),
                Some(compaction_tx),
            )
            .await;

        if let Err(err) = result {
            let _ = tx
                .send(ChatStreamEvent::Error {
                    code: err.error_code().to_string(),
                    message: err.to_string(),
                })
                .await;
            tracing::debug!(conversation_id = %id, error = %err, "edit_message_and_resend task ended with error");
        }
        task_state.clear_stream(id, stream_id).await;
    });

    let guard = StreamCancelGuard { cancel };
    let sse_stream = build_chat_sse_stream(rx, compaction_rx, guard);

    Ok(Sse::new(sse_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    ))
}

/// Transactionally truncates from a target message, increments `rev`, and streams a regenerated
/// assistant response as SSE (`event: chat` / `event: compaction`).
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/{message_id}/regenerate",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConversationId, Path, description = "Conversation ID"),
        ("message_id" = MessageId, Path, description = "Target user or assistant message ID to regenerate from")
    ),
    request_body = RegenerateMessageRequest,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads after regeneration", content_type = "text/event-stream"),
        (status = 400, description = "Invalid regenerate target", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation or message not found", body = ErrorBody)
    )
)]
pub async fn regenerate_message(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, message_id)): Path<(ConversationId, MessageId)>,
    Json(req): Json<RegenerateMessageRequest>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Editor)
        .await?;

    let _ = state.cancel_stream(id).await;
    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let (compaction_tx, compaction_rx) =
        mpsc::channel::<CompactionRecord>(COMPACTION_CHANNEL_CAPACITY);

    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services
            .chat
            .regenerate_message(
                &principal,
                id,
                message_id,
                req.provider_id,
                req.model_override,
                req.reasoning_effort,
                task_cancel,
                bridge.clone(),
                bridge.clone(),
                bridge.clone(),
                Some(bridge),
                tx.clone(),
                Some(compaction_tx),
            )
            .await;

        if let Err(err) = result {
            let _ = tx
                .send(ChatStreamEvent::Error {
                    code: err.error_code().to_string(),
                    message: err.to_string(),
                })
                .await;
            tracing::debug!(conversation_id = %id, error = %err, "regenerate_message task ended with error");
        }
        task_state.clear_stream(id, stream_id).await;
    });

    let guard = StreamCancelGuard { cancel };
    let sse_stream = build_chat_sse_stream(rx, compaction_rx, guard);

    Ok(Sse::new(sse_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    ))
}

/// Automatically derives and persists a concise conversation title from the first user message.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/auto-title",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = AutoTitleRequest,
    responses(
        (status = 200, description = "Updated conversation summary", body = ConversationSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn auto_title_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<AutoTitleRequest>,
) -> ApiResult<Json<ConversationSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .chat
        .auto_title_conversation(&principal, id, req.force)
        .await?;
    Ok(Json(updated))
}

/// Full-text searches chat messages scoped strictly to the specified Space.
#[utoipa::path(
    get,
    path = "/api/v1/chat/search",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(SearchMessagesQuery),
    responses(
        (status = 200, description = "Matching chat messages", body = SearchMessagesResponse),
        (status = 400, description = "Invalid search query", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn search_messages(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<SearchMessagesQuery>,
) -> ApiResult<Json<SearchMessagesResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let limit = query.limit.unwrap_or(DEFAULT_SEARCH_LIMIT);
    let offset = query.offset.unwrap_or(0);
    let result = services
        .chat
        .search_messages(
            &principal,
            query.space_id,
            &query.q,
            query.conversation_id,
            limit,
            offset,
        )
        .await?;
    Ok(Json(SearchMessagesResponse::from(result)))
}

/// Lists structured long-context compaction divider & summary records for a conversation.
#[utoipa::path(
    get,
    path = "/api/v1/conversations/{id}/compactions",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    responses(
        (status = 200, description = "Compaction records for the conversation", body = [CompactionRecordDto]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn list_compactions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
) -> ApiResult<Json<Vec<CompactionRecordDto>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Viewer)
        .await?;

    let records = services.chat.list_compactions(&principal, id).await?;
    Ok(Json(records.into_iter().map(Into::into).collect()))
}

/// Cancels any active streaming generation for a conversation.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/stop",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    responses(
        (status = 200, description = "Stop result", body = StopStreamResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn stop_stream(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
) -> ApiResult<Json<StopStreamResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Editor)
        .await?;

    let stopped = state.cancel_stream(id).await;
    Ok(Json(StopStreamResponse { stopped }))
}

/// Regenerates the latest assistant reply (or edits and resends a user prompt), cancelling any
/// active stream cleanly before streaming the replacement turn over SSE (`event: chat`).
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/regenerate",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = Option<ProtoRegenerateMessageRequest>,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads", content_type = "text/event-stream"),
        (status = 400, description = "No user message found to regenerate", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn regenerate_conversation_message(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    body: Option<Json<ProtoRegenerateMessageRequest>>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let conv = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(conv.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, conv.space_id, SpaceRole::Editor)
        .await?;

    let req = body.map(|Json(v)| v).unwrap_or_default();
    let history = services
        .chat
        .list_messages(&principal, id, DEFAULT_MESSAGE_LIMIT, None)
        .await?;

    let target_user_msg = if let Some(mid) = req.message_id {
        history
            .iter()
            .find(|m| m.id == mid && m.role == MessageRole::User)
            .or_else(|| history.iter().rev().find(|m| m.role == MessageRole::User))
    } else {
        history.iter().rev().find(|m| m.role == MessageRole::User)
    };

    let content = req
        .content
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| target_user_msg.map(|m| m.content.clone()))
        .ok_or_else(|| {
            AppError::BadRequest("no user message found in conversation to regenerate".into())
        })?;

    let _ = state.cancel_stream(id).await;
    let send_req = SendMessageRequest {
        content,
        reply_to_id: target_user_msg.map(|m| m.id),
        provider_id: req.provider_id,
        model_override: req.model_override,
        referenced_doc_ids: Vec::new(),
        reasoning_effort: req.reasoning_effort,
    };

    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);

    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services
            .chat
            .send_message_stream_with_citations_and_tools(
                &principal,
                id,
                send_req,
                Vec::new(),
                task_cancel,
                bridge.clone(),
                bridge.clone(),
                bridge.clone(),
                Some(bridge),
                tx.clone(),
            )
            .await;

        if let Err(err) = result {
            tracing::debug!(conversation_id = %id, error = %err, "chat regenerate stream ended with error");
        }
        task_state.clear_stream(id, stream_id).await;
    });

    let guard = StreamCancelGuard { cancel };
    let sse_stream = stream::unfold((rx, guard), |(mut rx, guard)| async move {
        let event = rx.recv().await?;
        let payload = serde_json::to_string(&event).unwrap_or_else(|_| {
            r#"{"type":"error","code":"internal_error","message":"failed to encode stream event"}"#
                .to_string()
        });
        let sse_event = Event::default().event("chat").data(payload);
        Some((Ok::<Event, Infallible>(sse_event), (rx, guard)))
    });

    Ok(Sse::new(sse_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    ))
}
