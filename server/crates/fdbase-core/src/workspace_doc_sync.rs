//! Unified `workspace_nodes` ↔ `kb_documents` lifecycle synchronization helpers.

use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::dto::workspace::{CreateWorkspaceNodeRequest, WorkspaceNode};
use fdbase_proto::{AppError, DocumentId, OrgId, Principal, SpaceId, WorkspaceNodeId};
use sqlx::Row;
use uuid::Uuid;

use super::validation::{map_col_err, row_to_workspace_node, truncate_title_cache};
use super::{NODE_COLS, WorkspaceService};

impl WorkspaceService {
    /// Ensures an active `workspace_nodes` entry exists for a KB document (`page` or `file`).
    ///
    /// If an active node with `fdb://{space_id}/{node_kind}/{doc_id}` already exists, returns it
    /// without failing; otherwise creates it via [`Self::create_node`] (recording audit + SSE).
    #[allow(clippy::too_many_arguments)]
    // reason: mirrors CreateWorkspaceNodeRequest fields for unified KB-to-workspace lifecycle sync
    pub async fn ensure_document_node(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        doc_id: DocumentId,
        node_kind: &str,
        title: &str,
        icon: Option<&str>,
        parent_id: Option<WorkspaceNodeId>,
    ) -> Result<WorkspaceNode, AppError> {
        let target_uri = format!("fdb://{space_id}/{node_kind}/{doc_id}");
        let safe_title = truncate_title_cache(title);
        match self
            .create_node(
                principal,
                space_id,
                CreateWorkspaceNodeRequest {
                    parent_id,
                    position: None,
                    provider_plugin: CORE_PLUGIN_WORKSPACE.to_string(),
                    node_kind: node_kind.to_string(),
                    target_uri: target_uri.clone(),
                    title_cache: Some(safe_title),
                    icon: icon.map(str::to_string),
                    cover_url: None,
                    cover_position: None,
                },
            )
            .await
        {
            Ok(node) => Ok(node),
            Err(AppError::Conflict(_)) => {
                let sql = format!(
                    "SELECT {NODE_COLS} FROM workspace_nodes \
                     WHERE org_id = $1 AND space_id = $2 AND target_uri = $3 AND archived_at IS NULL"
                );
                let row = sqlx::query(&sql)
                    .bind(principal.org_id.as_uuid())
                    .bind(space_id.as_uuid())
                    .bind(&target_uri)
                    .fetch_optional(self.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!(
                            "failed fetching existing workspace node for '{target_uri}': {err}"
                        ))
                    })?
                    .ok_or_else(|| {
                        AppError::Conflict(format!(
                            "workspace node for target_uri '{target_uri}' conflicted in space '{space_id}'"
                        ))
                    })?;
                row_to_workspace_node(row)
            }
            Err(err) => Err(err),
        }
    }

    /// Synchronizes `title_cache` on any active `workspace_nodes` row pointing to `doc_id`
    /// and publishes a `WorkspaceTreeUpdated` SSE event for each updated node.
    pub async fn sync_title_cache_for_document(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        doc_id: DocumentId,
        new_title: &str,
    ) -> Result<usize, AppError> {
        let uris = document_target_uris(space_id, doc_id);
        let safe_title = truncate_title_cache(new_title);
        let updated_ids: Vec<Uuid> = sqlx::query_scalar(
            "UPDATE workspace_nodes
             SET title_cache = $1, updated_at = now()
             WHERE org_id = $2
               AND space_id = $3
               AND archived_at IS NULL
               AND target_uri = ANY($4)
               AND title_cache IS DISTINCT FROM $1
             RETURNING id",
        )
        .bind(&safe_title)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&uris[..])
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed syncing workspace title_cache for document '{doc_id}': {err}"
            ))
        })?;

        for id in &updated_ids {
            self.events.publish(SystemEvent::WorkspaceTreeUpdated {
                org_id,
                space_id,
                action: "updated".to_string(),
                node_id: Some(WorkspaceNodeId::from_uuid(*id)),
            });
        }
        Ok(updated_ids.len())
    }

    /// Removes all `workspace_nodes` entries (active or trashed) pointing to a deleted KB document,
    /// promoting any active direct children to workspace root (`parent_id = NULL`) first so no
    /// dangling tree or trash nodes remain.
    pub async fn remove_nodes_for_document(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        doc_id: DocumentId,
    ) -> Result<usize, AppError> {
        let uris = document_target_uris(space_id, doc_id);
        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!(
                "failed starting remove workspace nodes tx for document '{doc_id}': {err}"
            ))
        })?;

        let rows = sqlx::query(
            "SELECT id, archived_at
             FROM workspace_nodes
             WHERE org_id = $1 AND space_id = $2 AND target_uri = ANY($3)
             FOR UPDATE",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(&uris[..])
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed querying workspace nodes for deleted document '{doc_id}': {err}"
            ))
        })?;

        if rows.is_empty() {
            tx.commit().await.map_err(|err| {
                AppError::Internal(format!("failed closing empty workspace cleanup tx: {err}"))
            })?;
            return Ok(0);
        }

        let mut all_ids = Vec::with_capacity(rows.len());
        let mut active_ids = Vec::new();
        for row in rows {
            let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
            let archived_at: Option<chrono::DateTime<chrono::Utc>> = row
                .try_get("archived_at")
                .map_err(map_col_err("archived_at"))?;
            all_ids.push(id);
            if archived_at.is_none() {
                active_ids.push(WorkspaceNodeId::from_uuid(id));
            }
        }

        sqlx::query(
            "UPDATE workspace_nodes
             SET parent_id = NULL, updated_at = now()
             WHERE parent_id = ANY($1) AND org_id = $2 AND space_id = $3",
        )
        .bind(&all_ids)
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed promoting children while cleaning workspace nodes for '{doc_id}': {err}"
            ))
        })?;

        sqlx::query(
            "DELETE FROM workspace_nodes
             WHERE id = ANY($1) AND org_id = $2 AND space_id = $3",
        )
        .bind(&all_ids)
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed deleting workspace nodes for deleted document '{doc_id}': {err}"
            ))
        })?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!(
                "failed committing workspace node cleanup for document '{doc_id}': {err}"
            ))
        })?;

        for node_id in active_ids {
            self.events.publish(SystemEvent::WorkspaceTreeUpdated {
                org_id: principal.org_id,
                space_id,
                action: "purged".to_string(),
                node_id: Some(node_id),
            });
        }

        Ok(all_ids.len())
    }
}

pub(crate) fn document_target_uris(space_id: SpaceId, doc_id: DocumentId) -> [String; 4] {
    [
        format!("fdb://{space_id}/page/{doc_id}"),
        format!("fdb://{space_id}/file/{doc_id}"),
        format!("fdb://{space_id}/kb/doc/{doc_id}"),
        format!("fdb://{space_id}/pages/{doc_id}"),
    ]
}
