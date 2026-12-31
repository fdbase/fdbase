//! Space SKILL.md management and static security scanning DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{OrgId, SpaceId, UserId};

/// Severity level for a static security finding in a SKILL.md document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SkillFindingSeverity {
    Critical,
    High,
    Medium,
}

/// Individual security finding detected while scanning a SKILL.md document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SkillSecurityFinding {
    pub rule_id: String,
    pub severity: SkillFindingSeverity,
    pub category: String,
    pub line: usize,
    pub snippet: String,
    pub description: String,
    pub remediation: String,
}

/// Aggregate security scan report for a SKILL.md document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SkillScanReport {
    pub safe: bool,
    #[serde(default)]
    pub findings: Vec<SkillSecurityFinding>,
}

/// Request payload to run a static security scan on SKILL.md content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ScanSkillRequest {
    pub content_md: String,
}

/// Summary of a persisted Space SKILL.md entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SkillSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub content_md: String,
    pub triggers: Vec<String>,
    pub enabled: bool,
    pub scan_status: String,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new Space SKILL.md entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateSkillRequest {
    pub space_id: SpaceId,
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub content_md: String,
    #[serde(default)]
    pub triggers: Vec<String>,
    pub enabled: Option<bool>,
}

/// Request payload to update an existing Space SKILL.md entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateSkillRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub content_md: Option<String>,
    pub triggers: Option<Vec<String>>,
    pub enabled: Option<bool>,
}
