//! Workspace Trash HTTP routes (W12): list soft-archived nodes, restore with automatic parent
//! promotion when the original parent is missing or archived, and safe permanent deletion.

use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::dto::workspace::{WorkspaceNode, WorkspaceNodeListResponse};
use fdbase_proto::{
    AppError, DocumentId, ErrorBody, OrgId, SpaceId, SpaceRole, UserId, WorkspaceNodeId,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const NODE_COLS: &str = "id, org_id, space_id, parent_id, position, provider_plugin, node_kind, \
    target_uri, title_cache, icon, cover_url, cover_position, is_pinned, archived_at, \
    created_by, created_at, updated_at";

/// Response returned after permanently purging an archived workspace node from Trash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PermanentDeleteWorkspaceNodeResponse {
    pub deleted: bool,
    pub id: WorkspaceNodeId,
}

/// Mounts all W12 Workspace Trash routes under `/api/v1/spaces/{space_id}/workspace/nodes/*`.
pub fn trash_router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/spaces/{space_id}/workspace/nodes/trash",
            get(list_trash_workspace_nodes),
        )
        .route(
            "/api/v1/spaces/{space_id}/workspace/nodes/{node_id}/restore",
            post(restore_workspace_node),
        )
        .route(
            "/api/v1/spaces/{space_id}/workspace/nodes/{node_id}/permanent",
            delete(permanent_delete_workspace_node),
        )
}

/// Lists all soft-archived (`archived_at IS NOT NULL`) workspace nodes in a space ordered by
/// `archived_at DESC`.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/workspace/nodes/trash",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Archived workspace nodes ordered newest first", body = WorkspaceNodeListResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or core.workspace plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_trash_workspace_nodes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<WorkspaceNodeListResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Viewer)
        .await?;

    let sql = format!(
        "SELECT {NODE_COLS} FROM workspace_nodes \
         WHERE org_id = $1 AND space_id = $2 AND archived_at IS NOT NULL \
         ORDER BY archived_at DESC, updated_at DESC, id ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_all(services.core.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed listing trashed workspace nodes: {err}"))
        })?;

    let nodes = rows
        .into_iter()
        .map(row_to_workspace_node)
        .collect::<Result<Vec<_>, _>>()?;

    Ok(Json(WorkspaceNodeListResponse { nodes }))
}

/// Restores a soft-archived workspace node by clearing `archived_at`.
///
/// If the node's original `parent_id` no longer exists or is itself archived, `parent_id` is
/// automatically promoted to `NULL` (workspace root).
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/workspace/nodes/{node_id}/restore",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("node_id" = WorkspaceNodeId, Path, description = "Archived workspace node ID")
    ),
    responses(
        (status = 200, description = "Workspace node restored", body = WorkspaceNode),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Archived workspace node not found", body = ErrorBody),
        (status = 409, description = "Active workspace node with the same target_uri already exists", body = ErrorBody)
    )
)]
pub async fn restore_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, node_id)): Path<(SpaceId, WorkspaceNodeId)>,
) -> ApiResult<Json<WorkspaceNode>> {
    let services = state.require_services()?;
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

    let mut tx = services.core.db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!("failed starting restore workspace node tx: {err}"))
    })?;

    let select_sql = format!(
        "SELECT {NODE_COLS} FROM workspace_nodes \
         WHERE id = $1 AND org_id = $2 AND space_id = $3 AND archived_at IS NOT NULL \
         FOR UPDATE"
    );
    let existing_row = sqlx::query(&select_sql)
        .bind(node_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed loading archived workspace node: {err}"))
        })?
        .ok_or_else(|| {
            AppError::NotFound(format!(
                "archived workspace node '{node_id}' not found in space '{space_id}'"
            ))
        })?;
    let existing = row_to_workspace_node(existing_row)?;

    let parent_is_active = if let Some(pid) = existing.parent_id {
        if pid == existing.id {
            false
        } else {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(
                     SELECT 1 FROM workspace_nodes
                     WHERE id = $1 AND org_id = $2 AND space_id = $3 AND archived_at IS NULL
                 )",
            )
            .bind(pid.as_uuid())
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed verifying parent workspace node for restore: {err}"
                ))
            })?
        }
    } else {
        false
    };

    let resolved_parent_id =
        resolve_restored_parent_id(existing.id, existing.parent_id, parent_is_active);
    let promoted_to_root = existing.parent_id.is_some() && resolved_parent_id.is_none();

    let update_sql = format!(
        "UPDATE workspace_nodes \
         SET archived_at = NULL, parent_id = $1, updated_at = now() \
         WHERE id = $2 AND org_id = $3 AND space_id = $4 AND archived_at IS NOT NULL \
         RETURNING {NODE_COLS}"
    );
    let restored_row = sqlx::query(&update_sql)
        .bind(resolved_parent_id.map(|id| id.as_uuid()))
        .bind(node_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| {
            if is_unique_violation(&err) {
                AppError::Conflict(format!(
                    "an active workspace node for target_uri '{}' already exists in space '{space_id}'",
                    existing.target_uri
                ))
            } else {
                AppError::Internal(format!("failed restoring workspace node: {err}"))
            }
        })?;
    let restored = row_to_workspace_node(restored_row)?;

    services
        .core
        .audit
        .record_in_tx(
            &mut tx,
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workspace.node.restored",
            "workspace_node",
            Some(&restored.id.to_string()),
            json!({
                "parent_id": restored.parent_id,
                "promoted_to_root": promoted_to_root,
                "target_uri": restored.target_uri,
            }),
            None,
        )
        .await?;

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!("failed committing workspace node restore: {err}"))
    })?;

    services
        .core
        .events
        .publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id,
            action: "restored".to_string(),
            node_id: Some(restored.id),
        });

    Ok(Json(restored))
}

