//! Plugin switch and state DTOs (org defaults, space-level overrides, and ADR-0008 two-layer
//! parent-child hierarchy).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::SpaceId;

/// Canonical plugin identifier for the built-in Chat / Unified AI Hub parent container.
pub const CORE_PLUGIN_CHAT: &str = "core.chat";
/// ADR-0008 alias for the Unified AI Hub parent container (`core.chat`).
pub const CORE_PLUGIN_AGENT: &str = "core.agent";
/// Canonical plugin identifier for the built-in Bots child plugin (under `core.chat` / `core.agent`).
pub const CORE_PLUGIN_BOTS: &str = "core.bots";
/// ADR-0008 alias for the Bots child plugin (`core.bots`).
pub const CORE_PLUGIN_AGENT_BOTS: &str = "core.agent.bots";
/// Canonical plugin identifier for the built-in Workflows child plugin (under `core.chat` / `core.agent`).
pub const CORE_PLUGIN_WORKFLOWS: &str = "core.workflows";
/// ADR-0008 alias for the Workflows child plugin (`core.workflows`).
pub const CORE_PLUGIN_AGENT_WORKFLOWS: &str = "core.agent.workflows";
/// Canonical plugin identifier for the built-in Local Compute / Harness child plugin (under `core.chat` / `core.agent`).
pub const CORE_PLUGIN_AGENT_HARNESS: &str = "core.agent.harness";
/// Canonical plugin identifier for the built-in Unified Knowledge Workspace parent container.
pub const CORE_PLUGIN_WORKSPACE: &str = "core.workspace";
/// Canonical plugin identifier for the built-in Tables child plugin (under `core.workspace`).
pub const CORE_PLUGIN_TABLES: &str = "core.tables";
/// Canonical plugin identifier for the built-in Meetings child plugin (under `core.workspace`).
pub const CORE_PLUGIN_MEETINGS: &str = "core.meetings";
/// Canonical plugin identifier for the built-in Calendar child plugin (under `core.workspace`).
pub const CORE_PLUGIN_CALENDAR: &str = "core.calendar";

/// Normalizes an ADR-0008 plugin alias (`core.agent`, `core.agent.bots`, `core.agent.workflows`)
/// to its canonical runtime/storage plugin ID (`core.chat`, `core.bots`, `core.workflows`).
///
/// Unknown or already-canonical plugin IDs are returned unchanged.
#[must_use]
pub fn normalize_core_plugin_id(plugin_id: &str) -> &str {
    match plugin_id {
        CORE_PLUGIN_AGENT => CORE_PLUGIN_CHAT,
        CORE_PLUGIN_AGENT_BOTS => CORE_PLUGIN_BOTS,
        CORE_PLUGIN_AGENT_WORKFLOWS => CORE_PLUGIN_WORKFLOWS,
        other => other,
    }
}

/// Maps a legacy/canonical AI plugin ID (`core.chat`, `core.bots`, `core.workflows`) to its
/// ADR-0008 hierarchical alias (`core.agent`, `core.agent.bots`, `core.agent.workflows`).
///
/// Together with [`normalize_core_plugin_id`], this provides bidirectional alias normalization
/// without breaking existing `plugin_states` rows, API callers, or migrations.
#[must_use]
pub fn adr0008_plugin_id(plugin_id: &str) -> &str {
    match plugin_id {
        CORE_PLUGIN_CHAT => CORE_PLUGIN_AGENT,
        CORE_PLUGIN_BOTS => CORE_PLUGIN_AGENT_BOTS,
        CORE_PLUGIN_WORKFLOWS => CORE_PLUGIN_AGENT_WORKFLOWS,
        other => other,
    }
}

