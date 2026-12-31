//! Layout validation, starter templates, and deterministic CoW/Undo transition logic
//! for Composable Widget Canvases (ADR-0004 Phase 1).

use std::collections::HashSet;

use fdbase_proto::dto::canvases::{
    BuiltinWidgetSource, CanvasLayout, CanvasWidget, PluginWidgetSource, WidgetAppearance,
    WidgetPosition, WidgetPrimitive, WidgetSize,
};
use fdbase_proto::dto::ext_catalog::PluginWidgetQuickActions;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_PROJECTS,
    CORE_PLUGIN_WORKFLOWS,
};
use fdbase_proto::{AppError, TableId, UserId};
use serde_json::json;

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

/// Default slug for a multi-dimensional table's dashboard (`table_view`) canvas.
pub const DEFAULT_TABLE_VIEW_SLUG: &str = "dashboard";

/// Canonical provider identifier for the MemoryHub core widget.
pub const CORE_PLUGIN_MEMORY: &str = "core.memory";

/// Canonical provider identifier for the L1 team usage core widget.
pub const CORE_PLUGIN_USAGE: &str = "core.usage";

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
    "calendar_schedule",
    "bot_triggers",
    "bot_team_tasks",
    "workflow_runs",
    "project_progress",
    "recent_meetings",
    "pinned_memories",
    "team_usage",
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

/// Static descriptor for a Core Plugin declarative home widget.
#[derive(Debug, Clone, Copy)]
pub(super) struct CorePluginWidgetSpec {
    pub plugin_id: &'static str,
    pub widget_type: &'static str,
    pub primitive: WidgetPrimitive,
    pub title: &'static str,
    pub description: &'static str,
    pub supported_sizes: &'static [WidgetSize],
    pub default_size: WidgetSize,
    pub open_route: Option<&'static str>,
    pub create_command: Option<&'static str>,
}

/// Catalog of all 8 Core Plugin declarative home widgets covering 7 high-frequency modules.
pub(super) const CORE_PLUGIN_WIDGET_SPECS: &[CorePluginWidgetSpec] = &[
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_CALENDAR,
        widget_type: "calendar_schedule",
        primitive: WidgetPrimitive::Calendar,
        title: "日程日历",
        description: "展示当月日程标记与今明日程安排，宽卡自动切换左列表右月历",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1, WidgetSize::S2x2],
        default_size: WidgetSize::S2x1,
        open_route: Some("calendar"),
        create_command: Some("calendar.create_event"),
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_BOTS,
        widget_type: "bot_triggers",
        primitive: WidgetPrimitive::List,
        title: "Bot 定时触发器",
        description: "查看当前空间自主值守触发器的启用状态、调度摘要与最近运行状态",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1],
        default_size: WidgetSize::S1x1,
        open_route: Some("bots"),
        create_command: None,
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_BOTS,
        widget_type: "bot_team_tasks",
        primitive: WidgetPrimitive::List,
        title: "Bot 团队任务",
        description: "追踪当前空间多智能体协作委派任务与团队动态",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1],
        default_size: WidgetSize::S1x1,
        open_route: Some("bots"),
        create_command: None,
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_WORKFLOWS,
        widget_type: "workflow_runs",
        primitive: WidgetPrimitive::List,
        title: "工作流运行记录",
        description: "展示当前空间工作流近期运行状态、步骤进度与触发时间",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1],
        default_size: WidgetSize::S1x1,
        open_route: Some("workflows"),
        create_command: None,
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_PROJECTS,
        widget_type: "project_progress",
        primitive: WidgetPrimitive::Progress,
        title: "项目进度",
        description: "汇总当前空间活跃项目及任务完成度，宽卡同步展示项目清单",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1, WidgetSize::S2x2],
        default_size: WidgetSize::S1x1,
        open_route: Some("projects"),
        create_command: Some("projects.create_task"),
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_MEETINGS,
        widget_type: "recent_meetings",
        primitive: WidgetPrimitive::List,
        title: "近期会议",
        description: "查看当前空间近期会议记录、转写摘要与待办行动项数量",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1],
        default_size: WidgetSize::S1x1,
        open_route: Some("meetings"),
        create_command: None,
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_MEMORY,
        widget_type: "pinned_memories",
        primitive: WidgetPrimitive::List,
        title: "置顶记忆",
        description: "展示当前空间 MemoryHub 置顶及最新有效记忆条目",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1],
        default_size: WidgetSize::S1x1,
        open_route: Some("memory"),
        create_command: None,
    },
    CorePluginWidgetSpec {
        plugin_id: CORE_PLUGIN_USAGE,
        widget_type: "team_usage",
        primitive: WidgetPrimitive::Tabs,
        title: "团队用量统计",
        description: "仅管理员可见的组织/空间模型用量排行与活动概览统计",
        supported_sizes: &[WidgetSize::S1x1, WidgetSize::S2x1, WidgetSize::S2x2],
        default_size: WidgetSize::S1x1,
        open_route: Some("settings"),
        create_command: None,
    },
];

