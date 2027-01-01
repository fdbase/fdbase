//! Space-scoped PG17 MCP tool binding for Named Bots (`core.bots`, ZC-22).
//!
//! Loads enabled, circuit-closed Space MCP servers, prunes `disabled_tools_json` schemas before
//! LLM/ZeroClaw injection, and routes MCP tool invocations through [`McpService::invoke_tool`]
//! so per-tool disable enforcement, circuit breaker, and latency/error stats apply uniformly.

use std::collections::HashMap;
use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentError, AgentResult, AgentToolCall, AgentToolRegistry, AgentToolResult,
    AgentToolRiskLevel, AgentToolSpec,
};
use fdbase_ext::{McpService, enabled_tools_for_server, is_tool_disabled};
use fdbase_proto::dto::bots::BotPluginBindingDto;
use fdbase_proto::dto::gateway::ProviderSummary;
use fdbase_proto::dto::mcp::{InvokeMcpToolRequest, McpDiscoveredTool, McpServerSummary};
use fdbase_proto::{OrgId, ProviderId, SpaceId, ToolDescriptor, ToolRiskLevel};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::bot_tools::BotToolOutcome;
use crate::zeroclaw_bridge::is_forbidden_server_tool;

/// Resolved route from a qualified bot MCP tool name to its underlying PG17 MCP server and tool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotMcpRoute {
    pub server_id: Uuid,
    pub server_name: String,
    pub tool_name: String,
    pub read_only: bool,
}

/// Authorized, schema-pruned Space MCP tool catalog for a single bot reply turn.
#[derive(Debug, Clone, Default)]
pub struct BotMcpCatalog {
    pub descriptors: Vec<ToolDescriptor>,
    routes: HashMap<String, BotMcpRoute>,
}

impl BotMcpCatalog {
    /// Returns `true` if `qualified_name` is handled by this MCP catalog.
    #[must_use]
    pub fn contains(&self, qualified_name: &str) -> bool {
        self.routes.contains_key(qualified_name)
    }

    /// Looks up the route for `qualified_name`.
    #[must_use]
    pub fn get(&self, qualified_name: &str) -> Option<&BotMcpRoute> {
        self.routes.get(qualified_name)
    }
}

/// Returns `true` when the bot's authorized plugin bindings permit calling Space MCP tools.
///
/// Bots with no explicit plugin allowlist inherit Space-scoped MCP tools (still filtered by
/// `enabled`, circuit breaker, and `disabled_tools_json`). Bots with explicit bindings must
/// include an enabled MCP driver/plugin or wildcard capability.
#[must_use]
pub fn bot_permits_mcp_tools(allowed_plugins: &[BotPluginBindingDto]) -> bool {
    if allowed_plugins.is_empty() {
        return true;
    }
    allowed_plugins.iter().any(|binding| {
        if !binding.enabled {
            return false;
        }
        let driver = binding.plugin_driver.trim().to_ascii_lowercase();
        let plugin = binding.plugin_id.trim().to_ascii_lowercase();
        let is_mcp = driver == "mcp" || plugin == "mcp" || plugin.contains("mcp");
        let has_cap = binding.allowed_capabilities.iter().any(|cap| {
            matches!(
                cap.trim().to_ascii_lowercase().as_str(),
                "*" | "mcp" | "mcp.call" | "tools" | "read" | "write"
            )
        });
        is_mcp && (binding.allowed_capabilities.is_empty() || has_cap)
    })
}

