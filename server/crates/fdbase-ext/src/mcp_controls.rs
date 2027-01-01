//! MCP per-tool disable filtering (schema pruning), atomic per-tool invocation statistics,
//! and 3-state (`skip` / `merge` / `overwrite`) dry-run import conflict planner.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::mcp::{
    CreateMcpServerRequest, McpDiscoveredTool, McpImportAction, McpImportConflictStrategy,
    McpImportPreviewItem, McpImportPreviewRequest, McpImportPreviewResponse, McpImportServerEntry,
    McpServerSummary, McpToolStats, McpTransport, UpdateMcpServerRequest,
};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use uuid::Uuid;

use crate::mcp::{McpService, is_circuit_open};

const MAX_TOOL_STAT_ERROR_CHARS: usize = 500;

/// Normalizes a list of disabled tool names: trims whitespace, drops empty entries,
/// and returns a deterministic sorted deduplicated list.
#[must_use]
pub fn normalize_disabled_tools(raw: &[String]) -> Vec<String> {
    let mut set = BTreeSet::new();
    for item in raw {
        let trimmed = item.trim();
        if !trimmed.is_empty() {
            set.insert(trimmed.to_string());
        }
    }
    set.into_iter().collect()
}

/// Returns `true` when `tool_name` is disabled in `disabled_tools`.
#[must_use]
pub fn is_tool_disabled(disabled_tools: &[String], tool_name: &str) -> bool {
    let needle = tool_name.trim();
    if needle.is_empty() {
        return false;
    }
    disabled_tools.iter().any(|t| t.trim() == needle)
}

/// Filters `discovered` MCP tools by removing any tool present in `disabled_tools`
/// so disabled schemas are pruned before LLM / Bot / Harness injection.
#[must_use]
pub fn filter_enabled_tools(
    discovered: &[McpDiscoveredTool],
    disabled_tools: &[String],
) -> Vec<McpDiscoveredTool> {
    if disabled_tools.is_empty() {
        return discovered.to_vec();
    }
    discovered
        .iter()
        .filter(|tool| !is_tool_disabled(disabled_tools, &tool.name))
        .cloned()
        .collect()
}

/// Returns only the enabled discovered tools for a given [`McpServerSummary`].
#[must_use]
pub fn enabled_tools_for_server(server: &McpServerSummary) -> Vec<McpDiscoveredTool> {
    if !server.enabled {
        return Vec::new();
    }
    filter_enabled_tools(&server.discovered_tools, &server.disabled_tools)
}

/// Pure helper computing updated per-tool invocation statistics.
#[must_use]
pub fn compute_updated_tool_stats(
    existing: Option<&McpToolStats>,
    latency_ms: u64,
    is_error: bool,
    error_msg: Option<&str>,
    now: DateTime<Utc>,
) -> McpToolStats {
    let prev = existing.cloned().unwrap_or_default();
    let call_count = prev.call_count.saturating_add(1);
    let error_count = prev.error_count.saturating_add(u64::from(is_error));
    let total_latency = (u128::from(prev.avg_latency_ms) * u128::from(prev.call_count))
        .saturating_add(u128::from(latency_ms));
    let avg_latency_ms = u64::try_from(total_latency / u128::from(call_count)).unwrap_or(u64::MAX);
    let last_error = if is_error {
        error_msg.map(|msg| msg.chars().take(MAX_TOOL_STAT_ERROR_CHARS).collect())
    } else {
        None
    };

    McpToolStats {
        call_count,
        error_count,
        avg_latency_ms,
        last_latency_ms: latency_ms,
        last_error,
        last_called_at: Some(now),
    }
}

