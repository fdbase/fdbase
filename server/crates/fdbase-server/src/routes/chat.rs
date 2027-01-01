//! Multi-space chat conversations, paginated messages, and cancellation-safe SSE streaming routes.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::{DateTime, Utc};
use fdbase_mod_chat::ChatCitationContext;
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, EditMessageStreamRequest,
    MessageView, RegenerateMessageRequest, SendMessageRequest, TruncateMessagesRequest,
    TruncateMessagesResponse, UpdateConversationRequest,
};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::{
    AppError, ConversationId, ErrorBody, MessageId, MessageRole, SpaceId, SpaceRole,
};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DEFAULT_MESSAGE_LIMIT: i64 = 50;
const STREAM_CHANNEL_CAPACITY: usize = 64;

/// Query parameters for `GET /api/v1/conversations`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListConversationsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional substring search across title, preview, and agent name.
    pub q: Option<String>,
}

/// Query parameters for `GET /api/v1/conversations/{id}/messages`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListMessagesQuery {
    /// Maximum number of messages to return (1..=200, default 50).
    pub limit: Option<i64>,
    /// Cursor timestamp: return messages strictly older than this instant.
    pub before: Option<DateTime<Utc>>,
}

/// Response returned by `POST /api/v1/conversations/{id}/stop`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StopStreamResponse {
    pub stopped: bool,
}

/// RAII drop guard that immediately cancels the associated `CancellationToken` when the
/// HTTP SSE stream is dropped (e.g., on client disconnect).
struct StreamCancelGuard {
    cancel: CancellationToken,
}

impl Drop for StreamCancelGuard {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Lists conversations scoped to the caller's organization and optional space/search query.
#[utoipa::path(
    get,
    path = "/api/v1/conversations",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(ListConversationsQuery),
    responses(
        (status = 200, description = "Conversations list", body = [ConversationSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn list_conversations(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListConversationsQuery>,
) -> ApiResult<Json<Vec<ConversationSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_CHAT)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let mut items = services
        .chat
        .list_conversations(&principal, query.space_id, query.q.as_deref())
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_CHAT)
            .await?;
        if !disabled_spaces.is_empty() {
            items.retain(|conv| !disabled_spaces.contains(&conv.space_id));
        }
    }
    Ok(Json(items))
}

/// Creates a new conversation in a space where the caller has editor access.
#[utoipa::path(
    post,
    path = "/api/v1/conversations",
    tag = "Chat",
    security(("bearer_auth" = [])),
    request_body = CreateConversationRequest,
    responses(
        (status = 201, description = "Conversation created", body = ConversationSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space or provider not found", body = ErrorBody)
    )
)]
pub async fn create_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateConversationRequest>,
) -> ApiResult<(StatusCode, Json<ConversationSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;
    let conv = services.chat.create_conversation(&principal, req).await?;
    Ok((StatusCode::CREATED, Json(conv)))
}