/// Builds a schema-pruned [`BotMcpCatalog`] from enabled PG17 MCP servers, stripping any tools
/// listed in `disabled_tools_json` or blocked by [`is_forbidden_server_tool`].
#[must_use]
pub fn build_bot_mcp_catalog(
    servers: &[(McpServerSummary, Vec<McpDiscoveredTool>)],
) -> BotMcpCatalog {
    let mut descriptors = Vec::new();
    let mut routes = HashMap::new();

    for (srv, tools) in servers {
        if !srv.enabled {
            continue;
        }
        let server_slug = sanitize_slug(&srv.name);
        let enabled_tools = if tools.is_empty() {
            enabled_tools_for_server(srv)
        } else {
            tools
                .iter()
                .filter(|t| !is_tool_disabled(&srv.disabled_tools, &t.name))
                .cloned()
                .collect()
        };

        for tool in enabled_tools {
            let tool_slug = sanitize_slug(&tool.name);
            let mut qualified = format!("mcp__{server_slug}__{tool_slug}");
            if routes.contains_key(&qualified) {
                let id_prefix = srv.id.simple().to_string();
                let short_id: String = id_prefix.chars().take(8).collect();
                qualified = format!("mcp__{short_id}__{tool_slug}");
            }
            if is_forbidden_server_tool(&qualified) || routes.contains_key(&qualified) {
                continue;
            }

            let desc = if tool.description.trim().is_empty() {
                format!("[MCP: {}] Invoke '{}'", srv.name, tool.name)
            } else {
                format!("[MCP: {}] {}", srv.name, tool.description.trim())
            };

            descriptors.push(ToolDescriptor {
                name: qualified.clone(),
                module_id: "mcp".to_string(),
                description: desc,
                risk_level: if tool.read_only {
                    ToolRiskLevel::ReadOnly
                } else {
                    ToolRiskLevel::WriteRequiresApproval
                },
                parameters_schema: tool.input_schema,
            });
            routes.insert(
                qualified,
                BotMcpRoute {
                    server_id: srv.id,
                    server_name: srv.name.clone(),
                    tool_name: tool.name,
                    read_only: tool.read_only,
                },
            );
        }
    }

    BotMcpCatalog {
        descriptors,
        routes,
    }
}

/// Loads authorized, schema-pruned Space MCP tools from PG17 via [`McpService::list_enabled_tools`].
pub async fn load_bot_mcp_catalog(
    mcp: Option<&McpService>,
    org_id: OrgId,
    space_id: SpaceId,
    allowed_plugins: &[BotPluginBindingDto],
) -> BotMcpCatalog {
    if !bot_permits_mcp_tools(allowed_plugins) {
        return BotMcpCatalog::default();
    }
    let Some(mcp_svc) = mcp else {
        return BotMcpCatalog::default();
    };
    match mcp_svc.list_enabled_tools(org_id, Some(space_id)).await {
        Ok(servers) => build_bot_mcp_catalog(&servers),
        Err(err) => {
            tracing::warn!(
                %org_id,
                %space_id,
                error = %err,
                "failed loading Space PG17 MCP tools for bot execution; continuing without MCP tools"
            );
            BotMcpCatalog::default()
        }
    }
}

/// Invokes a qualified MCP tool through [`McpService::invoke_tool`], returning `None` if
/// `qualified_name` is not registered in `catalog`.
pub async fn invoke_bot_mcp_tool(
    mcp: &McpService,
    catalog: &BotMcpCatalog,
    org_id: OrgId,
    space_id: SpaceId,
    qualified_name: &str,
    args: &Value,
) -> Option<BotToolOutcome> {
    let route = catalog.get(qualified_name)?;
    let res = mcp
        .invoke_tool(
            org_id,
            route.server_id,
            InvokeMcpToolRequest {
                tool_name: route.tool_name.clone(),
                arguments: args.clone(),
                space_id: Some(space_id),
            },
        )
        .await;

    let outcome = match res {
        Ok(call) if call.ok => BotToolOutcome {
            status: "succeeded",
            summary: format!(
                "已调用 MCP「{}」工具「{}」({}ms)",
                route.server_name, route.tool_name, call.latency_ms
            ),
            approval_id: None,
            result_json: json!({
                "ok": true,
                "server": route.server_name,
                "tool": route.tool_name,
                "latency_ms": call.latency_ms,
                "content": call.content,
            }),
        },
        Ok(call) => BotToolOutcome {
            status: "failed",
            summary: format!(
                "调用 MCP「{}」工具「{}」失败：{}",
                route.server_name,
                route.tool_name,
                call.error.as_deref().unwrap_or("unknown error")
            ),
            approval_id: None,
            result_json: json!({
                "ok": false,
                "circuit_open": call.circuit_open,
                "error": call.error,
                "content": call.content,
            }),
        },
        Err(err) => BotToolOutcome {
            status: "failed",
            summary: format!(
                "调用 MCP「{}」工具「{}」被拒绝或失败：{err}",
                route.server_name, route.tool_name
            ),
            approval_id: None,
            result_json: json!({
                "ok": false,
                "error": err.to_string(),
            }),
        },
    };
    Some(outcome)
}

