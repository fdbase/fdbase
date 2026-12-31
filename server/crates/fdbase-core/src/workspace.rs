//! Unified Knowledge Workspace (`core.workspace`) tree skeleton service (ADR-0005 Phase 1).
//!
//! Stores only tree topology (`parent_id`, `position`), logical resource URIs (`target_uri`),
//! and lightweight sidebar display caches (`title_cache`, `icon`, `is_pinned`) in `workspace_nodes`
//! without any cross-module SQL foreign keys.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    UpdateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, SpaceRole, UserId, WorkspaceNodeId};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::audit::AuditService;
use crate::events::EventBus;
use crate::plugins::PluginService;
use crate::spaces::SpaceService;

const DEFAULT_POSITION_STEP: f64 = 1000.0;
const MAX_PROVIDER_PLUGIN_LEN: usize = 128;
const MAX_NODE_KIND_LEN: usize = 64;
const MAX_TARGET_URI_LEN: usize = 512;
const MAX_TITLE_CACHE_LEN: usize = 512;
const MAX_ICON_LEN: usize = 128;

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
        let node_kind = validate_non_empty_field("node_kind", &req.node_kind, MAX_NODE_KIND_LEN)?;
        let target_uri =
            validate_non_empty_field("target_uri", &req.target_uri, MAX_TARGET_URI_LEN)?;
        let title_cache = validate_title_cache(req.title_cache.as_deref().unwrap_or(""))?;
        let icon = validate_optional_icon(req.icon.as_deref())?;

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

        let row = sqlx::query(
            r#"
            INSERT INTO workspace_nodes (
                org_id, space_id, parent_id, position, provider_plugin,
                node_kind, target_uri, title_cache, icon, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING id, org_id, space_id, parent_id, position, provider_plugin, node_kind,
                      target_uri, title_cache, icon, is_pinned, archived_at,
                      created_by, created_at, updated_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(req.parent_id.map(|id| id.as_uuid()))
        .bind(position)
        .bind(&provider_plugin)
        .bind(&node_kind)
        .bind(&target_uri)
        .bind(&title_cache)
        .bind(icon.as_deref())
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

        let mut tx = self.db.pool().begin().await.map_err(|err| {
            AppError::Internal(format!("failed starting update workspace node tx: {err}"))
        })?;

        let existing_row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, parent_id, position, provider_plugin, node_kind,
                   target_uri, title_cache, icon, is_pinned, archived_at,
                   created_by, created_at, updated_at
            FROM workspace_nodes
            WHERE id = $1 AND org_id = $2 AND archived_at IS NULL
            FOR UPDATE
            "#,
        )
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
        let new_is_pinned = req.is_pinned.unwrap_or(existing.is_pinned);

        let updated_row = sqlx::query(
            r#"
            UPDATE workspace_nodes
            SET parent_id = $1,
                position = $2,
                title_cache = $3,
                icon = $4,
                is_pinned = $5,
                updated_at = now()
            WHERE id = $6 AND org_id = $7 AND archived_at IS NULL
            RETURNING id, org_id, space_id, parent_id, position, provider_plugin, node_kind,
                      target_uri, title_cache, icon, is_pinned, archived_at,
                      created_by, created_at, updated_at
            "#,
        )
        .bind(new_parent_id.map(|id| id.as_uuid()))
        .bind(new_position)
        .bind(&new_title_cache)
        .bind(new_icon.as_deref())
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

        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, parent_id, position, provider_plugin, node_kind,
                   target_uri, title_cache, icon, is_pinned, archived_at,
                   created_by, created_at, updated_at
            FROM workspace_nodes
            WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL
            ORDER BY position ASC, created_at ASC, id ASC
            "#,
        )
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
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, parent_id, position, provider_plugin, node_kind,
                   target_uri, title_cache, icon, is_pinned, archived_at,
                   created_by, created_at, updated_at
            FROM workspace_nodes
            WHERE org_id = $1 AND space_id = $2 AND archived_at IS NULL
            ORDER BY position ASC, created_at ASC, id ASC
            "#,
        )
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

