//! Knowledge Base folder tree, markdown document CRUD, binary upload/download, and hybrid
//! full-text search HTTP routes.

use axum::extract::{Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use fdbase_mod_kb::{DEFAULT_VERSION_LIST_LIMIT, PageVersionDetail, PageVersionListResponse};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentDetail, DocumentSummary, FolderSummary,
    KbSearchHit, UpdateDocumentRequest, UpdateFolderRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::{AppError, DocumentId, ErrorBody, FolderId, Principal, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use std::sync::Arc;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};
use crate::workflow_scheduler::fire_workflow_event_triggers_async;

const DEFAULT_SEARCH_LIMIT: i64 = 20;

/// Query parameters for `GET /api/v1/spaces/{space_id}/kb/pages/{page_id}/versions`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListPageVersionsQuery {
    /// Maximum number of snapshots to return (1..=200, default 50).
    pub limit: Option<i64>,
}

/// Mounts all W18 KB page version history routes.
pub fn version_router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions",
            get(list_page_versions),
        )
        .route(
            "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions/{version_id}",
            get(get_page_version),
        )
        .route(
            "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions/{version_id}/restore",
            post(restore_page_version),
        )
}

async fn require_kb_space_access(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    role: SpaceRole,
) -> Result<(), AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, space_id, role)
        .await
}

/// Query parameters for `GET /api/v1/kb/folders`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListFoldersQuery {
    /// Space ID whose folder tree should be listed.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/kb/documents`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListDocumentsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional folder ID filter.
    pub folder_id: Option<FolderId>,
}

/// Query parameters for `GET /api/v1/kb/search`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct SearchKbQuery {
    /// Search query string (supports English keywords and CJK substrings).
    pub q: String,
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Maximum number of hits to return (1..=100, default 20).
    pub limit: Option<i64>,
}

/// Multipart form contract for `POST /api/v1/kb/upload`.
#[derive(Debug, ToSchema)]
#[allow(dead_code)]
pub struct UploadKbFileRequest {
    /// Target space ID (UUID string).
    pub space_id: SpaceId,
    /// Optional target folder ID (UUID string).
    pub folder_id: Option<FolderId>,
    /// Binary or UTF-8 text file payload (max 25 MiB).
    #[schema(value_type = String, format = Binary)]
    pub file: Vec<u8>,
}

/// Lists all folders within a space.
#[utoipa::path(
    get,
    path = "/api/v1/kb/folders",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(ListFoldersQuery),
    responses(
        (status = 200, description = "Folder list", body = [FolderSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_folders(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListFoldersQuery>,
) -> ApiResult<Json<Vec<FolderSummary>>> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, query.space_id, SpaceRole::Viewer).await?;
    let folders = services.kb.list_folders(&principal, query.space_id).await?;
    Ok(Json(folders))
}

/// Creates a new knowledge base folder.
#[utoipa::path(
    post,
    path = "/api/v1/kb/folders",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    request_body = CreateFolderRequest,
    responses(
        (status = 201, description = "Folder created", body = FolderSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space or parent folder not found", body = ErrorBody)
    )
)]
pub async fn create_folder(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateFolderRequest>,
) -> ApiResult<(StatusCode, Json<FolderSummary>)> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, req.space_id, SpaceRole::Editor).await?;
    let folder = services.kb.create_folder(&principal, req).await?;

    let target_id = folder.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(folder.space_id),
            Some(principal.user_id),
            "kb.folder.create",
            "kb_folder",
            Some(&target_id),
            json!({
                "name": folder.name,
                "parent_id": folder.parent_id,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(folder)))
}

/// Renames or moves a knowledge base folder.
#[utoipa::path(
    patch,
    path = "/api/v1/kb/folders/{id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = FolderId, Path, description = "Folder ID")),
    request_body = UpdateFolderRequest,
    responses(
        (status = 200, description = "Folder updated", body = FolderSummary),
        (status = 400, description = "Invalid update or cycle detected", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Folder not found", body = ErrorBody)
    )
)]
pub async fn update_folder(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<FolderId>,
    Json(req): Json<UpdateFolderRequest>,
) -> ApiResult<Json<FolderSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_folder(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Editor).await?;
    let updated = services.kb.update_folder(&principal, id, req).await?;
    Ok(Json(updated))
}

