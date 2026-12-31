//! Extension hub DTOs: agent tool descriptors/invocations and global cross-module search hits.

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{AppError, SpaceId};

/// Risk classification for an agent tool determining whether HITL approval is required.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolRiskLevel {
    ReadOnly,
    WriteRequiresApproval,
}

impl ToolRiskLevel {
    /// Returns the canonical snake_case string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WriteRequiresApproval => "write_requires_approval",
        }
    }
}

impl fmt::Display for ToolRiskLevel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ToolRiskLevel {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "read_only" => Ok(Self::ReadOnly),
            "write_requires_approval" => Ok(Self::WriteRequiresApproval),
            other => Err(AppError::BadRequest(format!(
                "invalid ToolRiskLevel value '{other}'"
            ))),
        }
    }
}

/// Static descriptor advertising a registered agent tool and its JSON parameter schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ToolDescriptor {
    pub name: String,
    pub module_id: String,
    pub description: String,
    pub risk_level: ToolRiskLevel,
    pub parameters_schema: serde_json::Value,
}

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
