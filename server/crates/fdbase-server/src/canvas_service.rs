//! Composable Widget Canvas service (ADR-0004 Phase 1).
//!
//! Manages PG17 `widget_canvases` persistence, strict layout validation, Copy-on-Write
//! space-baseline-to-personal-override editing, single-step Undo/Reset, data source discovery,
//! and concurrent per-widget data resolution with isolated error boundaries.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_core::CoreServices;
use fdbase_ext::WireHub;
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_tables::TablesService;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::canvases::{
    BuiltinWidgetSource, CanvasLayout, CanvasScopeType, CanvasSourcesResponse, CanvasSummary,
    CanvasWidget, ListCanvasesResponse, PluginWidgetSource, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidget, ResolvedWidgetStatus, TableFieldSource,
    TableWidgetSource, UpdateCanvasRequest, WidgetAppearance, WidgetPosition, WidgetPrimitive,
    WidgetSize,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_KB, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::{QueryRecordsRequest, TableAggregateRequest};
use fdbase_proto::{
    AppError, ApprovalStatus, OrgId, Principal, Role, SpaceId, SpaceRole, TableId, UserId,
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

/// Canonical schema version for ADR-0004 Phase 1 canvas layouts.
pub const CANVAS_SCHEMA_VERSION: u32 = 1;

/// Fixed desktop Bento grid column count.
pub const CANVAS_COLUMNS: u32 = 4;

/// Hard upper bound on widgets per canvas.
pub const MAX_WIDGETS_PER_CANVAS: usize = 32;

/// Default slug for a space's primary Home canvas.
pub const DEFAULT_HOME_SLUG: &str = "home";

/// Default title for a space's primary Home canvas.
pub const DEFAULT_HOME_TITLE: &str = "我的桌面";

const CANVAS_COLS: &str = "id, org_id, space_id, scope_type, owner_user_id, table_id, slug, title, layout_json, previous_layout_json, revision, created_by, updated_by, created_at, updated_at";

const BUILTIN_WIDGET_TYPES: &[&str] = &[
    "recent_docs",
    "recent_chats",
    "quick_actions",
    "checklist",
    "pending_approvals",
    "table_metric",
    "table_chart",
    "table_list",
    "markdown_note",
    "stat",
    "stat_grid",
    "countdown",
    "progress",
    "chart",
    "calendar",
    "list",
    "actions",
    "markdown",
    "split",
    "tabs",
];

/// Validates a [`CanvasLayout`] against ADR-0004 Phase 1 structural, grid, appearance, and
/// primitive invariants.
pub fn validate_canvas_layout(layout: &CanvasLayout) -> Result<(), AppError> {
    if layout.schema_version != CANVAS_SCHEMA_VERSION {
        return Err(AppError::BadRequest(format!(
            "unsupported canvas schema_version '{}': expected {CANVAS_SCHEMA_VERSION}",
            layout.schema_version
        )));
    }
    if layout.columns != CANVAS_COLUMNS {
        return Err(AppError::BadRequest(format!(
            "unsupported canvas columns '{}': expected {CANVAS_COLUMNS}",
            layout.columns
        )));
    }
    if layout.widgets.len() > MAX_WIDGETS_PER_CANVAS {
        return Err(AppError::BadRequest(format!(
            "canvas exceeds maximum of {MAX_WIDGETS_PER_CANVAS} widgets"
        )));
    }

    let mut seen_ids = HashSet::with_capacity(layout.widgets.len());
    for widget in &layout.widgets {
        let id = widget.id.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(AppError::BadRequest(format!(
                "invalid widget id '{}': must match ^[a-zA-Z0-9_-]{{1,64}}$",
                widget.id
            )));
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(AppError::BadRequest(format!(
                "duplicate widget id '{id}' in canvas layout"
            )));
        }

        let provider = widget.provider.trim();
        if provider.is_empty() || provider.len() > 128 {
            return Err(AppError::BadRequest(format!(
                "invalid widget provider '{}' on widget '{id}'",
                widget.provider
            )));
        }

        let wtype = widget.widget_type.trim();
        if wtype.is_empty() || wtype.len() > 64 {
            return Err(AppError::BadRequest(format!(
                "invalid widget_type '{}' on widget '{id}'",
                widget.widget_type
            )));
        }
        if provider == "builtin" && !BUILTIN_WIDGET_TYPES.contains(&wtype) {
            return Err(AppError::BadRequest(format!(
                "unknown builtin widget_type '{wtype}' on widget '{id}'"
            )));
        }

        let title = widget.title.trim();
        if title.is_empty() || title.chars().count() > 120 {
            return Err(AppError::BadRequest(format!(
                "widget '{id}' title must be 1..=120 characters"
            )));
        }

        if widget.pos.col + widget.size.cols() > layout.columns {
            return Err(AppError::BadRequest(format!(
                "widget '{id}' (col={}, size={}) overflows {}-column grid",
                widget.pos.col,
                widget.size.as_str(),
                layout.columns
            )));
        }

        if !widget.config.is_null() && !widget.config.is_object() {
            return Err(AppError::BadRequest(format!(
                "widget '{id}' config must be a JSON object or null"
            )));
        }

        if !widget.spec.is_null() {
            let Some(spec_obj) = widget.spec.as_object() else {
                return Err(AppError::BadRequest(format!(
                    "widget '{id}' spec must be a JSON object or null"
                )));
            };
            if let Some(prim_val) = spec_obj.get("primitive") {
                serde_json::from_value::<WidgetPrimitive>(prim_val.clone()).map_err(|_| {
                    AppError::BadRequest(format!(
                        "widget '{id}' has invalid spec.primitive '{prim_val}'"
                    ))
                })?;
            }
        }
    }

    Ok(())
}

/// Synthesizes the default "我的桌面" Home layout with 4 starter widgets.
#[must_use]
pub fn default_home_layout() -> CanvasLayout {
    CanvasLayout {
        schema_version: CANVAS_SCHEMA_VERSION,
        columns: CANVAS_COLUMNS,
        widgets: vec![
            CanvasWidget {
                id: "w_recent_docs".to_string(),
                provider: "builtin".to_string(),
                widget_type: "recent_docs".to_string(),
                size: WidgetSize::S2x2,
                pos: WidgetPosition { col: 0, row: 0 },
                title: "最近文档".to_string(),
                appearance: WidgetAppearance::default(),
                config: json!({ "limit": 6 }),
                spec: json!({ "primitive": "list" }),
            },
            CanvasWidget {
                id: "w_recent_chats".to_string(),
                provider: "builtin".to_string(),
                widget_type: "recent_chats".to_string(),
                size: WidgetSize::S2x1,
                pos: WidgetPosition { col: 2, row: 0 },
                title: "最近对话".to_string(),
                appearance: WidgetAppearance::default(),
                config: json!({ "limit": 5 }),
                spec: json!({ "primitive": "list" }),
            },
            CanvasWidget {
                id: "w_quick_actions".to_string(),
                provider: "builtin".to_string(),
                widget_type: "quick_actions".to_string(),
                size: WidgetSize::S2x1,
                pos: WidgetPosition { col: 2, row: 1 },
                title: "快捷操作".to_string(),
                appearance: WidgetAppearance::default(),
                config: json!({}),
                spec: json!({ "primitive": "actions" }),
            },
            CanvasWidget {
                id: "w_checklist".to_string(),
                provider: "builtin".to_string(),
                widget_type: "checklist".to_string(),
                size: WidgetSize::S4x1,
                pos: WidgetPosition { col: 0, row: 2 },
                title: "快捷清单".to_string(),
                appearance: WidgetAppearance::default(),
                config: json!({ "items": [] }),
                spec: json!({ "primitive": "checklist" }),
            },
        ],
    }
}

/// Pure snapshot of a canvas row's state used for CoW and Undo transition verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanvasRecordState {
    pub owner_user_id: Option<UserId>,
    pub revision: i64,
    pub layout: CanvasLayout,
    pub previous_layout: Option<CanvasLayout>,
}