/// Deletes a knowledge base folder.
#[utoipa::path(
    delete,
    path = "/api/v1/kb/folders/{id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = FolderId, Path, description = "Folder ID")),
    responses(
        (status = 204, description = "Folder deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Folder not found", body = ErrorBody)
    )
)]
pub async fn delete_folder(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<FolderId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_folder(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Editor).await?;
    services.kb.delete_folder(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "kb.folder.delete",
            "kb_folder",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Lists documents in the caller's organization, optionally filtered by space and/or folder.
#[utoipa::path(
    get,
    path = "/api/v1/kb/documents",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(ListDocumentsQuery),
    responses(
        (status = 200, description = "Document summaries", body = [DocumentSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_documents(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListDocumentsQuery>,
) -> ApiResult<Json<Vec<DocumentSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_WORKSPACE)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    } else if let Some(folder_id) = query.folder_id {
        let folder = services.kb.get_folder(&principal, folder_id).await?;
        services
            .core
            .plugins
            .require_plugin_enabled(
                principal.org_id,
                Some(folder.space_id),
                CORE_PLUGIN_WORKSPACE,
            )
            .await?;
        services
            .core
            .spaces
            .require_space_access(&principal, folder.space_id, SpaceRole::Viewer)
            .await?;
    }

    let mut docs = services
        .kb
        .list_documents(&principal, query.space_id, query.folder_id)
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_WORKSPACE)
            .await?;
        if !disabled_spaces.is_empty() {
            docs.retain(|doc| !disabled_spaces.contains(&doc.space_id));
        }
    }
    Ok(Json(docs))
}

/// Creates a new markdown document.
#[utoipa::path(
    post,
    path = "/api/v1/kb/documents",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    request_body = CreateDocumentRequest,
    responses(
        (status = 201, description = "Document created", body = DocumentDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space or folder not found", body = ErrorBody)
    )
)]
pub async fn create_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateDocumentRequest>,
) -> ApiResult<(StatusCode, Json<DocumentDetail>)> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, req.space_id, SpaceRole::Editor).await?;
    let doc = services.kb.create_document(&principal, req).await?;

    let target_id = doc.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(doc.space_id),
            Some(principal.user_id),
            "kb.document.create",
            "kb_document",
            Some(&target_id),
            json!({
                "title": doc.title,
                "kind": doc.kind,
                "size_bytes": doc.size_bytes,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(doc)))
}

/// Fetches a full document by ID.
#[utoipa::path(
    get,
    path = "/api/v1/kb/documents/{id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = DocumentId, Path, description = "Document ID")),
    responses(
        (status = 200, description = "Document detail", body = DocumentDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found", body = ErrorBody)
    )
)]
pub async fn get_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<DocumentId>,
) -> ApiResult<Json<DocumentDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let doc = services.kb.get_document(&principal, id).await?;
    require_kb_space_access(services, &principal, doc.space_id, SpaceRole::Viewer).await?;
    Ok(Json(doc))
}

/// Updates a document's title, folder, or markdown body (increments version) and asynchronously dispatches `page.updated` bot triggers.
#[utoipa::path(
    patch,
    path = "/api/v1/kb/documents/{id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = DocumentId, Path, description = "Document ID")),
    request_body = UpdateDocumentRequest,
    responses(
        (status = 200, description = "Document updated", body = DocumentDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found", body = ErrorBody)
    )
)]
pub async fn update_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<DocumentId>,
    Json(req): Json<UpdateDocumentRequest>,
) -> ApiResult<Json<DocumentDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_document(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Editor).await?;
    let updated = services.kb.update_document(&principal, id, req).await?;
    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal.clone(),
        updated.space_id,
        "page.updated",
        format!(
            "Knowledge Base page updated: {} (v{})",
            updated.title, updated.version
        ),
    );
    fire_workflow_event_triggers_async(
        Arc::clone(services),
        principal,
        updated.space_id,
        "workspace.doc.updated",
        json!({
            "document_id": updated.id,
            "title": updated.title,
            "version": updated.version,
        }),
    );
    Ok(Json(updated))
}

