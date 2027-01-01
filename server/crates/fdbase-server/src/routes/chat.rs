//! Multi-space chat conversations, paginated messages, and cancellation-safe SSE streaming routes.
//!
//! ## Pending Wave 2 Route Mount Table (do NOT modify `lib.rs` / `openapi.rs` in Wave 1)
//! Mount the following exported `pub` handlers in `server/crates/fdbase-server/src/lib.rs` and
//! register their paths & schemas in `openapi.rs` / `openapi_schemas.rs`:
//! - `POST   /api/v1/conversations/{id}/messages/{message_id}/edit`       -> `routes::chat::edit_message_and_resend`
//! - `POST   /api/v1/conversations/{id}/messages/{message_id}/regenerate` -> `routes::chat::regenerate_message`
//! - `POST   /api/v1/conversations/{id}/auto-title`                       -> `routes::chat::auto_title_conversation`
//! - `GET    /api/v1/chat/search`                                         -> `routes::chat::search_messages`
//! - `GET    /api/v1/conversations/{id}/compactions`                      -> `routes::chat::list_compactions`
//!
//! Pending OpenAPI schemas to register in Wave 2:
//! - `ChatAttachmentKindDto`, `ChatAttachmentInput`, `EditMessageAndResendRequest`,
//!   `RegenerateMessageRequest`, `AutoTitleRequest`, `ChatMessageSearchHitDto`,
//!   `SearchMessagesResponse`, `CompactionRecordDto`.

use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::{DateTime, Utc};
use fdbase_mod_chat::{
    ChatAttachment, ChatAttachmentKind, ChatCitationContext, CompactionRecord,
    MAX_WORKSPACE_REFS_PER_MESSAGE, RichMessageContext, WorkspaceRefContext, WorkspaceRefKind,
    parse_workspace_ref_uri, truncate_utf8,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, EditMessageStreamRequest,
    MessageView, RegenerateMessageRequest as ProtoRegenerateMessageRequest, SendMessageRequest,
    TruncateMessagesRequest, TruncateMessagesResponse, UpdateConversationRequest,
};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::dto::tables::QueryRecordsRequest;
use fdbase_proto::{
    AppError, ConversationId, DocumentId, ErrorBody, MessageId, MessageRole, Principal, SpaceId,
    SpaceRole, TableId,
};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

const DEFAULT_MESSAGE_LIMIT: i64 = 50;
pub(super) const DEFAULT_SEARCH_LIMIT: i64 = 20;
pub(super) const STREAM_CHANNEL_CAPACITY: usize = 64;
pub(super) const COMPACTION_CHANNEL_CAPACITY: usize = 16;
const MAX_WORKSPACE_REF_EXCERPT_BYTES: usize = 4_000;
const MAX_FILE_BLOB_PREVIEW_BYTES: usize = 64 * 1024;
const MAX_TABLE_SAMPLE_ROWS: i64 = 10;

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

pub use crate::routes::chat_p02::*;

/// Kind of rich attachment supplied on a chat turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatAttachmentKindDto {
    Image,
    Pdf,
    Code,
    #[serde(alias = "file", alias = "workspace_ref")]
    Document,
}

impl From<ChatAttachmentKindDto> for ChatAttachmentKind {
    fn from(value: ChatAttachmentKindDto) -> Self {
        match value {
            ChatAttachmentKindDto::Image => Self::Image,
            ChatAttachmentKindDto::Pdf => Self::Pdf,
            ChatAttachmentKindDto::Code => Self::Code,
            ChatAttachmentKindDto::Document => Self::Document,
        }
    }
}

/// Rich attachment payload accepted by `stream_message` and `edit_message_and_resend`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChatAttachmentInput {
    pub kind: ChatAttachmentKindDto,
    pub name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
    #[serde(default)]
    pub blob_key: Option<String>,
    #[serde(default, alias = "text_excerpt")]
    pub extracted_text: Option<String>,
}

impl From<ChatAttachmentInput> for ChatAttachment {
    fn from(input: ChatAttachmentInput) -> Self {
        Self {
            id: None,
            name: input.name,
            mime_type: input.mime_type.unwrap_or_default(),
            kind: Some(input.kind.into()),
            size_bytes: input.size_bytes,
            blob_key: input.blob_key,
            extracted_text: input.extracted_text,
        }
    }
}

/// Backward-compatible streaming send request supporting P0-2 `attachments` and `@` `workspace_refs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamMessageRequest {
    #[serde(flatten)]
    pub base: SendMessageRequest,
    #[serde(default)]
    pub attachments: Vec<ChatAttachmentInput>,
    #[serde(default, alias = "referenced_uris")]
    pub workspace_refs: Vec<String>,
}