/// Builds [`PluginWidgetSource`] entries for all 8 Core Plugin widgets given a per-plugin
/// enabled resolver closure.
pub(super) fn core_plugin_widget_sources<F>(mut is_enabled: F) -> Vec<PluginWidgetSource>
where
    F: FnMut(&str) -> bool,
{
    CORE_PLUGIN_WIDGET_SPECS
        .iter()
        .map(|spec| PluginWidgetSource {
            plugin_id: spec.plugin_id.to_string(),
            widget_type: spec.widget_type.to_string(),
            primitive: spec.primitive,
            title: spec.title.to_string(),
            description: spec.description.to_string(),
            supported_sizes: spec.supported_sizes.to_vec(),
            default_size: spec.default_size,
            quick_actions: Some(PluginWidgetQuickActions {
                create_command: spec.create_command.map(str::to_string),
                open_route: spec.open_route.map(str::to_string),
            }),
            enabled: is_enabled(spec.plugin_id),
        })
        .collect()
}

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
        if CORE_PLUGIN_WIDGET_SPECS
            .iter()
            .any(|spec| spec.plugin_id == provider)
            && !CORE_PLUGIN_WIDGET_SPECS
                .iter()
                .any(|spec| spec.plugin_id == provider && spec.widget_type == wtype)
        {
            return Err(AppError::BadRequest(format!(
                "unknown widget_type '{wtype}' for core plugin '{provider}' on widget '{id}'"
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

/// Synthesizes the default starter dashboard layout for a `table_view` canvas scoped to `table_id`.
#[must_use]
pub fn default_table_view_layout(table_id: TableId, table_name: &str) -> CanvasLayout {
    let trimmed = table_name.trim();
    let prefix: String = if trimmed.is_empty() {
        "数据表".to_string()
    } else {
        trimmed.chars().take(48).collect()
    };
    CanvasLayout {
        schema_version: CANVAS_SCHEMA_VERSION,
        columns: CANVAS_COLUMNS,
        widgets: vec![
            CanvasWidget {
                id: "w_table_metric".to_string(),
                provider: "builtin".to_string(),
                widget_type: "table_metric".to_string(),
                size: WidgetSize::S2x1,
                pos: WidgetPosition { col: 0, row: 0 },
                title: format!("{prefix} · 指标汇总"),
                appearance: WidgetAppearance::default(),
                config: json!({ "table_id": table_id }),
                spec: json!({ "primitive": "stat" }),
            },
            CanvasWidget {
                id: "w_table_list".to_string(),
                provider: "builtin".to_string(),
                widget_type: "table_list".to_string(),
                size: WidgetSize::S2x1,
                pos: WidgetPosition { col: 2, row: 0 },
                title: format!("{prefix} · 最新记录"),
                appearance: WidgetAppearance::default(),
                config: json!({ "table_id": table_id, "limit": 6 }),
                spec: json!({ "primitive": "list" }),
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

pub(super) fn builtin_widget_sources() -> Vec<BuiltinWidgetSource> {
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

    #[test]
    fn all_eight_core_plugin_widgets_pass_validation_and_appear_in_sources()
    -> Result<(), Box<dyn std::error::Error>> {
        let sources = core_plugin_widget_sources(|plugin_id| plugin_id != CORE_PLUGIN_MEETINGS);
        assert_eq!(sources.len(), 8);

        let expected_types = [
            "calendar_schedule",
            "bot_triggers",
            "bot_team_tasks",
            "workflow_runs",
            "project_progress",
            "recent_meetings",
            "pinned_memories",
            "team_usage",
        ];
        for expected in expected_types {
            assert!(
                sources.iter().any(|s| s.widget_type == expected),
                "missing core plugin widget source '{expected}'"
            );
        }

        let meetings_source = sources
            .iter()
            .find(|s| s.widget_type == "recent_meetings")
            .ok_or("recent_meetings source missing")?;
        assert!(!meetings_source.enabled);

        // All 8 core plugin widgets validate cleanly with their canonical provider.
        let widgets: Vec<CanvasWidget> = sources
            .iter()
            .enumerate()
            .map(|(idx, src)| CanvasWidget {
                id: format!("w_core_{idx}"),
                provider: src.plugin_id.clone(),
                widget_type: src.widget_type.clone(),
                size: src.default_size,
                pos: WidgetPosition {
                    col: 0,
                    row: u32::try_from(idx).unwrap_or(0),
                },
                title: src.title.clone(),
                appearance: WidgetAppearance::default(),
                config: json!({}),
                spec: json!({ "primitive": src.primitive }),
            })
            .collect();
        let layout = CanvasLayout {
            schema_version: CANVAS_SCHEMA_VERSION,
            columns: CANVAS_COLUMNS,
            widgets,
        };
        validate_canvas_layout(&layout)?;

        // Invalid widget_type for a known core plugin provider is rejected.
        let mut invalid = layout;
        invalid.widgets[0].widget_type = "nonexistent_calendar_widget".to_string();
        assert!(matches!(
            validate_canvas_layout(&invalid),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }
}