/// Returns all equivalent known IDs (canonical + ADR-0008 alias) for a Core Plugin.
///
/// Returns an empty slice for non-core or unknown plugin IDs.
#[must_use]
pub fn core_plugin_aliases(plugin_id: &str) -> &'static [&'static str] {
    match normalize_core_plugin_id(plugin_id) {
        CORE_PLUGIN_CHAT => &[CORE_PLUGIN_CHAT, CORE_PLUGIN_AGENT],
        CORE_PLUGIN_BOTS => &[CORE_PLUGIN_BOTS, CORE_PLUGIN_AGENT_BOTS],
        CORE_PLUGIN_WORKFLOWS => &[CORE_PLUGIN_WORKFLOWS, CORE_PLUGIN_AGENT_WORKFLOWS],
        CORE_PLUGIN_AGENT_HARNESS => &[CORE_PLUGIN_AGENT_HARNESS],
        CORE_PLUGIN_WORKSPACE => &[CORE_PLUGIN_WORKSPACE],
        CORE_PLUGIN_TABLES => &[CORE_PLUGIN_TABLES],
        CORE_PLUGIN_MEETINGS => &[CORE_PLUGIN_MEETINGS],
        CORE_PLUGIN_CALENDAR => &[CORE_PLUGIN_CALENDAR],
        _ => &[],
    }
}

/// Returns the canonical parent plugin ID for a Core Plugin under ADR-0008's two-layer model.
///
/// - Top-level parents (`core.chat` / `core.agent`, `core.workspace`) return `None`.
/// - Children under `core.chat`: `core.bots` (`core.agent.bots`), `core.workflows`
///   (`core.agent.workflows`), `core.agent.harness`.
/// - Children under `core.workspace`: `core.tables`, `core.meetings`, `core.calendar`.
#[must_use]
pub fn core_plugin_parent_id(plugin_id: &str) -> Option<&'static str> {
    match normalize_core_plugin_id(plugin_id) {
        CORE_PLUGIN_BOTS | CORE_PLUGIN_WORKFLOWS | CORE_PLUGIN_AGENT_HARNESS => {
            Some(CORE_PLUGIN_CHAT)
        }
        CORE_PLUGIN_TABLES | CORE_PLUGIN_MEETINGS | CORE_PLUGIN_CALENDAR => {
            Some(CORE_PLUGIN_WORKSPACE)
        }
        _ => None,
    }
}

/// Returns `true` if `plugin_id` (or its alias) is a top-level Core Plugin parent container.
#[must_use]
pub fn is_top_level_core_plugin(plugin_id: &str) -> bool {
    matches!(
        normalize_core_plugin_id(plugin_id),
        CORE_PLUGIN_CHAT | CORE_PLUGIN_WORKSPACE
    )
}

/// Returns `true` if `plugin_id` (or its alias) is a child Core Plugin (depth 2).
#[must_use]
pub fn is_child_core_plugin(plugin_id: &str) -> bool {
    core_plugin_parent_id(plugin_id).is_some()
}

/// Maps a built-in module ID (`"chat"`, `"agent"`, `"bots"`, `"workspace"`, `"kb"`, `"tables"`,
/// `"meetings"`, `"workflows"`, `"calendar"`, `"harness"`, `"agent_harness"`) to its canonical
/// Core Plugin ID.
///
/// Note: `"kb"` document/file storage and APIs are governed under `core.workspace`, and `"agent"`
/// maps to `core.chat`.
#[must_use]
pub fn plugin_id_for_module(module_id: &str) -> Option<&'static str> {
    match module_id {
        "chat" | "agent" => Some(CORE_PLUGIN_CHAT),
        "bots" => Some(CORE_PLUGIN_BOTS),
        "workspace" | "kb" => Some(CORE_PLUGIN_WORKSPACE),
        "tables" => Some(CORE_PLUGIN_TABLES),
        "meetings" => Some(CORE_PLUGIN_MEETINGS),
        "workflows" => Some(CORE_PLUGIN_WORKFLOWS),
        "calendar" => Some(CORE_PLUGIN_CALENDAR),
        "harness" | "agent_harness" => Some(CORE_PLUGIN_AGENT_HARNESS),
        _ => None,
    }
}

/// Maps a canonical core plugin ID or ADR-0008 alias (`"core.chat"`, `"core.agent"`, `"core.bots"`,
/// `"core.agent.bots"`, `"core.workspace"`, `"core.tables"`, `"core.meetings"`, `"core.workflows"`,
/// `"core.agent.workflows"`, `"core.calendar"`, `"core.agent.harness"`) to its module ID.
#[must_use]
pub fn module_id_for_plugin(plugin_id: &str) -> Option<&'static str> {
    match normalize_core_plugin_id(plugin_id) {
        CORE_PLUGIN_CHAT => Some("chat"),
        CORE_PLUGIN_BOTS => Some("bots"),
        CORE_PLUGIN_WORKSPACE => Some("workspace"),
        CORE_PLUGIN_TABLES => Some("tables"),
        CORE_PLUGIN_MEETINGS => Some("meetings"),
        CORE_PLUGIN_WORKFLOWS => Some("workflows"),
        CORE_PLUGIN_CALENDAR => Some("calendar"),
        CORE_PLUGIN_AGENT_HARNESS => Some("harness"),
        _ => None,
    }
}

