//! Document Refinery ingestion, multipart upload, reprocessing, chunk retrieval, and search routes.

use axum::Json;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_REFINERY;
use fdbase_proto::dto::refinery::{
    RefineryDocumentDetail, RefineryDocumentSummary, RefinerySearchHit, SubmitRefineryTextRequest,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, RefineryDocumentId, RefineryJobStatus, RefineryParserKind,
    SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::{IntoParams, ToSchema};

use std::sync::Arc;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

const DEFAULT_REFINERY_SEARCH_LIMIT: i64 = 20;

/// Query parameters for `GET /api/v1/refinery/documents`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListRefineryDocumentsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional source URI filter.
    pub source_uri: Option<String>,
    /// Optional refinery job status filter.
    pub status: Option<RefineryJobStatus>,
}

/// Optional synchronous processing query flag for refinery ingestion and reprocess endpoints.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct RefinerySyncQuery {
    /// When `true`, immediately executes chunk extraction before returning.
    pub sync: Option<bool>,
}

/// Query parameters for `GET /api/v1/refinery/search`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct SearchRefineryQuery {
    /// Search query string (supports English keywords and CJK substrings).
    pub q: String,
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Maximum number of chunk hits to return (1..=100, default 20).
    pub limit: Option<i64>,
}

/// Multipart form contract for `POST /api/v1/refinery/documents/upload`.
#[derive(Debug, ToSchema)]
#[allow(dead_code)]
pub struct UploadRefineryFileRequest {
    /// Target workspace space ID (UUID string).
    pub space_id: SpaceId,
    /// Canonical source URI (e.g. `fdb://kb/doc/...`).
    pub source_uri: String,
    /// Human-readable document title.
    pub title: String,
    /// Binary or UTF-8 document payload (max 16 MiB).
    #[schema(value_type = String, format = Binary)]
    pub file: Vec<u8>,
}

async fn load_document_and_authorize(
    services: &RuntimeServices,
    principal: &Principal,
    doc_id: RefineryDocumentId,
    required_role: SpaceRole,
) -> Result<RefineryDocumentDetail, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_REFINERY)
        .await?;
    let detail = services
        .refinery
        .get_document_detail(principal, doc_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(detail.document.space_id),
            CORE_PLUGIN_REFINERY,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, detail.document.space_id, required_role)
        .await?;
    Ok(detail)
}

/// Lists refinery documents visible to the caller, optionally filtered by space, source URI, or status.
#[utoipa::path(
    get,
    path = "/api/v1/refinery/documents",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(ListRefineryDocumentsQuery),
    responses(
        (status = 200, description = "Refinery document summaries", body = [RefineryDocumentSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_documents(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListRefineryDocumentsQuery>,
) -> ApiResult<Json<Vec<RefineryDocumentSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_REFINERY)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let mut docs = services
        .refinery
        .list_documents(
            &principal,
            query.space_id,
            query.source_uri.as_deref(),
            query.status,
        )
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_REFINERY)
            .await?;
        if !disabled_spaces.is_empty() {
            docs.retain(|doc| !disabled_spaces.contains(&doc.space_id));
        }
    }
    Ok(Json(docs))
}

/// Submits inline text/markdown into the document refinery pipeline (optionally running synchronously with `?sync=true`).
#[utoipa::path(
    post,
    path = "/api/v1/refinery/documents/text",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(RefinerySyncQuery),
    request_body = SubmitRefineryTextRequest,
    responses(
        (status = 202, description = "Refinery document accepted", body = RefineryDocumentDetail),
        (status = 400, description = "Invalid input or payload rejected", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn submit_text(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RefinerySyncQuery>,
    Json(req): Json<SubmitRefineryTextRequest>,
) -> ApiResult<(StatusCode, Json<RefineryDocumentDetail>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_REFINERY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let mut detail = services.refinery.submit_text(&principal, req).await?;
    if query.sync.unwrap_or(false) {
        detail = services
            .refinery
            .process_document(principal.org_id, detail.document.id)
            .await?;
    }

    let target_id = detail.document.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.document.space_id),
            Some(principal.user_id),
            "refinery.document.submit_text",
            "refinery_document",
            Some(&target_id),
            json!({
                "source_uri": detail.document.source_uri,
                "title": detail.document.title,
                "status": detail.document.status,
                "sync": query.sync.unwrap_or(false),
            }),
            None,
        )
        .await;

    Ok((StatusCode::ACCEPTED, Json(detail)))
}