/// Permanently deletes an already-archived workspace node from Trash.
///
/// Refuses to purge active (non-archived) nodes so accidental permanent deletes are prevented.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{space_id}/workspace/nodes/{node_id}/permanent",
    tag = "Workspace",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("node_id" = WorkspaceNodeId, Path, description = "Archived workspace node ID")
    ),
    responses(
        (status = 200, description = "Archived workspace node permanently deleted", body = PermanentDeleteWorkspaceNodeResponse),
        (status = 400, description = "Workspace node is still active and must be archived first", body = ErrorBody),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workspace node not found", body = ErrorBody)
    )
)]
pub async fn permanent_delete_workspace_node(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, node_id)): Path<(SpaceId, WorkspaceNodeId)>,
) -> ApiResult<Json<PermanentDeleteWorkspaceNodeResponse>> {
    let services = state.require_services()?;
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

    let mut tx = services.core.db.pool().begin().await.map_err(|err| {
        AppError::Internal(format!(
            "failed starting permanent delete workspace node tx: {err}"
        ))
    })?;

    let row = sqlx::query(
        "SELECT id, target_uri, node_kind, title_cache, archived_at
         FROM workspace_nodes
         WHERE id = $1 AND org_id = $2 AND space_id = $3
         FOR UPDATE",
    )
    .bind(node_id.as_uuid())
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_optional(&mut *tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading workspace node for purge: {err}")))?
    .ok_or_else(|| {
        AppError::NotFound(format!(
            "workspace node '{node_id}' not found in space '{space_id}'"
        ))
    })?;

    let archived_at: Option<DateTime<Utc>> = row
        .try_get("archived_at")
        .map_err(map_col_err("archived_at"))?;
    ensure_archived_for_permanent_delete(archived_at)?;

    let target_uri: String = row
        .try_get("target_uri")
        .map_err(map_col_err("target_uri"))?;
    let node_kind: String = row.try_get("node_kind").map_err(map_col_err("node_kind"))?;
    let title_cache: String = row
        .try_get("title_cache")
        .map_err(map_col_err("title_cache"))?;

    // Detach any remaining children referencing this archived node before deleting.
    sqlx::query(
        "UPDATE workspace_nodes
         SET parent_id = NULL, updated_at = now()
         WHERE parent_id = $1 AND org_id = $2 AND space_id = $3",
    )
    .bind(node_id.as_uuid())
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .execute(&mut *tx)
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed detaching children before permanent workspace node delete: {err}"
        ))
    })?;

    let result = sqlx::query(
        "DELETE FROM workspace_nodes
         WHERE id = $1 AND org_id = $2 AND space_id = $3 AND archived_at IS NOT NULL",
    )
    .bind(node_id.as_uuid())
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .execute(&mut *tx)
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed permanently deleting workspace node '{node_id}': {err}"
        ))
    })?;

    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!(
            "archived workspace node '{node_id}' not found in space '{space_id}'"
        ))
        .into());
    }

    // Cascade deletion to underlying data_tables when permanently purging a table node
    // (only when no other workspace node in this space still references that table).
    let mut cascaded_table_id: Option<Uuid> = None;
    if node_kind == "table"
        && let Some(tid) = extract_table_uuid_from_uri(&target_uri)
    {
        let singular = format!("%/table/{tid}");
        let plural = format!("%/tables/{tid}");
        let table_still_referenced: bool = sqlx::query_scalar(
            "SELECT EXISTS( \
                 SELECT 1 FROM workspace_nodes \
                 WHERE org_id = $1 AND space_id = $2 AND node_kind = 'table' \
                   AND (target_uri LIKE $3 OR target_uri LIKE $4) \
             )",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&singular)
        .bind(&plural)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed checking remaining table node references: {err}"
            ))
        })?;

        if !table_still_referenced {
            let del = sqlx::query(
                "DELETE FROM data_tables WHERE id = $1 AND org_id = $2 AND space_id = $3",
            )
            .bind(tid)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed cascading permanent delete to data_tables '{tid}': {err}"
                ))
            })?;
            if del.rows_affected() > 0 {
                cascaded_table_id = Some(tid);
            }
        }
    }

    let still_referenced: bool = sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM workspace_nodes
             WHERE org_id = $1 AND space_id = $2 AND target_uri = $3
         )",
    )
    .bind(principal.org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(&target_uri)
    .fetch_one(&mut *tx)
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed checking remaining workspace node references for '{target_uri}': {err}"
        ))
    })?;

    services
        .core
        .audit
        .record_in_tx(
            &mut tx,
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workspace.node.purged",
            "workspace_node",
            Some(&node_id.to_string()),
            json!({
                "node_kind": node_kind,
                "target_uri": target_uri,
                "title_cache": title_cache,
                "cascaded_table_id": cascaded_table_id,
            }),
            None,
        )
        .await?;

    tx.commit().await.map_err(|err| {
        AppError::Internal(format!(
            "failed committing workspace node permanent delete: {err}"
        ))
    })?;

    if let Some(tid) = cascaded_table_id {
        services.core.events.publish(SystemEvent::Removed {
            org_id: principal.org_id,
            space_id: Some(space_id),
            resource_kind: "table".to_string(),
            resource_id: tid.to_string(),
        });
    }

    if !still_referenced
        && matches!(node_kind.as_str(), "page" | "file")
        && let Some(doc_uuid) = super::extract_target_uuid(
            &target_uri,
            &["page", "pages", "file", "files", "doc", "kb"],
        )
    {
        let doc_id = DocumentId::from_uuid(doc_uuid);
        match services.kb.get_document(&principal, doc_id).await {
            Ok(doc) if doc.space_id == space_id => {
                match services.kb.delete_document(&principal, doc_id).await {
                    Ok(()) => {
                        services.core.events.publish(SystemEvent::Removed {
                            org_id: principal.org_id,
                            space_id: Some(space_id),
                            resource_kind: "kb_document".to_string(),
                            resource_id: doc_id.to_string(),
                        });
                    }
                    Err(AppError::NotFound(_)) => {}
                    Err(err) => return Err(err.into()),
                }
            }
            Ok(_) | Err(AppError::NotFound(_)) => {}
            Err(err) => return Err(err.into()),
        }
    }

    services
        .core
        .events
        .publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id,
            action: "purged".to_string(),
            node_id: Some(node_id),
        });

    Ok(Json(PermanentDeleteWorkspaceNodeResponse {
        deleted: true,
        id: node_id,
    }))
}

