//! Controlled read-only public share link DTOs for knowledge base documents and tables.

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::dto::tables::{TableFieldView, TableRecordView};
use crate::{AppError, OrgId, SpaceId, UserId};

/// Resource category supported by controlled read-only share links.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ShareResourceKind {
    KbDocument,
    Table,
}

impl ShareResourceKind {
    /// Returns the canonical snake_case string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::KbDocument => "kb_document",
            Self::Table => "table",
        }
    }

    /// Parses a share resource kind from a string (case-insensitive, trimmed).
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "kb_document" => Ok(Self::KbDocument),
            "table" => Ok(Self::Table),
            other => Err(AppError::BadRequest(format!(
                "invalid ShareResourceKind value '{other}'"
            ))),
        }
    }
}

impl fmt::Display for ShareResourceKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ShareResourceKind {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Administrative summary of a controlled share link (never exposes token or passcode hashes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ShareLinkSummary {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub resource_kind: ShareResourceKind,
    pub resource_id: Uuid,
    pub token_prefix: String,
    pub title: String,
    pub has_passcode: bool,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub access_count: i64,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
}

/// Request payload to create a controlled read-only share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateShareLinkRequest {
    pub space_id: SpaceId,
    pub resource_kind: ShareResourceKind,
    pub resource_id: Uuid,
    pub title: Option<String>,
    pub passcode: Option<String>,
    pub expires_in_hours: Option<i64>,
}

/// One-time response returned upon creating a share link, including the raw share token and path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreatedShareLinkResponse {
    pub share_token: String,
    pub share_path: String,
    pub summary: ShareLinkSummary,
}

/// Request payload submitted by an anonymous viewer to unlock a passcode-protected share link.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AccessPublicShareRequest {
    pub passcode: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub offset: Option<i64>,
}

/// Sanitized read-only knowledge base document payload served through a public share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicSharedDocument {
    pub id: Uuid,
    pub title: String,
    pub content: String,
    pub updated_at: DateTime<Utc>,
}

/// Sanitized read-only structured table payload served through a public share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicSharedTable {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub fields: Vec<TableFieldView>,
    pub records: Vec<TableRecordView>,
    #[serde(default)]
    pub total: i64,
}

/// Discriminated read-only content envelope returned for a valid public share link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "resource_kind", rename_all = "snake_case")]
pub enum PublicShareContent {
    KbDocument {
        title: String,
        document: PublicSharedDocument,
        expires_at: Option<DateTime<Utc>>,
    },
    Table {
        title: String,
        table: PublicSharedTable,
        expires_at: Option<DateTime<Utc>>,
    },
}
