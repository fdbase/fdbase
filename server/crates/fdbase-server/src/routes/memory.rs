//! Space-scoped pluggable memory (`MemoryHub`) HTTP routes (ADR-0002 Step 3 & ADR-0006 P1).

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use fdbase_ext::{DEFAULT_MEMORY_LIST_LIMIT, MEMORY_WARNING_HEADER};
use fdbase_proto::dto::memory::{
    MemoryConflictBody, MemoryEntryView, MemoryForgetResponse, MemoryIngestRequest, MemoryKind,
    MemoryProviderConfigView, MemoryRecallRequest, MemoryRecallResponse, MemoryTier,
    MemoryUpdateRequest, MemoryVersionView, RestoreMemoryVersionRequest,
    UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::{ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/spaces/{space_id}/memory`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListMemoryQuery {
    /// Optional memory kind filter.
    pub kind: Option<MemoryKind>,
    /// Optional memory tier filter (`hot_index` or `cold_note`).
    pub tier: Option<MemoryTier>,
    /// Maximum number of entries to return (default 50, max 200).
    pub limit: Option<i64>,
}

/// Query parameters for `GET /api/v1/spaces/{space_id}/memory/{entry_id}/versions`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListMemoryVersionsQuery {
    /// Maximum number of version snapshots to return (default 50, max 200).
    pub limit: Option<i64>,
}

/// Lists active (non-forgotten) memory entries in a Space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ListMemoryQuery
    ),
    responses(
        (status = 200, description = "Active memory entries in the space", body = [MemoryEntryView]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Query(query): Query<ListMemoryQuery>,
) -> ApiResult<Json<Vec<MemoryEntryView>>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let limit = query.limit.unwrap_or(DEFAULT_MEMORY_LIST_LIMIT);
    let entries = services
        .memory
        .list_entries(principal.org_id, space_id, query.kind, query.tier, limit)
        .await?;
    Ok(Json(entries))
}

/// Ingests a new provenance-tracked memory entry into a Space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/ingest",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = MemoryIngestRequest,
    responses(
        (status = 201, description = "Memory entry ingested (may include non-blocking X-FDBase-Memory-Warning header)", body = MemoryEntryView),
        (status = 400, description = "Invalid content or source_uri", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 409, description = "Memory is tombstoned/forgotten", body = ErrorBody),
        (status = 422, description = "Rejected by Space SKILL.md memory policy", body = ErrorBody)
    )
)]
pub async fn ingest_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<MemoryIngestRequest>,
) -> ApiResult<Response> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let outcome = services
        .memory
        .ingest_with_outcome(principal.org_id, space_id, Some(principal.user_id), req)
        .await?;
    let created = outcome.entry;

    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.ingested",
            "memory_entry",
            Some(&target_id),
            json!({
                "kind": created.kind.as_str(),
                "tier": created.tier.as_str(),
                "source_uri": created.source_uri,
                "provider_id": created.provider_id,
                "warning": outcome.warning,
            }),
            None,
        )
        .await?;

    let mut response = (StatusCode::CREATED, Json(created)).into_response();
    if let Some(warning) = outcome.warning
        && let Ok(val) = HeaderValue::from_str(&warning)
    {
        response
            .headers_mut()
            .insert(HeaderName::from_static("x-fdbase-memory-warning"), val);
        let _ = MEMORY_WARNING_HEADER;
    }
    Ok(response)
}

/// Recalls ranked memory entries strictly scoped to a Space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/recall",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = MemoryRecallRequest,
    responses(
        (status = 200, description = "Ranked memory recall hits", body = MemoryRecallResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn recall_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<MemoryRecallRequest>,
) -> ApiResult<Json<MemoryRecallResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let query_text = req.query.clone();
    let limit = req.limit.unwrap_or(12);
    let kind_filter = req.kind;
    let mut response = services
        .memory
        .recall(principal.org_id, space_id, req)
        .await?;
    if kind_filter.is_none_or(|k| k == MemoryKind::Preference) {
        let cross_hits = services
            .memory
            .recall_cross_space_preferences(
                principal.org_id,
                principal.user_id,
                space_id,
                &query_text,
                limit,
            )
            .await?;
        for hit in cross_hits {
            if !response.hits.iter().any(|h| h.entry.id == hit.entry.id) {
                response.hits.push(hit);
            }
        }
    }
    Ok(Json(response))
}

/// Updates/corrects an active memory entry within a Space (with optional optimistic CAS).
#[utoipa::path(
    patch,
    path = "/api/v1/spaces/{space_id}/memory/{entry_id}",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("entry_id" = Uuid, Path, description = "Memory Entry ID")
    ),
    request_body = MemoryUpdateRequest,
    responses(
        (status = 200, description = "Memory entry updated", body = MemoryEntryView),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Memory entry not found", body = ErrorBody),
        (status = 409, description = "Version conflict (CAS mismatch)", body = MemoryConflictBody)
    )
)]
pub async fn update_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, entry_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<MemoryUpdateRequest>,
) -> ApiResult<Response> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    match services
        .memory
        .update_entry_cas(
            principal.org_id,
            space_id,
            entry_id,
            Some(principal.user_id),
            req,
        )
        .await?
    {
        Ok(updated) => {
            let target_id = updated.id.to_string();
            let _ = services
                .core
                .audit
                .record(
                    principal.org_id,
                    Some(space_id),
                    Some(principal.user_id),
                    "memory.updated",
                    "memory_entry",
                    Some(&target_id),
                    json!({
                        "kind": updated.kind.as_str(),
                        "tier": updated.tier.as_str(),
                        "version_rev": updated.version_rev,
                        "tags": updated.tags,
                    }),
                    None,
                )
                .await?;
            Ok((StatusCode::OK, Json(updated)).into_response())
        }
        Err(conflict) => Ok((StatusCode::CONFLICT, Json(conflict)).into_response()),
    }
}

/// Lists historical version snapshots for a memory entry in a Space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/{entry_id}/versions",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("entry_id" = Uuid, Path, description = "Memory Entry ID"),
        ListMemoryVersionsQuery
    ),
    responses(
        (status = 200, description = "Historical version snapshots", body = [MemoryVersionView]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Memory entry not found", body = ErrorBody)
    )
)]
pub async fn list_memory_versions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, entry_id)): Path<(SpaceId, Uuid)>,
    Query(query): Query<ListMemoryVersionsQuery>,
) -> ApiResult<Json<Vec<MemoryVersionView>>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let limit = query.limit.unwrap_or(DEFAULT_MEMORY_LIST_LIMIT);
    let versions = services
        .memory
        .list_versions(principal.org_id, space_id, entry_id, limit)
        .await?;
    Ok(Json(versions))
}

/// Restores a memory entry to a previously persisted version revision.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/memory/{entry_id}/restore",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("entry_id" = Uuid, Path, description = "Memory Entry ID")
    ),
    request_body = RestoreMemoryVersionRequest,
    responses(
        (status = 200, description = "Memory entry restored", body = MemoryEntryView),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Memory entry or version not found", body = ErrorBody)
    )
)]
pub async fn restore_memory_version(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, entry_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<RestoreMemoryVersionRequest>,
) -> ApiResult<Json<MemoryEntryView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let restored = services
        .memory
        .restore_version(
            principal.org_id,
            space_id,
            entry_id,
            req.version_rev,
            Some(principal.user_id),
        )
        .await?;

    let target_id = restored.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.restored",
            "memory_entry",
            Some(&target_id),
            json!({
                "restored_from_rev": req.version_rev,
                "new_version_rev": restored.version_rev,
                "tier": restored.tier.as_str(),
            }),
            None,
        )
        .await?;

    Ok(Json(restored))
}

/// Soft-forgets a memory entry within a Space.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{space_id}/memory/{entry_id}",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("entry_id" = Uuid, Path, description = "Memory Entry ID")
    ),
    responses(
        (status = 200, description = "Memory entry forgotten", body = MemoryForgetResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Memory entry not found", body = ErrorBody)
    )
)]
pub async fn forget_memory(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, entry_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<MemoryForgetResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let forgotten = services
        .memory
        .forget_entry_with_actor(
            principal.org_id,
            space_id,
            entry_id,
            Some(principal.user_id),
        )
        .await?;

    let target_id = entry_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.forgotten",
            "memory_entry",
            Some(&target_id),
            json!({ "provider_id": forgotten.provider_id }),
            None,
        )
        .await?;

    Ok(Json(forgotten))
}

/// Reads the Space's active memory provider binding configuration.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/memory/config",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Effective memory provider binding", body = MemoryProviderConfigView),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn get_memory_config(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<MemoryProviderConfigView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let config = services
        .memory
        .get_provider_config(principal.org_id, space_id)
        .await?;
    Ok(Json(config))
}

/// Updates the Space's active memory provider driver and `SKILL.md` strategy binding.
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{space_id}/memory/config",
    tag = "Memory",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = UpdateMemoryProviderConfigRequest,
    responses(
        (status = 200, description = "Updated memory provider binding", body = MemoryProviderConfigView),
        (status = 400, description = "Invalid driver configuration", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn update_memory_config(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<UpdateMemoryProviderConfigRequest>,
) -> ApiResult<Json<MemoryProviderConfigView>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Admin)
        .await?;

    let updated = services
        .memory
        .update_provider_config(principal.org_id, space_id, Some(principal.user_id), req)
        .await?;

    let target_id = space_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "memory.config_updated",
            "memory_provider_binding",
            Some(&target_id),
            json!({
                "active_driver": updated.active_driver.as_str(),
                "mcp_server_id": updated.mcp_server_id,
                "strategy_skill_slug": updated.strategy_skill_slug,
                "hot_token_cap": updated.hot_token_cap,
                "index_token_cap": updated.index_token_cap,
                "dreamer_enabled": updated.dreamer_enabled,
            }),
            None,
        )
        .await?;

    Ok(Json(updated))
}