/// RAII drop guard that immediately cancels the associated `CancellationToken` when the
/// HTTP SSE stream is dropped (e.g., on client disconnect).
pub(super) struct StreamCancelGuard {
    pub(super) cancel: CancellationToken,
}

impl Drop for StreamCancelGuard {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Resolves `@` workspace resource URIs (`fdb://page/<uuid>`, `fdb://table/<uuid>`,
/// `fdb://file/<uuid>`) strictly within `expected_space_id`.
pub(super) async fn resolve_workspace_refs(
    services: &RuntimeServices,
    principal: &Principal,
    expected_space_id: SpaceId,
    raw_uris: &[String],
) -> Result<Vec<WorkspaceRefContext>, AppError> {
    if raw_uris.is_empty() {
        return Ok(Vec::new());
    }
    if raw_uris.len() > MAX_WORKSPACE_REFS_PER_MESSAGE {
        return Err(AppError::BadRequest(format!(
            "at most {MAX_WORKSPACE_REFS_PER_MESSAGE} workspace_refs are allowed per message"
        )));
    }

    let mut seen = HashSet::with_capacity(raw_uris.len());
    let mut resolved = Vec::with_capacity(raw_uris.len());

    for raw in raw_uris {
        let parsed = parse_workspace_ref_uri(raw)?;
        if let Some(embedded_space) = parsed.embedded_space_id
            && embedded_space != expected_space_id
        {
            return Err(AppError::Forbidden(format!(
                "workspace reference '{}' targets another space",
                parsed.canonical_uri
            )));
        }
        if !seen.insert((parsed.kind, parsed.resource_id)) {
            continue;
        }

        match parsed.kind {
            WorkspaceRefKind::Page => {
                let doc = services
                    .kb
                    .get_document(principal, DocumentId::from_uuid(parsed.resource_id))
                    .await?;
                if doc.space_id != expected_space_id {
                    return Err(AppError::Forbidden(format!(
                        "workspace reference '{}' belongs to another space",
                        parsed.canonical_uri
                    )));
                }
                let content_excerpt =
                    truncate_utf8(doc.content_md.trim(), MAX_WORKSPACE_REF_EXCERPT_BYTES);
                resolved.push(WorkspaceRefContext {
                    uri: parsed.canonical_uri,
                    kind: WorkspaceRefKind::Page,
                    resource_id: doc.id.to_string(),
                    space_id: doc.space_id,
                    title: doc.title,
                    content_excerpt,
                    metadata: serde_json::json!({ "mime_type": doc.mime_type }),
                });
            }
            WorkspaceRefKind::Table => {
                let table_id = TableId::from_uuid(parsed.resource_id);
                let detail = services.tables.get_table(principal, table_id).await?;
                if detail.table.space_id != expected_space_id {
                    return Err(AppError::Forbidden(format!(
                        "workspace reference '{}' belongs to another space",
                        parsed.canonical_uri
                    )));
                }
                let query_res = services
                    .tables
                    .query_records(
                        principal,
                        table_id,
                        QueryRecordsRequest {
                            q: None,
                            filter_field: None,
                            filter_value: None,
                            sort_field: None,
                            sort_dir: None,
                            limit: Some(MAX_TABLE_SAMPLE_ROWS),
                            offset: Some(0),
                        },
                    )
                    .await?;
                let field_names: Vec<String> = detail
                    .fields
                    .iter()
                    .map(|f| format!("{} ({})", f.name, f.key))
                    .collect();
                let mut summary = format!(
                    "Table '{}' (total rows: {})\nFields: {}",
                    detail.table.name,
                    query_res.total,
                    field_names.join(", ")
                );
                if !query_res.records.is_empty() {
                    summary.push_str("\nSample rows:\n");
                    for row in &query_res.records {
                        let line = serde_json::to_string(&row.data).unwrap_or_default();
                        summary.push_str("- ");
                        summary.push_str(&line);
                        summary.push('\n');
                    }
                }
                resolved.push(WorkspaceRefContext {
                    uri: parsed.canonical_uri,
                    kind: WorkspaceRefKind::Table,
                    resource_id: table_id.to_string(),
                    space_id: detail.table.space_id,
                    title: detail.table.name,
                    content_excerpt: truncate_utf8(&summary, MAX_WORKSPACE_REF_EXCERPT_BYTES),
                    metadata: serde_json::json!({ "total_rows": query_res.total }),
                });
            }
            WorkspaceRefKind::File => {
                let doc = services
                    .kb
                    .get_document(principal, DocumentId::from_uuid(parsed.resource_id))
                    .await?;
                if doc.space_id != expected_space_id {
                    return Err(AppError::Forbidden(format!(
                        "workspace reference '{}' belongs to another space",
                        parsed.canonical_uri
                    )));
                }
                let content_excerpt = if !doc.content_md.trim().is_empty() {
                    truncate_utf8(doc.content_md.trim(), MAX_WORKSPACE_REF_EXCERPT_BYTES)
                } else if let Some(blob_key) = doc.blob_key.as_deref() {
                    match services.blobs.get(blob_key).await {
                        Ok(bytes) if bytes.len() <= MAX_FILE_BLOB_PREVIEW_BYTES => {
                            match std::str::from_utf8(&bytes) {
                                Ok(text) => {
                                    truncate_utf8(text.trim(), MAX_WORKSPACE_REF_EXCERPT_BYTES)
                                }
                                Err(_) => format!(
                                    "[Binary file '{}' ({}, {} bytes, blob_key={})]",
                                    doc.title, doc.mime_type, doc.size_bytes, blob_key
                                ),
                            }
                        }
                        Ok(_) | Err(_) => format!(
                            "[File '{}' ({}, {} bytes, blob_key={})]",
                            doc.title, doc.mime_type, doc.size_bytes, blob_key
                        ),
                    }
                } else {
                    format!(
                        "[File '{}' ({}, {} bytes)]",
                        doc.title, doc.mime_type, doc.size_bytes
                    )
                };
                resolved.push(WorkspaceRefContext {
                    uri: parsed.canonical_uri,
                    kind: WorkspaceRefKind::File,
                    resource_id: doc.id.to_string(),
                    space_id: doc.space_id,
                    title: doc.title,
                    content_excerpt,
                    metadata: serde_json::json!({ "mime_type": doc.mime_type, "size_bytes": doc.size_bytes }),
                });
            }
        }
    }

    Ok(resolved)
}

/// Builds a multiplexed SSE stream emitting `event: chat` frames and `event: compaction` frames.
pub(super) fn build_chat_sse_stream(
    rx: mpsc::Receiver<ChatStreamEvent>,
    compaction_rx: mpsc::Receiver<CompactionRecord>,
    guard: StreamCancelGuard,
) -> impl Stream<Item = Result<Event, Infallible>> {
    struct StreamState {
        rx: mpsc::Receiver<ChatStreamEvent>,
        compaction_rx: mpsc::Receiver<CompactionRecord>,
        chat_open: bool,
        compaction_open: bool,
        _guard: StreamCancelGuard,
    }

    let initial = StreamState {
        rx,
        compaction_rx,
        chat_open: true,
        compaction_open: true,
        _guard: guard,
    };

    stream::unfold(initial, |mut st| async move {
        loop {
            if !st.chat_open && !st.compaction_open {
                return None;
            }
            tokio::select! {
                biased;
                maybe_comp = st.compaction_rx.recv(), if st.compaction_open => {
                    match maybe_comp {
                        Some(rec) => {
                            let dto = CompactionRecordDto::from(rec);
                            let payload = serde_json::to_string(&dto).unwrap_or_else(|_| "{}".to_string());
                            let sse_event = Event::default().event("compaction").data(payload);
                            return Some((Ok::<Event, Infallible>(sse_event), st));
                        }
                        None => {
                            st.compaction_open = false;
                        }
                    }
                }
                maybe_chat = st.rx.recv(), if st.chat_open => {
                    match maybe_chat {
                        Some(event) => {
                            let payload = serde_json::to_string(&event).unwrap_or_else(|_| {
                                r#"{"type":"error","code":"internal_error","message":"failed to encode stream event"}"#
                                    .to_string()
                            });
                            let sse_event = Event::default().event("chat").data(payload);
                            return Some((Ok::<Event, Infallible>(sse_event), st));
                        }
                        None => {
                            st.chat_open = false;
                        }
                    }
                }
            }
        }
    })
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

/// Streams a chat completion or HITL approval gate as Server-Sent Events (`event: chat` and
/// optional `event: compaction` frames).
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
    Json(req): Json<StreamMessageRequest>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    if req.base.content.trim().is_empty() {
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

    let citations = if req.base.referenced_doc_ids.is_empty() {
        Vec::new()
    } else {
        services
            .kb
            .resolve_citations_with_context(&principal, conv.space_id, &req.base.referenced_doc_ids)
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

    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let (compaction_tx, compaction_rx) =
        mpsc::channel::<CompactionRecord>(COMPACTION_CHANNEL_CAPACITY);

    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    let base_req = req.base;
    state.tracker.spawn(async move {
        let bridge = Arc::clone(&task_services.chat_bridge);
        let result = task_services
            .chat
            .send_message_stream_with_rich_context(
                &principal,
                id,
                base_req,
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
            tracing::debug!(conversation_id = %id, error = %err, "chat stream task ended with error");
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_message_request_remains_backward_compatible_with_send_message_request() {
        let legacy_json = r#"{"content":"Hello FDBase"}"#;
        let parsed: StreamMessageRequest =
            serde_json::from_str(legacy_json).expect("legacy SendMessageRequest JSON must parse");
        assert_eq!(parsed.base.content, "Hello FDBase");
        assert!(parsed.attachments.is_empty());
        assert!(parsed.workspace_refs.is_empty());
    }

    #[test]
    fn stream_message_request_parses_rich_attachments_and_workspace_refs() {
        let rich_json = r#"{
            "content": "Compare this spec with @Roadmap",
            "attachments": [
                {
                    "kind": "pdf",
                    "name": "spec.pdf",
                    "mime_type": "application/pdf",
                    "size_bytes": 1024,
                    "extracted_text": "Section 1: Overview"
                }
            ],
            "workspace_refs": [
                "fdb://page/0195a3d4-0000-7000-8000-000000000001"
            ]
        }"#;
        let parsed: StreamMessageRequest =
            serde_json::from_str(rich_json).expect("rich stream request must parse");
        assert_eq!(parsed.attachments.len(), 1);
        assert_eq!(parsed.attachments[0].kind, ChatAttachmentKindDto::Pdf);
        assert_eq!(parsed.workspace_refs.len(), 1);

        let converted: ChatAttachment = parsed.attachments[0].clone().into();
        assert_eq!(converted.kind, Some(ChatAttachmentKind::Pdf));
        assert_eq!(converted.name, "spec.pdf");
    }

    #[test]
    fn edit_and_regenerate_dtos_parse_defaults_cleanly() {
        let edit: EditMessageAndResendRequest =
            serde_json::from_str(r#"{"content":"Updated prompt"}"#).expect("edit DTO");
        assert_eq!(edit.content, "Updated prompt");
        assert!(edit.attachments.is_empty());
        assert!(edit.workspace_refs.is_empty());

        let regen: RegenerateMessageRequest =
            serde_json::from_str(r#"{}"#).expect("regenerate DTO");
        assert!(regen.provider_id.is_none());
        assert!(regen.model_override.is_none());

        let auto_title: AutoTitleRequest = serde_json::from_str(r#"{}"#).expect("auto-title DTO");
        assert!(!auto_title.force);
    }

    #[test]
    fn chat_requests_accept_web_client_aliases_without_422() -> Result<(), serde_json::Error> {
        let web_edit = r#"{
            "content": "Re-check attached file",
            "attachments": [
                {
                    "kind": "file",
                    "name": "notes.txt",
                    "text_excerpt": "hello"
                }
            ],
            "referenced_uris": ["fdb://page/0195a3d4-0000-7000-8000-000000000001"]
        }"#;
        let parsed: EditMessageAndResendRequest = serde_json::from_str(web_edit)?;
        assert_eq!(parsed.attachments.len(), 1);
        assert_eq!(parsed.attachments[0].kind, ChatAttachmentKindDto::Document);
        assert_eq!(
            parsed.attachments[0].extracted_text.as_deref(),
            Some("hello")
        );
        assert_eq!(parsed.workspace_refs.len(), 1);
        Ok(())
    }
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
    request_body = ProtoRegenerateMessageRequest,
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
    Json(req): Json<ProtoRegenerateMessageRequest>,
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

/// Mounts all chat conversation, message streaming, edit/regenerate, truncate, search, and
/// compaction routes.
pub fn router() -> axum::Router<AppState> {
    use axum::routing::{get, post};

    axum::Router::new()
        .route(
            "/api/v1/conversations",
            get(list_conversations).post(create_conversation),
        )
        .route(
            "/api/v1/conversations/{id}",
            get(get_conversation)
                .patch(update_conversation)
                .delete(delete_conversation),
        )
        .route("/api/v1/conversations/{id}/messages", get(list_messages))
        .route(
            "/api/v1/conversations/{id}/messages/stream",
            post(stream_message),
        )
        .route(
            "/api/v1/conversations/{id}/messages/{message_id}/edit",
            post(edit_message_and_resend),
        )
        .route(
            "/api/v1/conversations/{id}/messages/{message_id}/regenerate",
            post(regenerate_message),
        )
        .route(
            "/api/v1/conversations/{id}/messages/{message_id}/truncate",
            post(truncate_messages),
        )
        .route(
            "/api/v1/conversations/{id}/regenerate",
            post(regenerate_last_message),
        )
        .route(
            "/api/v1/conversations/{id}/auto-title",
            post(auto_title_conversation),
        )
        .route(
            "/api/v1/conversations/{id}/compactions",
            get(list_compactions),
        )
        .route("/api/v1/conversations/{id}/stop", post(stop_stream))
        .route("/api/v1/chat/search", get(search_messages))
}
