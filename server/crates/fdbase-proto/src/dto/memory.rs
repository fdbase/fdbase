//! Pluggable memory (`MemoryHub`) narrow-waist DTOs (ADR-0002 Step 3 & ADR-0006 P1).

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{AppError, OrgId, SpaceId, UserId};

/// Default hot-tier token budget per Space.
pub const DEFAULT_HOT_TOKEN_CAP: i32 = 1200;
/// Default cold-index token budget per Space.
pub const DEFAULT_INDEX_TOKEN_CAP: i32 = 800;

const fn default_version_rev() -> i64 {
    1
}

const fn default_hot_token_cap() -> i32 {
    DEFAULT_HOT_TOKEN_CAP
}

const fn default_index_token_cap() -> i32 {
    DEFAULT_INDEX_TOKEN_CAP
}

/// Semantic category of a persisted memory entry.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryKind {
    #[default]
    Fact,
    Preference,
    Decision,
    Procedure,
    Episode,
}

impl MemoryKind {
    /// Returns the canonical snake_case string representation stored in PG17 and JSON.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Fact => "fact",
            Self::Preference => "preference",
            Self::Decision => "decision",
            Self::Procedure => "procedure",
            Self::Episode => "episode",
        }
    }

    /// Parses a memory kind from a case-insensitive string.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "fact" => Ok(Self::Fact),
            "preference" => Ok(Self::Preference),
            "decision" => Ok(Self::Decision),
            "procedure" => Ok(Self::Procedure),
            "episode" => Ok(Self::Episode),
            other => Err(AppError::BadRequest(format!(
                "invalid memory kind '{other}' (expected fact, preference, decision, procedure, or episode)"
            ))),
        }
    }
}

impl fmt::Display for MemoryKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryKind {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Storage and session-injection tier for a Space memory entry (ADR-0006).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryTier {
    HotIndex,
    #[default]
    ColdNote,
}

impl MemoryTier {
    /// Returns the canonical snake_case string representation stored in PG17 and JSON.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::HotIndex => "hot_index",
            Self::ColdNote => "cold_note",
        }
    }

    /// Parses a memory tier from a case-insensitive string.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "hot_index" => Ok(Self::HotIndex),
            "cold_note" => Ok(Self::ColdNote),
            other => Err(AppError::BadRequest(format!(
                "invalid memory tier '{other}' (expected 'hot_index' or 'cold_note')"
            ))),
        }
    }
}

impl fmt::Display for MemoryTier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryTier {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Origin/author classification for a Space memory entry (ADR-0006).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryAuthorKind {
    #[default]
    User,
    AgentHitl,
    Dream,
    Import,
    System,
}

impl MemoryAuthorKind {
    /// Returns the canonical snake_case string representation stored in PG17 and JSON.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::AgentHitl => "agent_hitl",
            Self::Dream => "dream",
            Self::Import => "import",
            Self::System => "system",
        }
    }

    /// Parses an author kind from a case-insensitive string.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "user" => Ok(Self::User),
            "agent_hitl" => Ok(Self::AgentHitl),
            "dream" => Ok(Self::Dream),
            "import" => Ok(Self::Import),
            "system" => Ok(Self::System),
            other => Err(AppError::BadRequest(format!(
                "invalid memory author_kind '{other}' (expected user, agent_hitl, dream, import, or system)"
            ))),
        }
    }
}

impl fmt::Display for MemoryAuthorKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryAuthorKind {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Active backing driver for a Space's `MemoryHub` binding.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub enum MemoryDriverKind {
    #[default]
    #[serde(rename = "builtin.space")]
    BuiltinSpace,
    #[serde(rename = "mcp")]
    Mcp,
}

impl MemoryDriverKind {
    /// Returns the canonical driver identifier matching SQL CHECK constraints and JSON.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::BuiltinSpace => "builtin.space",
            Self::Mcp => "mcp",
        }
    }

    /// Parses a memory driver identifier from a case-insensitive string.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "builtin.space" => Ok(Self::BuiltinSpace),
            "mcp" => Ok(Self::Mcp),
            other => Err(AppError::BadRequest(format!(
                "invalid memory driver '{other}' (expected 'builtin.space' or 'mcp')"
            ))),
        }
    }
}

