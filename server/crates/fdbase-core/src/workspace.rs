//! Unified Knowledge Workspace (`core.workspace`) tree skeleton service (ADR-0005 Phase 1).
//!
//! Stores only tree topology (`parent_id`, `position`), logical resource URIs (`target_uri`),
//! and lightweight sidebar display caches (`title_cache`, `icon`, `is_pinned`) in `workspace_nodes`
//! without any cross-module SQL foreign keys.

#[path = "workspace_doc_sync.rs"]
mod doc_sync;
#[path = "workspace_validation.rs"]
mod validation;

use std::collections::{HashMap, HashSet};

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::memory::MemoryEntryView;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    UpdateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, SpaceRole, WorkspaceNodeId};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::audit::AuditService;
use crate::events::EventBus;
use crate::plugins::PluginService;
use crate::spaces::SpaceService;
use crate::workspace_memory_projection::{
    MemoryProjectionPluginsState, build_virtual_memory_nodes,
};
use validation::{
    DEFAULT_COVER_POSITION, DEFAULT_POSITION_STEP, MAX_NODE_KIND_LEN, MAX_PROVIDER_PLUGIN_LEN,
    MAX_TARGET_URI_LEN, ensure_acyclic, is_unique_violation, map_col_err, row_to_workspace_node,
    validate_cover_position, validate_non_empty_field, validate_optional_cover_url,
    validate_optional_icon, validate_position, validate_title_cache,
};

pub(super) const NODE_COLS: &str = "id, org_id, space_id, parent_id, position, provider_plugin, node_kind, \
    target_uri, title_cache, icon, cover_url, cover_position, is_pinned, archived_at, \
    created_by, created_at, updated_at";

/// Service managing `workspace_nodes` CRUD, soft-archival, atomic reordering, RBAC, and SSE sync.
#[derive(Debug, Clone)]
pub struct WorkspaceService {
    db: DbPool,
    spaces: SpaceService,
    plugins: PluginService,
    audit: AuditService,
    events: EventBus,
}

impl WorkspaceService {
    #[must_use]
    pub const fn new(
        db: DbPool,
        spaces: SpaceService,
        plugins: PluginService,
        audit: AuditService,
        events: EventBus,
    ) -> Self {
        Self {
            db,
            spaces,
            plugins,
            audit,
            events,
        }
    }

    /// Lists all active (non-archived) workspace nodes in `space_id`, ordered by `position ASC`.
    pub async fn list_nodes(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<WorkspaceNodeListResponse, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.spaces
            .require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;

        let nodes = self.fetch_space_nodes(principal.org_id, space_id).await?;
        Ok(WorkspaceNodeListResponse { nodes })
    }

    /// Builds read-only virtual memory projection nodes (`memory/MEMORY.md` and
    /// `memory/topics/<topic_path>.md`) for `space_id` when `core.workspace` is enabled.
    /// Silently returns an empty list when disabled.
    pub async fn list_virtual_memory_projection_nodes(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entries: &[MemoryEntryView],
        base_position: f64,
    ) -> Result<Vec<WorkspaceNode>, AppError> {
        let workspace_enabled = self
            .plugins
            .is_plugin_enabled(org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        Ok(build_virtual_memory_nodes(
            org_id,
            space_id,
            MemoryProjectionPluginsState { workspace_enabled },
            entries,
            base_position,
        ))
    }

    /// Lists active workspace nodes and appends read-only virtual memory projection nodes when
    /// `core.workspace` is enabled for `space_id`.
    pub async fn list_nodes_with_memory_projection(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        entries: &[MemoryEntryView],
    ) -> Result<WorkspaceNodeListResponse, AppError> {
        let mut resp = self.list_nodes(principal, space_id).await?;
        let max_pos = resp
            .nodes
            .iter()
            .filter(|n| n.parent_id.is_none())
            .map(|n| n.position)
            .fold(0.0_f64, f64::max);
        let base_position = max_pos + DEFAULT_POSITION_STEP;
        let virtual_nodes = self
            .list_virtual_memory_projection_nodes(
                principal.org_id,
                space_id,
                entries,
                base_position,
            )
            .await?;
        resp.nodes.extend(virtual_nodes);
        Ok(resp)
    }

    /// Fetches an active workspace node and verifies `core.workspace` enablement and Editor+ RBAC.
    pub async fn get_node_for_write(
        &self,
        principal: &Principal,
        node_id: WorkspaceNodeId,
    ) -> Result<WorkspaceNode, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
            .await?;

        let sql = format!(
            "SELECT {NODE_COLS} FROM workspace_nodes \
             WHERE id = $1 AND org_id = $2 AND archived_at IS NULL"
        );
        let row = sqlx::query(&sql)
            .bind(node_id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed loading workspace node: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("workspace node '{node_id}' not found")))?;

