//! Plugin switch and state DTOs (org defaults and space-level overrides).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::SpaceId;

/// Canonical plugin identifier for the built-in Chat module.
pub const CORE_PLUGIN_CHAT: &str = "core.chat";
/// Canonical plugin identifier for the built-in Unified Knowledge Workspace container.
pub const CORE_PLUGIN_WORKSPACE: &str = "core.workspace";
/// Canonical plugin identifier for the built-in Knowledge Base module.
pub const CORE_PLUGIN_KB: &str = "core.kb";
/// Canonical plugin identifier for the built-in Tables module.
pub const CORE_PLUGIN_TABLES: &str = "core.tables";
/// Canonical plugin identifier for the built-in Calendar module.
pub const CORE_PLUGIN_CALENDAR: &str = "core.calendar";
/// Canonical plugin identifier for the built-in Meetings module.
pub const CORE_PLUGIN_MEETINGS: &str = "core.meetings";
/// Canonical plugin identifier for the built-in Projects module.
pub const CORE_PLUGIN_PROJECTS: &str = "core.projects";
/// Canonical plugin identifier for the built-in Collaboration module.
pub const CORE_PLUGIN_COLLAB: &str = "core.collab";
/// Canonical plugin identifier for the built-in Document Refinery module.
pub const CORE_PLUGIN_REFINERY: &str = "core.refinery";
/// Canonical plugin identifier for the built-in Git Knowledge Base sync module.
pub const CORE_PLUGIN_GITKB: &str = "core.gitkb";
/// Canonical plugin identifier for the built-in Workflows module.
pub const CORE_PLUGIN_WORKFLOWS: &str = "core.workflows";
/// Canonical plugin identifier for the built-in Ontology module.
pub const CORE_PLUGIN_ONTOLOGY: &str = "core.ontology";
/// Canonical plugin identifier for the built-in Connectors module.
pub const CORE_PLUGIN_CONNECTORS: &str = "core.connectors";
/// Canonical plugin identifier for the built-in Channels module.
pub const CORE_PLUGIN_CHANNELS: &str = "core.channels";
/// Canonical plugin identifier for the built-in Developer Studio module.
pub const CORE_PLUGIN_DEVSTUDIO: &str = "core.devstudio";
/// Canonical plugin identifier for the built-in Bots & multi-agent collaboration module.
pub const CORE_PLUGIN_BOTS: &str = "core.bots";
/// Canonical plugin identifier for the optional background Memory Dreamer module (ADR-0006).
pub const CORE_PLUGIN_MEMORY_DREAMER: &str = "core.memory_dreamer";

/// Maps a built-in module ID (`"chat"`, `"kb"`, `"tables"`, `"calendar"`, `"meetings"`,
/// `"projects"`, `"collab"`, `"refinery"`, `"gitkb"`, `"workflows"`, `"ontology"`,
/// `"connectors"`, `"channels"`, `"devstudio"`) to its canonical plugin ID.
#[must_use]
pub fn plugin_id_for_module(module_id: &str) -> Option<&'static str> {
    match module_id {
        "chat" => Some(CORE_PLUGIN_CHAT),
        "workspace" => Some(CORE_PLUGIN_WORKSPACE),
        "kb" => Some(CORE_PLUGIN_KB),
        "tables" => Some(CORE_PLUGIN_TABLES),
        "calendar" => Some(CORE_PLUGIN_CALENDAR),
        "meetings" => Some(CORE_PLUGIN_MEETINGS),
        "projects" => Some(CORE_PLUGIN_PROJECTS),
        "collab" => Some(CORE_PLUGIN_COLLAB),
        "refinery" => Some(CORE_PLUGIN_REFINERY),
        "gitkb" => Some(CORE_PLUGIN_GITKB),
        "workflows" => Some(CORE_PLUGIN_WORKFLOWS),
        "ontology" => Some(CORE_PLUGIN_ONTOLOGY),
        "connectors" => Some(CORE_PLUGIN_CONNECTORS),
        "channels" => Some(CORE_PLUGIN_CHANNELS),
        "devstudio" => Some(CORE_PLUGIN_DEVSTUDIO),
        "bots" => Some(CORE_PLUGIN_BOTS),
        "memory_dreamer" => Some(CORE_PLUGIN_MEMORY_DREAMER),
        _ => None,
    }
}

/// Maps a canonical core plugin ID (`"core.chat"`, `"core.kb"`, `"core.tables"`,
/// `"core.calendar"`, `"core.meetings"`, `"core.projects"`, `"core.collab"`,
/// `"core.refinery"`, `"core.gitkb"`, `"core.workflows"`, `"core.ontology"`,
/// `"core.connectors"`, `"core.channels"`, `"core.devstudio"`) to its module ID.
#[must_use]
pub fn module_id_for_plugin(plugin_id: &str) -> Option<&'static str> {
    match plugin_id {
        CORE_PLUGIN_CHAT => Some("chat"),
        CORE_PLUGIN_WORKSPACE => Some("workspace"),
        CORE_PLUGIN_KB => Some("kb"),
        CORE_PLUGIN_TABLES => Some("tables"),
        CORE_PLUGIN_CALENDAR => Some("calendar"),
        CORE_PLUGIN_MEETINGS => Some("meetings"),
        CORE_PLUGIN_PROJECTS => Some("projects"),
        CORE_PLUGIN_COLLAB => Some("collab"),
        CORE_PLUGIN_REFINERY => Some("refinery"),
        CORE_PLUGIN_GITKB => Some("gitkb"),
        CORE_PLUGIN_WORKFLOWS => Some("workflows"),
        CORE_PLUGIN_ONTOLOGY => Some("ontology"),
        CORE_PLUGIN_CONNECTORS => Some("connectors"),
        CORE_PLUGIN_CHANNELS => Some("channels"),
        CORE_PLUGIN_DEVSTUDIO => Some("devstudio"),
        CORE_PLUGIN_BOTS => Some("bots"),
        CORE_PLUGIN_MEMORY_DREAMER => Some("memory_dreamer"),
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