impl fmt::Display for MemoryDriverKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for MemoryDriverKind {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Read view of a single Space-scoped memory entry with mandatory provenance URI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryEntryView {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub provider_id: String,
    pub strategy_skill_slug: String,
    pub kind: MemoryKind,
    #[serde(default)]
    pub tier: MemoryTier,
    #[serde(default)]
    pub topic_path: String,
    #[serde(default)]
    pub summary_line: String,
    #[serde(default)]
    pub content_fingerprint: String,
    #[serde(default)]
    pub author_kind: MemoryAuthorKind,
    #[serde(default)]
    pub token_estimate: i32,
    #[serde(default)]
    pub redaction_count: i32,
    #[serde(default = "default_version_rev")]
    pub version_rev: i64,
    pub content: String,
    pub source_uri: String,
    pub source_label: String,
    pub tags: Vec<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to ingest a new memory entry into a Space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryIngestRequest {
    #[serde(default)]
    pub kind: MemoryKind,
    pub content: String,
    pub source_uri: String,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub strategy_skill_slug: Option<String>,
    #[serde(default)]
    pub tier: Option<MemoryTier>,
    #[serde(default)]
    pub topic_path: Option<String>,
    #[serde(default)]
    pub summary_line: Option<String>,
    #[serde(default)]
    pub author_kind: Option<MemoryAuthorKind>,
}

/// Request payload to recall relevant memories within a Space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryRecallRequest {
    pub query: String,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub kind: Option<MemoryKind>,
    #[serde(default)]
    pub include_external_mcp: Option<bool>,
}

/// Ranked memory recall hit with relevance score and match channel metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MemoryRecallHit {
    pub entry: MemoryEntryView,
    pub score: f64,
    pub matched_via: String,
}

/// Response returned by `MemoryHub::recall`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MemoryRecallResponse {
    pub hits: Vec<MemoryRecallHit>,
    pub active_driver: MemoryDriverKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_fallback_notice: Option<String>,
}

/// Request payload to correct or refine an existing memory entry.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryUpdateRequest {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub kind: Option<MemoryKind>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub source_label: Option<String>,
    #[serde(default)]
    pub tier: Option<MemoryTier>,
    #[serde(default)]
    pub topic_path: Option<String>,
    #[serde(default)]
    pub summary_line: Option<String>,
    #[serde(default)]
    pub expected_rev: Option<i64>,
}

/// Confirmation payload returned when a memory entry is forgotten.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryForgetResponse {
    pub forgotten: bool,
    pub entry_id: Uuid,
    pub provider_id: String,
}

/// Historical version snapshot of a Space memory entry (ADR-0006).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryVersionView {
    pub id: Uuid,
    pub entry_id: Uuid,
    pub version_rev: i64,
    pub content: String,
    pub summary_line: String,
    pub tier: MemoryTier,
    pub topic_path: String,
    pub author_kind: MemoryAuthorKind,
    pub actor_user_id: Option<UserId>,
    pub change_reason: String,
    pub created_at: DateTime<Utc>,
}

/// Request payload to restore a memory entry to a prior version revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RestoreMemoryVersionRequest {
    pub version_rev: i64,
}

/// Conflict response body returned on HTTP 409 when `expected_rev` CAS check fails.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryConflictBody {
    pub error: String,
    pub expected_rev: i64,
    pub current_rev: i64,
    pub latest: MemoryEntryView,
}

