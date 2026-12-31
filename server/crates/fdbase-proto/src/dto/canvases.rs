//! Composable Widget Canvas DTOs (ADR-0004 Phase 1).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::dto::ext_catalog::PluginWidgetQuickActions;
use crate::{FieldType, OrgId, SpaceId, TableId, UserId};

/// Scope type of a persisted widget canvas (`home` desktop or `table_view` dashboard).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CanvasScopeType {
    Home,
    TableView,
}

impl CanvasScopeType {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Home => "home",
            Self::TableView => "table_view",
        }
    }
}

/// Discrete Bento grid cell size on the 4-column desktop grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub enum WidgetSize {
    #[serde(rename = "1x1")]
    S1x1,
    #[serde(rename = "2x1")]
    S2x1,
    #[serde(rename = "1x2")]
    S1x2,
    #[serde(rename = "2x2")]
    S2x2,
    #[serde(rename = "4x1")]
    S4x1,
}

impl WidgetSize {
    #[must_use]
    pub const fn cols(&self) -> u32 {
        match self {
            Self::S1x1 | Self::S1x2 => 1,
            Self::S2x1 | Self::S2x2 => 2,
            Self::S4x1 => 4,
        }
    }

    #[must_use]
    pub const fn rows(&self) -> u32 {
        match self {
            Self::S1x1 | Self::S2x1 | Self::S4x1 => 1,
            Self::S1x2 | Self::S2x2 => 2,
        }
    }

    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::S1x1 => "1x1",
            Self::S2x1 => "2x1",
            Self::S1x2 => "1x2",
            Self::S2x2 => "2x2",
            Self::S4x1 => "4x1",
        }
    }
}

/// Controlled card surface token (ADR-0004 §3.3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WidgetSurface {
    #[default]
    Default,
    Inverted,
}

/// Controlled card accent token (ADR-0004 §3.3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WidgetAccent {
    #[default]
    Neutral,
    Brand,
    Warning,
}

/// Controlled card density token (ADR-0004 §3.3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WidgetDensity {
    #[default]
    Comfortable,
    Compact,
}

/// Controlled appearance tokens for a widget card.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WidgetAppearance {
    #[serde(default)]
    pub surface: WidgetSurface,
    #[serde(default)]
    pub accent: WidgetAccent,
    #[serde(default)]
    pub density: WidgetDensity,
}

/// Discrete 4-column grid coordinates for a widget card.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WidgetPosition {
    pub col: u32,
    pub row: u32,
}

/// Standard zero-business widget primitive (ADR-0004 §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WidgetPrimitive {
    Stat,
    StatGrid,
    Countdown,
    Progress,
    Chart,
    Calendar,
    List,
    Checklist,
    Actions,
    Markdown,
    Split,
    Tabs,
}

impl WidgetPrimitive {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Stat => "stat",
            Self::StatGrid => "stat_grid",
            Self::Countdown => "countdown",
            Self::Progress => "progress",
            Self::Chart => "chart",
            Self::Calendar => "calendar",
            Self::List => "list",
            Self::Checklist => "checklist",
            Self::Actions => "actions",
            Self::Markdown => "markdown",
            Self::Split => "split",
            Self::Tabs => "tabs",
        }
    }
}

/// Single widget instance placed on a 4-column Bento canvas.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CanvasWidget {
    pub id: String,
    pub provider: String,
    pub widget_type: String,
    pub size: WidgetSize,
    #[serde(default)]
    pub pos: WidgetPosition,
    pub title: String,
    #[serde(default)]
    pub appearance: WidgetAppearance,
    #[serde(default)]
    pub config: Value,
    #[serde(default)]
    pub spec: Value,
}

/// Top-level layout JSON document stored inside `widget_canvases.layout_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CanvasLayout {
    pub schema_version: u32,
    pub columns: u32,
    #[serde(default)]
    pub widgets: Vec<CanvasWidget>,
}

/// Summary representation of a canvas returned in `GET /api/v1/canvases`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CanvasSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub scope_type: CanvasScopeType,
    pub owner_user_id: Option<UserId>,
    pub table_id: Option<TableId>,
    pub slug: String,
    pub title: String,
    pub revision: i64,
    pub is_personal_override: bool,
    pub can_undo: bool,
    pub layout: CanvasLayout,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// List response returned by `GET /api/v1/canvases`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ListCanvasesResponse {
    pub canvases: Vec<CanvasSummary>,
}

/// Request body for `PUT /api/v1/canvases/{canvas_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateCanvasRequest {
    #[serde(default)]
    pub title: Option<String>,
    pub layout: CanvasLayout,
    #[serde(default)]
    pub expected_revision: Option<i64>,
    #[serde(default)]
    pub publish_space_default: Option<bool>,
}

/// Builtin zero-business primitive metadata entry in `GET /api/v1/canvases/sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BuiltinWidgetSource {
    pub id: String,
    pub primitive: WidgetPrimitive,
    pub title: String,
    pub description: String,
    pub supported_sizes: Vec<WidgetSize>,
    pub default_size: WidgetSize,
}

/// Plugin-contributed widget metadata entry in `GET /api/v1/canvases/sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginWidgetSource {
    pub plugin_id: String,
    pub widget_type: String,
    pub primitive: WidgetPrimitive,
    pub title: String,
    pub description: String,
    pub supported_sizes: Vec<WidgetSize>,
    pub default_size: WidgetSize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_actions: Option<PluginWidgetQuickActions>,
    pub enabled: bool,
}

/// Lightweight field descriptor for a table source in `GET /api/v1/canvases/sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableFieldSource {
    pub key: String,
    pub name: String,
    pub field_type: FieldType,
}

/// Table data source entry in `GET /api/v1/canvases/sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableWidgetSource {
    pub table_id: TableId,
    pub name: String,
    pub slug: String,
    pub fields: Vec<TableFieldSource>,
}

/// Response returned by `GET /api/v1/canvases/sources?space_id=...`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CanvasSourcesResponse {
    pub builtins: Vec<BuiltinWidgetSource>,
    pub plugins: Vec<PluginWidgetSource>,
    pub tables: Vec<TableWidgetSource>,
}

/// Optional request body for `POST /api/v1/canvases/{canvas_id}/resolve`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ResolveCanvasRequest {
    #[serde(default)]
    pub layout: Option<CanvasLayout>,
}

/// Per-widget resolution status isolating permission, plugin disablement, and runtime errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResolvedWidgetStatus {
    Ok,
    Locked,
    Unavailable,
    Error,
}

/// Single resolved widget payload inside [`ResolveCanvasResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ResolvedWidget {
    pub widget_id: String,
    pub status: ResolvedWidgetStatus,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spec: Option<Value>,
}

/// Batch resolution response returned by `POST /api/v1/canvases/{canvas_id}/resolve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ResolveCanvasResponse {
    pub canvas_id: Uuid,
    pub revision: i64,
    pub widgets: Vec<ResolvedWidget>,
}
