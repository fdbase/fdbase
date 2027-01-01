//! Composable Widget Canvas service (ADR-0004 Phase 1).
//!
//! Manages PG17 `widget_canvases` persistence, strict layout validation, Copy-on-Write
//! space-baseline-to-personal-override editing, single-step Undo/Reset, data source discovery,
//! and concurrent per-widget data resolution with isolated error boundaries.

pub mod plugin_formatters;
mod plugin_resolvers;
mod resolver;
mod store;
mod validation;

use std::collections::HashMap;
use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{MemoryHub, WireHub};
use fdbase_mod_bots::BotsService;
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_tables::TablesService;
use fdbase_mod_workflows::WorkflowService;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::canvases::{
    CanvasScopeType, CanvasSummary, ListCanvasesResponse, UpdateCanvasRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_TABLES;
use fdbase_proto::{AppError, Principal, Role, SpaceId, SpaceRole, TableId};
use uuid::Uuid;

use store::{CANVAS_COLS, CanvasRow, db_err, row_to_canvas};
pub use validation::{
    CANVAS_COLUMNS, CANVAS_SCHEMA_VERSION, CanvasRecordState, CanvasUpdatePlan, CanvasWriteMode,
    DEFAULT_HOME_SLUG, DEFAULT_HOME_TITLE, DEFAULT_TABLE_VIEW_SLUG, MAX_WIDGETS_PER_CANVAS,
    compute_undo_transition, compute_update_transition, default_home_layout,
    default_table_view_layout, validate_canvas_layout,
};

/// Read-only service dependencies injected into [`CanvasService`] at server bootstrap.
pub struct CanvasServiceDeps {
    pub db: DbPool,
    pub core: Arc<CoreServices>,
    pub kb: Arc<KbService>,
    pub chat: Arc<ChatService>,
    pub tables: Arc<TablesService>,
    pub calendar: Arc<CalendarService>,
    pub bots: Arc<BotsService>,
    pub workflows: Arc<WorkflowService>,
    pub meetings: Arc<MeetingsService>,
    pub memory: Arc<MemoryHub>,
    pub wire: Arc<WireHub>,
}

/// PG17-backed Composable Widget Canvas service.
#[derive(Clone)]
pub struct CanvasService {
    db: DbPool,
    core: Arc<CoreServices>,
    kb: Arc<KbService>,
    chat: Arc<ChatService>,
    tables: Arc<TablesService>,
    calendar: Arc<CalendarService>,
    bots: Arc<BotsService>,
    workflows: Arc<WorkflowService>,
    meetings: Arc<MeetingsService>,
    memory: Arc<MemoryHub>,
    wire: Arc<WireHub>,
}

impl std::fmt::Debug for CanvasService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CanvasService").finish_non_exhaustive()
    }
}

impl CanvasService {
    #[must_use]
    pub fn new(deps: CanvasServiceDeps) -> Self {
        Self {
            db: deps.db,
            core: deps.core,
            kb: deps.kb,
            chat: deps.chat,
            tables: deps.tables,
            calendar: deps.calendar,
            bots: deps.bots,
            workflows: deps.workflows,
            meetings: deps.meetings,
            memory: deps.memory,
            wire: deps.wire,
        }
    }

    /// Lists effective canvases for a space and scope, synthesizing the default "我的桌面"
    /// home canvas on first access and preferring personal overrides over space baselines.
    pub async fn list_canvases(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        scope_type: CanvasScopeType,
        table_id: Option<TableId>,
    ) -> Result<ListCanvasesResponse, AppError> {
        self.core
            .spaces
            .require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;

        let verified_table = if scope_type == CanvasScopeType::TableView {
            self.core
                .plugins
                .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
                .await?;
            if let Some(tid) = table_id {
                let summary = self.tables.get_table_summary(principal, tid).await?;
                if summary.space_id != space_id {
                    return Err(AppError::Forbidden(
                        "table does not belong to this space".into(),
                    ));
                }
                Some(summary)
            } else {
                None
            }
        } else {
            None
        };

        let mut rows = self
            .fetch_scoped_canvases(
                principal.org_id,
                space_id,
                scope_type,
                table_id,
                principal.user_id,
            )
            .await?;

        if rows.is_empty() && scope_type == CanvasScopeType::Home && table_id.is_none() {
            self.ensure_default_home_canvas(principal, space_id).await?;
            rows = self
                .fetch_scoped_canvases(
                    principal.org_id,
                    space_id,
                    scope_type,
                    table_id,
                    principal.user_id,
                )
                .await?;
        } else if rows.is_empty()
            && scope_type == CanvasScopeType::TableView
            && let (Some(tid), Some(table)) = (table_id, verified_table.as_ref())
        {
            self.ensure_default_table_view_canvas(principal, space_id, tid, &table.name)
                .await?;
            rows = self
                .fetch_scoped_canvases(
                    principal.org_id,
                    space_id,
                    scope_type,
                    table_id,
                    principal.user_id,
                )
                .await?;
        }

        // Merge personal overrides over space baselines by `(table_id, slug)`.
        let mut merged: HashMap<(Option<TableId>, String), CanvasRow> = HashMap::new();
        for row in rows {
            let key = (row.table_id, row.slug.clone());
            match merged.get(&key) {
                Some(existing)
                    if existing.owner_user_id.is_some() && row.owner_user_id.is_none() =>
                {
                    // Keep existing personal override.
                }
                _ => {
                    merged.insert(key, row);
                }
            }
        }

        let mut canvases: Vec<CanvasSummary> =
            merged.into_values().map(CanvasRow::into_summary).collect();
        canvases.sort_by(|a, b| {
            a.slug
                .cmp(&b.slug)
                .then_with(|| a.created_at.cmp(&b.created_at))
        });

        Ok(ListCanvasesResponse { canvases })
    }