/// Uploads a binary or text file into the document refinery pipeline via `multipart/form-data`.
#[utoipa::path(
    post,
    path = "/api/v1/refinery/documents/upload",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(RefinerySyncQuery),
    request_body(content = UploadRefineryFileRequest, content_type = "multipart/form-data"),
    responses(
        (status = 202, description = "Refinery upload accepted", body = RefineryDocumentDetail),
        (status = 400, description = "Invalid multipart payload, MIME, or file too large", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn upload_file(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RefinerySyncQuery>,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<RefineryDocumentDetail>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_REFINERY)
        .await?;

    let mut space_id: Option<SpaceId> = None;
    let mut source_uri: Option<String> = None;
    let mut title: Option<String> = None;
    let mut file_payload: Option<(String, String, Vec<u8>)> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::BadRequest(format!("invalid multipart payload: {err}")))?
    {
        let name = field.name().unwrap_or_default().to_string();
        match name.as_str() {
            "space_id" => {
                let raw = field.text().await.map_err(|err| {
                    AppError::BadRequest(format!("failed reading space_id field: {err}"))
                })?;
                let parsed: SpaceId = raw.trim().parse().map_err(|err| {
                    AppError::BadRequest(format!("invalid space_id '{raw}': {err}"))
                })?;
                space_id = Some(parsed);
            }
            "source_uri" => {
                let raw = field.text().await.map_err(|err| {
                    AppError::BadRequest(format!("failed reading source_uri field: {err}"))
                })?;
                source_uri = Some(raw);
            }
            "title" => {
                let raw = field.text().await.map_err(|err| {
                    AppError::BadRequest(format!("failed reading title field: {err}"))
                })?;
                title = Some(raw);
            }
            "file" => {
                let filename = field
                    .file_name()
                    .map(str::to_string)
                    .unwrap_or_else(|| "document.bin".to_string());
                let mime_type = field.content_type().map(str::to_string).unwrap_or_else(|| {
                    mime_guess::from_path(&filename)
                        .first_or_octet_stream()
                        .to_string()
                });
                let bytes = field.bytes().await.map_err(|err| {
                    AppError::BadRequest(format!("failed reading uploaded file bytes: {err}"))
                })?;
                file_payload = Some((filename, mime_type, bytes.to_vec()));
            }
            _ => {}
        }
    }

    let space_id =
        space_id.ok_or_else(|| AppError::BadRequest("missing required field 'space_id'".into()))?;
    let source_uri = source_uri
        .ok_or_else(|| AppError::BadRequest("missing required field 'source_uri'".into()))?;
    let (filename, mime_type, bytes) =
        file_payload.ok_or_else(|| AppError::BadRequest("missing required field 'file'".into()))?;
    let effective_title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| filename.clone());

    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_REFINERY)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let mut detail = services
        .refinery
        .submit_bytes(
            &principal,
            space_id,
            &source_uri,
            &effective_title,
            &filename,
            &mime_type,
            bytes,
            RefineryParserKind::Builtin,
        )
        .await?;

    if query.sync.unwrap_or(false) {
        detail = services
            .refinery
            .process_document(principal.org_id, detail.document.id)
            .await?;
    }

    let target_id = detail.document.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.document.space_id),
            Some(principal.user_id),
            "refinery.document.upload",
            "refinery_document",
            Some(&target_id),
            json!({
                "source_uri": detail.document.source_uri,
                "filename": detail.document.filename,
                "mime_type": detail.document.mime_type,
                "size_bytes": detail.document.size_bytes,
                "status": detail.document.status,
                "sync": query.sync.unwrap_or(false),
            }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        detail.document.space_id,
        "file.ingested",
        format!(
            "Refinery file ingested: {} ({}, {} bytes)",
            detail.document.title, detail.document.mime_type, detail.document.size_bytes
        ),
    );

    Ok((StatusCode::ACCEPTED, Json(detail)))
}