/// Deletes a document and cleans up any associated blob payload.
#[utoipa::path(
    delete,
    path = "/api/v1/kb/documents/{id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = DocumentId, Path, description = "Document ID")),
    responses(
        (status = 204, description = "Document deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found", body = ErrorBody)
    )
)]
pub async fn delete_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<DocumentId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_document(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Editor).await?;
    services.kb.delete_document(&principal, id).await?;
    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(existing.space_id),
        resource_kind: "kb_document".to_string(),
        resource_id: id.to_string(),
    });

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "kb.document.delete",
            "kb_document",
            Some(&target_id),
            json!({
                "title": existing.title,
                "kind": existing.kind,
            }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Uploads a binary or UTF-8 text file via `multipart/form-data` (`space_id`, optional `folder_id`, `file`) and asynchronously dispatches `file.ingested` bot triggers.
#[utoipa::path(
    post,
    path = "/api/v1/kb/upload",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    request_body(content = UploadKbFileRequest, content_type = "multipart/form-data"),
    responses(
        (status = 201, description = "File uploaded", body = DocumentDetail),
        (status = 400, description = "Invalid multipart payload or file too large", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space or folder not found", body = ErrorBody)
    )
)]
pub async fn upload_file(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<DocumentDetail>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;

    let mut space_id: Option<SpaceId> = None;
    let mut folder_id: Option<FolderId> = None;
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
            "folder_id" => {
                let raw = field.text().await.map_err(|err| {
                    AppError::BadRequest(format!("failed reading folder_id field: {err}"))
                })?;
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    let parsed: FolderId = trimmed.parse().map_err(|err| {
                        AppError::BadRequest(format!("invalid folder_id '{trimmed}': {err}"))
                    })?;
                    folder_id = Some(parsed);
                }
            }
            "file" => {
                let filename = field
                    .file_name()
                    .map(str::to_string)
                    .unwrap_or_else(|| "upload.bin".to_string());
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
    let (filename, mime_type, bytes) =
        file_payload.ok_or_else(|| AppError::BadRequest("missing required field 'file'".into()))?;

    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let doc = services
        .kb
        .upload_file(
            &principal, space_id, folder_id, &filename, &mime_type, bytes,
        )
        .await?;

    let target_id = doc.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(doc.space_id),
            Some(principal.user_id),
            "kb.file.upload",
            "kb_document",
            Some(&target_id),
            json!({
                "title": doc.title,
                "mime_type": doc.mime_type,
                "size_bytes": doc.size_bytes,
            }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        doc.space_id,
        "file.ingested",
        format!(
            "Knowledge Base file uploaded: {} ({}, {} bytes)",
            doc.title, doc.mime_type, doc.size_bytes
        ),
    );

    Ok((StatusCode::CREATED, Json(doc)))
}

/// Downloads a document's raw binary or markdown payload.
#[utoipa::path(
    get,
    path = "/api/v1/kb/documents/{id}/download",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(("id" = DocumentId, Path, description = "Document ID")),
    responses(
        (status = 200, description = "Raw document bytes", content_type = "application/octet-stream"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Document not found", body = ErrorBody)
    )
)]
pub async fn download_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<DocumentId>,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
        .await?;
    let existing = services.kb.get_document(&principal, id).await?;
    require_kb_space_access(services, &principal, existing.space_id, SpaceRole::Viewer).await?;

    let (filename, mime_type, bytes) = services.kb.download_file(&principal, id).await?;

    let mut headers = HeaderMap::new();
    let content_type = HeaderValue::from_str(&mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    headers.insert(header::CONTENT_TYPE, content_type);

    let safe_ascii_name: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let disposition_str = format!("attachment; filename=\"{safe_ascii_name}\"");
    if let Ok(val) = HeaderValue::from_str(&disposition_str) {
        headers.insert(header::CONTENT_DISPOSITION, val);
    }

    Ok((headers, bytes))
}