/// Target write strategy derived by [`compute_update_transition`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CanvasWriteMode {
    /// Update the existing canvas row in place.
    UpdateInPlace,
    /// Copy-on-Write: fork a space baseline into a personal override for the caller.
    CopyOnWritePersonal,
    /// Admin-only: publish changes directly to the space baseline (`owner_user_id = None`).
    PublishSpaceBaseline,
}

/// Computed state transition for a canvas update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanvasUpdatePlan {
    pub mode: CanvasWriteMode,
    pub target_owner_user_id: Option<UserId>,
    pub new_layout: CanvasLayout,
    pub previous_layout: CanvasLayout,
    pub new_revision: i64,
}

/// Computes the deterministic CoW / publish / optimistic-lock transition for a canvas update.
pub fn compute_update_transition(
    existing: &CanvasRecordState,
    caller_user_id: UserId,
    is_space_admin: bool,
    publish_space_default: bool,
    expected_revision: Option<i64>,
    new_layout: CanvasLayout,
) -> Result<CanvasUpdatePlan, AppError> {
    validate_canvas_layout(&new_layout)?;

    if let Some(expected) = expected_revision
        && existing.revision != expected
    {
        return Err(AppError::Conflict(format!(
            "canvas revision conflict: expected {expected}, current is {}",
            existing.revision
        )));
    }

    if publish_space_default {
        if !is_space_admin {
            return Err(AppError::Forbidden(
                "publishing a space default canvas requires space admin or org admin role".into(),
            ));
        }
        return Ok(CanvasUpdatePlan {
            mode: CanvasWriteMode::PublishSpaceBaseline,
            target_owner_user_id: None,
            new_layout,
            previous_layout: existing.layout.clone(),
            new_revision: existing.revision + 1,
        });
    }

    match existing.owner_user_id {
        None => Ok(CanvasUpdatePlan {
            mode: CanvasWriteMode::CopyOnWritePersonal,
            target_owner_user_id: Some(caller_user_id),
            new_layout,
            previous_layout: existing.layout.clone(),
            new_revision: existing.revision + 1,
        }),
        Some(owner) if owner == caller_user_id => Ok(CanvasUpdatePlan {
            mode: CanvasWriteMode::UpdateInPlace,
            target_owner_user_id: Some(caller_user_id),
            new_layout,
            previous_layout: existing.layout.clone(),
            new_revision: existing.revision + 1,
        }),
        Some(_) => Err(AppError::Forbidden(
            "cannot modify another user's personal canvas".into(),
        )),
    }
}