    /// Fetches a single canvas by ID with tenant, space, and personal-owner isolation.
    pub async fn get_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
    ) -> Result<CanvasSummary, AppError> {
        let row = self.fetch_canvas_by_id(principal.org_id, canvas_id).await?;
        self.core
            .spaces
            .require_space_access(principal, row.space_id, SpaceRole::Viewer)
            .await?;
        if let Some(owner) = row.owner_user_id
            && owner != principal.user_id
        {
            return Err(AppError::Forbidden(
                "cannot access another user's personal canvas".into(),
            ));
        }
        Ok(row.into_summary())
    }

    /// Updates a canvas layout with strict validation, Copy-on-Write from space baseline,
    /// automatic `previous_layout_json` snapshotting, and optional optimistic locking.
    pub async fn update_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
        req: UpdateCanvasRequest,
    ) -> Result<CanvasSummary, AppError> {
        let existing = self.fetch_canvas_by_id(principal.org_id, canvas_id).await?;
        self.core
            .spaces
            .require_space_access(principal, existing.space_id, SpaceRole::Viewer)
            .await?;

        let is_space_admin = self.is_space_admin(principal, existing.space_id).await?;
        let publish = req.publish_space_default.unwrap_or(false);

        let state = CanvasRecordState {
            owner_user_id: existing.owner_user_id,
            revision: existing.revision,
            layout: existing.layout.clone(),
            previous_layout: existing.previous_layout.clone(),
        };
        let plan = compute_update_transition(
            &state,
            principal.user_id,
            is_space_admin,
            publish,
            req.expected_revision,
            req.layout,
        )?;

        let new_title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.title)
            .to_string();
        let new_layout_json = serde_json::to_value(&plan.new_layout).map_err(|err| {
            AppError::Internal(format!("failed serializing canvas layout: {err}"))
        })?;
        let prev_layout_json = serde_json::to_value(&plan.previous_layout).map_err(|err| {
            AppError::Internal(format!("failed serializing previous canvas layout: {err}"))
        })?;

        let updated_row = match plan.mode {
            CanvasWriteMode::UpdateInPlace => {
                let sql = format!(
                    "UPDATE widget_canvases \
                     SET title = $1, layout_json = $2, previous_layout_json = $3, \
                         revision = $4, updated_by = $5, updated_at = now() \
                     WHERE id = $6 AND org_id = $7 RETURNING {CANVAS_COLS}"
                );
                let row = sqlx::query(&sql)
                    .bind(&new_title)
                    .bind(&new_layout_json)
                    .bind(&prev_layout_json)
                    .bind(plan.new_revision)
                    .bind(principal.user_id.as_uuid())
                    .bind(existing.id)
                    .bind(principal.org_id.as_uuid())
                    .fetch_one(self.db.pool())
                    .await
                    .map_err(db_err("failed updating widget canvas"))?;
                row_to_canvas(&row)?
            }
            CanvasWriteMode::CopyOnWritePersonal => {
                // Check if caller already has a personal override for this `(space, scope, table, slug)`.
                if let Some(personal) = self
                    .find_canvas_by_key(
                        principal.org_id,
                        existing.space_id,
                        existing.scope_type,
                        Some(principal.user_id),
                        existing.table_id,
                        &existing.slug,
                    )
                    .await?
                {
                    let personal_prev = serde_json::to_value(&personal.layout).map_err(|err| {
                        AppError::Internal(format!("failed serializing previous layout: {err}"))
                    })?;
                    let sql = format!(
                        "UPDATE widget_canvases \
                         SET title = $1, layout_json = $2, previous_layout_json = $3, \
                             revision = $4, updated_by = $5, updated_at = now() \
                         WHERE id = $6 AND org_id = $7 RETURNING {CANVAS_COLS}"
                    );
                    let row = sqlx::query(&sql)
                        .bind(&new_title)
                        .bind(&new_layout_json)
                        .bind(&personal_prev)
                        .bind(personal.revision + 1)
                        .bind(principal.user_id.as_uuid())
                        .bind(personal.id)
                        .bind(principal.org_id.as_uuid())
                        .fetch_one(self.db.pool())
                        .await
                        .map_err(db_err("failed updating personal widget canvas"))?;
                    row_to_canvas(&row)?
                } else {
                    let sql = format!(
                        "INSERT INTO widget_canvases \
                         (org_id, space_id, scope_type, owner_user_id, table_id, slug, title, \
                          layout_json, previous_layout_json, revision, created_by, updated_by) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) \
                         RETURNING {CANVAS_COLS}"
                    );
                    let row = sqlx::query(&sql)
                        .bind(principal.org_id.as_uuid())
                        .bind(existing.space_id.as_uuid())
                        .bind(existing.scope_type.as_str())
                        .bind(principal.user_id.as_uuid())
                        .bind(existing.table_id.map(|t| t.as_uuid()))
                        .bind(&existing.slug)
                        .bind(&new_title)
                        .bind(&new_layout_json)
                        .bind(&prev_layout_json)
                        .bind(plan.new_revision)
                        .bind(principal.user_id.as_uuid())
                        .fetch_one(self.db.pool())
                        .await
                        .map_err(db_err("failed creating personal CoW widget canvas"))?;
                    row_to_canvas(&row)?
                }
            }
            CanvasWriteMode::PublishSpaceBaseline => {
                if let Some(baseline) = self
                    .find_canvas_by_key(
                        principal.org_id,
                        existing.space_id,
                        existing.scope_type,
                        None,
                        existing.table_id,
                        &existing.slug,
                    )
                    .await?
                {
                    let baseline_prev = serde_json::to_value(&baseline.layout).map_err(|err| {
                        AppError::Internal(format!("failed serializing baseline layout: {err}"))
                    })?;
                    let sql = format!(
                        "UPDATE widget_canvases \
                         SET title = $1, layout_json = $2, previous_layout_json = $3, \
                             revision = $4, updated_by = $5, updated_at = now() \
                         WHERE id = $6 AND org_id = $7 RETURNING {CANVAS_COLS}"
                    );
                    let row = sqlx::query(&sql)
                        .bind(&new_title)
                        .bind(&new_layout_json)
                        .bind(&baseline_prev)
                        .bind(baseline.revision + 1)
                        .bind(principal.user_id.as_uuid())
                        .bind(baseline.id)
                        .bind(principal.org_id.as_uuid())
                        .fetch_one(self.db.pool())
                        .await
                        .map_err(db_err("failed publishing space default canvas"))?;
                    row_to_canvas(&row)?
                } else {
                    let sql = format!(
                        "INSERT INTO widget_canvases \
                         (org_id, space_id, scope_type, owner_user_id, table_id, slug, title, \
                          layout_json, previous_layout_json, revision, created_by, updated_by) \
                         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $10) \
                         RETURNING {CANVAS_COLS}"
                    );
                    let row = sqlx::query(&sql)
                        .bind(principal.org_id.as_uuid())
                        .bind(existing.space_id.as_uuid())
                        .bind(existing.scope_type.as_str())
                        .bind(existing.table_id.map(|t| t.as_uuid()))
                        .bind(&existing.slug)
                        .bind(&new_title)
                        .bind(&new_layout_json)
                        .bind(&prev_layout_json)
                        .bind(plan.new_revision)
                        .bind(principal.user_id.as_uuid())
                        .fetch_one(self.db.pool())
                        .await
                        .map_err(db_err("failed inserting published space default canvas"))?;
                    row_to_canvas(&row)?
                }
            }
        };

        Ok(updated_row.into_summary())
    }

    /// Rolls back a canvas to its `previous_layout_json` snapshot and increments `revision`.
    pub async fn undo_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
    ) -> Result<CanvasSummary, AppError> {
        let existing = self.fetch_canvas_by_id(principal.org_id, canvas_id).await?;
        self.core
            .spaces
            .require_space_access(principal, existing.space_id, SpaceRole::Viewer)
            .await?;

        match existing.owner_user_id {
            Some(owner) if owner != principal.user_id => {
                return Err(AppError::Forbidden(
                    "cannot undo another user's personal canvas".into(),
                ));
            }
            None => {
                if !self.is_space_admin(principal, existing.space_id).await? {
                    return Err(AppError::Forbidden(
                        "undoing a space baseline canvas requires admin role".into(),
                    ));
                }
            }
            Some(_) => {}
        }

        let state = CanvasRecordState {
            owner_user_id: existing.owner_user_id,
            revision: existing.revision,
            layout: existing.layout,
            previous_layout: existing.previous_layout,
        };
        let (restored, next_prev, next_rev) = compute_undo_transition(&state)?;

        let restored_json = serde_json::to_value(&restored).map_err(|err| {
            AppError::Internal(format!("failed serializing restored layout: {err}"))
        })?;
        let next_prev_json = serde_json::to_value(&next_prev).map_err(|err| {
            AppError::Internal(format!("failed serializing previous layout: {err}"))
        })?;

        let sql = format!(
            "UPDATE widget_canvases \
             SET layout_json = $1, previous_layout_json = $2, revision = $3, \
                 updated_by = $4, updated_at = now() \
             WHERE id = $5 AND org_id = $6 RETURNING {CANVAS_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(&restored_json)
            .bind(&next_prev_json)
            .bind(next_rev)
            .bind(principal.user_id.as_uuid())
            .bind(existing.id)
            .bind(principal.org_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(db_err("failed undoing widget canvas"))?;

        Ok(row_to_canvas(&row)?.into_summary())
    }

    /// Deletes the caller's personal override for a canvas and returns the space baseline.
    pub async fn reset_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
    ) -> Result<CanvasSummary, AppError> {
        let existing = self.fetch_canvas_by_id(principal.org_id, canvas_id).await?;
        self.core
            .spaces
            .require_space_access(principal, existing.space_id, SpaceRole::Viewer)
            .await?;

        if let Some(owner) = existing.owner_user_id
            && owner != principal.user_id
        {
            return Err(AppError::Forbidden(
                "cannot reset another user's personal canvas".into(),
            ));
        }

        // Delete caller's personal override for this `(org_id, space_id, scope_type, table_id, slug)`.
        sqlx::query(
            "DELETE FROM widget_canvases \
             WHERE org_id = $1 AND space_id = $2 AND scope_type = $3 \
               AND owner_user_id = $4 \
               AND COALESCE(table_id, '00000000-0000-0000-0000-000000000000'::uuid) = \
                   COALESCE($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid) \
               AND slug = $6",
        )
        .bind(principal.org_id.as_uuid())
        .bind(existing.space_id.as_uuid())
        .bind(existing.scope_type.as_str())
        .bind(principal.user_id.as_uuid())
        .bind(existing.table_id.map(|t| t.as_uuid()))
        .bind(&existing.slug)
        .execute(self.db.pool())
        .await
        .map_err(db_err("failed resetting personal widget canvas"))?;

        if let Some(baseline) = self
            .find_canvas_by_key(
                principal.org_id,
                existing.space_id,
                existing.scope_type,
                None,
                existing.table_id,
                &existing.slug,
            )
            .await?
        {
            return Ok(baseline.into_summary());
        }

        if existing.scope_type == CanvasScopeType::Home && existing.table_id.is_none() {
            self.ensure_default_home_canvas(principal, existing.space_id)
                .await?;
            if let Some(baseline) = self
                .find_canvas_by_key(
                    principal.org_id,
                    existing.space_id,
                    CanvasScopeType::Home,
                    None,
                    None,
                    DEFAULT_HOME_SLUG,
                )
                .await?
            {
                return Ok(baseline.into_summary());
            }
        } else if existing.scope_type == CanvasScopeType::TableView
            && let Some(tid) = existing.table_id
        {
            let table_name = self
                .tables
                .get_table_summary(principal, tid)
                .await
                .map(|t| t.name)
                .unwrap_or_else(|_| "仪表盘".to_string());
            self.ensure_default_table_view_canvas(principal, existing.space_id, tid, &table_name)
                .await?;
            if let Some(baseline) = self
                .find_canvas_by_key(
                    principal.org_id,
                    existing.space_id,
                    CanvasScopeType::TableView,
                    None,
                    Some(tid),
                    DEFAULT_TABLE_VIEW_SLUG,
                )
                .await?
            {
                return Ok(baseline.into_summary());
            }
        }

        Err(AppError::NotFound(
            "space baseline canvas not found after reset".into(),
        ))
    }

    pub(super) async fn is_space_admin(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<bool, AppError> {
        if matches!(principal.role, Role::Owner | Role::Admin) {
            return Ok(true);
        }
        let role = self
            .core
            .spaces
            .effective_space_role(principal, space_id)
            .await?;
        Ok(role == SpaceRole::Admin)
    }
}
