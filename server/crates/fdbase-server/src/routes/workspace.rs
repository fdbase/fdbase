//! Unified Knowledge Workspace (`core.workspace`) HTTP routes (ADR-0005 Phase 1 & ADR-0006 M4).

#[path = "workspace_trash.rs"]
pub mod trash;

pub use trash::{
    PermanentDeleteWorkspaceNodeResponse, list_trash_workspace_nodes,
    permanent_delete_workspace_node, restore_workspace_node, trash_router,
};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_ext::MAX_MEMORY_LIST_LIMIT;
use fdbase_proto::dto::kb::CreateDocumentRequest;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_GITKB, CORE_PLUGIN_KB, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::{CreateFieldRequest, CreateTableRequest};
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    UpdateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{
    AppError, DocumentId, DocumentKind, ErrorBody, SpaceId, TableId, WorkspaceNodeId,
};
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const DUPLICATE_SUFFIX: &str = " (Copy)";
const MAX_DUPLICATE_TITLE_BYTES: usize = 512;

/// Lists all active workspace tree nodes in a space ordered by `position ASC`.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/workspace/nodes",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Ordered active workspace nodes", body = WorkspaceNodeListResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_workspace_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    let gitkb_enabled = services
        .core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_GITKB)
        .await?;
    let response = if gitkb_enabled {
        let entries = services
            .memory
            .list_entries(
                principal.org_id,
                space_id,
                None,
                None,
                MAX_MEMORY_LIST_LIMIT,
            )
            .await?;
        services
            .core
            .workspace
            .list_nodes_with_memory_projection(&principal, space_id, &entries)
            .await?
    } else {
        services
            .core
            .workspace
            .list_nodes(&principal, space_id)
            .await?
    };
    Ok(Json(response))
}

/// Lists read-only virtual memory projection nodes (`memory/MEMORY.md` and
/// `memory/topics/<topic_path>.md`) for a space when both `core.workspace` and `core.gitkb`
/// are enabled; silently returns an empty node list when either plugin is disabled.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/workspace/memory-projection",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Virtual memory projection nodes", body = WorkspaceNodeListResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_workspace_memory_projection_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, fdbase_proto::SpaceRole::Viewer)
        .await?;

    let gitkb_enabled = services
        .core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_GITKB)
        .await?;
    if !gitkb_enabled {
        return Ok(Json(WorkspaceNodeListResponse { nodes: Vec::new() }));
    }

    let entries = services
        .memory
        .list_entries(
            principal.org_id,
            space_id,
            None,
            None,
            MAX_MEMORY_LIST_LIMIT,
        )
        .await?;
    let nodes = services
        .core
        .workspace
        .list_virtual_memory_projection_nodes(principal.org_id, space_id, &entries, 1000.0)
        .await?;
    Ok(Json(WorkspaceNodeListResponse { nodes }))
}

/// Creates a workspace tree node inside a space and emits a realtime SSE revision event.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/nodes",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = CreateWorkspaceNodeRequest,
    responses(
        (status = 201, description = "Workspace node created", body = WorkspaceNode),
        (status = 400, description = "Invalid node fields or parent_id", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.workspace plugin disabled", body = ErrorBody),
        (status = 409, description = "Active workspace node with the same target_uri already exists", body = ErrorBody)
    )
)]
pub async fn create_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<CreateWorkspaceNodeRequest>,
) -> ApiResult<(StatusCode, Json<WorkspaceNode>)> {
    let services = state.require_services()?;
    let node = services
        .core
        .workspace
        .create_node(&principal, space_id, req)
        .await?;
    Ok((StatusCode::CREATED, Json(node)))
}