/// Effective per-Space memory provider binding configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MemoryProviderConfigView {
    pub space_id: SpaceId,
    pub active_driver: MemoryDriverKind,
    pub mcp_server_id: Option<Uuid>,
    pub strategy_skill_slug: String,
    #[serde(default)]
    pub memory_rev: i64,
    #[serde(default = "default_hot_token_cap")]
    pub hot_token_cap: i32,
    #[serde(default = "default_index_token_cap")]
    pub index_token_cap: i32,
    #[serde(default)]
    pub dreamer_enabled: bool,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Request payload to update a Space's active memory driver and strategy skill binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateMemoryProviderConfigRequest {
    pub active_driver: MemoryDriverKind,
    #[serde(default)]
    pub mcp_server_id: Option<Uuid>,
    #[serde(default)]
    pub strategy_skill_slug: Option<String>,
    #[serde(default)]
    pub hot_token_cap: Option<i32>,
    #[serde(default)]
    pub index_token_cap: Option<i32>,
    #[serde(default)]
    pub dreamer_enabled: Option<bool>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn memory_enums_match_sql_and_json_strings() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(MemoryKind::default(), MemoryKind::Fact);
        for (variant, expected) in [
            (MemoryKind::Fact, "fact"),
            (MemoryKind::Preference, "preference"),
            (MemoryKind::Decision, "decision"),
            (MemoryKind::Procedure, "procedure"),
            (MemoryKind::Episode, "episode"),
        ] {
            assert_eq!(variant.as_str(), expected);
            assert_eq!(MemoryKind::parse(expected)?, variant);
            assert_eq!(serde_json::to_string(&variant)?, format!("\"{expected}\""));
        }
        assert!(MemoryKind::parse("unknown").is_err());

        assert_eq!(MemoryTier::default(), MemoryTier::ColdNote);
        for (variant, expected) in [
            (MemoryTier::HotIndex, "hot_index"),
            (MemoryTier::ColdNote, "cold_note"),
        ] {
            assert_eq!(variant.as_str(), expected);
            assert_eq!(MemoryTier::parse(expected)?, variant);
            assert_eq!(serde_json::to_string(&variant)?, format!("\"{expected}\""));
        }
        assert!(MemoryTier::parse("warm").is_err());

        assert_eq!(MemoryAuthorKind::default(), MemoryAuthorKind::User);
        for (variant, expected) in [
            (MemoryAuthorKind::User, "user"),
            (MemoryAuthorKind::AgentHitl, "agent_hitl"),
            (MemoryAuthorKind::Dream, "dream"),
            (MemoryAuthorKind::Import, "import"),
            (MemoryAuthorKind::System, "system"),
        ] {
            assert_eq!(variant.as_str(), expected);
            assert_eq!(MemoryAuthorKind::parse(expected)?, variant);
            assert_eq!(serde_json::to_string(&variant)?, format!("\"{expected}\""));
        }
        assert!(MemoryAuthorKind::parse("bot").is_err());

        assert_eq!(MemoryDriverKind::default(), MemoryDriverKind::BuiltinSpace);
        assert_eq!(MemoryDriverKind::BuiltinSpace.as_str(), "builtin.space");
        assert_eq!(MemoryDriverKind::Mcp.as_str(), "mcp");
        assert_eq!(
            serde_json::to_string(&MemoryDriverKind::BuiltinSpace)?,
            "\"builtin.space\""
        );
        assert_eq!(serde_json::to_string(&MemoryDriverKind::Mcp)?, "\"mcp\"");
        assert_eq!(
            MemoryDriverKind::parse("builtin.space")?,
            MemoryDriverKind::BuiltinSpace
        );
        assert_eq!(MemoryDriverKind::parse("MCP")?, MemoryDriverKind::Mcp);
        assert!(MemoryDriverKind::parse("builtin_space").is_err());
        Ok(())
    }

    #[test]
    fn memory_dtos_roundtrip_json() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let entry = MemoryEntryView {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            provider_id: "builtin.space".to_string(),
            strategy_skill_slug: "memory-default".to_string(),
            kind: MemoryKind::Decision,
            tier: MemoryTier::HotIndex,
            topic_path: "decisions/storage".to_string(),
            summary_line: "PG17 single SSOT".to_string(),
            content_fingerprint: "abc123".to_string(),
            author_kind: MemoryAuthorKind::User,
            token_estimate: 12,
            redaction_count: 0,
            version_rev: 1,
            content: "Use PostgreSQL 17 as single SSOT.".to_string(),
            source_uri: "fdb://00000000-0000-0000-0000-000000000001/kb/doc/adr-0002".to_string(),
            source_label: "ADR-0002".to_string(),
            tags: vec!["architecture".to_string(), "pg17".to_string()],
            created_by: Some(UserId::new()),
            created_at: now,
            updated_at: now,
        };

        let ingest: MemoryIngestRequest = serde_json::from_value(json!({
            "content": "Prefer concise commit messages.",
            "source_uri": "https://docs.example.com/guide"
        }))?;
        assert_eq!(ingest.kind, MemoryKind::Fact);
        assert!(ingest.tags.is_empty());
        assert!(ingest.tier.is_none());
        assert!(ingest.author_kind.is_none());

        let recall_resp = MemoryRecallResponse {
            hits: vec![MemoryRecallHit {
                entry,
                score: 0.91,
                matched_via: "fts".to_string(),
            }],
            active_driver: MemoryDriverKind::BuiltinSpace,
            external_fallback_notice: None,
        };
        let recall_val = serde_json::to_value(&recall_resp)?;
        assert_eq!(
            recall_val.get("active_driver"),
            Some(&json!("builtin.space"))
        );
        assert!(recall_val.get("external_fallback_notice").is_none());

        let decoded: MemoryRecallResponse = serde_json::from_value(recall_val)?;
        assert_eq!(decoded, recall_resp);

        let cfg_req: UpdateMemoryProviderConfigRequest = serde_json::from_value(json!({
            "active_driver": "mcp",
            "mcp_server_id": Uuid::new_v4(),
            "strategy_skill_slug": "weekly-distill"
        }))?;
        assert_eq!(cfg_req.active_driver, MemoryDriverKind::Mcp);
        assert!(cfg_req.hot_token_cap.is_none());
        assert!(cfg_req.index_token_cap.is_none());
        Ok(())
    }
}