/// Resolves the restored `parent_id`: preserves `original_parent_id` only when it is not a
/// self-reference and still exists as an active (non-archived) node; otherwise promotes to root.
#[must_use]
pub(crate) fn resolve_restored_parent_id(
    node_id: WorkspaceNodeId,
    original_parent_id: Option<WorkspaceNodeId>,
    parent_is_active: bool,
) -> Option<WorkspaceNodeId> {
    match original_parent_id {
        Some(pid) if pid != node_id && parent_is_active => Some(pid),
        _ => None,
    }
}

/// Guard ensuring permanent deletion only runs on nodes already soft-archived in Trash.
pub(crate) fn ensure_archived_for_permanent_delete(
    archived_at: Option<DateTime<Utc>>,
) -> Result<(), AppError> {
    if archived_at.is_none() {
        return Err(AppError::BadRequest(
            "workspace node must be in trash (archived) before permanent deletion".into(),
        ));
    }
    Ok(())
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

pub(crate) fn extract_table_uuid_from_uri(target_uri: &str) -> Option<Uuid> {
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
    if !prev.eq_ignore_ascii_case("table") && !prev.eq_ignore_ascii_case("tables") {
        return None;
    }
    Uuid::parse_str(last).ok()
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading workspace_nodes.{col}: {err}"))
}

fn row_to_workspace_node(row: sqlx::postgres::PgRow) -> Result<WorkspaceNode, AppError> {
    Ok(WorkspaceNode {
        id: WorkspaceNodeId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?),
        org_id: OrgId::from_uuid(
            row.try_get::<Uuid, _>("org_id")
                .map_err(map_col_err("org_id"))?,
        ),
        space_id: SpaceId::from_uuid(
            row.try_get::<Uuid, _>("space_id")
                .map_err(map_col_err("space_id"))?,
        ),
        parent_id: row
            .try_get::<Option<Uuid>, _>("parent_id")
            .map_err(map_col_err("parent_id"))?
            .map(WorkspaceNodeId::from_uuid),
        position: row.try_get("position").map_err(map_col_err("position"))?,
        provider_plugin: row
            .try_get("provider_plugin")
            .map_err(map_col_err("provider_plugin"))?,
        node_kind: row.try_get("node_kind").map_err(map_col_err("node_kind"))?,
        target_uri: row
            .try_get("target_uri")
            .map_err(map_col_err("target_uri"))?,
        title_cache: row
            .try_get("title_cache")
            .map_err(map_col_err("title_cache"))?,
        icon: row.try_get("icon").map_err(map_col_err("icon"))?,
        cover_url: row.try_get("cover_url").map_err(map_col_err("cover_url"))?,
        cover_position: row
            .try_get("cover_position")
            .map_err(map_col_err("cover_position"))?,
        is_pinned: row.try_get("is_pinned").map_err(map_col_err("is_pinned"))?,
        archived_at: row
            .try_get("archived_at")
            .map_err(map_col_err("archived_at"))?,
        created_by: row
            .try_get::<Option<Uuid>, _>("created_by")
            .map_err(map_col_err("created_by"))?
            .map(UserId::from_uuid),
        created_at: row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(map_col_err("updated_at"))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_restored_parent_id_preserves_active_and_promotes_missing_or_archived() {
        let node = WorkspaceNodeId::new();
        let parent = WorkspaceNodeId::new();

        assert_eq!(resolve_restored_parent_id(node, None, false), None);
        assert_eq!(
            resolve_restored_parent_id(node, Some(parent), true),
            Some(parent)
        );
        // Archived or deleted parent promotes to root (NULL)
        assert_eq!(resolve_restored_parent_id(node, Some(parent), false), None);
        // Self-reference promotes to root (NULL)
        assert_eq!(resolve_restored_parent_id(node, Some(node), true), None);
    }

    #[test]
    fn permanent_delete_guard_rejects_active_nodes() {
        assert!(matches!(
            ensure_archived_for_permanent_delete(None),
            Err(AppError::BadRequest(_))
        ));
        assert!(ensure_archived_for_permanent_delete(Some(Utc::now())).is_ok());
    }

    #[test]
    fn permanent_delete_response_serializes_expected_shape()
    -> Result<(), Box<dyn std::error::Error>> {
        let id = WorkspaceNodeId::new();
        let json =
            serde_json::to_value(PermanentDeleteWorkspaceNodeResponse { deleted: true, id })?;
        assert_eq!(json.get("deleted").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            json.get("id").and_then(|v| v.as_str()),
            Some(id.to_string().as_str())
        );
        Ok(())
    }

    #[test]
    fn extract_table_uuid_from_uri_parses_canonical_table_uris() {
        let tid = Uuid::new_v4();
        let sid = Uuid::new_v4();
        assert_eq!(
            extract_table_uuid_from_uri(&format!("fdb://{sid}/table/{tid}")),
            Some(tid)
        );
        assert_eq!(
            extract_table_uuid_from_uri(&format!("fdb://{sid}/tables/{tid}?view=grid")),
            Some(tid)
        );
        assert_eq!(
            extract_table_uuid_from_uri(&format!("fdb://{sid}/page/{tid}")),
            None
        );
    }
}