/// ZeroClaw [`AgentToolRegistry`] wrapper that augments any inner bot tool registry with
/// schema-pruned PG17 Space MCP tools without modifying `zeroclaw_bot_adapters.rs`.
pub struct McpAwareBotToolRegistry {
    inner: Arc<dyn AgentToolRegistry>,
    mcp: Option<Arc<McpService>>,
    catalog: BotMcpCatalog,
    org_id: OrgId,
    space_id: SpaceId,
}

impl McpAwareBotToolRegistry {
    #[must_use]
    pub fn new(
        inner: Arc<dyn AgentToolRegistry>,
        mcp: Option<Arc<McpService>>,
        catalog: BotMcpCatalog,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Self {
        Self {
            inner,
            mcp,
            catalog,
            org_id,
            space_id,
        }
    }
}

impl AgentToolRegistry for McpAwareBotToolRegistry {
    fn list_tools(&self) -> Vec<AgentToolSpec> {
        let mut list = self.inner.list_tools();
        for d in &self.catalog.descriptors {
            if list.iter().any(|existing| existing.name == d.name) {
                continue;
            }
            list.push(AgentToolSpec {
                name: d.name.clone(),
                description: d.description.clone(),
                parameters: d.parameters_schema.clone(),
                risk_level: match d.risk_level {
                    ToolRiskLevel::ReadOnly => AgentToolRiskLevel::ReadOnly,
                    ToolRiskLevel::WriteRequiresApproval => {
                        AgentToolRiskLevel::WriteRequiresApproval
                    }
                },
                plugin_id: Some("mcp".to_string()),
                required_capabilities: Vec::new(),
            });
        }
        list
    }

    fn execute<'a>(
        &'a self,
        call: AgentToolCall,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        if self.catalog.contains(&call.name) {
            let mcp = self.mcp.clone();
            let catalog = self.catalog.clone();
            let org_id = self.org_id;
            let space_id = self.space_id;
            return Box::pin(async move {
                let Some(mcp_svc) = mcp else {
                    return Err(AgentError::Tool {
                        tool_name: call.name,
                        message: "MCP service not attached".to_string(),
                    });
                };
                let outcome = invoke_bot_mcp_tool(
                    &mcp_svc,
                    &catalog,
                    org_id,
                    space_id,
                    &call.name,
                    &call.arguments,
                )
                .await
                .ok_or_else(|| AgentError::Tool {
                    tool_name: call.name.clone(),
                    message: "MCP tool not found in bot catalog".to_string(),
                })?;
                let success = outcome.status == "succeeded";
                let output = serde_json::to_string(&outcome.result_json)
                    .unwrap_or_else(|_| outcome.summary.clone());
                let meta = json!({
                    "summary": outcome.summary,
                    "status": outcome.status,
                    "approval_id": outcome.approval_id,
                });
                Ok(AgentToolResult {
                    call_id: call.id,
                    tool_name: call.name,
                    output,
                    success,
                    metadata: Some(meta),
                })
            });
        }
        self.inner.execute(call, cancel)
    }
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "mcp".to_string()
    } else {
        trimmed
    }
}