/// Validates that no node in `parent_map` participates in a parent-pointer cycle.
fn ensure_acyclic(
    parent_map: &HashMap<WorkspaceNodeId, Option<WorkspaceNodeId>>,
) -> Result<(), AppError> {
    let mut verified_safe: HashSet<WorkspaceNodeId> = HashSet::with_capacity(parent_map.len());
    for &start in parent_map.keys() {
        if verified_safe.contains(&start) {
            continue;
        }
        let mut path: Vec<WorkspaceNodeId> = Vec::new();
        let mut in_path: HashSet<WorkspaceNodeId> = HashSet::new();
        let mut cursor = Some(start);
        while let Some(curr) = cursor {
            if verified_safe.contains(&curr) {
                break;
            }
            if !in_path.insert(curr) {
                return Err(AppError::BadRequest(format!(
                    "workspace node hierarchy cycle detected involving '{curr}'"
                )));
            }
            path.push(curr);
            cursor = parent_map.get(&curr).copied().flatten();
        }
        for node in path {
            verified_safe.insert(node);
        }
    }
    Ok(())
}

fn validate_non_empty_field(
    field: &'static str,
    raw: &str,
    max_len: usize,
) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field} must not be empty")));
    }
    if trimmed.len() > max_len {
        return Err(AppError::BadRequest(format!(
            "{field} must not exceed {max_len} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_title_cache(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_TITLE_CACHE_LEN {
        return Err(AppError::BadRequest(format!(
            "title_cache must not exceed {MAX_TITLE_CACHE_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_optional_icon(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(icon) if icon.len() > MAX_ICON_LEN => Err(AppError::BadRequest(format!(
            "icon must not exceed {MAX_ICON_LEN} bytes"
        ))),
        Some(icon) => Ok(Some(icon.to_string())),
        None => Ok(None),
    }
}

fn validate_position(pos: f64) -> Result<(), AppError> {
    if !pos.is_finite() {
        return Err(AppError::BadRequest(
            "position must be a finite floating-point number".into(),
        ));
    }
    Ok(())
}

fn row_to_workspace_node(row: sqlx::postgres::PgRow) -> Result<WorkspaceNode, AppError> {
    let id = WorkspaceNodeId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let parent_id = row
        .try_get::<Option<Uuid>, _>("parent_id")
        .map_err(map_col_err("parent_id"))?
        .map(WorkspaceNodeId::from_uuid);
    let position: f64 = row.try_get("position").map_err(map_col_err("position"))?;
    let provider_plugin: String = row
        .try_get("provider_plugin")
        .map_err(map_col_err("provider_plugin"))?;
    let node_kind: String = row.try_get("node_kind").map_err(map_col_err("node_kind"))?;
    let target_uri: String = row
        .try_get("target_uri")
        .map_err(map_col_err("target_uri"))?;
    let title_cache: String = row
        .try_get("title_cache")
        .map_err(map_col_err("title_cache"))?;
    let icon: Option<String> = row.try_get("icon").map_err(map_col_err("icon"))?;
    let is_pinned: bool = row.try_get("is_pinned").map_err(map_col_err("is_pinned"))?;
    let archived_at: Option<DateTime<Utc>> = row
        .try_get("archived_at")
        .map_err(map_col_err("archived_at"))?;
    let created_by = row
        .try_get::<Option<Uuid>, _>("created_by")
        .map_err(map_col_err("created_by"))?
        .map(UserId::from_uuid);
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(WorkspaceNode {
        id,
        org_id,
        space_id,
        parent_id,
        position,
        provider_plugin,
        node_kind,
        target_uri,
        title_cache,
        icon,
        is_pinned,
        archived_at,
        created_by,
        created_at,
        updated_at,
    })
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading workspace_nodes.{col}: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_acyclic_accepts_tree_and_rejects_cycles() {
        let a = WorkspaceNodeId::new();
        let b = WorkspaceNodeId::new();
        let c = WorkspaceNodeId::new();

        let valid = HashMap::from([(a, None), (b, Some(a)), (c, Some(b))]);
        assert!(ensure_acyclic(&valid).is_ok());

        let self_loop = HashMap::from([(a, Some(a))]);
        assert!(matches!(
            ensure_acyclic(&self_loop),
            Err(AppError::BadRequest(_))
        ));

        let cycle = HashMap::from([(a, Some(c)), (b, Some(a)), (c, Some(b))]);
        assert!(matches!(
            ensure_acyclic(&cycle),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn validate_position_rejects_non_finite_values() {
        assert!(validate_position(0.0).is_ok());
        assert!(validate_position(123.5).is_ok());
        assert!(validate_position(f64::NAN).is_err());
        assert!(validate_position(f64::INFINITY).is_err());
        assert!(validate_position(f64::NEG_INFINITY).is_err());
    }
}