/// Computes the deterministic single-step Undo transition by swapping `layout` and `previous_layout`.
pub fn compute_undo_transition(
    existing: &CanvasRecordState,
) -> Result<(CanvasLayout, CanvasLayout, i64), AppError> {
    let previous = existing.previous_layout.clone().ok_or_else(|| {
        AppError::BadRequest("no previous layout snapshot available to undo".into())
    })?;
    Ok((previous, existing.layout.clone(), existing.revision + 1))
}

/// PG17-backed Composable Widget Canvas service.
#[derive(Clone)]
pub struct CanvasService {
    db: DbPool,
    core: Arc<CoreServices>,
    kb: Arc<KbService>,
    chat: Arc<ChatService>,
    tables: Arc<TablesService>,
    wire: Arc<WireHub>,
}

impl std::fmt::Debug for CanvasService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CanvasService").finish_non_exhaustive()
    }
}

impl CanvasService {
    #[must_use]
    pub const fn new(
        db: DbPool,
        core: Arc<CoreServices>,
        kb: Arc<KbService>,
        chat: Arc<ChatService>,
        tables: Arc<TablesService>,
        wire: Arc<WireHub>,
    ) -> Self {
        Self {
            db,
            core,
            kb,
            chat,
            tables,
            wire,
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
        }

        Err(AppError::NotFound(
            "space baseline canvas not found after reset".into(),
        ))
    }

    /// Lists available builtin primitives, plugin-declared widgets, and space tables with fields.
    pub async fn list_sources(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<CanvasSourcesResponse, AppError> {
        self.core
            .spaces
            .require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;

        let builtins = builtin_widget_sources();

        // Discover plugin-declared widgets from connected Wire v2 manifests.
        let mut plugins = Vec::new();
        for (info, manifest) in self.wire.list_plugins_with_manifests().await {
            let Some(m) = manifest else {
                continue;
            };
            let localize = |map: &HashMap<String, String>, fallback: &str| -> String {
                map.get("zh")
                    .or_else(|| map.get("zh-CN"))
                    .or_else(|| map.get("en"))
                    .or_else(|| map.values().next())
                    .cloned()
                    .unwrap_or_else(|| fallback.to_string())
            };
            for decl in m.widgets {
                let supported_sizes: Vec<WidgetSize> = decl
                    .supported_sizes
                    .iter()
                    .filter_map(|s| {
                        serde_json::from_value::<WidgetSize>(Value::String(s.clone())).ok()
                    })
                    .collect();
                let default_size =
                    serde_json::from_value::<WidgetSize>(Value::String(decl.default_size.clone()))
                        .unwrap_or(WidgetSize::S2x1);
                let title = localize(&decl.title, &decl.id);
                let description = decl
                    .description
                    .as_ref()
                    .map(|map| localize(map, ""))
                    .unwrap_or_default();

                plugins.push(PluginWidgetSource {
                    plugin_id: info.plugin_id.clone(),
                    widget_type: decl.id,
                    primitive: WidgetPrimitive::Stat,
                    title,
                    description,
                    supported_sizes: if supported_sizes.is_empty() {
                        vec![default_size]
                    } else {
                        supported_sizes
                    },
                    default_size,
                    quick_actions: decl.quick_actions,
                    enabled: info.healthy,
                });
            }
        }

        // Discover structured tables in the space if `core.tables` is enabled.
        let mut tables = Vec::new();
        let tables_enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
            .await
            .unwrap_or(false);
        if tables_enabled
            && let Ok(table_list) = self.tables.list_tables(principal, Some(space_id)).await
        {
            for tbl in table_list {
                let fields = self
                    .tables
                    .list_fields(principal, tbl.id)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .map(|f| TableFieldSource {
                        key: f.key,
                        name: f.name,
                        field_type: f.field_type,
                    })
                    .collect();
                tables.push(TableWidgetSource {
                    table_id: tbl.id,
                    name: tbl.name,
                    slug: tbl.slug,
                    fields,
                });
            }
        }

        Ok(CanvasSourcesResponse {
            builtins,
            plugins,
            tables,
        })
    }

    /// Concurrently resolves live data for all widgets on a canvas (or a preview layout),
    /// isolating per-widget RBAC, plugin disablement, and runtime errors.
    pub async fn resolve_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
        req: ResolveCanvasRequest,
    ) -> Result<ResolveCanvasResponse, AppError> {
        let canvas = self.get_canvas(principal, canvas_id).await?;
        let layout = match req.layout {
            Some(preview) => {
                validate_canvas_layout(&preview)?;
                preview
            }
            None => canvas.layout,
        };

        let futures = layout
            .widgets
            .into_iter()
            .map(|widget| self.resolve_single_widget(principal, canvas.space_id, widget));
        let widgets = join_all(futures).await;

        Ok(ResolveCanvasResponse {
            canvas_id: canvas.id,
            revision: canvas.revision,
            widgets,
        })
    }

