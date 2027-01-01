//! Unified Extension Catalog (`GET /api/v1/extensions/catalog`) and local dev hot-reload
//! (`POST /api/v1/extensions/reload`) routes aggregating built-in Core Plugins, connected
//! Wire v2 Sidecars, MCP servers, Space `SKILL.md` capsules, and Agent Harness profiles under
//! one ADR-0002 identity model with G3 RBAC filtering.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use axum::extract::{Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use fdbase_ext::{ManifestV2, WirePluginInfo};
use fdbase_proto::dto::ext_catalog::{UnifiedExtensionCatalogResponse, UnifiedExtensionEntry};
use fdbase_proto::dto::mcp::McpTransport;
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_CHANNELS, CORE_PLUGIN_CHAT,
    CORE_PLUGIN_COLLAB, CORE_PLUGIN_CONNECTORS, CORE_PLUGIN_DEVSTUDIO, CORE_PLUGIN_GITKB,
    CORE_PLUGIN_KB, CORE_PLUGIN_MEETINGS, CORE_PLUGIN_MEMORY_DREAMER, CORE_PLUGIN_ONTOLOGY,
    CORE_PLUGIN_PROJECTS, CORE_PLUGIN_REFINERY, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKFLOWS,
    CORE_PLUGIN_WORKSPACE, PluginSummary,
};
use fdbase_proto::{AppError, ErrorBody, Role, SpaceId, SpaceRole};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::{IntoParams, ToSchema};

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/extensions/catalog`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ExtensionCatalogQuery {
    /// Optional space ID scope (requires Viewer+ access when provided).
    pub space_id: Option<SpaceId>,
}

/// Optional request payload for `POST /api/v1/extensions/reload`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ReloadExtensionsRequest {
    /// Optional space ID scope to inspect active plugins for.
    #[serde(default)]
    pub space_id: Option<SpaceId>,
    /// When `true`, focuses reload count on local dev extension directories and Wire v2 sidecars.
    #[serde(default)]
    pub dev_only: bool,
}

/// Structured response returned by `POST /api/v1/extensions/reload`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ReloadExtensionsResponse {
    /// Number of reloaded local dev manifests and/or active plugins.
    pub reloaded: usize,
    /// Total entries currently visible in the admin unified extension catalog.
    pub catalog_count: usize,
    /// Sorted identifiers of currently active/healthy plugins after reload.
    pub active_plugins: Vec<String>,
    /// UTC timestamp when the reload completed.
    pub reloaded_at: DateTime<Utc>,
}

/// Mounts unified extension catalog and local dev hot-reload routes.
pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/extensions/catalog", get(list_extension_catalog))
        .route("/api/v1/extensions/reload", post(reload_extensions))
}

/// Lists all extensions (built-in Core Plugins, connected Wire v2 sidecars, MCP servers,
/// Space `SKILL.md` capsules, and Agent Harness profiles) under a single ADR-0002 identity model.
///
/// Enforces the ADR-0002 §5 RBAC visibility invariant: all `G3` infrastructure entries are
/// stripped unless the caller holds `owner` or `admin` role.
#[utoipa::path(
    get,
    path = "/api/v1/extensions/catalog",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    params(ExtensionCatalogQuery),
    responses(
        (status = 200, description = "Unified extension catalog", body = UnifiedExtensionCatalogResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_extension_catalog(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ExtensionCatalogQuery>,
) -> ApiResult<Json<UnifiedExtensionCatalogResponse>> {
    let services = state.require_services()?;
    let is_admin = matches!(principal.role, Role::Owner | Role::Admin);

    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let mut items = Vec::new();

    // 1. Built-in Core Plugins (`driver: builtin`, `grade: G0`/`G1`)
    let core_plugins = services
        .core
        .plugins
        .list_plugins(&principal, query.space_id)
        .await?;
    for plugin in core_plugins.plugins {
        items.push(map_core_plugin(plugin));
    }

    // 2. Built-in fallback Agent (`agent.react-builtin`) + Agent Harness profiles (`G3`)
    items.extend(default_agent_and_harness_entries());

    // 3. Connected Wire v2 Sidecars (`driver: sidecar` or manifest-declared driver/grade)
    let wire_plugins = services.wire.list_plugins_with_manifests().await;
    for (info, manifest) in wire_plugins {
        items.push(map_wire_plugin(info, manifest.as_ref()));
    }

    // 4. Space/Org MCP Servers (`driver: mcp`, `grade: G0`)
    let accessible_spaces = if query.space_id.is_none() && !is_admin {
        Some(
            services
                .core
                .spaces
                .list_accessible_space_ids(&principal)
                .await?,
        )
    } else {
        None
    };

    let mut mcp_servers = services
        .mcp
        .list_servers(principal.org_id, query.space_id)
        .await?;
    if let Some(ref allowed) = accessible_spaces {
        mcp_servers.retain(|srv| srv.space_id.is_none_or(|sid| allowed.contains(&sid)));
    }
    for srv in mcp_servers {
        let transport_label = srv.transport.as_str();
        let tool_count = srv.discovered_tools.len();
        let network_policy = match srv.transport {
            McpTransport::Stdio => "none",
            McpTransport::Http => "allowlist",
        };
        items.push(UnifiedExtensionEntry {
            id: format!("mcp.{}", srv.id),
            name: srv.name,
            description: format!("MCP server ({transport_label}, {tool_count} tools)"),
            grade: "G0".to_string(),
            driver: "mcp".to_string(),
            capabilities: vec!["tools".to_string(), "memory".to_string()],
            ui_slots: Vec::new(),
            widgets: Vec::new(),
            enabled: srv.enabled,
            status: if srv.enabled {
                "connected".to_string()
            } else {
                "disabled".to_string()
            },
            source: "mcp".to_string(),
            network_policy: network_policy.to_string(),
        });
    }

    // 5. Space `SKILL.md` capsules (`driver: skill`, `grade: G0`)
    let skills = if let Some(space_id) = query.space_id {
        services
            .skills
            .list_skills(principal.org_id, Some(space_id), None)
            .await?
    } else if is_admin {
        services
            .skills
            .list_skills(principal.org_id, None, None)
            .await?
    } else {
        let allowed_vec: Vec<SpaceId> = accessible_spaces.unwrap_or_default().into_iter().collect();
        services
            .skills
            .list_skills(principal.org_id, None, Some(&allowed_vec))
            .await?
    };
    for skill in skills {
        items.push(UnifiedExtensionEntry {
            id: format!("skill.{}", skill.slug),
            name: skill.name,
            description: skill.description,
            grade: "G0".to_string(),
            driver: "skill".to_string(),
            capabilities: vec!["agent".to_string(), "memory".to_string()],
            ui_slots: Vec::new(),
            widgets: Vec::new(),
            enabled: skill.enabled,
            status: if skill.enabled {
                "active".to_string()
            } else {
                "disabled".to_string()
            },
            source: "skill".to_string(),
            network_policy: "none".to_string(),
        });
    }

    Ok(Json(filter_catalog_for_role(items, principal.role)))
}

/// Re-scans local extension directories and refreshes active plugin/catalog status.
///
/// Restricted to organization `owner` or `admin` callers.
#[utoipa::path(
    post,
    path = "/api/v1/extensions/reload",
    tag = "Extensions",
    security(("bearer_auth" = [])),
    request_body(content = Option<ReloadExtensionsRequest>, description = "Optional reload scope"),
    responses(
        (status = 200, description = "Extensions reloaded and active plugin status refreshed", body = ReloadExtensionsResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden (owner or admin role required)", body = ErrorBody)
    )
)]
pub async fn reload_extensions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    body: Option<Json<ReloadExtensionsRequest>>,
) -> ApiResult<Json<ReloadExtensionsResponse>> {
    if !matches!(principal.role, Role::Owner | Role::Admin) {
        return Err(
            AppError::Forbidden("organization owner or admin role is required".into()).into(),
        );
    }

    let req = body.map(|Json(inner)| inner).unwrap_or_default();
    let services = state.require_services()?;

    if let Some(space_id) = req.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let local_manifests = scan_local_extension_manifests(&state.config.data_dir);
    let core_plugins = services
        .core
        .plugins
        .list_plugins(&principal, req.space_id)
        .await?;
    let wire_plugins = services.wire.list_plugins_with_manifests().await;
    let mcp_servers = services
        .mcp
        .list_servers(principal.org_id, req.space_id)
        .await?;
    let skills = services
        .skills
        .list_skills(principal.org_id, req.space_id, None)
        .await?;

    let mut active_set = BTreeSet::new();
    let mut healthy_wire_count = 0usize;
    for (info, _) in &wire_plugins {
        if info.healthy {
            healthy_wire_count += 1;
            active_set.insert(info.plugin_id.clone());
        }
    }
    for manifest_id in &local_manifests {
        active_set.insert(manifest_id.clone());
    }
    for plugin in &core_plugins.plugins {
        if plugin.enabled {
            active_set.insert(plugin.id.clone());
        }
    }

    let catalog_count = core_plugins.plugins.len()
        + default_agent_and_harness_entries().len()
        + wire_plugins.len()
        + mcp_servers.len()
        + skills.len();
    let active_plugins: Vec<String> = active_set.into_iter().collect();
    let reloaded = if req.dev_only {
        healthy_wire_count + local_manifests.len()
    } else {
        active_plugins.len()
    };
    let reloaded_at = Utc::now();

    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            req.space_id,
            Some(principal.user_id),
            "extensions.reload",
            "extensions",
            None,
            json!({
                "dev_only": req.dev_only,
                "reloaded": reloaded,
                "catalog_count": catalog_count,
                "active_plugin_count": active_plugins.len(),
                "local_manifests_found": local_manifests.len(),
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            org_id = %principal.org_id,
            error = format!("{err:#}"),
            "failed to record extensions.reload audit entry"
        );
    }

    Ok(Json(ReloadExtensionsResponse {
        reloaded,
        catalog_count,
        active_plugins,
        reloaded_at,
    }))
}

/// Scans `<data_dir>/plugins` and `<data_dir>/extensions` for valid local extension manifests
/// (`manifest.json` or `plugin.json`), gracefully skipping unreadable or malformed entries.
fn scan_local_extension_manifests(data_dir: &Path) -> Vec<String> {
    let mut found = BTreeSet::new();
    for dir_name in ["plugins", "extensions"] {
        let root = data_dir.join(dir_name);
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let fallback_id = entry.file_name().to_string_lossy().to_string();
            for manifest_name in ["manifest.json", "plugin.json"] {
                let manifest_path = path.join(manifest_name);
                let Ok(raw) = fs::read(&manifest_path) else {
                    continue;
                };
                if let Ok(parsed) = serde_json::from_slice::<ManifestV2>(&raw) {
                    found.insert(parsed.id);
                    break;
                }
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&raw)
                    && val.is_object()
                {
                    let id = val
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| fallback_id.clone());
                    found.insert(id);
                    break;
                }
            }
        }
    }
    found.into_iter().collect()
}

fn map_core_plugin(plugin: PluginSummary) -> UnifiedExtensionEntry {
    let (grade, capabilities, ui_slots, network_policy) = match plugin.id.as_str() {
        CORE_PLUGIN_CHAT => (
            "G0",
            vec!["agent", "tools", "ui"],
            vec!["chat_artifact", "context_action"],
            "none",
        ),
        CORE_PLUGIN_WORKSPACE => (
            "G0",
            vec!["data", "ui"],
            vec!["workspace_node", "editor_embed", "standalone_page"],
            "none",
        ),
        CORE_PLUGIN_KB => (
            "G0",
            vec!["data", "memory", "ui"],
            vec![
                "workspace_node",
                "editor_embed",
                "file_renderer",
                "context_action",
            ],
            "none",
        ),
        CORE_PLUGIN_TABLES => (
            "G1",
            vec!["data", "tools", "ui"],
            vec![
                "workspace_node",
                "editor_embed",
                "table_view",
                "context_action",
                "inspector",
            ],
            "none",
        ),
        CORE_PLUGIN_REFINERY => (
            "G1",
            vec!["data", "tools", "ui"],
            vec!["file_renderer", "inspector"],
            "none",
        ),
        CORE_PLUGIN_GITKB => ("G1", vec!["data", "memory"], vec!["inspector"], "allowlist"),
        CORE_PLUGIN_WORKFLOWS => (
            "G1",
            vec!["agent", "tools", "ui"],
            vec!["standalone_page", "inspector"],
            "none",
        ),
        CORE_PLUGIN_ONTOLOGY => (
            "G1",
            vec!["data", "tools", "ui"],
            vec!["standalone_page", "inspector"],
            "none",
        ),
        CORE_PLUGIN_CONNECTORS | CORE_PLUGIN_CHANNELS => (
            "G1",
            vec!["tools", "ui"],
            vec!["standalone_page"],
            "allowlist",
        ),
        CORE_PLUGIN_CALENDAR | CORE_PLUGIN_MEETINGS | CORE_PLUGIN_PROJECTS | CORE_PLUGIN_COLLAB => {
            ("G0", vec!["data", "tools", "ui"], vec!["inspector"], "none")
        }
        CORE_PLUGIN_DEVSTUDIO => (
            "G1",
            vec!["tools", "ui"],
            vec!["standalone_page", "inspector"],
            "none",
        ),
        CORE_PLUGIN_BOTS => (
            "G0",
            vec!["agent", "tools", "ui"],
            vec!["standalone_page", "inspector", "chat_artifact"],
            "none",
        ),
        CORE_PLUGIN_MEMORY_DREAMER => ("G1", vec!["agent", "memory"], vec!["inspector"], "none"),
        _ => ("G1", vec!["tools"], vec![], "none"),
    };

    UnifiedExtensionEntry {
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        grade: grade.to_string(),
        driver: "builtin".to_string(),
        capabilities: capabilities.into_iter().map(str::to_string).collect(),
        ui_slots: ui_slots.into_iter().map(str::to_string).collect(),
        widgets: Vec::new(),
        enabled: plugin.enabled,
        status: if plugin.enabled {
            "active".to_string()
        } else {
            "disabled".to_string()
        },
        source: "core".to_string(),
        network_policy: network_policy.to_string(),
    }
}

fn map_wire_plugin(info: WirePluginInfo, manifest: Option<&ManifestV2>) -> UnifiedExtensionEntry {
    let (name, description, grade, driver, capabilities, ui_slots, network_policy) =
        if let Some(m) = manifest {
            let localized_name = m
                .name
                .get("en")
                .or_else(|| m.name.values().next())
                .cloned()
                .unwrap_or_else(|| info.plugin_id.clone());
            let localized_desc = m
                .description
                .as_ref()
                .and_then(|d| d.get("en").or_else(|| d.values().next()).cloned())
                .unwrap_or_else(|| format!("Wire v2 external plugin ({})", info.version));
            let caps = if !m.capability_slots.is_empty() {
                m.capability_slots
                    .iter()
                    .map(|c| c.as_str().to_string())
                    .collect()
            } else {
                normalize_legacy_capabilities(&info.capabilities)
            };
            let slots = m.ui_slots.iter().map(|s| s.as_str().to_string()).collect();
            (
                localized_name,
                localized_desc,
                m.effective_grade().as_str().to_string(),
                m.effective_driver().as_str().to_string(),
                caps,
                slots,
                m.effective_network_policy().as_str().to_string(),
            )
        } else {
            (
                info.plugin_id.clone(),
                format!("Wire v2 sidecar plugin ({})", info.version),
                "G1".to_string(),
                "sidecar".to_string(),
                normalize_legacy_capabilities(&info.capabilities),
                Vec::new(),
                "none".to_string(),
            )
        };

    UnifiedExtensionEntry {
        id: info.plugin_id,
        name,
        description,
        grade,
        driver,
        capabilities,
        ui_slots,
        widgets: manifest.map(|m| m.widgets.clone()).unwrap_or_default(),
        enabled: true,
        status: if info.healthy {
            "connected".to_string()
        } else {
            "disabled".to_string()
        },
        source: "wire".to_string(),
        network_policy,
    }
}

fn normalize_legacy_capabilities(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw {
        let mapped = match item.trim().to_ascii_lowercase().as_str() {
            "data" | "refinery" | "storage" => Some("data"),
            "tools" | "http" | "channel" | "channel.inbound" | "channel.outbound" => Some("tools"),
            "agent" | "skills" => Some("agent"),
            "memory" => Some("memory"),
            "ui" => Some("ui"),
            _ => None,
        };
        if let Some(slot) = mapped
            && !out.iter().any(|existing: &String| existing == slot)
        {
            out.push(slot.to_string());
        }
    }
    if out.is_empty() {
        out.push("tools".to_string());
    }
    out
}

fn default_agent_and_harness_entries() -> Vec<UnifiedExtensionEntry> {
    vec![
        UnifiedExtensionEntry {
            id: "agent.react-builtin".to_string(),
            name: "Built-in ReAct Agent".to_string(),
            description: "Default L1 fallback ReAct agent loop with HITL write approvals"
                .to_string(),
            grade: "G1".to_string(),
            driver: "builtin".to_string(),
            capabilities: vec!["agent".to_string(), "tools".to_string()],
            ui_slots: vec!["chat_artifact".to_string()],
            widgets: Vec::new(),
            enabled: true,
            status: "active".to_string(),
            source: "core".to_string(),
            network_policy: "none".to_string(),
        },
        UnifiedExtensionEntry {
            id: "harness.claude-code".to_string(),
            name: "Claude Code Harness".to_string(),
            description: "Local/remote Claude Code CLI agent harness profile".to_string(),
            grade: "G3".to_string(),
            driver: "harness".to_string(),
            capabilities: vec!["agent".to_string(), "tools".to_string()],
            ui_slots: vec!["chat_artifact".to_string(), "inspector".to_string()],
            widgets: Vec::new(),
            enabled: true,
            status: "available".to_string(),
            source: "harness".to_string(),
            network_policy: "unrestricted".to_string(),
        },
        UnifiedExtensionEntry {
            id: "harness.codex".to_string(),
            name: "Codex Harness".to_string(),
            description: "Local/remote OpenAI Codex CLI agent harness profile".to_string(),
            grade: "G3".to_string(),
            driver: "harness".to_string(),
            capabilities: vec!["agent".to_string(), "tools".to_string()],
            ui_slots: vec!["chat_artifact".to_string(), "inspector".to_string()],
            widgets: Vec::new(),
            enabled: true,
            status: "available".to_string(),
            source: "harness".to_string(),
            network_policy: "unrestricted".to_string(),
        },
        UnifiedExtensionEntry {
            id: "harness.pi-agent".to_string(),
            name: "Pi Agent Harness".to_string(),
            description: "Local/remote Pi Agent CLI harness profile".to_string(),
            grade: "G3".to_string(),
            driver: "harness".to_string(),
            capabilities: vec!["agent".to_string(), "tools".to_string()],
            ui_slots: vec!["chat_artifact".to_string(), "inspector".to_string()],
            widgets: Vec::new(),
            enabled: true,
            status: "available".to_string(),
            source: "harness".to_string(),
            network_policy: "unrestricted".to_string(),
        },
        UnifiedExtensionEntry {
            id: "harness.acp-stdio".to_string(),
            name: "ACP Stdio Harness".to_string(),
            description: "Generic Agent Client Protocol (ACP) stdio agent harness profile"
                .to_string(),
            grade: "G3".to_string(),
            driver: "harness".to_string(),
            capabilities: vec!["agent".to_string(), "tools".to_string()],
            ui_slots: vec!["chat_artifact".to_string(), "inspector".to_string()],
            widgets: Vec::new(),
            enabled: true,
            status: "available".to_string(),
            source: "harness".to_string(),
            network_policy: "unrestricted".to_string(),
        },
    ]
}

/// Applies the ADR-0002 §5 RBAC visibility invariant: non-admin callers never see `G3` entries.
#[must_use]
pub fn filter_catalog_for_role(
    mut items: Vec<UnifiedExtensionEntry>,
    role: Role,
) -> UnifiedExtensionCatalogResponse {
    let is_admin = matches!(role, Role::Owner | Role::Admin);
    if !is_admin {
        items.retain(|entry| entry.grade != "G3");
    }
    UnifiedExtensionCatalogResponse {
        items,
        admin_visible_g3_included: is_admin,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rbac_filters_out_g3_entries_for_non_admin_callers() {
        let entries = default_agent_and_harness_entries();
        assert_eq!(entries.len(), 5);

        let member_view = filter_catalog_for_role(entries.clone(), Role::Member);
        assert!(!member_view.admin_visible_g3_included);
        assert_eq!(member_view.items.len(), 1);
        assert_eq!(member_view.items[0].id, "agent.react-builtin");
        assert!(member_view.items.iter().all(|e| e.grade != "G3"));

        let admin_view = filter_catalog_for_role(entries.clone(), Role::Admin);
        assert!(admin_view.admin_visible_g3_included);
        assert_eq!(admin_view.items.len(), 5);
        assert!(
            admin_view
                .items
                .iter()
                .any(|e| e.id == "harness.claude-code")
        );

        let owner_view = filter_catalog_for_role(entries, Role::Owner);
        assert!(owner_view.admin_visible_g3_included);
        assert_eq!(owner_view.items.len(), 5);
    }

    #[test]
    fn reload_extensions_request_parses_client_and_empty_payloads() -> Result<(), serde_json::Error>
    {
        let empty: ReloadExtensionsRequest = serde_json::from_str("{}")?;
        assert!(empty.space_id.is_none());
        assert!(!empty.dev_only);

        let nsh_payload = r#"{"space_id":null,"dev_only":true}"#;
        let parsed: ReloadExtensionsRequest = serde_json::from_str(nsh_payload)?;
        assert!(parsed.space_id.is_none());
        assert!(parsed.dev_only);
        Ok(())
    }

    #[test]
    fn scan_local_extension_manifests_reads_valid_and_skips_invalid() -> Result<(), std::io::Error>
    {
        let temp_root =
            std::env::temp_dir().join(format!("fdbase-ext-reload-{}", uuid::Uuid::new_v4()));
        let valid_dir = temp_root.join("plugins").join("demo-plugin");
        let bad_dir = temp_root.join("extensions").join("broken-plugin");
        fs::create_dir_all(&valid_dir)?;
        fs::create_dir_all(&bad_dir)?;
        fs::write(
            valid_dir.join("manifest.json"),
            br#"{"id":"ext.demo","version":"0.1.0"}"#,
        )?;
        fs::write(bad_dir.join("manifest.json"), b"not-valid-json")?;

        let found = scan_local_extension_manifests(&temp_root);
        let _ = fs::remove_dir_all(&temp_root);
        assert_eq!(found, vec!["ext.demo".to_string()]);
        Ok(())
    }
}
