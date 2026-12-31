//! Hybrid Semantic Retrieval (RAG) HTTP routes: backend status, document indexing,
//! document/source deletion, and RRF hybrid search.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_rag::{MAX_SEARCH_LIMIT, normalize_search_limit};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_RAG;
use fdbase_proto::dto::rag::{
    IndexRagDocumentRequest, RagDocumentSummary, RagSearchRequest, RagSearchResponse,
    RagStatusResponse,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, RagDocumentId, RagSearchStrategy, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/rag/status`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct RagStatusQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
}

/// Query parameters for `GET /api/v1/rag/documents`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListRagDocumentsQuery {
    /// Space ID whose indexed RAG documents should be listed.
    pub space_id: SpaceId,
    /// Optional canonical source URI filter.
    pub source_uri: Option<String>,
}

/// Optional synchronous processing query flag for `POST /api/v1/rag/index`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct RagSyncQuery {
    /// When `true`, immediately computes embeddings and materializes chunks before returning.
    pub sync: Option<bool>,
}

/// Query parameters for `DELETE /api/v1/rag/sources`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct DeleteRagSourceQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Canonical source URI whose indexed RAG document and chunks should be deleted.
    pub source_uri: String,
}

/// Query parameters for `GET /api/v1/rag/search`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct SearchRagQuery {
    /// Search query string (supports English keywords and CJK substrings).
    pub q: String,
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Maximum number of chunk hits to return (1..=100, default 10).
    pub limit: Option<usize>,
    /// Retrieval strategy (`hybrid`, `lexical`, or `vector`).
    pub strategy: Option<RagSearchStrategy>,
}

async fn execute_rag_search(
    services: &RuntimeServices,
    principal: &Principal,
    mut req: RagSearchRequest,
) -> Result<RagSearchResponse, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, req.space_id, CORE_PLUGIN_RAG)
        .await?;
    if let Some(space_id) = req.space_id {
        services
            .core
            .spaces
            .require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let requested_limit = req.limit;
    let disabled_spaces = if req.space_id.is_none() {
        services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_RAG)
            .await?
    } else {
        std::collections::HashSet::new()
    };

    if !disabled_spaces.is_empty() {
        req.limit = Some(MAX_SEARCH_LIMIT);
    }

    let mut response = services.rag.search(principal, req).await?;
    if !disabled_spaces.is_empty() {
        response
            .hits
            .retain(|hit| !disabled_spaces.contains(&hit.space_id));
        let max_len = normalize_search_limit(requested_limit);
        if response.hits.len() > max_len {
            response.hits.truncate(max_len);
        }
    }

    Ok(response)
}

/// Returns current RAG retrieval backend status and tenant/space-scoped index statistics.
#[utoipa::path(
    get,
    path = "/api/v1/rag/status",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(RagStatusQuery),
    responses(
        (status = 200, description = "RAG backend status and index stats", body = RagStatusResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_status(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RagStatusQuery>,
) -> ApiResult<Json<RagStatusResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_RAG)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }
    let status = services.rag.status(&principal, query.space_id).await?;
    Ok(Json(status))
}

/// Lists indexed RAG documents within a workspace space.
#[utoipa::path(
    get,
    path = "/api/v1/rag/documents",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(ListRagDocumentsQuery),
    responses(
        (status = 200, description = "Indexed RAG document summaries", body = [RagDocumentSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_documents(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListRagDocumentsQuery>,
) -> ApiResult<Json<Vec<RagDocumentSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_RAG)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;
    let docs = services
        .rag
        .list_documents(&principal, query.space_id, query.source_uri.as_deref())
        .await?;
    Ok(Json(docs))
}

/// Submits a document or pre-split chunks into the RAG indexing pipeline (supports `?sync=true`).
#[utoipa::path(
    post,
    path = "/api/v1/rag/index",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(RagSyncQuery),
    request_body = IndexRagDocumentRequest,
    responses(
        (status = 202, description = "RAG indexing request accepted", body = RagDocumentSummary),
        (status = 400, description = "Invalid input, vector, or payload too large", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn index_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RagSyncQuery>,
    Json(req): Json<IndexRagDocumentRequest>,
) -> ApiResult<(StatusCode, Json<RagDocumentSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_RAG)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let mut summary = services.rag.submit_index(&principal, req).await?;
    if query.sync.unwrap_or(false) {
        summary = services
            .rag
            .process_document(principal.org_id, summary.id)
            .await?;
    }

    let target_id = summary.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(summary.space_id),
            Some(principal.user_id),
            "rag.document.index",
            "rag_document",
            Some(&target_id),
            json!({
                "source_uri": summary.source_uri,
                "title": summary.title,
                "status": summary.status,
                "chunk_count": summary.chunk_count,
                "sync": query.sync.unwrap_or(false),
            }),
            None,
        )
        .await;

    Ok((StatusCode::ACCEPTED, Json(summary)))
}

/// Deletes an indexed RAG document and cascades removal of all its chunks.
#[utoipa::path(
    delete,
    path = "/api/v1/rag/documents/{id}",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(("id" = RagDocumentId, Path, description = "RAG document ID")),
    responses(
        (status = 204, description = "RAG document deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "RAG document not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_document(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<RagDocumentId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_RAG)
        .await?;
    let existing = services.rag.get_document(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(existing.space_id), CORE_PLUGIN_RAG)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let space_id = services.rag.delete_document(&principal, id).await?;

    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(space_id),
        resource_kind: "rag_document".to_string(),
        resource_id: id.to_string(),
    });

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "rag.document.delete",
            "rag_document",
            Some(&target_id),
            json!({
                "source_uri": existing.source_uri,
                "title": existing.title,
            }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Synchronously deletes indexed RAG documents and chunks matching `(space_id, source_uri)`.
#[utoipa::path(
    delete,
    path = "/api/v1/rag/sources",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(DeleteRagSourceQuery),
    responses(
        (status = 204, description = "RAG source deleted"),
        (status = 400, description = "Invalid source_uri", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_source(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<DeleteRagSourceQuery>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_RAG)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Editor)
        .await?;

    let deleted_count = services
        .rag
        .delete_by_source_uri(principal.org_id, query.space_id, &query.source_uri)
        .await?;

    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(query.space_id),
            Some(principal.user_id),
            "rag.source.delete",
            "rag_source",
            Some(&query.source_uri),
            json!({
                "source_uri": query.source_uri,
                "deleted_count": deleted_count,
            }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Executes lexical, vector, or hybrid RRF search across indexed RAG chunks via JSON request body.
#[utoipa::path(
    post,
    path = "/api/v1/rag/search",
    tag = "RAG",
    security(("bearer_auth" = [])),
    request_body = RagSearchRequest,
    responses(
        (status = 200, description = "Ranked RAG search hits", body = RagSearchResponse),
        (status = 400, description = "Invalid search request or query_vector", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn search_post(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<RagSearchRequest>,
) -> ApiResult<Json<RagSearchResponse>> {
    let services = state.require_services()?;
    let response = execute_rag_search(services, &principal, req).await?;
    Ok(Json(response))
}

/// Executes lexical, vector, or hybrid RRF search across indexed RAG chunks via query parameters.
#[utoipa::path(
    get,
    path = "/api/v1/rag/search",
    tag = "RAG",
    security(("bearer_auth" = [])),
    params(SearchRagQuery),
    responses(
        (status = 200, description = "Ranked RAG search hits", body = RagSearchResponse),
        (status = 400, description = "Invalid search parameters", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn search_get(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<SearchRagQuery>,
) -> ApiResult<Json<RagSearchResponse>> {
    let services = state.require_services()?;
    let req = RagSearchRequest {
        space_id: query.space_id,
        query: query.q,
        query_vector: None,
        limit: query.limit,
        strategy: query.strategy,
    };
    let response = execute_rag_search(services, &principal, req).await?;
    Ok(Json(response))
}