    async fn resolve_single_widget(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: CanvasWidget,
    ) -> ResolvedWidget {
        let widget_id = widget.id.clone();
        let title = widget.title.clone();

        if widget.provider != "builtin" {
            return self.resolve_plugin_widget(widget).await;
        }

        let res = match widget.widget_type.as_str() {
            "recent_docs" => self.resolve_recent_docs(principal, space_id, &widget).await,
            "recent_chats" => {
                self.resolve_recent_chats(principal, space_id, &widget)
                    .await
            }
            "pending_approvals" => {
                self.resolve_pending_approvals(principal, space_id, &widget)
                    .await
            }
            "quick_actions" => Ok(ResolvedWidget {
                widget_id: widget_id.clone(),
                status: ResolvedWidgetStatus::Ok,
                title: title.clone(),
                reason: None,
                spec: Some(json!({
                    "primitive": "actions",
                    "actions": [
                        { "id": "new_chat", "label": "新建对话", "href": format!("/spaces/{space_id}/chat") },
                        { "id": "new_doc", "label": "新建文档", "href": format!("/spaces/{space_id}/kb") },
                        { "id": "open_tables", "label": "多维表", "href": format!("/spaces/{space_id}/tables") }
                    ]
                })),
            }),
            "checklist" => {
                let items = widget
                    .config
                    .get("items")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                Ok(ResolvedWidget {
                    widget_id: widget_id.clone(),
                    status: ResolvedWidgetStatus::Ok,
                    title: title.clone(),
                    reason: None,
                    spec: Some(json!({
                        "primitive": "checklist",
                        "items": items
                    })),
                })
            }
            "table_metric" | "table_chart" | "table_list" => {
                self.resolve_table_widget(principal, space_id, &widget)
                    .await
            }
            _ => Ok(ResolvedWidget {
                widget_id: widget_id.clone(),
                status: ResolvedWidgetStatus::Ok,
                title: title.clone(),
                reason: None,
                spec: Some(if widget.spec.is_object() {
                    widget.spec
                } else {
                    json!({ "primitive": widget.widget_type })
                }),
            }),
        };

        match res {
            Ok(resolved) => resolved,
            Err(AppError::Forbidden(msg)) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Locked,
                title,
                reason: Some(msg),
                spec: None,
            },
            Err(AppError::NotFound(msg)) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Unavailable,
                title,
                reason: Some(msg),
                spec: None,
            },
            Err(err) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Error,
                title,
                reason: Some(err.to_string()),
                spec: None,
            },
        }
    }

    async fn resolve_recent_docs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_KB)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("knowledge base plugin is disabled in this space".into()),
                spec: None,
            });
        }
        let limit = widget
            .config
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(6)
            .clamp(1, 20) as usize;
        let docs = self
            .kb
            .list_documents(principal, Some(space_id), None)
            .await?;
        let items: Vec<Value> = docs
            .into_iter()
            .take(limit)
            .map(|doc| {
                json!({
                    "id": doc.id,
                    "title": doc.title,
                    "updated_at": doc.updated_at,
                    "href": format!("/spaces/{space_id}/kb/documents/{}", doc.id),
                })
            })
            .collect();
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "list",
                "items": items,
            })),
        })
    }

    async fn resolve_recent_chats(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("chat plugin is disabled in this space".into()),
                spec: None,
            });
        }
        let limit = widget
            .config
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(5)
            .clamp(1, 20) as usize;
        let convs = self
            .chat
            .list_conversations(principal, Some(space_id), None)
            .await?;
        let items: Vec<Value> = convs
            .into_iter()
            .take(limit)
            .map(|c| {
                json!({
                    "id": c.id,
                    "title": c.title,
                    "updated_at": c.updated_at,
                    "href": format!("/spaces/{space_id}/chat/{}", c.id),
                })
            })
            .collect();
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "list",
                "items": items,
            })),
        })
    }

    async fn resolve_pending_approvals(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let approvals = self
            .core
            .approvals
            .list_approvals(principal, Some(space_id), Some(ApprovalStatus::Pending))
            .await?;
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "stat",
                "value": approvals.len(),
                "label": "待审批",
            })),
        })
    }

    async fn resolve_table_widget(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("tables plugin is disabled in this space".into()),
                spec: None,
            });
        }

        let Some(table_id_raw) = widget.config.get("table_id").and_then(Value::as_str) else {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Error,
                title: widget.title.clone(),
                reason: Some("widget config is missing 'table_id'".into()),
                spec: None,
            });
        };
        let table_id = TableId::from_str(table_id_raw)
            .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;
        let summary = self.tables.get_table_summary(principal, table_id).await?;
        if summary.space_id != space_id {
            return Err(AppError::Forbidden(
                "table does not belong to this space".into(),
            ));
        }

        if widget.widget_type == "table_list" {
            let limit = widget
                .config
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(6)
                .clamp(1, 20);
            let res = self
                .tables
                .query_records(
                    principal,
                    table_id,
                    QueryRecordsRequest {
                        limit: Some(limit),
                        ..Default::default()
                    },
                )
                .await?;
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Ok,
                title: widget.title.clone(),
                reason: None,
                spec: Some(json!({
                    "primitive": "list",
                    "table_id": table_id,
                    "table_name": summary.name,
                    "total": res.total,
                    "records": res.records,
                })),
            });
        }

        let agg_req: TableAggregateRequest = widget
            .config
            .get("aggregate")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|err| AppError::BadRequest(format!("invalid aggregate config: {err}")))?
            .unwrap_or_default();
        let agg = self
            .tables
            .aggregate_table(principal, table_id, agg_req)
            .await?;
        let primitive = if widget.widget_type == "table_chart" {
            "chart"
        } else {
            "stat"
        };
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": primitive,
                "table_id": table_id,
                "table_name": summary.name,
                "total_groups": agg.total_groups,
                "rows": agg.rows,
            })),
        })
    }

    async fn resolve_plugin_widget(&self, widget: CanvasWidget) -> ResolvedWidget {
        let connected = self.wire.list_plugins_with_manifests().await;
        let Some((info, manifest)) = connected
            .into_iter()
            .find(|(info, _)| info.plugin_id == widget.provider)
        else {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!("plugin '{}' is not connected", widget.provider)),
                spec: None,
            };
        };

        if !info.healthy {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!(
                    "plugin '{}' is currently unhealthy",
                    widget.provider
                )),
                spec: None,
            };
        }

        let decl =
            manifest.and_then(|m| m.widgets.into_iter().find(|w| w.id == widget.widget_type));
        let Some(decl) = decl else {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!(
                    "plugin '{}' does not declare widget '{}'",
                    widget.provider, widget.widget_type
                )),
                spec: None,
            };
        };

        ResolvedWidget {
            widget_id: widget.id,
            status: ResolvedWidgetStatus::Ok,
            title: widget.title,
            reason: None,
            spec: Some(json!({
                "primitive": "stat",
                "render_mode": decl.render_mode,
                "plugin_id": info.plugin_id,
                "widget_type": decl.id,
                "data_endpoint": decl.data_endpoint,
                "quick_actions": decl.quick_actions,
                "config": widget.config,
            })),
        }
    }

    async fn is_space_admin(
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

    async fn ensure_default_home_canvas(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let layout_json = serde_json::to_value(default_home_layout())
            .map_err(|err| AppError::Internal(format!("failed serializing default home: {err}")))?;
        sqlx::query(
            "INSERT INTO widget_canvases \
             (org_id, space_id, scope_type, owner_user_id, table_id, slug, title, layout_json, revision, created_by, updated_by) \
             VALUES ($1, $2, 'home', NULL, NULL, $3, $4, $5, 1, $6, $6) \
             ON CONFLICT DO NOTHING",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(DEFAULT_HOME_SLUG)
        .bind(DEFAULT_HOME_TITLE)
        .bind(&layout_json)
        .bind(principal.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(db_err("failed initializing default home canvas"))?;
        Ok(())
    }

    async fn fetch_scoped_canvases(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        scope_type: CanvasScopeType,
        table_id: Option<TableId>,
        user_id: UserId,
    ) -> Result<Vec<CanvasRow>, AppError> {
        let sql = format!(
            "SELECT {CANVAS_COLS} FROM widget_canvases \
             WHERE org_id = $1 AND space_id = $2 AND scope_type = $3 \
               AND ($4::uuid IS NULL OR table_id = $4) \
               AND (owner_user_id IS NULL OR owner_user_id = $5) \
             ORDER BY slug ASC, created_at ASC"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(scope_type.as_str())
            .bind(table_id.map(|t| t.as_uuid()))
            .bind(user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(db_err("failed listing widget canvases"))?;
        rows.iter().map(row_to_canvas).collect()
    }

    async fn fetch_canvas_by_id(
        &self,
        org_id: OrgId,
        canvas_id: Uuid,
    ) -> Result<CanvasRow, AppError> {
        let sql =
            format!("SELECT {CANVAS_COLS} FROM widget_canvases WHERE id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(canvas_id)
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err("failed fetching widget canvas"))?;
        row.as_ref()
            .map(row_to_canvas)
            .transpose()?
            .ok_or_else(|| AppError::NotFound(format!("canvas '{canvas_id}' not found")))
    }

    async fn find_canvas_by_key(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        scope_type: CanvasScopeType,
        owner_user_id: Option<UserId>,
        table_id: Option<TableId>,
        slug: &str,
    ) -> Result<Option<CanvasRow>, AppError> {
        let sql = format!(
            "SELECT {CANVAS_COLS} FROM widget_canvases \
             WHERE org_id = $1 AND space_id = $2 AND scope_type = $3 \
               AND COALESCE(owner_user_id, '00000000-0000-0000-0000-000000000000'::uuid) = \
                   COALESCE($4::uuid, '00000000-0000-0000-0000-000000000000'::uuid) \
               AND COALESCE(table_id, '00000000-0000-0000-0000-000000000000'::uuid) = \
                   COALESCE($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid) \
               AND slug = $6"
        );
        let row = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(scope_type.as_str())
            .bind(owner_user_id.map(|u| u.as_uuid()))
            .bind(table_id.map(|t| t.as_uuid()))
            .bind(slug)
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err("failed looking up widget canvas by key"))?;
        row.as_ref().map(row_to_canvas).transpose()
    }
}

struct CanvasRow {
    id: Uuid,
    org_id: OrgId,
    space_id: SpaceId,
    scope_type: CanvasScopeType,
    owner_user_id: Option<UserId>,
    table_id: Option<TableId>,
    slug: String,
    title: String,
    layout: CanvasLayout,
    previous_layout: Option<CanvasLayout>,
    revision: i64,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl CanvasRow {
    fn into_summary(self) -> CanvasSummary {
        CanvasSummary {
            id: self.id,
            org_id: self.org_id,
            space_id: self.space_id,
            scope_type: self.scope_type,
            owner_user_id: self.owner_user_id,
            table_id: self.table_id,
            slug: self.slug,
            title: self.title,
            revision: self.revision,
            is_personal_override: self.owner_user_id.is_some(),
            can_undo: self.previous_layout.is_some(),
            layout: self.layout,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

fn db_err(context: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("{context}: {err}"))
}

fn row_to_canvas(row: &PgRow) -> Result<CanvasRow, AppError> {
    let scope_raw: String = row
        .try_get("scope_type")
        .map_err(|e| AppError::Internal(format!("invalid widget_canvases.scope_type: {e}")))?;
    let scope_type = match scope_raw.as_str() {
        "home" => CanvasScopeType::Home,
        "table_view" => CanvasScopeType::TableView,
        other => {
            return Err(AppError::Internal(format!(
                "unknown widget_canvases.scope_type '{other}'"
            )));
        }
    };
    let layout_raw: Value = row
        .try_get("layout_json")
        .map_err(|e| AppError::Internal(format!("invalid widget_canvases.layout_json: {e}")))?;
    let layout: CanvasLayout = serde_json::from_value(layout_raw)
        .map_err(|e| AppError::Internal(format!("corrupt widget_canvases.layout_json: {e}")))?;
    let prev_raw: Option<Value> = row.try_get("previous_layout_json").map_err(|e| {
        AppError::Internal(format!("invalid widget_canvases.previous_layout_json: {e}"))
    })?;
    let previous_layout = prev_raw
        .map(serde_json::from_value::<CanvasLayout>)
        .transpose()
        .map_err(|e| {
            AppError::Internal(format!("corrupt widget_canvases.previous_layout_json: {e}"))
        })?;

    Ok(CanvasRow {
        id: row
            .try_get("id")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.id: {e}")))?,
        org_id: OrgId::from_uuid(
            row.try_get("org_id")
                .map_err(|e| AppError::Internal(format!("invalid widget_canvases.org_id: {e}")))?,
        ),
        space_id: SpaceId::from_uuid(
            row.try_get("space_id").map_err(|e| {
                AppError::Internal(format!("invalid widget_canvases.space_id: {e}"))
            })?,
        ),
        scope_type,
        owner_user_id: row
            .try_get::<Option<Uuid>, _>("owner_user_id")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.owner_user_id: {e}")))?
            .map(UserId::from_uuid),
        table_id: row
            .try_get::<Option<Uuid>, _>("table_id")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.table_id: {e}")))?
            .map(TableId::from_uuid),
        slug: row
            .try_get("slug")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.slug: {e}")))?,
        title: row
            .try_get("title")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.title: {e}")))?,
        layout,
        previous_layout,
        revision: row
            .try_get("revision")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.revision: {e}")))?,
        created_at: row
            .try_get("created_at")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.created_at: {e}")))?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|e| AppError::Internal(format!("invalid widget_canvases.updated_at: {e}")))?,
    })
}

fn builtin_widget_sources() -> Vec<BuiltinWidgetSource> {
    vec![
        BuiltinWidgetSource {
            id: "recent_docs".to_string(),
            primitive: WidgetPrimitive::List,
            title: "最近文档".to_string(),
            description: "展示当前空间最近更新的知识库文档".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S2x2, WidgetSize::S4x1],
            default_size: WidgetSize::S2x2,
        },
        BuiltinWidgetSource {
            id: "recent_chats".to_string(),
            primitive: WidgetPrimitive::List,
            title: "最近对话".to_string(),
            description: "展示当前空间最近的 AI 对话列表".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S2x2],
            default_size: WidgetSize::S2x1,
        },
        BuiltinWidgetSource {
            id: "quick_actions".to_string(),
            primitive: WidgetPrimitive::Actions,
            title: "快捷操作".to_string(),
            description: "一键跳转新建对话、新建文档或打开多维表".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S4x1],
            default_size: WidgetSize::S2x1,
        },
        BuiltinWidgetSource {
            id: "checklist".to_string(),
            primitive: WidgetPrimitive::Checklist,
            title: "快捷清单".to_string(),
            description: "轻量待办与每日检查清单".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S2x2, WidgetSize::S4x1],
            default_size: WidgetSize::S4x1,
        },
        BuiltinWidgetSource {
            id: "pending_approvals".to_string(),
            primitive: WidgetPrimitive::Stat,
            title: "待审批计数".to_string(),
            description: "展示当前空间待人工审批的 HITL 请求数量".to_string(),
            supported_sizes: vec![WidgetSize::S1x1, WidgetSize::S2x1],
            default_size: WidgetSize::S1x1,
        },
        BuiltinWidgetSource {
            id: "table_metric".to_string(),
            primitive: WidgetPrimitive::Stat,
            title: "多维表指标卡".to_string(),
            description: "基于多维表聚合查询展示单值 KPI 指标".to_string(),
            supported_sizes: vec![WidgetSize::S1x1, WidgetSize::S2x1],
            default_size: WidgetSize::S1x1,
        },
        BuiltinWidgetSource {
            id: "table_chart".to_string(),
            primitive: WidgetPrimitive::Chart,
            title: "多维表图表".to_string(),
            description: "基于多维表分组聚合展示柱状图或趋势图".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S2x2, WidgetSize::S4x1],
            default_size: WidgetSize::S2x2,
        },
        BuiltinWidgetSource {
            id: "markdown_note".to_string(),
            primitive: WidgetPrimitive::Markdown,
            title: "便签公告".to_string(),
            description: "在桌面固定 Markdown 备忘录或团队公告".to_string(),
            supported_sizes: vec![WidgetSize::S2x1, WidgetSize::S2x2, WidgetSize::S4x1],
            default_size: WidgetSize::S2x1,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_home_layout_passes_validation_and_has_four_starter_widgets()
    -> Result<(), Box<dyn std::error::Error>> {
        let layout = default_home_layout();
        validate_canvas_layout(&layout)?;
        assert_eq!(layout.schema_version, 1);
        assert_eq!(layout.columns, 4);
        assert_eq!(layout.widgets.len(), 4);
        assert_eq!(layout.widgets[0].title, "最近文档");
        assert_eq!(layout.widgets[1].title, "最近对话");
        assert_eq!(layout.widgets[2].title, "快捷操作");
        assert_eq!(layout.widgets[3].title, "快捷清单");
        Ok(())
    }

    #[test]
    fn validate_canvas_layout_rejects_bad_schema_columns_overflow_and_primitive() {
        let mut bad_ver = default_home_layout();
        bad_ver.schema_version = 2;
        assert!(matches!(
            validate_canvas_layout(&bad_ver),
            Err(AppError::BadRequest(_))
        ));

        let mut bad_cols = default_home_layout();
        bad_cols.columns = 6;
        assert!(matches!(
            validate_canvas_layout(&bad_cols),
            Err(AppError::BadRequest(_))
        ));

        // 2x1 widget at col 3 overflows 4-column grid
        let mut overflow = default_home_layout();
        overflow.widgets[1].pos = WidgetPosition { col: 3, row: 0 };
        assert!(matches!(
            validate_canvas_layout(&overflow),
            Err(AppError::BadRequest(_))
        ));

        // Duplicate widget ID
        let mut dup = default_home_layout();
        dup.widgets[1].id = dup.widgets[0].id.clone();
        assert!(matches!(
            validate_canvas_layout(&dup),
            Err(AppError::BadRequest(_))
        ));

        // Invalid spec.primitive
        let mut bad_prim = default_home_layout();
        bad_prim.widgets[0].spec = json!({ "primitive": "arbitrary_js_eval" });
        assert!(matches!(
            validate_canvas_layout(&bad_prim),
            Err(AppError::BadRequest(_))
        ));

        // Unknown builtin widget_type
        let mut bad_type = default_home_layout();
        bad_type.widgets[0].widget_type = "evil_custom_html".to_string();
        assert!(matches!(
            validate_canvas_layout(&bad_type),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn cow_and_undo_transitions_enforce_isolation_optimistic_lock_and_rollback()
    -> Result<(), Box<dyn std::error::Error>> {
        let user_a = UserId::new();
        let user_b = UserId::new();
        let base_layout = default_home_layout();
        let mut modified_layout = base_layout.clone();
        modified_layout.widgets.pop();

        // 1. Editing space baseline as member triggers Copy-on-Write personal override
        let baseline_state = CanvasRecordState {
            owner_user_id: None,
            revision: 1,
            layout: base_layout.clone(),
            previous_layout: None,
        };
        let cow_plan = compute_update_transition(
            &baseline_state,
            user_a,
            false,
            false,
            Some(1),
            modified_layout.clone(),
        )?;
        assert_eq!(cow_plan.mode, CanvasWriteMode::CopyOnWritePersonal);
        assert_eq!(cow_plan.target_owner_user_id, Some(user_a));
        assert_eq!(cow_plan.new_revision, 2);
        assert_eq!(cow_plan.previous_layout, base_layout);

        // 2. Non-admin cannot publish space default
        assert!(matches!(
            compute_update_transition(
                &baseline_state,
                user_a,
                false,
                true,
                None,
                modified_layout.clone()
            ),
            Err(AppError::Forbidden(_))
        ));

        // 3. Admin can publish space default
        let pub_plan = compute_update_transition(
            &baseline_state,
            user_a,
            true,
            true,
            Some(1),
            modified_layout.clone(),
        )?;
        assert_eq!(pub_plan.mode, CanvasWriteMode::PublishSpaceBaseline);
        assert_eq!(pub_plan.target_owner_user_id, None);
        assert_eq!(pub_plan.new_revision, 2);

        // 4. Optimistic lock mismatch returns Conflict
        assert!(matches!(
            compute_update_transition(
                &baseline_state,
                user_a,
                false,
                false,
                Some(99),
                modified_layout.clone()
            ),
            Err(AppError::Conflict(_))
        ));

        // 5. Personal override cannot be edited by another user
        let personal_state = CanvasRecordState {
            owner_user_id: Some(user_a),
            revision: 2,
            layout: modified_layout.clone(),
            previous_layout: Some(base_layout.clone()),
        };
        assert!(matches!(
            compute_update_transition(
                &personal_state,
                user_b,
                true,
                false,
                None,
                base_layout.clone()
            ),
            Err(AppError::Forbidden(_))
        ));

        // 6. Undo swaps layout and previous_layout and bumps revision
        let (restored, next_prev, next_rev) = compute_undo_transition(&personal_state)?;
        assert_eq!(restored, base_layout);
        assert_eq!(next_prev, modified_layout);
        assert_eq!(next_rev, 3);

        // Undo fails when no previous_layout exists
        assert!(matches!(
            compute_undo_transition(&baseline_state),
            Err(AppError::BadRequest(_))
        ));

        Ok(())
    }
}
