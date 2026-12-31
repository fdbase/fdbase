//! PG17 persistence helpers and row mapping for Composable Widget Canvases.

use chrono::{DateTime, Utc};
use fdbase_proto::dto::canvases::{CanvasLayout, CanvasScopeType, CanvasSummary};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, TableId, UserId};
use serde_json::Value;
use sqlx::Row;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use super::CanvasService;
use super::validation::{
    DEFAULT_HOME_SLUG, DEFAULT_HOME_TITLE, DEFAULT_TABLE_VIEW_SLUG, default_home_layout,
    default_table_view_layout,
};

pub(super) const CANVAS_COLS: &str = "id, org_id, space_id, scope_type, owner_user_id, table_id, slug, title, layout_json, previous_layout_json, revision, created_by, updated_by, created_at, updated_at";

pub(super) struct CanvasRow {
    pub(super) id: Uuid,
    pub(super) org_id: OrgId,
    pub(super) space_id: SpaceId,
    pub(super) scope_type: CanvasScopeType,
    pub(super) owner_user_id: Option<UserId>,
    pub(super) table_id: Option<TableId>,
    pub(super) slug: String,
    pub(super) title: String,
    pub(super) layout: CanvasLayout,
    pub(super) previous_layout: Option<CanvasLayout>,
    pub(super) revision: i64,
    pub(super) created_at: DateTime<Utc>,
    pub(super) updated_at: DateTime<Utc>,
}

impl CanvasRow {
    pub(super) fn into_summary(self) -> CanvasSummary {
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

pub(super) fn db_err(context: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("{context}: {err}"))
}

pub(super) fn row_to_canvas(row: &PgRow) -> Result<CanvasRow, AppError> {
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

impl CanvasService {
    pub(super) async fn ensure_default_home_canvas(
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

    pub(super) async fn ensure_default_table_view_canvas(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        table_id: TableId,
        table_name: &str,
    ) -> Result<(), AppError> {
        let layout_json = serde_json::to_value(default_table_view_layout(table_id, table_name))
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed serializing default table_view canvas: {err}"
                ))
            })?;
        let trimmed = table_name.trim();
        let title = if trimmed.is_empty() {
            "仪表盘".to_string()
        } else {
            let short: String = trimmed.chars().take(80).collect();
            format!("{short} · 仪表盘")
        };
        sqlx::query(
            "INSERT INTO widget_canvases \
             (org_id, space_id, scope_type, owner_user_id, table_id, slug, title, layout_json, revision, created_by, updated_by) \
             VALUES ($1, $2, 'table_view', NULL, $3, $4, $5, $6, 1, $7, $7) \
             ON CONFLICT DO NOTHING",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(table_id.as_uuid())
        .bind(DEFAULT_TABLE_VIEW_SLUG)
        .bind(&title)
        .bind(&layout_json)
        .bind(principal.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(db_err("failed initializing default table_view canvas"))?;
        Ok(())
    }

    pub(super) async fn fetch_scoped_canvases(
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

    pub(super) async fn fetch_canvas_by_id(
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

    pub(super) async fn find_canvas_by_key(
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
