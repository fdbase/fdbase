//! Plugin switch and state DTOs (org defaults and space-level overrides).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::SpaceId;

/// Canonical plugin identifier for the built-in Chat workbench module.
pub const CORE_PLUGIN_CHAT: &str = "core.chat";
/// Canonical plugin identifier for the built-in Bots & multi-agent collaboration module.
pub const CORE_PLUGIN_BOTS: &str = "core.bots";
/// Canonical plugin identifier for the built-in Unified Knowledge Workspace (tree, Markdown pages & files).
pub const CORE_PLUGIN_WORKSPACE: &str = "core.workspace";
/// Canonical plugin identifier for the built-in Tables module.
pub const CORE_PLUGIN_TABLES: &str = "core.tables";
/// Canonical plugin identifier for the built-in Meetings module.
pub const CORE_PLUGIN_MEETINGS: &str = "core.meetings";
/// Canonical plugin identifier for the built-in Workflows module.
pub const CORE_PLUGIN_WORKFLOWS: &str = "core.workflows";
/// Canonical plugin identifier for the built-in Calendar module.
pub const CORE_PLUGIN_CALENDAR: &str = "core.calendar";

/// Maps a built-in module ID (`"chat"`, `"bots"`, `"workspace"`, `"kb"`, `"tables"`,
/// `"meetings"`, `"workflows"`, `"calendar"`) to its canonical Core Plugin ID.
///
/// Note: `"kb"` document/file storage and APIs are governed under `core.workspace`.
#[must_use]
pub fn plugin_id_for_module(module_id: &str) -> Option<&'static str> {
    match module_id {
        "chat" => Some(CORE_PLUGIN_CHAT),
        "bots" => Some(CORE_PLUGIN_BOTS),
        "workspace" | "kb" => Some(CORE_PLUGIN_WORKSPACE),
        "tables" => Some(CORE_PLUGIN_TABLES),
        "meetings" => Some(CORE_PLUGIN_MEETINGS),
        "workflows" => Some(CORE_PLUGIN_WORKFLOWS),
        "calendar" => Some(CORE_PLUGIN_CALENDAR),
        _ => None,
    }
}

/// Maps a canonical core plugin ID (`"core.chat"`, `"core.bots"`, `"core.workspace"`,
/// `"core.tables"`, `"core.meetings"`, `"core.workflows"`, `"core.calendar"`) to its module ID.
#[must_use]
pub fn module_id_for_plugin(plugin_id: &str) -> Option<&'static str> {
    match plugin_id {
        CORE_PLUGIN_CHAT => Some("chat"),
        CORE_PLUGIN_BOTS => Some("bots"),
        CORE_PLUGIN_WORKSPACE => Some("workspace"),
        CORE_PLUGIN_TABLES => Some("tables"),
        CORE_PLUGIN_MEETINGS => Some("meetings"),
        CORE_PLUGIN_WORKFLOWS => Some("workflows"),
        CORE_PLUGIN_CALENDAR => Some("calendar"),
        _ => None,
    }
}

/// Effective plugin switch state combining default, org-level setting, and optional space override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginSummary {
    pub id: String,
    pub module_id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub default_enabled: bool,
    pub org_enabled: bool,
    pub space_override: Option<bool>,
    pub enabled: bool,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Response listing effective plugin states for an organization or a specific space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginListResponse {
    pub space_id: Option<SpaceId>,
    pub plugins: Vec<PluginSummary>,
}

/// Request to update a plugin's org-level state or space-level override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdatePluginStateRequest {
    pub plugin_id: String,
    pub space_id: Option<SpaceId>,
    pub enabled: Option<bool>,
}