/// Effective plugin switch state combining default, org-level setting, optional space override,
/// and parent-child cascade under ADR-0008.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginSummary {
    pub id: String,
    pub module_id: String,
    /// Canonical parent plugin ID (`None` for top-level parent containers, `Some(parent)` for
    /// depth-2 child plugins).
    #[serde(default)]
    pub parent_id: Option<String>,
    pub name: String,
    pub description: String,
    pub category: String,
    pub default_enabled: bool,
    pub org_enabled: bool,
    pub space_override: Option<bool>,
    /// This plugin's own evaluated toggle state (`org_enabled && space_override.unwrap_or(true)`),
    /// preserved independently even when its parent container is disabled.
    pub self_enabled: bool,
    /// Cascaded effective state (`parent.effective_enabled && self_enabled` for children;
    /// `self_enabled` for top-level parents).
    pub effective_enabled: bool,
    /// Backward-compatible alias that is always equal to `effective_enabled`.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bidirectional_plugin_id_aliases_normalize_and_resolve_modules() {
        // ADR-0008 alias -> canonical
        assert_eq!(
            normalize_core_plugin_id(CORE_PLUGIN_AGENT),
            CORE_PLUGIN_CHAT
        );
        assert_eq!(
            normalize_core_plugin_id(CORE_PLUGIN_AGENT_BOTS),
            CORE_PLUGIN_BOTS
        );
        assert_eq!(
            normalize_core_plugin_id(CORE_PLUGIN_AGENT_WORKFLOWS),
            CORE_PLUGIN_WORKFLOWS
        );
        assert_eq!(
            normalize_core_plugin_id(CORE_PLUGIN_AGENT_HARNESS),
            CORE_PLUGIN_AGENT_HARNESS
        );
        assert_eq!(normalize_core_plugin_id("ext.custom"), "ext.custom");

        // Canonical -> ADR-0008 alias
        assert_eq!(adr0008_plugin_id(CORE_PLUGIN_CHAT), CORE_PLUGIN_AGENT);
        assert_eq!(adr0008_plugin_id(CORE_PLUGIN_BOTS), CORE_PLUGIN_AGENT_BOTS);
        assert_eq!(
            adr0008_plugin_id(CORE_PLUGIN_WORKFLOWS),
            CORE_PLUGIN_AGENT_WORKFLOWS
        );
        assert_eq!(
            adr0008_plugin_id(CORE_PLUGIN_AGENT_HARNESS),
            CORE_PLUGIN_AGENT_HARNESS
        );
        assert_eq!(
            adr0008_plugin_id(CORE_PLUGIN_WORKSPACE),
            CORE_PLUGIN_WORKSPACE
        );

        // Round-trip bidirectional identity
        for id in [
            CORE_PLUGIN_CHAT,
            CORE_PLUGIN_BOTS,
            CORE_PLUGIN_WORKFLOWS,
            CORE_PLUGIN_AGENT_HARNESS,
            CORE_PLUGIN_WORKSPACE,
            CORE_PLUGIN_TABLES,
            CORE_PLUGIN_MEETINGS,
            CORE_PLUGIN_CALENDAR,
        ] {
            assert_eq!(normalize_core_plugin_id(adr0008_plugin_id(id)), id);
        }

        // Module mapping covers canonical + ADR-0008 aliases + harness
        assert_eq!(plugin_id_for_module("chat"), Some(CORE_PLUGIN_CHAT));
        assert_eq!(plugin_id_for_module("agent"), Some(CORE_PLUGIN_CHAT));
        assert_eq!(
            plugin_id_for_module("harness"),
            Some(CORE_PLUGIN_AGENT_HARNESS)
        );
        assert_eq!(
            plugin_id_for_module("agent_harness"),
            Some(CORE_PLUGIN_AGENT_HARNESS)
        );
        assert_eq!(module_id_for_plugin(CORE_PLUGIN_AGENT), Some("chat"));
        assert_eq!(module_id_for_plugin(CORE_PLUGIN_AGENT_BOTS), Some("bots"));
        assert_eq!(
            module_id_for_plugin(CORE_PLUGIN_AGENT_WORKFLOWS),
            Some("workflows")
        );
        assert_eq!(
            module_id_for_plugin(CORE_PLUGIN_AGENT_HARNESS),
            Some("harness")
        );
    }

    #[test]
    fn core_plugin_parent_hierarchy_enforces_two_layer_structure() {
        assert_eq!(core_plugin_parent_id(CORE_PLUGIN_WORKSPACE), None);
        assert_eq!(core_plugin_parent_id(CORE_PLUGIN_CHAT), None);
        assert_eq!(core_plugin_parent_id(CORE_PLUGIN_AGENT), None);
        assert!(is_top_level_core_plugin(CORE_PLUGIN_WORKSPACE));
        assert!(is_top_level_core_plugin(CORE_PLUGIN_CHAT));
        assert!(is_top_level_core_plugin(CORE_PLUGIN_AGENT));
        assert!(!is_child_core_plugin(CORE_PLUGIN_WORKSPACE));
        assert!(!is_child_core_plugin(CORE_PLUGIN_CHAT));
        assert!(!is_child_core_plugin(CORE_PLUGIN_AGENT));

        for ws_child in [
            CORE_PLUGIN_TABLES,
            CORE_PLUGIN_MEETINGS,
            CORE_PLUGIN_CALENDAR,
        ] {
            assert_eq!(core_plugin_parent_id(ws_child), Some(CORE_PLUGIN_WORKSPACE));
            assert!(is_child_core_plugin(ws_child));
            assert!(!is_top_level_core_plugin(ws_child));
        }

        for agent_child in [
            CORE_PLUGIN_BOTS,
            CORE_PLUGIN_AGENT_BOTS,
            CORE_PLUGIN_WORKFLOWS,
            CORE_PLUGIN_AGENT_WORKFLOWS,
            CORE_PLUGIN_AGENT_HARNESS,
        ] {
            assert_eq!(core_plugin_parent_id(agent_child), Some(CORE_PLUGIN_CHAT));
            assert!(is_child_core_plugin(agent_child));
            assert!(!is_top_level_core_plugin(agent_child));
        }

        assert_eq!(
            core_plugin_aliases(CORE_PLUGIN_AGENT),
            &[CORE_PLUGIN_CHAT, CORE_PLUGIN_AGENT]
        );
        assert_eq!(
            core_plugin_aliases(CORE_PLUGIN_AGENT_BOTS),
            &[CORE_PLUGIN_BOTS, CORE_PLUGIN_AGENT_BOTS]
        );
        assert_eq!(
            core_plugin_aliases(CORE_PLUGIN_AGENT_WORKFLOWS),
            &[CORE_PLUGIN_WORKFLOWS, CORE_PLUGIN_AGENT_WORKFLOWS]
        );
        assert!(core_plugin_aliases("ext.unknown").is_empty());
    }

    #[test]
    fn plugin_summary_json_includes_parent_and_effective_fields()
    -> Result<(), Box<dyn std::error::Error>> {
        let summary = PluginSummary {
            id: CORE_PLUGIN_TABLES.to_string(),
            module_id: "tables".to_string(),
            parent_id: Some(CORE_PLUGIN_WORKSPACE.to_string()),
            name: "多维表格".to_string(),
            description: "结构化字段定义".to_string(),
            category: "core".to_string(),
            default_enabled: true,
            org_enabled: true,
            space_override: None,
            self_enabled: true,
            effective_enabled: false,
            enabled: false,
            updated_at: None,
        };
        let encoded = serde_json::to_value(&summary)?;
        assert_eq!(encoded["parent_id"], CORE_PLUGIN_WORKSPACE);
        assert_eq!(encoded["self_enabled"], true);
        assert_eq!(encoded["effective_enabled"], false);
        assert_eq!(encoded["enabled"], false);

        let decoded: PluginSummary = serde_json::from_value(encoded)?;
        assert_eq!(decoded, summary);
        Ok(())
    }
}