/// Resolves `(provider_id, effective_model_override)` preferring the bot's configured model.
///
/// If an enabled provider advertises `requested_model` (either as `default_model` or inside
/// `models`), that provider is selected with `Some(requested_model)`. If the model's provider
/// was deleted or disabled, gracefully falls back to the org default (or first enabled)
/// provider with `None` so the provider's own active default model is used.
#[must_use]
pub fn resolve_provider_and_model(
    providers: &[ProviderSummary],
    requested_model: Option<&str>,
) -> Option<(ProviderId, Option<String>)> {
    let enabled: Vec<&ProviderSummary> = providers.iter().filter(|p| p.enabled).collect();
    if enabled.is_empty() {
        return None;
    }
    if let Some(model) = requested_model.map(str::trim).filter(|m| !m.is_empty()) {
        let supports = |p: &&ProviderSummary| {
            p.default_model.trim() == model || p.models.iter().any(|m| m.trim() == model)
        };
        if let Some(matched) = enabled
            .iter()
            .find(|p| p.is_default && supports(p))
            .or_else(|| enabled.iter().find(|p| supports(p)))
        {
            return Some((matched.id, Some(model.to_string())));
        }
    }
    let fallback = enabled
        .iter()
        .find(|p| p.is_default)
        .copied()
        .or_else(|| enabled.first().copied())?;
    Some((fallback.id, None))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use chrono::Utc;
    use fdbase_proto::dto::mcp::McpTransport;

    use super::*;

    fn sample_server(
        name: &str,
        enabled: bool,
        disabled: &[&str],
    ) -> (McpServerSummary, Vec<McpDiscoveredTool>) {
        let now = Utc::now();
        let tools = vec![
            McpDiscoveredTool {
                name: "search_issues".to_string(),
                description: "Search tracker issues".to_string(),
                input_schema: json!({"type": "object"}),
                read_only: true,
            },
            McpDiscoveredTool {
                name: "delete_issue".to_string(),
                description: "Delete issue".to_string(),
                input_schema: json!({"type": "object"}),
                read_only: false,
            },
        ];
        let srv = McpServerSummary {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: Some(SpaceId::new()),
            name: name.to_string(),
            transport: McpTransport::Http,
            endpoint_url: Some("https://mcp.example/rpc".to_string()),
            command: None,
            args: Vec::new(),
            has_headers_secret: false,
            enabled,
            allow_private: false,
            consecutive_failures: 0,
            circuit_open_until: None,
            last_error: None,
            last_healthy_at: None,
            discovered_tools: tools.clone(),
            disabled_tools: disabled.iter().map(|s| (*s).to_string()).collect(),
            tool_stats: BTreeMap::new(),
            created_at: now,
            updated_at: now,
        };
        let pruned = enabled_tools_for_server(&srv);
        (srv, pruned)
    }

    #[test]
    fn build_bot_mcp_catalog_prunes_disabled_tools_and_disabled_servers() {
        let active = sample_server("Linear MCP", true, &["delete_issue"]);
        let disabled_srv = sample_server("Disabled MCP", false, &[]);
        let catalog = build_bot_mcp_catalog(&[active, disabled_srv]);

        assert_eq!(catalog.descriptors.len(), 1);
        assert_eq!(
            catalog.descriptors[0].name,
            "mcp__linear_mcp__search_issues"
        );
        assert_eq!(catalog.descriptors[0].risk_level, ToolRiskLevel::ReadOnly);
        assert!(catalog.contains("mcp__linear_mcp__search_issues"));
        assert!(!catalog.contains("mcp__linear_mcp__delete_issue"));
    }

    #[test]
    fn bot_permits_mcp_tools_respects_allowlist_and_default_open() {
        assert!(bot_permits_mcp_tools(&[]));

        let now = Utc::now();
        let mcp_binding = BotPluginBindingDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            bot_id: Uuid::new_v4(),
            plugin_id: "mcp.linear".to_string(),
            plugin_driver: "mcp".to_string(),
            allowed_capabilities: vec!["read".to_string()],
            required_role: "member".to_string(),
            hitl_required: false,
            enabled: true,
            created_at: now,
            updated_at: now,
        };
        assert!(bot_permits_mcp_tools(std::slice::from_ref(&mcp_binding)));

        let disabled = BotPluginBindingDto {
            enabled: false,
            ..mcp_binding
        };
        assert!(!bot_permits_mcp_tools(&[disabled]));
    }
}
