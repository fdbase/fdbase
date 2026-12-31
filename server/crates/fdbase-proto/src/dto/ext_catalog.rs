//! Unified Extension Catalog DTOs unifying builtin, sidecar, MCP, skill, and harness
//! plugins under a single ADR-0002 identity model, plus ADR-0004 `PluginWidgetDecl`.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Optional quick actions advertised on a plugin's home widget chrome (ADR-0004 §6).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginWidgetQuickActions {
    #[serde(
        default,
        alias = "createCommand",
        skip_serializing_if = "Option::is_none"
    )]
    pub create_command: Option<String>,
    #[serde(default, alias = "openRoute", skip_serializing_if = "Option::is_none")]
    pub open_route: Option<String>,
}

fn default_widget_render_mode() -> String {
    "declarative".to_string()
}

fn default_widget_size() -> String {
    "1x1".to_string()
}

/// Declarative home widget contribution advertised by a plugin manifest (ADR-0004 §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginWidgetDecl {
    pub id: String,
    pub title: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<HashMap<String, String>>,
    #[serde(default = "default_widget_render_mode", alias = "renderMode")]
    pub render_mode: String,
    #[serde(default, alias = "supportedSizes")]
    pub supported_sizes: Vec<String>,
    #[serde(default = "default_widget_size", alias = "defaultSize")]
    pub default_size: String,
    #[serde(
        default,
        alias = "quickActions",
        skip_serializing_if = "Option::is_none"
    )]
    pub quick_actions: Option<PluginWidgetQuickActions>,
    #[serde(
        default,
        alias = "configSchema",
        skip_serializing_if = "Option::is_none"
    )]
    pub config_schema: Option<serde_json::Value>,
    #[serde(
        default,
        alias = "dataEndpoint",
        skip_serializing_if = "Option::is_none"
    )]
    pub data_endpoint: Option<String>,
}

/// Single entry in the unified extension catalog (`GET /api/v1/extensions/catalog`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UnifiedExtensionEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    /// ADR-0002 plugin freedom grade: `G0 | G1 | G2 | G3`.
    pub grade: String,
    /// ADR-0002 runtime driver: `skill | mcp | harness | sidecar | wasm | builtin`.
    pub driver: String,
    /// Subset of canonical capability slots: `data | tools | agent | memory | ui`.
    pub capabilities: Vec<String>,
    /// Controlled UI mount slots: `context_action | file_renderer | table_view | chat_artifact | inspector | standalone_page | home_widget`.
    pub ui_slots: Vec<String>,
    pub enabled: bool,
    /// Operational status: `active | connected | available | disabled`.
    pub status: String,
    /// Originating registry source: `core | wire | mcp | skill | harness`.
    pub source: String,
    /// Effective network egress policy: `none | allowlist | unrestricted`.
    pub network_policy: String,
    /// Optional home widget declarations contributed by this extension (ADR-0004).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub widgets: Vec<PluginWidgetDecl>,
}

/// Response returned by `GET /api/v1/extensions/catalog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UnifiedExtensionCatalogResponse {
    pub items: Vec<UnifiedExtensionEntry>,
    /// `true` when the caller has `owner` or `admin` role and `G3` infrastructure entries
    /// are visible; `false` when `G3` entries were filtered out per ADR-0002 §5.
    pub admin_visible_g3_included: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_extension_catalog_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let mut title = HashMap::new();
        title.insert("en".to_string(), "Matrix Summary".to_string());
        let resp = UnifiedExtensionCatalogResponse {
            items: vec![UnifiedExtensionEntry {
                id: "ext.matrix-extractor".to_string(),
                name: "Matrix Extractor".to_string(),
                description: "Zero-egress structured matrix extraction".to_string(),
                grade: "G1".to_string(),
                driver: "sidecar".to_string(),
                capabilities: vec!["data".to_string(), "ui".to_string()],
                ui_slots: vec![
                    "context_action".to_string(),
                    "inspector".to_string(),
                    "home_widget".to_string(),
                ],
                enabled: true,
                status: "connected".to_string(),
                source: "wire".to_string(),
                network_policy: "none".to_string(),
                widgets: vec![PluginWidgetDecl {
                    id: "matrix_summary".to_string(),
                    title,
                    description: None,
                    render_mode: "declarative".to_string(),
                    supported_sizes: vec!["1x1".to_string(), "2x1".to_string()],
                    default_size: "1x1".to_string(),
                    quick_actions: Some(PluginWidgetQuickActions {
                        create_command: None,
                        open_route: Some("kb".to_string()),
                    }),
                    config_schema: None,
                    data_endpoint: Some("widget.matrix_summary".to_string()),
                }],
            }],
            admin_visible_g3_included: false,
        };
        let decoded: UnifiedExtensionCatalogResponse =
            serde_json::from_str(&serde_json::to_string(&resp)?)?;
        assert_eq!(resp, decoded);
        Ok(())
    }
}