        let node = row_to_workspace_node(row)?;
        self.plugins
            .require_plugin_enabled(principal.org_id, Some(node.space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.spaces
            .require_space_access(principal, node.space_id, SpaceRole::Editor)
            .await?;
        Ok(node)
    }

    /// Creates a new active workspace node in `space_id` and emits a `WorkspaceTreeUpdated` SSE event.
    pub async fn create_node(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: CreateWorkspaceNodeRequest,
    ) -> Result<WorkspaceNode, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.spaces
            .require_space_access(principal, space_id, SpaceRole::Editor)
            .await?;

        let provider_plugin = validate_non_empty_field(
            "provider_plugin",
            &req.provider_plugin,
            MAX_PROVIDER_PLUGIN_LEN,
        )?;
        if provider_plugin != CORE_PLUGIN_WORKSPACE
            && !self
                .plugins
                .is_plugin_enabled(principal.org_id, Some(space_id), &provider_plugin)
                .await?
        {
            return Err(AppError::Forbidden(format!(
                "plugin_disabled: provider plugin '{provider_plugin}' is disabled in space '{space_id}'"
            )));
        }
        let node_kind = validate_non_empty_field("node_kind", &req.node_kind, MAX_NODE_KIND_LEN)?;
        let target_uri =
            validate_non_empty_field("target_uri", &req.target_uri, MAX_TARGET_URI_LEN)?;
        let title_cache = validate_title_cache(req.title_cache.as_deref().unwrap_or(""))?;
        let icon = validate_optional_icon(req.icon.as_deref())?;
        let cover_url = validate_optional_cover_url(req.cover_url.as_deref())?;
        let cover_position = match req.cover_position {
            Some(pos) => validate_cover_position(pos)?,
            None => DEFAULT_COVER_POSITION,
        };

        if let Some(pos) = req.position {
            validate_position(pos)?;
        }

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting create workspace node tx: {err}"))
        })?;

        if let Some(parent_id) = req.parent_id {
            let parent_exists: bool = sqlx::query_scalar(
                r#"
                SELECT EXISTS(
                    SELECT 1 FROM workspace_nodes
                    WHERE id = $1 AND org_id = $2 AND space_id = $3 AND archived_at IS NULL
                )
                "#,
            )
            .bind(parent_id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed checking workspace parent node: {err}"))
            })?;

            if !parent_exists {
                return Err(AppError::BadRequest(format!(
                    "parent workspace node '{parent_id}' not found in space '{space_id}'"
                )));
            }
        }

        let position = match req.position {
            Some(pos) => pos,
            None => {
                let max_pos: Option<f64> = sqlx::query_scalar(
                    r#"
                    SELECT MAX(position)
                    FROM workspace_nodes
                    WHERE org_id = $1
                      AND space_id = $2
                      AND archived_at IS NULL
                      AND parent_id IS NOT DISTINCT FROM $3
                    "#,
                )
                .bind(principal.org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(req.parent_id.map(|id| id.as_uuid()))
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed computing next workspace position: {err}"))
                })?;
                max_pos.map_or(DEFAULT_POSITION_STEP, |m| m + DEFAULT_POSITION_STEP)
            }
        };

        let insert_sql = format!(
            "INSERT INTO workspace_nodes ( \
                 org_id, space_id, parent_id, position, provider_plugin, \
                 node_kind, target_uri, title_cache, icon, cover_url, cover_position, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             RETURNING {NODE_COLS}"
        );
        let row = sqlx::query(&insert_sql)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(req.parent_id.map(|id| id.as_uuid()))
            .bind(position)
            .bind(&provider_plugin)
            .bind(&node_kind)
            .bind(&target_uri)
            .bind(&title_cache)
            .bind(icon.as_deref())
            .bind(cover_url.as_deref())
            .bind(cover_position)
            .bind(principal.user_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                if is_unique_violation(&err) {
                    AppError::Conflict(format!(
                        "workspace node for target_uri '{target_uri}' already exists in space '{space_id}'"
                    ))
                } else {
                    AppError::Internal(format!("failed creating workspace node: {err}"))
                }
            })?;

        let node = row_to_workspace_node(row)?;

        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "workspace.node.created",
                "workspace_node",
                Some(&node.id.to_string()),
                json!({
                    "provider_plugin": node.provider_plugin,
                    "node_kind": node.node_kind,
                    "target_uri": node.target_uri,
                    "parent_id": node.parent_id,
                }),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing workspace node create: {err}"))
        })?;

        self.events.publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id,
            action: "created".to_string(),
            node_id: Some(node.id),
        });

        Ok(node)
    }

    /// Updates placement, cached title/icon, or pin state of an active workspace node.
    pub async fn update_node(
        &self,
        principal: &Principal,
        node_id: WorkspaceNodeId,
        req: UpdateWorkspaceNodeRequest,
    ) -> Result<WorkspaceNode, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
            .await?;

        if let Some(pos) = req.position {
            validate_position(pos)?;
        }
        let validated_title = match req.title_cache.as_deref() {
            Some(title) => Some(validate_title_cache(title)?),
            None => None,
        };
        let validated_icon = match req.icon {
            Some(Some(ref raw)) => Some(validate_optional_icon(Some(raw.as_str()))?),
            Some(None) => Some(None),
            None => None,
        };
        let validated_cover_url = match req.cover_url {
            Some(Some(ref raw)) => Some(validate_optional_cover_url(Some(raw.as_str()))?),
            Some(None) => Some(None),
            None => None,
        };
        let validated_cover_position = match req.cover_position {
            Some(pos) => Some(validate_cover_position(pos)?),
            None => None,
        };

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting update workspace node tx: {err}"))
        })?;

        let select_sql = format!(
            "SELECT {NODE_COLS} FROM workspace_nodes \
             WHERE id = $1 AND org_id = $2 AND archived_at IS NULL FOR UPDATE"
        );
        let existing_row = sqlx::query(&select_sql)
            .bind(node_id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed loading workspace node: {err}")))?
            .ok_or_else(|| AppError::NotFound(format!("workspace node '{node_id}' not found")))?;

        let existing = row_to_workspace_node(existing_row)?;

        self.plugins
            .require_plugin_enabled(
                principal.org_id,
                Some(existing.space_id),
                CORE_PLUGIN_WORKSPACE,
            )
            .await?;
        self.spaces
            .require_space_access(principal, existing.space_id, SpaceRole::Editor)
            .await?;

        let new_parent_id = match req.parent_id {
            Some(target_parent) => {
                if let Some(pid) = target_parent {
                    if pid == existing.id {
                        return Err(AppError::BadRequest(
                            "workspace node cannot be its own parent".into(),
                        ));
                    }
                    let space_parents =
                        load_space_parent_map(&mut tx, principal.org_id, existing.space_id).await?;
                    if !space_parents.contains_key(&pid) {
                        return Err(AppError::BadRequest(format!(
                            "parent workspace node '{pid}' not found in space '{}'",
                            existing.space_id
                        )));
                    }
                    let mut candidate_map = space_parents;
                    candidate_map.insert(existing.id, Some(pid));
                    ensure_acyclic(&candidate_map)?;
                }
                target_parent
            }
            None => existing.parent_id,
        };

        let new_position = req.position.unwrap_or(existing.position);
        let new_title_cache = validated_title.unwrap_or_else(|| existing.title_cache.clone());
        let new_icon = validated_icon.unwrap_or_else(|| existing.icon.clone());
        let new_cover_url = validated_cover_url.unwrap_or_else(|| existing.cover_url.clone());
        let new_cover_position = validated_cover_position.unwrap_or(existing.cover_position);
        let new_is_pinned = req.is_pinned.unwrap_or(existing.is_pinned);

        let update_sql = format!(
            "UPDATE workspace_nodes \
             SET parent_id = $1, position = $2, title_cache = $3, icon = $4, \
                 cover_url = $5, cover_position = $6, is_pinned = $7, updated_at = now() \
             WHERE id = $8 AND org_id = $9 AND archived_at IS NULL \
             RETURNING {NODE_COLS}"
        );
        let updated_row = sqlx::query(&update_sql)
            .bind(new_parent_id.map(|id| id.as_uuid()))
            .bind(new_position)
            .bind(&new_title_cache)
            .bind(new_icon.as_deref())
            .bind(new_cover_url.as_deref())
            .bind(new_cover_position)
            .bind(new_is_pinned)
            .bind(existing.id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| AppError::Internal(format!("failed updating workspace node: {err}")))?;

        let updated = row_to_workspace_node(updated_row)?;

        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                Some(updated.space_id),
                Some(principal.user_id),
                "workspace.node.updated",
                "workspace_node",
                Some(&updated.id.to_string()),
                json!({
                    "parent_id": updated.parent_id,
                    "position": updated.position,
                    "is_pinned": updated.is_pinned,
                }),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing workspace node update: {err}"))
        })?;

        self.events.publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id: updated.space_id,
            action: "updated".to_string(),
            node_id: Some(updated.id),
        });

        Ok(updated)
    }

    /// Soft-archives a workspace node (`archived_at = now()`) and promotes active direct children
    /// to root (`parent_id = NULL`) so no dangling parent references remain.
    pub async fn archive_node(
        &self,
        principal: &Principal,
        node_id: WorkspaceNodeId,
    ) -> Result<DeleteWorkspaceNodeResponse, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_WORKSPACE)
            .await?;

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting archive workspace node tx: {err}"))
        })?;

        let space_uuid: Option<Uuid> = sqlx::query_scalar(
            r#"
            SELECT space_id
            FROM workspace_nodes
            WHERE id = $1 AND org_id = $2 AND archived_at IS NULL
            FOR UPDATE
            "#,
        )
        .bind(node_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed loading workspace node: {err}")))?;

        let Some(space_uuid) = space_uuid else {
            return Err(AppError::NotFound(format!(
                "workspace node '{node_id}' not found"
            )));
        };
        let space_id = SpaceId::from_uuid(space_uuid);

        self.plugins
            .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.spaces
            .require_space_access(principal, space_id, SpaceRole::Editor)
            .await?;

        sqlx::query(
            r#"
            UPDATE workspace_nodes
            SET parent_id = NULL, updated_at = now()
            WHERE parent_id = $1 AND org_id = $2 AND space_id = $3 AND archived_at IS NULL
            "#,
        )
        .bind(node_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!(
                "failed promoting children of archived workspace node: {err}"
            ))
        })?;

        sqlx::query(
            r#"
            UPDATE workspace_nodes
            SET archived_at = now(), updated_at = now()
            WHERE id = $1 AND org_id = $2 AND archived_at IS NULL
            "#,
        )
        .bind(node_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed archiving workspace node: {err}")))?;

        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "workspace.node.archived",
                "workspace_node",
                Some(&node_id.to_string()),
                json!({}),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing workspace node archive: {err}"))
        })?;

        self.events.publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id,
            action: "archived".to_string(),
            node_id: Some(node_id),
        });

        Ok(DeleteWorkspaceNodeResponse { deleted: true })
    }

    /// Atomically reorders and/or reparents workspace nodes within `space_id`, rejecting cycles,
    /// duplicate IDs, non-finite positions, or cross-space references.
    pub async fn reorder_nodes(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        req: ReorderWorkspaceNodesRequest,
    ) -> Result<WorkspaceNodeListResponse, AppError> {
        self.plugins
            .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.spaces
            .require_space_access(principal, space_id, SpaceRole::Editor)
            .await?;

        if req.items.is_empty() {
            let nodes = self.fetch_space_nodes(principal.org_id, space_id).await?;
            return Ok(WorkspaceNodeListResponse { nodes });
        }

        let mut seen = HashSet::with_capacity(req.items.len());
        for item in &req.items {
            validate_position(item.position)?;
            if !seen.insert(item.id) {
                return Err(AppError::BadRequest(format!(
                    "duplicate workspace node id '{}' in reorder payload",
                    item.id
                )));
            }
            if item.parent_id == Some(item.id) {
                return Err(AppError::BadRequest(format!(
                    "workspace node '{}' cannot be its own parent",
                    item.id
                )));
            }
        }

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting reorder workspace nodes tx: {err}"))
        })?;

        let mut parent_map = load_space_parent_map(&mut tx, principal.org_id, space_id).await?;

        for item in &req.items {
            if !parent_map.contains_key(&item.id) {
                return Err(AppError::NotFound(format!(
                    "workspace node '{}' not found in space '{space_id}'",
                    item.id
                )));
            }
            if let Some(pid) = item.parent_id
                && !parent_map.contains_key(&pid)
            {
                return Err(AppError::BadRequest(format!(
                    "parent workspace node '{pid}' not found in space '{space_id}'"
                )));
            }
        }

        for item in &req.items {
            parent_map.insert(item.id, item.parent_id);
        }
        ensure_acyclic(&parent_map)?;

        for item in &req.items {
            sqlx::query(
                r#"
                UPDATE workspace_nodes
                SET parent_id = $1, position = $2, updated_at = now()
                WHERE id = $3 AND org_id = $4 AND space_id = $5 AND archived_at IS NULL
                "#,
            )
            .bind(item.parent_id.map(|id| id.as_uuid()))
            .bind(item.position)
            .bind(item.id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed updating workspace node '{}' during reorder: {err}",
                    item.id
                ))
            })?;
        }

        let list_sql = format!(
            "SELECT {NODE_COLS} FROM workspace_nodes \
             WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL \
             ORDER BY position ASC, created_at ASC, id ASC"
        );
        let rows = sqlx::query(&list_sql)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed fetching reordered workspace nodes: {err}"))
            })?;

        let nodes = rows
            .into_iter()
            .map(row_to_workspace_node)
            .collect::<Result<Vec<_>, _>>()?;

        self.audit
            .record_in_tx(
                &mut tx,
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "workspace.nodes.reordered",
                "workspace_node",
                None,
                json!({ "updated_count": req.items.len() }),
                None,
            )
            .await?;

        tx.commit().await.map_err(|err| {
            AppError::Internal(format!("failed committing workspace nodes reorder: {err}"))
        })?;

        self.events.publish(SystemEvent::WorkspaceTreeUpdated {
            org_id: principal.org_id,
            space_id,
            action: "reordered".to_string(),
            node_id: None,
        });

        Ok(WorkspaceNodeListResponse { nodes })
    }

    async fn fetch_space_nodes(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<WorkspaceNode>, AppError> {
        let sql = format!(
            "SELECT {NODE_COLS} FROM workspace_nodes \
             WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL \
             ORDER BY position ASC, created_at ASC, id ASC"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed listing workspace nodes: {err}")))?;

        rows.into_iter().map(row_to_workspace_node).collect()
    }
}

async fn load_space_parent_map(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    org_id: OrgId,
    space_id: SpaceId,
) -> Result<HashMap<WorkspaceNodeId, Option<WorkspaceNodeId>>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT id, parent_id
        FROM workspace_nodes
        WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL
        FOR UPDATE
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .fetch_all(&mut **tx)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading workspace tree topology: {err}")))?;

    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let id =
            WorkspaceNodeId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
        let parent_id = row
            .try_get::<Option<Uuid>, _>("parent_id")
            .map_err(map_col_err("parent_id"))?
            .map(WorkspaceNodeId::from_uuid);
        map.insert(id, parent_id);
    }
    Ok(map)
}