/// Atomically updates `mcp_servers.tool_stats_json[tool_name]` in PG17 using `jsonb_set`
/// so concurrent tool calls never lose call counts or latency aggregates.
pub async fn record_tool_stat_in_db(
    db: &DbPool,
    server_id: Uuid,
    tool_name: &str,
    latency_ms: u64,
    is_error: bool,
    error_msg: Option<&str>,
) -> Result<(), AppError> {
    let truncated_err: Option<String> = if is_error {
        error_msg.map(|msg| msg.chars().take(MAX_TOOL_STAT_ERROR_CHARS).collect())
    } else {
        None
    };
    let latency_i64 = i64::try_from(latency_ms).unwrap_or(i64::MAX);

    sqlx::query(
        r#"
        UPDATE mcp_servers
        SET tool_stats_json = jsonb_set(
                COALESCE(tool_stats_json, '{}'::jsonb),
                ARRAY[$2::text],
                jsonb_strip_nulls(jsonb_build_object(
                    'call_count',
                        COALESCE((tool_stats_json -> $2 ->> 'call_count')::bigint, 0) + 1,
                    'error_count',
                        COALESCE((tool_stats_json -> $2 ->> 'error_count')::bigint, 0)
                        + CASE WHEN $4::boolean THEN 1 ELSE 0 END,
                    'avg_latency_ms',
                        (
                            COALESCE((tool_stats_json -> $2 ->> 'avg_latency_ms')::bigint, 0)
                            * COALESCE((tool_stats_json -> $2 ->> 'call_count')::bigint, 0)
                            + $3::bigint
                        )
                        / (COALESCE((tool_stats_json -> $2 ->> 'call_count')::bigint, 0) + 1),
                    'last_latency_ms', $3::bigint,
                    'last_error', $5::text,
                    'last_called_at', to_jsonb(now())
                )),
                true
            ),
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(server_id)
    .bind(tool_name)
    .bind(latency_i64)
    .bind(is_error)
    .bind(truncated_err)
    .execute(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed updating mcp tool_stats_json: {err}")))?;

    Ok(())
}

/// Extracts [`McpImportServerEntry`] items from either `req.servers` or a Claude/Cursor-style
/// `{"mcpServers": { "<name>": { ... } }}` object.
pub fn parse_import_entries(
    req: &McpImportPreviewRequest,
) -> Result<Vec<McpImportServerEntry>, AppError> {
    let mut entries = req.servers.clone();

    if let Some(raw_map) = &req.mcp_servers {
        let obj = raw_map.as_object().ok_or_else(|| {
            AppError::BadRequest("mcpServers must be a JSON object keyed by server name".into())
        })?;
        for (name, cfg) in obj {
            let cfg_obj = cfg.as_object().ok_or_else(|| {
                AppError::BadRequest(format!("mcpServers['{name}'] must be a JSON object"))
            })?;
            let endpoint_url = cfg_obj
                .get("url")
                .or_else(|| cfg_obj.get("endpoint_url"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let command = cfg_obj
                .get("command")
                .and_then(Value::as_str)
                .map(str::to_string);
            let transport = if let Some(t) = cfg_obj.get("transport").and_then(Value::as_str) {
                McpTransport::parse(t)?
            } else if endpoint_url
                .as_deref()
                .is_some_and(|u| !u.trim().is_empty())
            {
                McpTransport::Http
            } else {
                McpTransport::Stdio
            };
            let args: Vec<String> = cfg_obj
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let headers_json = cfg_obj
                .get("headers")
                .or_else(|| cfg_obj.get("headers_json"))
                .cloned();
            let enabled = cfg_obj.get("enabled").and_then(Value::as_bool);
            let allow_private = cfg_obj.get("allow_private").and_then(Value::as_bool);
            let disabled_tools =
                cfg_obj
                    .get("disabled_tools")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    });

            entries.push(McpImportServerEntry {
                name: name.clone(),
                transport,
                endpoint_url,
                command,
                args,
                headers_json,
                enabled,
                allow_private,
                disabled_tools,
            });
        }
    }

    Ok(entries)
}

/// Computes a 3-state (`skip` default / `merge` / `overwrite`) dry-run conflict plan comparing
/// incoming `entries` against `existing` servers by case-insensitive trimmed server name.
#[must_use]
pub fn plan_mcp_import(
    existing: &[McpServerSummary],
    entries: &[McpImportServerEntry],
    strategy: McpImportConflictStrategy,
    dry_run: bool,
) -> McpImportPreviewResponse {
    let existing_by_name: BTreeMap<String, &McpServerSummary> = existing
        .iter()
        .map(|srv| (srv.name.trim().to_ascii_lowercase(), srv))
        .collect();

    let mut items = Vec::with_capacity(entries.len());
    let mut creates = 0usize;
    let mut skips = 0usize;
    let mut merges = 0usize;
    let mut overwrites = 0usize;
    let mut invalid = 0usize;

    for entry in entries {
        let trimmed_name = entry.name.trim();
        if trimmed_name.is_empty() {
            invalid += 1;
            items.push(McpImportPreviewItem {
                name: entry.name.clone(),
                transport: entry.transport,
                action: McpImportAction::Invalid,
                existing_server_id: None,
                conflict: false,
                changed_fields: Vec::new(),
                reason: Some("server name must not be empty".to_string()),
            });
            continue;
        }

        if let Some(reason) = validate_entry_shape(entry) {
            invalid += 1;
            items.push(McpImportPreviewItem {
                name: trimmed_name.to_string(),
                transport: entry.transport,
                action: McpImportAction::Invalid,
                existing_server_id: None,
                conflict: false,
                changed_fields: Vec::new(),
                reason: Some(reason),
            });
            continue;
        }

        let key = trimmed_name.to_ascii_lowercase();
        match existing_by_name.get(&key) {
            None => {
                creates += 1;
                items.push(McpImportPreviewItem {
                    name: trimmed_name.to_string(),
                    transport: entry.transport,
                    action: McpImportAction::Create,
                    existing_server_id: None,
                    conflict: false,
                    changed_fields: vec!["new".to_string()],
                    reason: None,
                });
            }
            Some(prev) => {
                let changed_fields = diff_server_fields(prev, entry);
                match strategy {
                    McpImportConflictStrategy::Skip => {
                        skips += 1;
                        items.push(McpImportPreviewItem {
                            name: trimmed_name.to_string(),
                            transport: entry.transport,
                            action: McpImportAction::Skip,
                            existing_server_id: Some(prev.id),
                            conflict: true,
                            changed_fields,
                            reason: Some(
                                "existing MCP server with same name preserved (strategy=skip)"
                                    .to_string(),
                            ),
                        });
                    }
                    McpImportConflictStrategy::Merge => {
                        merges += 1;
                        items.push(McpImportPreviewItem {
                            name: trimmed_name.to_string(),
                            transport: entry.transport,
                            action: McpImportAction::Merge,
                            existing_server_id: Some(prev.id),
                            conflict: true,
                            changed_fields,
                            reason: Some(
                                "merges non-empty fields and unions disabled_tools into existing server"
                                    .to_string(),
                            ),
                        });
                    }
                    McpImportConflictStrategy::Overwrite => {
                        overwrites += 1;
                        items.push(McpImportPreviewItem {
                            name: trimmed_name.to_string(),
                            transport: entry.transport,
                            action: McpImportAction::Overwrite,
                            existing_server_id: Some(prev.id),
                            conflict: true,
                            changed_fields,
                            reason: Some(
                                "replaces existing server configuration fields with imported values"
                                    .to_string(),
                            ),
                        });
                    }
                }
            }
        }
    }

    McpImportPreviewResponse {
        dry_run,
        strategy,
        total: entries.len(),
        creates,
        skips,
        merges,
        overwrites,
        invalid,
        items,
        applied_servers: Vec::new(),
    }
}

/// Computes merged `disabled_tools` by taking the union of existing and incoming tool names.
#[must_use]
pub fn merge_disabled_tools(existing: &[String], incoming: Option<&[String]>) -> Vec<String> {
    let mut combined = existing.to_vec();
    if let Some(extra) = incoming {
        combined.extend(extra.iter().cloned());
    }
    normalize_disabled_tools(&combined)
}

fn validate_entry_shape(entry: &McpImportServerEntry) -> Option<String> {
    match entry.transport {
        McpTransport::Http => {
            if entry
                .endpoint_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            {
                return Some("HTTP MCP server requires a non-empty endpoint_url".to_string());
            }
        }
        McpTransport::Stdio => {
            if entry
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
            {
                return Some("Stdio MCP server requires a non-empty command".to_string());
            }
        }
    }
    None
}

fn diff_server_fields(prev: &McpServerSummary, entry: &McpImportServerEntry) -> Vec<String> {
    let mut changed = Vec::new();
    if prev.transport != entry.transport {
        changed.push("transport".to_string());
    }
    if entry.endpoint_url.is_some() && entry.endpoint_url != prev.endpoint_url {
        changed.push("endpoint_url".to_string());
    }
    if entry.command.is_some() && entry.command != prev.command {
        changed.push("command".to_string());
    }
    if !entry.args.is_empty() && entry.args != prev.args {
        changed.push("args".to_string());
    }
    if entry.headers_json.is_some() {
        changed.push("headers_json".to_string());
    }
    if let Some(en) = entry.enabled
        && en != prev.enabled
    {
        changed.push("enabled".to_string());
    }
    if let Some(ap) = entry.allow_private
        && ap != prev.allow_private
    {
        changed.push("allow_private".to_string());
    }
    if let Some(ref incoming_disabled) = entry.disabled_tools {
        let norm_in = normalize_disabled_tools(incoming_disabled);
        let norm_prev = normalize_disabled_tools(&prev.disabled_tools);
        if norm_in != norm_prev {
            changed.push("disabled_tools".to_string());
        }
    }
    changed
}

impl McpService {
    /// Explicitly resets the 3-failure circuit breaker (`consecutive_failures = 0`,
    /// `circuit_open_until = NULL`, `last_error = NULL`) for an MCP server.
    pub async fn reset_circuit(
        &self,
        org_id: OrgId,
        id: Uuid,
    ) -> Result<McpServerSummary, AppError> {
        self.update_server(
            org_id,
            id,
            UpdateMcpServerRequest {
                reset_circuit: Some(true),
                ..Default::default()
            },
        )
        .await
    }

    /// Lists enabled, circuit-closed MCP servers together with their schema-pruned enabled tools
    /// (`discovered_tools` minus `disabled_tools_json`).
    pub async fn list_enabled_tools(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<(McpServerSummary, Vec<McpDiscoveredTool>)>, AppError> {
        let now = Utc::now();
        let servers = self.list_servers(org_id, space_id).await?;
        let mut out = Vec::new();
        for srv in servers {
            if !srv.enabled || is_circuit_open(srv.circuit_open_until, now) {
                continue;
            }
            let tools = enabled_tools_for_server(&srv);
            if !tools.is_empty() {
                out.push((srv, tools));
            }
        }
        Ok(out)
    }

    /// Computes a non-destructive dry-run preview of an MCP server import with 3-state
    /// conflict resolution (`skip` default / `merge` / `overwrite`).
    pub async fn preview_import(
        &self,
        org_id: OrgId,
        req: &McpImportPreviewRequest,
    ) -> Result<McpImportPreviewResponse, AppError> {
        let entries = parse_import_entries(req)?;
        let existing = self.list_servers(org_id, req.space_id).await?;
        Ok(plan_mcp_import(&existing, &entries, req.strategy, true))
    }

    /// Applies (or dry-runs when `req.dry_run == Some(true)`) a batch MCP server import using
    /// 3-state conflict resolution (`skip` default / `merge` / `overwrite`).
    pub async fn apply_import(
        &self,
        org_id: OrgId,
        created_by: UserId,
        req: McpImportPreviewRequest,
    ) -> Result<McpImportPreviewResponse, AppError> {
        let entries = parse_import_entries(&req)?;
        let existing = self.list_servers(org_id, req.space_id).await?;
        let dry_run = req.dry_run.unwrap_or(false);
        let mut plan = plan_mcp_import(&existing, &entries, req.strategy, dry_run);
        if dry_run {
            return Ok(plan);
        }

        let existing_by_id: BTreeMap<Uuid, &McpServerSummary> =
            existing.iter().map(|s| (s.id, s)).collect();

        for (item, entry) in plan.items.iter().zip(entries.iter()) {
            match item.action {
                McpImportAction::Create => {
                    let created = self
                        .create_server(
                            org_id,
                            created_by,
                            CreateMcpServerRequest {
                                space_id: req.space_id,
                                name: entry.name.trim().to_string(),
                                transport: entry.transport,
                                endpoint_url: entry.endpoint_url.clone(),
                                command: entry.command.clone(),
                                args: entry.args.clone(),
                                headers_json: entry.headers_json.clone(),
                                enabled: entry.enabled,
                                allow_private: entry.allow_private,
                            },
                        )
                        .await?;
                    let final_srv = if let Some(ref disabled) = entry.disabled_tools {
                        self.update_server(
                            org_id,
                            created.id,
                            UpdateMcpServerRequest {
                                disabled_tools: Some(normalize_disabled_tools(disabled)),
                                ..Default::default()
                            },
                        )
                        .await?
                    } else {
                        created
                    };
                    plan.applied_servers.push(final_srv);
                }
                McpImportAction::Merge => {
                    if let Some(prev_id) = item.existing_server_id
                        && let Some(prev) = existing_by_id.get(&prev_id)
                    {
                        let merged_disabled = merge_disabled_tools(
                            &prev.disabled_tools,
                            entry.disabled_tools.as_deref(),
                        );
                        let updated = self
                            .update_server(
                                org_id,
                                prev_id,
                                UpdateMcpServerRequest {
                                    endpoint_url: entry.endpoint_url.clone(),
                                    command: entry.command.clone(),
                                    args: (!entry.args.is_empty()).then(|| entry.args.clone()),
                                    headers_json: entry.headers_json.clone(),
                                    enabled: entry.enabled,
                                    allow_private: entry.allow_private,
                                    disabled_tools: Some(merged_disabled),
                                    ..Default::default()
                                },
                            )
                            .await?;
                        plan.applied_servers.push(updated);
                    }
                }
                McpImportAction::Overwrite => {
                    if let Some(prev_id) = item.existing_server_id {
                        let updated = self
                            .update_server(
                                org_id,
                                prev_id,
                                UpdateMcpServerRequest {
                                    name: Some(entry.name.trim().to_string()),
                                    endpoint_url: entry.endpoint_url.clone(),
                                    command: entry.command.clone(),
                                    args: Some(entry.args.clone()),
                                    headers_json: entry.headers_json.clone(),
                                    enabled: Some(entry.enabled.unwrap_or(true)),
                                    allow_private: Some(entry.allow_private.unwrap_or(false)),
                                    disabled_tools: Some(
                                        entry
                                            .disabled_tools
                                            .as_deref()
                                            .map(normalize_disabled_tools)
                                            .unwrap_or_default(),
                                    ),
                                    reset_circuit: Some(true),
                                },
                            )
                            .await?;
                        plan.applied_servers.push(updated);
                    }
                }
                McpImportAction::Skip | McpImportAction::Invalid => {}
            }
        }

        Ok(plan)
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::OrgId;
    use serde_json::json;

    use super::*;

    fn sample_tool(name: &str) -> McpDiscoveredTool {
        McpDiscoveredTool {
            name: name.to_string(),
            description: format!("Tool {name}"),
            input_schema: json!({"type": "object"}),
            read_only: true,
        }
    }

    fn sample_server(name: &str, disabled_tools: Vec<String>) -> McpServerSummary {
        let now = Utc::now();
        McpServerSummary {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: None,
            name: name.to_string(),
            transport: McpTransport::Http,
            endpoint_url: Some("https://mcp.example.com/rpc".to_string()),
            command: None,
            args: Vec::new(),
            has_headers_secret: false,
            enabled: true,
            allow_private: false,
            consecutive_failures: 0,
            circuit_open_until: None,
            last_error: None,
            last_healthy_at: None,
            discovered_tools: vec![
                sample_tool("search_docs"),
                sample_tool("delete_doc"),
                sample_tool("list_tables"),
            ],
            disabled_tools,
            tool_stats: BTreeMap::new(),
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn disabled_tools_prune_discovered_schemas_and_normalize_deterministically() {
        let norm = normalize_disabled_tools(&[
            " delete_doc ".to_string(),
            "".to_string(),
            "delete_doc".to_string(),
            "alpha_tool".to_string(),
        ]);
        assert_eq!(norm, vec!["alpha_tool", "delete_doc"]);
        assert!(is_tool_disabled(&norm, "delete_doc"));
        assert!(!is_tool_disabled(&norm, "search_docs"));

        let srv = sample_server("docs-mcp", vec!["delete_doc".to_string()]);
        let enabled = enabled_tools_for_server(&srv);
        let names: Vec<&str> = enabled.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["search_docs", "list_tables"]);
    }

    #[test]
    fn compute_updated_tool_stats_tracks_rolling_avg_and_errors() {
        let now = Utc::now();
        let s1 = compute_updated_tool_stats(None, 100, false, None, now);
        assert_eq!(s1.call_count, 1);
        assert_eq!(s1.error_count, 0);
        assert_eq!(s1.avg_latency_ms, 100);
        assert_eq!(s1.last_latency_ms, 100);
        assert!(s1.last_error.is_none());

        let s2 = compute_updated_tool_stats(Some(&s1), 200, true, Some("timeout"), now);
        assert_eq!(s2.call_count, 2);
        assert_eq!(s2.error_count, 1);
        assert_eq!(s2.avg_latency_ms, 150);
        assert_eq!(s2.last_latency_ms, 200);
        assert_eq!(s2.last_error.as_deref(), Some("timeout"));

        let s3 = compute_updated_tool_stats(Some(&s2), 300, false, None, now);
        assert_eq!(s3.call_count, 3);
        assert_eq!(s3.error_count, 1);
        assert_eq!(s3.avg_latency_ms, 200);
        assert!(s3.last_error.is_none());
    }

    #[test]
    fn plan_mcp_import_supports_three_state_conflict_strategies_and_mcp_servers_map()
    -> Result<(), Box<dyn std::error::Error>> {
        let existing = vec![sample_server("github", vec!["danger_op".to_string()])];
        let req = McpImportPreviewRequest {
            space_id: None,
            strategy: McpImportConflictStrategy::Skip,
            dry_run: Some(true),
            servers: Vec::new(),
            mcp_servers: Some(json!({
                "github": {
                    "url": "https://mcp.github.example/rpc",
                    "disabled_tools": ["drop_repo"]
                },
                "linear": {
                    "url": "https://mcp.linear.example/rpc"
                },
                "broken": {
                    "transport": "http"
                }
            })),
        };
        let entries = parse_import_entries(&req)?;
        assert_eq!(entries.len(), 3);

        // Default: Skip
        let skip_plan = plan_mcp_import(&existing, &entries, McpImportConflictStrategy::Skip, true);
        assert!(skip_plan.dry_run);
        assert_eq!(skip_plan.creates, 1);
        assert_eq!(skip_plan.skips, 1);
        assert_eq!(skip_plan.invalid, 1);

        // Merge
        let merge_plan =
            plan_mcp_import(&existing, &entries, McpImportConflictStrategy::Merge, true);
        assert_eq!(merge_plan.creates, 1);
        assert_eq!(merge_plan.merges, 1);
        assert_eq!(merge_plan.invalid, 1);

        // Overwrite
        let overwrite_plan = plan_mcp_import(
            &existing,
            &entries,
            McpImportConflictStrategy::Overwrite,
            false,
        );
        assert_eq!(overwrite_plan.creates, 1);
        assert_eq!(overwrite_plan.overwrites, 1);
        assert_eq!(overwrite_plan.invalid, 1);

        // Merged disabled tools union
        let merged = merge_disabled_tools(&existing[0].disabled_tools, Some(&["drop_repo".into()]));
        assert_eq!(merged, vec!["danger_op", "drop_repo"]);
        Ok(())
    }
}
