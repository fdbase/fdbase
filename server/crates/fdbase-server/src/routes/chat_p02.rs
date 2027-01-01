//! P0.2 chat HTTP routes: edit-and-resend, regenerate, auto-title, full-text search,
//! compaction records, and stream stop.

use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::{DateTime, Utc};
use fdbase_mod_chat::{
    ChatCitationContext, ChatMessageSearchHit, CompactionRecord, MAX_WORKSPACE_REFS_PER_MESSAGE,
    RichMessageContext, SearchMessagesResult, WorkspaceRefContext, WorkspaceRefKind,
    parse_workspace_ref_uri, truncate_utf8,
};
use fdbase_proto::dto::chat::{ChatStreamEvent, ConversationSummary};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::QueryRecordsRequest;
use fdbase_proto::{
    AppError, ConversationId, DocumentId, ErrorBody, MessageId, MessageRole, Principal, ProviderId,
    SpaceId, SpaceRole, TableId,
};
use futures_util::stream::Stream;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::chat::{
    COMPACTION_CHANNEL_CAPACITY, ChatAttachmentInput, DEFAULT_SEARCH_LIMIT,
    STREAM_CHANNEL_CAPACITY, StreamCancelGuard, build_chat_sse_stream, require_chat_conv_access,
};
use crate::state::{AppState, RuntimeServices};

const MAX_WORKSPACE_REF_EXCERPT_BYTES: usize = 4_000;
pub(crate) const MAX_FILE_BLOB_PREVIEW_BYTES: usize = 64 * 1024;
const MAX_TABLE_SAMPLE_ROWS: i64 = 10;

/// Returns `true` when `size_bytes` is non-negative and within [`MAX_FILE_BLOB_PREVIEW_BYTES`],
/// preventing large file blobs from being loaded into memory before size checks.
pub(crate) fn is_blob_size_previewable(size_bytes: i64) -> bool {
    usize::try_from(size_bytes).is_ok_and(|sz| sz <= MAX_FILE_BLOB_PREVIEW_BYTES)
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
                services
                    .core
                    .plugins
                    .require_plugin_enabled(
                        principal.org_id,
                        Some(expected_space_id),
                        CORE_PLUGIN_TABLES,
                    )
                    .await?;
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
                    if is_blob_size_previewable(doc.size_bytes) {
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
                            "[File '{}' ({}, {} bytes, blob_key={})]",
                            doc.title, doc.mime_type, doc.size_bytes, blob_key
                        )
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
    fdbase_mod_chat::validate_message_content(&req.content)?;

    let (services, conv) =
        require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;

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
        let Some(_conv_lock) = task_state
            .acquire_conversation_stream_lock(id, &task_cancel)
            .await
        else {
            let _ = tx.send(ChatStreamEvent::Cancelled).await;
            task_state.clear_stream(id, stream_id).await;
            return;
        };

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
            tracing::debug!(conversation_id = %id, error = %err, "edit_message_and_resend task ended with error");
        }
        drop(_conv_lock);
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
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;

    let _ = state.cancel_stream(id).await;
    let (stream_id, cancel) = state.register_stream(id).await;
    let (tx, rx) = mpsc::channel::<ChatStreamEvent>(STREAM_CHANNEL_CAPACITY);
    let (compaction_tx, compaction_rx) =
        mpsc::channel::<CompactionRecord>(COMPACTION_CHANNEL_CAPACITY);

    let task_state = state.clone();
    let task_services = Arc::clone(services);
    let task_cancel = cancel.clone();
    state.tracker.spawn(async move {
        let Some(_conv_lock) = task_state
            .acquire_conversation_stream_lock(id, &task_cancel)
            .await
        else {
            let _ = tx.send(ChatStreamEvent::Cancelled).await;
            task_state.clear_stream(id, stream_id).await;
            return;
        };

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
            tracing::debug!(conversation_id = %id, error = %err, "regenerate_message task ended with error");
        }
        drop(_conv_lock);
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
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;

    let updated = services
        .chat
        .auto_title_conversation(&principal, id, req.force)
        .await?;
    Ok(Json(updated))
}

/// Clamps full-text search pagination bounds: `limit` in `1..=100` (default 20), `offset >= 0`.
#[must_use]
pub(crate) fn clamp_search_pagination(limit: Option<i64>, offset: Option<i64>) -> (i64, i64) {
    let clamped_limit = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, 100);
    let clamped_offset = offset.unwrap_or(0).max(0);
    (clamped_limit, clamped_offset)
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

    let (limit, offset) = clamp_search_pagination(query.limit, query.offset);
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
    let (services, _) = require_chat_conv_access(&state, &principal, id, SpaceRole::Viewer).await?;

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
    let _ = require_chat_conv_access(&state, &principal, id, SpaceRole::Editor).await?;

    let stopped = state.cancel_stream(id).await;
    Ok(Json(StopStreamResponse { stopped }))
}