/// Searches knowledge base documents with hybrid PG17 `tsvector` + CJK `ILIKE` matching.
#[utoipa::path(
    get,
    path = "/api/v1/kb/search",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(SearchKbQuery),
    responses(
        (status = 200, description = "Search hits", body = [KbSearchHit]),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn search_kb(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<SearchKbQuery>,
) -> ApiResult<Json<Vec<KbSearchHit>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_WORKSPACE)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let limit = query.limit.unwrap_or(DEFAULT_SEARCH_LIMIT);
    let disabled_spaces = if query.space_id.is_none() {
        services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_WORKSPACE)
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
        .kb
        .search(&principal, query.space_id, &query.q, fetch_limit)
        .await?;
    if !disabled_spaces.is_empty() {
        hits.retain(|hit| !disabled_spaces.contains(&hit.document.space_id));
        let max_len = if limit <= 0 {
            usize::try_from(DEFAULT_SEARCH_LIMIT).unwrap_or(20)
        } else {
            usize::try_from(limit.min(100)).unwrap_or(20)
        };
        if hits.len() > max_len {
            hits.truncate(max_len);
        }
    }
    Ok(Json(hits))
}

/// Lists historical snapshots for a KB page ordered newest first.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("page_id" = DocumentId, Path, description = "KB page (document) ID"),
        ListPageVersionsQuery
    ),
    responses(
        (status = 200, description = "Page version snapshots ordered newest first", body = PageVersionListResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Page not found", body = ErrorBody)
    )
)]
pub async fn list_page_versions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, page_id)): Path<(SpaceId, DocumentId)>,
    Query(query): Query<ListPageVersionsQuery>,
) -> ApiResult<Json<PageVersionListResponse>> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, space_id, SpaceRole::Viewer).await?;
    let limit = query.limit.unwrap_or(DEFAULT_VERSION_LIST_LIMIT);
    let versions = services
        .kb
        .list_page_versions(&principal, space_id, page_id, limit)
        .await?;
    Ok(Json(PageVersionListResponse { versions }))
}

/// Fetches a full KB page version snapshot (`title` + `content_md`).
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions/{version_id}",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("page_id" = DocumentId, Path, description = "KB page (document) ID"),
        ("version_id" = Uuid, Path, description = "Version snapshot ID")
    ),
    responses(
        (status = 200, description = "Full page version snapshot", body = PageVersionDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Page or version snapshot not found", body = ErrorBody)
    )
)]
pub async fn get_page_version(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, page_id, version_id)): Path<(SpaceId, DocumentId, Uuid)>,
) -> ApiResult<Json<PageVersionDetail>> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, space_id, SpaceRole::Viewer).await?;
    let detail = services
        .kb
        .get_page_version(&principal, space_id, page_id, version_id)
        .await?;
    Ok(Json(detail))
}

/// Restores a KB page to a historical snapshot (saving current state as a snapshot first so
/// restore is always reversible) and asynchronously dispatches `page.updated` bot triggers.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/kb/pages/{page_id}/versions/{version_id}/restore",
    tag = "Knowledge Base",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("page_id" = DocumentId, Path, description = "KB page (document) ID"),
        ("version_id" = Uuid, Path, description = "Version snapshot ID to restore")
    ),
    responses(
        (status = 200, description = "Page restored to historical snapshot", body = DocumentDetail),
        (status = 400, description = "Restore unsupported for non-markdown documents", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Page or version snapshot not found", body = ErrorBody)
    )
)]
pub async fn restore_page_version(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, page_id, version_id)): Path<(SpaceId, DocumentId, Uuid)>,
) -> ApiResult<Json<DocumentDetail>> {
    let services = state.require_services()?;
    require_kb_space_access(services, &principal, space_id, SpaceRole::Editor).await?;
    let restored = services
        .kb
        .restore_page_version(&principal, space_id, page_id, version_id)
        .await?;

    let target_id = restored.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "kb.page.version.restore",
            "kb_document",
            Some(&target_id),
            json!({
                "restored_version_id": version_id,
                "new_document_version": restored.version,
                "title": restored.title,
            }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        restored.space_id,
        "page.updated",
        format!(
            "Knowledge Base page restored: {} (v{})",
            restored.title, restored.version
        ),
    );
    Ok(Json(restored))
}
