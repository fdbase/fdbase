//! Model Context Protocol (MCP) server configuration, tool invocation, and JSON-RPC 2.0 DTOs.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{AppError, OrgId, SpaceId};

/// Transport protocol used to communicate with an MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpTransport {
    Http,
    Stdio,
}

impl McpTransport {
    /// Returns the canonical snake_case string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Stdio => "stdio",
        }
    }

    /// Parses an MCP transport kind from a string (case-insensitive, trimmed).
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "http" => Ok(Self::Http),
            "stdio" => Ok(Self::Stdio),
            other => Err(AppError::BadRequest(format!(
                "invalid McpTransport value '{other}'"
            ))),
        }
    }
}

impl fmt::Display for McpTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for McpTransport {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Tool descriptor discovered from a connected MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpDiscoveredTool {
    pub name: String,
    pub description: String,
    pub input_schema: serde_json::Value,
    #[serde(default)]
    pub read_only: bool,
}

/// Per-tool invocation telemetry persisted in `mcp_servers.tool_stats_json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpToolStats {
    #[serde(default)]
    pub call_count: u64,
    #[serde(default)]
    pub error_count: u64,
    #[serde(default)]
    pub avg_latency_ms: u64,
    #[serde(default)]
    pub last_latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_called_at: Option<DateTime<Utc>>,
}

/// Administrative summary of an MCP server (never exposes secret headers).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpServerSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub name: String,
    pub transport: McpTransport,
    pub endpoint_url: Option<String>,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub has_headers_secret: bool,
    pub enabled: bool,
    pub allow_private: bool,
    pub consecutive_failures: i32,
    pub circuit_open_until: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub last_healthy_at: Option<DateTime<Utc>>,
    pub discovered_tools: Vec<McpDiscoveredTool>,
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    #[serde(default)]
    pub tool_stats: BTreeMap<String, McpToolStats>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to register a new MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateMcpServerRequest {
    pub space_id: Option<SpaceId>,
    pub name: String,
    pub transport: McpTransport,
    pub endpoint_url: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub headers_json: Option<serde_json::Value>,
    pub enabled: Option<bool>,
    pub allow_private: Option<bool>,
}

/// Request payload to update an existing MCP server configuration or reset its circuit breaker.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMcpServerRequest {
    pub name: Option<String>,
    pub endpoint_url: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub headers_json: Option<serde_json::Value>,
    pub enabled: Option<bool>,
    pub allow_private: Option<bool>,
    pub reset_circuit: Option<bool>,
    #[serde(default)]
    pub disabled_tools: Option<Vec<String>>,
}

/// Conflict resolution strategy for batch MCP server imports (defaults to `skip`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpImportConflictStrategy {
    #[default]
    Skip,
    Merge,
    Overwrite,
}

/// Single server entry in a batch MCP import preview or apply request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpImportServerEntry {
    pub name: String,
    pub transport: McpTransport,
    pub endpoint_url: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub headers_json: Option<serde_json::Value>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub allow_private: Option<bool>,
    #[serde(default)]
    pub disabled_tools: Option<Vec<String>>,
}

/// Request payload for `POST /api/v1/mcp/servers/import/preview` and `POST /api/v1/mcp/servers/import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpImportPreviewRequest {
    pub space_id: Option<SpaceId>,
    #[serde(default)]
    pub strategy: McpImportConflictStrategy,
    #[serde(default)]
    pub dry_run: Option<bool>,
    #[serde(default)]
    pub servers: Vec<McpImportServerEntry>,
    #[serde(default, rename = "mcpServers")]
    pub mcp_servers: Option<serde_json::Value>,
}

/// Planned action for an individual server entry during MCP import preview/apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpImportAction {
    Create,
    Skip,
    Merge,
    Overwrite,
    Invalid,
}

/// Diff item describing how an imported MCP server entry will be handled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpImportPreviewItem {
    pub name: String,
    pub transport: McpTransport,
    pub action: McpImportAction,
    pub existing_server_id: Option<Uuid>,
    pub conflict: bool,
    #[serde(default)]
    pub changed_fields: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Response payload for MCP import dry-run preview and apply operations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpImportPreviewResponse {
    pub dry_run: bool,
    pub strategy: McpImportConflictStrategy,
    pub total: usize,
    pub creates: usize,
    pub skips: usize,
    pub merges: usize,
    pub overwrites: usize,
    pub invalid: usize,
    pub items: Vec<McpImportPreviewItem>,
    #[serde(default)]
    pub applied_servers: Vec<McpServerSummary>,
}

fn default_true() -> bool {
    true
}

/// Response payload returned after synchronizing tools from an MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpSyncResponse {
    pub server: McpServerSummary,
    pub tools_synced: usize,
    #[serde(default = "default_true")]
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
}

/// Request payload to invoke a discovered tool on an MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InvokeMcpToolRequest {
    pub tool_name: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
    pub space_id: Option<SpaceId>,
}

/// Response payload returned from an MCP tool invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpToolCallResponse {
    pub ok: bool,
    pub is_error: bool,
    pub content: serde_json::Value,
    pub circuit_open: bool,
    pub error: Option<String>,
    #[serde(default)]
    pub latency_ms: u64,
}

/// Inbound JSON-RPC 2.0 request envelope for Reverse MCP endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpJsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<serde_json::Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// JSON-RPC 2.0 error object returned in Reverse MCP responses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpJsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

/// Outbound JSON-RPC 2.0 response envelope for Reverse MCP endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct McpJsonRpcResponse {
    pub jsonrpc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<McpJsonRpcError>,
}
