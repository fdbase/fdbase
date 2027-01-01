//! Pure MCP tool control, schema pruning, telemetry accumulation, and JSON-RPC parsing helpers.

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use fdbase_proto::dto::mcp::{McpDiscoveredTool, McpServerSummary, McpToolStats};
use serde_json::{Value, json};

/// Returns the discovered tools of `server` with all `disabled_tools` pruned out.
#[must_use]
pub fn filter_enabled_tools(server: &McpServerSummary) -> Vec<McpDiscoveredTool> {
    if server.disabled_tools.is_empty() {
        return server.discovered_tools.clone();
    }
    let disabled: HashSet<&str> = server.disabled_tools.iter().map(String::as_str).collect();
    server
        .discovered_tools
        .iter()
        .filter(|tool| !disabled.contains(tool.name.as_str()))
        .cloned()
        .collect()
}

/// Returns `true` when `tool_name` is disabled on `server`.
#[must_use]
pub fn is_tool_disabled(server: &McpServerSummary, tool_name: &str) -> bool {
    server.disabled_tools.iter().any(|t| t == tool_name)
}

/// Normalizes a raw `disabled_tools` list (trim, deduplicate, sort).
#[must_use]
pub fn normalize_disabled_tools(raw: &[String]) -> Vec<String> {
    let mut set = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if !trimmed.is_empty() && set.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out.sort();
    out
}

/// Updates an in-memory per-tool telemetry entry with the latest invocation result.
pub fn apply_tool_stats_sample(
    stats: &mut BTreeMap<String, McpToolStats>,
    tool_name: &str,
    latency_ms: u64,
    error: Option<&str>,
    now: DateTime<Utc>,
) {
    let entry = stats.entry(tool_name.to_string()).or_default();
    let prev_total = entry.avg_latency_ms.saturating_mul(entry.call_count);
    entry.call_count = entry.call_count.saturating_add(1);
    entry.avg_latency_ms = prev_total.saturating_add(latency_ms) / entry.call_count;
    entry.last_latency_ms = latency_ms;
    entry.last_called_at = Some(now);
    if let Some(err_msg) = error {
        entry.error_count = entry.error_count.saturating_add(1);
        entry.last_error = Some(err_msg.chars().take(240).collect());
    } else {
        entry.last_error = None;
    }
}

pub(crate) fn parse_headers_object(val: &Value) -> Result<HashMap<String, String>, AppError> {
    if val.is_null() {
        return Ok(HashMap::new());
    }
    let obj = val.as_object().ok_or_else(|| {
        AppError::BadRequest("headers_json must be a JSON object of string key/value pairs".into())
    })?;
    let mut out = HashMap::with_capacity(obj.len());
    for (k, v) in obj {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let val_str = v.as_str().ok_or_else(|| {
            AppError::BadRequest(format!("header '{key}' value must be a JSON string"))
        })?;
        out.insert(key.to_string(), val_str.to_string());
    }
    Ok(out)
}

pub(crate) fn parse_sse_jsonrpc_response(body: &str) -> Result<Value, AppError> {
    let mut last_valid: Option<Value> = None;
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(payload)
                && val.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
            {
                last_valid = Some(val);
            }
        }
    }
    last_valid.ok_or_else(|| {
        AppError::Internal("MCP SSE response did not contain a JSON-RPC 2.0 frame".into())
    })
}

pub(crate) fn extract_jsonrpc_result(rpc_value: Value) -> Result<Value, AppError> {
    if let Some(err_obj) = rpc_value.get("error") {
        let code = err_obj
            .get("code")
            .and_then(Value::as_i64)
            .unwrap_or(-32000);
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown MCP error");
        return Err(AppError::Internal(format!("MCP RPC error ({code}): {msg}")));
    }
    rpc_value
        .get("result")
        .cloned()
        .ok_or_else(|| AppError::Internal("MCP JSON-RPC response missing 'result' field".into()))
}

pub(crate) fn parse_discovered_tools(result_val: &Value) -> Vec<McpDiscoveredTool> {
    let Some(arr) = result_val.get("tools").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .or_else(|| item.get("input_schema"))
                .cloned()
                .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
            let read_only = item
                .get("annotations")
                .and_then(|a| a.get("readOnlyHint"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Some(McpDiscoveredTool {
                name: name.to_string(),
                description,
                input_schema,
                read_only,
            })
        })
        .collect()
}