/// Updates a workspace node's parent placement, position, cached title/icon, or pin state.
#[utoipa::path(
    patch,
    path = "/api/v1/workspace/nodes/{id}",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("id" = WorkspaceNodeId, Path, description = "Workspace node ID")),
    request_body = UpdateWorkspaceNodeRequest,
    responses(
        (status = 200, description = "Workspace node updated", body = WorkspaceNode),
        (status = 400, description = "Invalid update or hierarchy cycle detected", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkspaceNodeId>,
    Json(req): Json<UpdateWorkspaceNodeRequest>,
) -> ApiResult<Json<WorkspaceNode>> {
    let services = state.require_services()?;
    let updated = services
        .core
        .workspace
        .update_node(&principal, id, req)
        .await?;
    Ok(Json(updated))
}

/// Soft-archives a workspace node (`archived_at = now()`) and promotes active direct children.
#[utoipa::path(
    delete,
    path = "/api/v1/workspace/nodes/{id}",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("id" = WorkspaceNodeId, Path, description = "Workspace node ID")),
    responses(
        (status = 200, description = "Workspace node soft-archived", body = DeleteWorkspaceNodeResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkspaceNodeId>,
) -> ApiResult<Json<DeleteWorkspaceNodeResponse>> {
    let services = state.require_services()?;
    let resp = services.core.workspace.archive_node(&principal, id).await?;
    Ok(Json(resp))
}

/// Atomically reorders and/or reparents workspace nodes within a space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/nodes/reorder",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = ReorderWorkspaceNodesRequest,
    responses(
        (status = 200, description = "Updated ordered workspace nodes", body = WorkspaceNodeListResponse),
        (status = 400, description = "Invalid reorder payload or hierarchy cycle", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space/node not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn reorder_workspace_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<ReorderWorkspaceNodesRequest>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    let response = services
        .core
        .workspace
        .reorder_nodes(&principal, space_id, req)
        .await?;
    Ok(Json(response))
}

/// Duplicates a workspace node (`page` or `table`), cloning the backing KB document or table
/// schema and inserting a sibling workspace node at `src.position + 0.5`.
#[utoipa::path(
    post,
    path = "/api/v1/workspace/nodes/{id}/duplicate",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("id" = WorkspaceNodeId, Path, description = "Source workspace node ID")),
    responses(
        (status = 201, description = "Duplicated workspace node created", body = WorkspaceNode),
        (status = 400, description = "Unsupported node kind or invalid target_uri", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node/resource not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn duplicate_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkspaceNodeId>,
) -> ApiResult<(StatusCode, Json<WorkspaceNode>)> {
    let services = state.require_services()?;
    let src = services
        .core
        .workspace
        .get_node_for_write(&principal, id)
        .await?;

    let dup_position = src.position + 0.5;

    match src.node_kind.as_str() {
        "page" => {
            services
                .core
                .plugins
                .require_plugin_enabled(principal.org_id, Some(src.space_id), CORE_PLUGIN_KB)
                .await?;

            let doc_uuid =
                extract_target_uuid(&src.target_uri, &["page", "pages", "doc", "kb"]).ok_or_else(
                    || {
                        AppError::BadRequest(format!(
                            "workspace page node '{id}' has unparseable KB target_uri '{}'",
                            src.target_uri
                        ))
                    },
                )?;
            let src_doc_id = DocumentId::from_uuid(doc_uuid);
            let src_doc = services.kb.get_document(&principal, src_doc_id).await?;
            if src_doc.space_id != src.space_id {
                return Err(AppError::BadRequest(format!(
                    "target document '{src_doc_id}' does not belong to space '{}'",
                    src.space_id
                ))
                .into());
            }
            if src_doc.kind != DocumentKind::Markdown {
                return Err(AppError::BadRequest(
                    "only markdown pages can be duplicated via workspace node duplicate".into(),
                )
                .into());
            }

            let base_title = if src_doc.title.trim().is_empty() {
                src.title_cache.as_str()
            } else {
                src_doc.title.as_str()
            };
            let dup_title = format_duplicate_title(base_title);

            let new_doc = services
                .kb
                .create_document(
                    &principal,
                    CreateDocumentRequest {
                        space_id: src.space_id,
                        folder_id: src_doc.folder_id,
                        title: dup_title,
                        content_md: Some(src_doc.content_md),
                    },
                )
                .await?;

            let new_target_uri = replace_target_uuid(
                &src.target_uri,
                &src_doc_id.to_string(),
                &new_doc.id.to_string(),
                &format!("fdb://{}/page/{}", src.space_id, new_doc.id),
            );

            let created_node = services
                .core
                .workspace
                .create_node(
                    &principal,
                    src.space_id,
                    CreateWorkspaceNodeRequest {
                        parent_id: src.parent_id,
                        position: Some(dup_position),
                        provider_plugin: src.provider_plugin,
                        node_kind: src.node_kind,
                        target_uri: new_target_uri,
                        title_cache: Some(new_doc.title.clone()),
                        icon: src.icon,
                        cover_url: src.cover_url,
                        cover_position: Some(src.cover_position),
                    },
                )
                .await;

            match created_node {
                Ok(node) => Ok((StatusCode::CREATED, Json(node))),
                Err(err) => {
                    let _ = services.kb.delete_document(&principal, new_doc.id).await;
                    Err(err.into())
                }
            }
        }
        "table" => {
            services
                .core
                .plugins
                .require_plugin_enabled(principal.org_id, Some(src.space_id), CORE_PLUGIN_TABLES)
                .await?;

            let table_uuid = extract_target_uuid(&src.target_uri, &["table", "tables"])
                .ok_or_else(|| {
                    AppError::BadRequest(format!(
                        "workspace table node '{id}' has unparseable table target_uri '{}'",
                        src.target_uri
                    ))
                })?;
            let src_table_id = TableId::from_uuid(table_uuid);
            let src_detail = services.tables.get_table(&principal, src_table_id).await?;
            if src_detail.table.space_id != src.space_id {
                return Err(AppError::BadRequest(format!(
                    "target table '{src_table_id}' does not belong to space '{}'",
                    src.space_id
                ))
                .into());
            }

            let dup_name = format_duplicate_title(&src_detail.table.name);
            let cloned_fields: Vec<CreateFieldRequest> = src_detail
                .fields
                .into_iter()
                .map(|f| CreateFieldRequest {
                    key: Some(f.key),
                    name: f.name,
                    field_type: f.field_type,
                    required: Some(f.required),
                    options_json: Some(f.options_json),
                    position: Some(f.position),
                    width_px: Some(f.width_px),
                })
                .collect();
            let raw_views_json = src_detail.table.views_json.clone();

            let new_table = services
                .tables
                .create_table(
                    &principal,
                    CreateTableRequest {
                        space_id: src.space_id,
                        name: dup_name,
                        description: Some(src_detail.table.description),
                        icon: Some(src_detail.table.icon),
                        fields: Some(cloned_fields),
                        views: Some(src_detail.table.views),
                    },
                )
                .await?;

            if raw_views_json.as_array().is_some_and(|arr| !arr.is_empty())
                && let Err(err) = services
                    .tables
                    .update_table_views(&principal, new_table.table.id, raw_views_json)
                    .await
            {
                let _ = services
                    .tables
                    .delete_table(&principal, new_table.table.id)
                    .await;
                return Err(err.into());
            }

            let new_target_uri = replace_target_uuid(
                &src.target_uri,
                &src_table_id.to_string(),
                &new_table.table.id.to_string(),
                &format!("fdb://{}/table/{}", src.space_id, new_table.table.id),
            );

            let created_node = services
                .core
                .workspace
                .create_node(
                    &principal,
                    src.space_id,
                    CreateWorkspaceNodeRequest {
                        parent_id: src.parent_id,
                        position: Some(dup_position),
                        provider_plugin: src.provider_plugin,
                        node_kind: src.node_kind,
                        target_uri: new_target_uri,
                        title_cache: Some(new_table.table.name.clone()),
                        icon: src.icon,
                        cover_url: src.cover_url,
                        cover_position: Some(src.cover_position),
                    },
                )
                .await;

            match created_node {
                Ok(node) => Ok((StatusCode::CREATED, Json(node))),
                Err(err) => {
                    let _ = services
                        .tables
                        .delete_table(&principal, new_table.table.id)
                        .await;
                    Err(err.into())
                }
            }
        }
        other => Err(AppError::BadRequest(format!(
            "duplicating workspace node kind '{other}' is not supported; supported kinds are 'page' and 'table'"
        ))
        .into()),
    }
}

fn format_duplicate_title(base: &str) -> String {
    let trimmed = base.trim();
    let prefix = if trimmed.is_empty() {
        "Untitled"
    } else {
        trimmed
    };
    let max_prefix = MAX_DUPLICATE_TITLE_BYTES.saturating_sub(DUPLICATE_SUFFIX.len());
    let mut end = prefix.len().min(max_prefix);
    while end > 0 && !prefix.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{DUPLICATE_SUFFIX}", &prefix[..end])
}

fn extract_target_uuid(target_uri: &str, allowed_segments: &[&str]) -> Option<Uuid> {
    let trimmed = target_uri.trim();
    let without_scheme = trimmed.strip_prefix("fdb://")?;
    let clean = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme)
        .trim_end_matches('/');
    let segments: Vec<&str> = clean.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    let last = segments.last()?;
    let prev = segments.get(segments.len() - 2)?;
    if !allowed_segments
        .iter()
        .any(|seg| prev.eq_ignore_ascii_case(seg))
    {
        return None;
    }
    Uuid::parse_str(last).ok()
}

fn replace_target_uuid(src_uri: &str, old_id: &str, new_id: &str, fallback: &str) -> String {
    if let Some(prefix) = src_uri.strip_suffix(old_id) {
        format!("{prefix}{new_id}")
    } else {
        fallback.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_target_uuid_parses_page_and_table_uri_forms() {
        let id = Uuid::new_v4();
        let space = Uuid::new_v4();

        for page_uri in [
            format!("fdb://{space}/page/{id}"),
            format!("fdb://{space}/pages/{id}"),
            format!("fdb://{space}/kb/doc/{id}"),
            format!("fdb://kb/doc/{id}"),
        ] {
            assert_eq!(
                extract_target_uuid(&page_uri, &["page", "pages", "doc", "kb"]),
                Some(id),
                "expected to parse page uri '{page_uri}'"
            );
        }

        for table_uri in [
            format!("fdb://{space}/table/{id}"),
            format!("fdb://{space}/tables/{id}"),
            format!("fdb://tables/{id}"),
        ] {
            assert_eq!(
                extract_target_uuid(&table_uri, &["table", "tables"]),
                Some(id),
                "expected to parse table uri '{table_uri}'"
            );
        }

        assert_eq!(
            extract_target_uuid(&format!("fdb://{space}/file/{id}"), &["page", "doc"]),
            None
        );
        assert_eq!(
            extract_target_uuid("https://example.com/page/not-a-uuid", &["page"]),
            None
        );
    }

    #[test]
    fn format_duplicate_title_appends_copy_and_respects_byte_limit() {
        assert_eq!(format_duplicate_title("Roadmap"), "Roadmap (Copy)");
        assert_eq!(format_duplicate_title("   "), "Untitled (Copy)");

        let long_cjk = "测".repeat(200); // 600 bytes
        let dup = format_duplicate_title(&long_cjk);
        assert!(dup.ends_with(" (Copy)"));
        assert!(dup.len() <= MAX_DUPLICATE_TITLE_BYTES);
    }
}
