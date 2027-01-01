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
    ChatAttachment, ChatAttachmentKind, ChatCitationContext, ChatMessageSearchHit,
    CompactionRecord, MAX_WORKSPACE_REFS_PER_MESSAGE, RichMessageContext, SearchMessagesResult,
    WorkspaceRefContext, WorkspaceRefKind, parse_workspace_ref_uri, truncate_utf8,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest, UpdateConversationRequest,
};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::dto::tables::QueryRecordsRequest;
use fdbase_proto::{
    AppError, ConversationId, DocumentId, ErrorBody, MessageId, MessageRole, Principal, ProviderId,
    SpaceId, SpaceRole, TableId,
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
const DEFAULT_SEARCH_LIMIT: i64 = 20;
const STREAM_CHANNEL_CAPACITY: usize = 64;
const COMPACTION_CHANNEL_CAPACITY: usize = 16;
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

/// Response returned by `POST /api/v1/conversations/{id}/stop`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct StopStreamResponse {
    pub stopped: bool,
}

/// Kind of rich attachment supplied on a chat turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatAttachmentKindDto {
    Image,
    Pdf,
    Code,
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
    #[serde(default)]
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
    #[serde(default)]
    pub workspace_refs: Vec<String>,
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
    #[serde(default)]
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

/// Resolves `@` workspace resource URIs (`fdb://page/<uuid>`, `fdb://table/<uuid>`,
/// `fdb://file/<uuid>`) strictly within `expected_space_id`.
async fn resolve_workspace_refs(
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
fn build_chat_sse_stream(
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
}
