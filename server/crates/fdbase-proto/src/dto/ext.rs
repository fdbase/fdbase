//! Extension hub DTOs: agent tool descriptors/invocations and global cross-module search hits.

pub use fdbase_ext_schema::{ToolDescriptor, ToolRiskLevel};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::SpaceId;

/// Structured request to invoke a named agent tool with JSON arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ToolInvocation {
    pub tool_name: String,
    pub arguments: serde_json::Value,
}

/// Structured execution result returned by an agent tool handler.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ToolExecutionOutput {
    pub tool_name: String,
    pub ok: bool,
    pub summary: String,
    pub result_json: serde_json::Value,
}

/// Single cross-module search hit identified by a canonical `fdb://` URI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GlobalSearchHit {
    pub uri: String,
    pub module_id: String,
    pub kind: String,
    pub id: String,
    pub space_id: SpaceId,
    pub title: String,
    pub snippet: String,
}

/// Aggregated cross-module search response returned by `GET /api/v1/search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GlobalSearchResponse {
    pub query: String,
    pub hits: Vec<GlobalSearchHit>,
}