/// Fetches a refinery document along with its extracted layout-aware chunks.
#[utoipa::path(
    get,
    path = "/api/v1/refinery/documents/{id}",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(("id" = RefineryDocumentId, Path, description = "Refinery document ID")),
    responses(
        (status = 200, description = "Refinery document detail with chunks", body = RefineryDocumentDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<RefineryDocumentId>,
) -> ApiResult<Json<RefineryDocumentDetail>> {
    let services = state.require_services()?;
    let detail = load_document_and_authorize(services, &principal, id, SpaceRole::Viewer).await?;
    Ok(Json(detail))
}

/// Requeues a refinery document for extraction (optionally executing synchronously with `?sync=true`).
#[utoipa::path(
    post,
    path = "/api/v1/refinery/documents/{id}/reprocess",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(
        ("id" = RefineryDocumentId, Path, description = "Refinery document ID"),
        RefinerySyncQuery
    ),
    responses(
        (status = 202, description = "Refinery document reprocess accepted", body = RefineryDocumentSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn reprocess_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<RefineryDocumentId>,
    Query(query): Query<RefinerySyncQuery>,
) -> ApiResult<(StatusCode, Json<RefineryDocumentSummary>)> {
    let services = state.require_services()?;
    let _existing =
        load_document_and_authorize(services, &principal, id, SpaceRole::Editor).await?;

    let mut detail = services.refinery.reprocess_document(&principal, id).await?;
    if query.sync.unwrap_or(false) {
        detail = services
            .refinery
            .process_document(principal.org_id, id)
            .await?;
    }

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.document.space_id),
            Some(principal.user_id),
            "refinery.document.reprocess",
            "refinery_document",
            Some(&target_id),
            json!({
                "status": detail.document.status,
                "sync": query.sync.unwrap_or(false),
            }),
            None,
        )
        .await;

    Ok((StatusCode::ACCEPTED, Json(detail.document)))
}

/// Deletes a refinery document, its chunks, and its backing blob payload.
#[utoipa::path(
    delete,
    path = "/api/v1/refinery/documents/{id}",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(("id" = RefineryDocumentId, Path, description = "Refinery document ID")),
    responses(
        (status = 204, description = "Refinery document deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<RefineryDocumentId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = load_document_and_authorize(services, &principal, id, SpaceRole::Editor).await?;

    services.refinery.delete_document(&principal, id).await?;

    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(existing.document.space_id),
        resource_kind: "refinery_document".to_string(),
        resource_id: id.to_string(),
    });

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.document.space_id),
            Some(principal.user_id),
            "refinery.document.delete",
            "refinery_document",
            Some(&target_id),
            json!({
                "source_uri": existing.document.source_uri,
                "title": existing.document.title,
            }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Searches refined document chunks using hybrid PG17 `tsvector` + CJK `ILIKE` matching.
#[utoipa::path(
    get,
    path = "/api/v1/refinery/search",
    tag = "Refinery",
    security(("bearer_auth" = [])),
    params(SearchRefineryQuery),
    responses(
        (status = 200, description = "Refinery chunk search hits", body = [RefinerySearchHit]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn search_chunks(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<SearchRefineryQuery>,
) -> ApiResult<Json<Vec<RefinerySearchHit>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_REFINERY)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let limit = query.limit.unwrap_or(DEFAULT_REFINERY_SEARCH_LIMIT);
    let disabled_spaces = if query.space_id.is_none() {
        services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_REFINERY)
            .await?
    } else {
        std::collections::HashSet::new()
    };
    let fetch_limit = if disabled_spaces.is_empty() {
        limit
    } else {
        100
    };

    let mut hits = services
        .refinery
        .search_chunks(&principal, query.space_id, &query.q, fetch_limit)
        .await?;
    if !disabled_spaces.is_empty() {
        hits.retain(|hit| !disabled_spaces.contains(&hit.chunk.space_id));
        let max_len = if limit <= 0 {
            usize::try_from(DEFAULT_REFINERY_SEARCH_LIMIT).unwrap_or(20)
        } else {
            usize::try_from(limit.min(100)).unwrap_or(20)
        };
        if hits.len() > max_len {
            hits.truncate(max_len);
        }
    }
    Ok(Json(hits))
}