/// Fetches a single conversation by ID.
#[utoipa::path(
    get,
    path = "/api/v1/conversations/{id}",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    responses(
        (status = 200, description = "Conversation details", body = ConversationSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn get_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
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
        .require_space_access(&principal, conv.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(conv))
}

/// Updates a conversation's title, provider, or model override.
#[utoipa::path(
    patch,
    path = "/api/v1/conversations/{id}",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = UpdateConversationRequest,
    responses(
        (status = 200, description = "Conversation updated", body = ConversationSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn update_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<UpdateConversationRequest>,
) -> ApiResult<Json<ConversationSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let existing = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(existing.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    let updated = services
        .chat
        .update_conversation(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes a conversation and cancels any in-flight stream on it.
#[utoipa::path(
    delete,
    path = "/api/v1/conversations/{id}",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    responses(
        (status = 204, description = "Conversation deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn delete_conversation(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHAT)
        .await?;
    let existing = services.chat.get_conversation(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(existing.space_id), CORE_PLUGIN_CHAT)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;
    let _ = state.cancel_stream(id).await;
    services.chat.delete_conversation(&principal, id).await?;
    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(existing.space_id),
        resource_kind: "conversation".to_string(),
        resource_id: id.to_string(),
    });
    Ok(StatusCode::NO_CONTENT)
}

/// Lists messages in a conversation in chronological order with cursor pagination.
#[utoipa::path(
    get,
    path = "/api/v1/conversations/{id}/messages",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConversationId, Path, description = "Conversation ID"),
        ListMessagesQuery
    ),
    responses(
        (status = 200, description = "Conversation messages", body = [MessageView]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn list_messages(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Query(query): Query<ListMessagesQuery>,
) -> ApiResult<Json<Vec<MessageView>>> {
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
    let limit = query.limit.unwrap_or(DEFAULT_MESSAGE_LIMIT);
    let messages = services
        .chat
        .list_messages(&principal, id, limit, query.before)
        .await?;
    Ok(Json(messages))
}

/// Streams a chat completion or HITL approval gate as Server-Sent Events (`event: chat`).
///
/// Disconnecting the HTTP client drops the SSE stream and immediately triggers the bound
/// `CancellationToken`, reclaiming the upstream LLM task cleanly via `TaskTracker`.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/stream",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = SendMessageRequest,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads", content_type = "text/event-stream"),
        (status = 400, description = "Invalid message request", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn stream_message(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<SendMessageRequest>,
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
                req,
                citations,
                task_cancel,
                bridge.clone(),
                bridge.clone(),
                bridge.clone(),
                Some(bridge),
                tx.clone(),
            )
            .await;

        if let Err(err) = result {
            tracing::debug!(conversation_id = %id, error = %err, "chat stream task ended with error");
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

/// Truncates conversation history starting from `message_id`.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/{message_id}/truncate",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConversationId, Path, description = "Conversation ID"),
        ("message_id" = MessageId, Path, description = "Anchor message ID")
    ),
    request_body = TruncateMessagesRequest,
    responses(
        (status = 200, description = "History truncated", body = TruncateMessagesResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation or message not found", body = ErrorBody)
    )
)]
pub async fn truncate_messages(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, message_id)): Path<(ConversationId, MessageId)>,
    Json(req): Json<TruncateMessagesRequest>,
) -> ApiResult<Json<TruncateMessagesResponse>> {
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
    let res = services
        .chat
        .truncate_history(&principal, id, message_id, req.include_target)
        .await?;
    Ok(Json(res))
}

/// Edits a user message, truncates it and all subsequent messages, and streams a new reply.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/messages/{message_id}/edit",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(
        ("id" = ConversationId, Path, description = "Conversation ID"),
        ("message_id" = MessageId, Path, description = "User message ID to edit and resend")
    ),
    request_body = EditMessageStreamRequest,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads", content_type = "text/event-stream"),
        (status = 400, description = "Invalid edit request", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation or message not found", body = ErrorBody)
    )
)]
pub async fn edit_and_resend_stream(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, message_id)): Path<(ConversationId, MessageId)>,
    Json(req): Json<EditMessageStreamRequest>,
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

    let target = services
        .chat
        .get_message(&principal, id, message_id)
        .await?;
    if target.role != MessageRole::User {
        return Err(
            AppError::BadRequest("only user messages can be edited and resent".into()).into(),
        );
    }

    let _ = state.cancel_stream(id).await;
    let _ = services
        .chat
        .truncate_history(&principal, id, message_id, true)
        .await?;

    let citations = if req.referenced_doc_ids.is_empty() {
        Vec::new()
    } else {
        services
            .kb
            .resolve_citations_with_context(&principal, conv.space_id, &req.referenced_doc_ids)
            .await?
            .into_iter()
            .map(|r| ChatCitationContext {
                citation: r.citation,
                prompt_content: r.prompt_content,
            })
            .collect()
    };

    let send_req = SendMessageRequest {
        content: req.content,
        reply_to_id: target.reply_to_id,
        provider_id: req.provider_id,
        model_override: req.model_override,
        reasoning_effort: req.reasoning_effort,
        referenced_doc_ids: req.referenced_doc_ids,
    };

    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services.chat.send_message_stream_with_citations_and_tools(
            &principal, id, send_req, citations, task_cancel,
            bridge.clone(), bridge.clone(), bridge.clone(), Some(bridge), tx.clone(),
        ).await;
        if let Err(err) = result {
            tracing::debug!(conversation_id = %id, error = %err, "chat edit-resend stream ended with error");
        }
        task_state.clear_stream(id, stream_id).await;
    });

    Ok(build_chat_sse(rx, cancel))
}

/// Regenerates the assistant reply for the latest user message without duplicating it.
#[utoipa::path(
    post,
    path = "/api/v1/conversations/{id}/regenerate",
    tag = "Chat",
    security(("bearer_auth" = [])),
    params(("id" = ConversationId, Path, description = "Conversation ID")),
    request_body = RegenerateMessageRequest,
    responses(
        (status = 200, description = "SSE stream of ChatStreamEvent payloads", content_type = "text/event-stream"),
        (status = 400, description = "No user message to regenerate from", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Conversation not found", body = ErrorBody)
    )
)]
pub async fn regenerate_last_message(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ConversationId>,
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

    if services
        .chat
        .latest_user_message(&principal, id)
        .await?
        .is_none()
    {
        return Err(AppError::BadRequest(
            "conversation has no user message to regenerate from".into(),
        )
        .into());
    }

    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services.chat.regenerate_last_message_stream(
            &principal, id, req.provider_id, req.model_override.as_deref(),
            req.reasoning_effort.as_deref(), task_cancel,
            bridge.clone(), bridge.clone(), bridge.clone(), Some(bridge), tx.clone(),
        ).await;
        if let Err(err) = result {
            tracing::debug!(conversation_id = %id, error = %err, "chat regenerate stream ended with error");
        }
        task_state.clear_stream(id, stream_id).await;
    });

    Ok(build_chat_sse(rx, cancel))
}

fn build_chat_sse(
    rx: mpsc::Receiver<ChatStreamEvent>,
    cancel: CancellationToken,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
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
    Sse::new(sse_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    )
}
