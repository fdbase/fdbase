//! Knowledge base folder, document, full-text search, and citation DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{DocumentId, DocumentKind, FolderId, OrgId, SpaceId, UserId};

/// Distinguishes between an omitted JSON field (`None`), an explicit `null` (`Some(None)`),
/// and a concrete value (`Some(Some(v))`) for nullable PATCH fields.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Summary view of a knowledge base folder within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FolderSummary {
    pub id: FolderId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub parent_id: Option<FolderId>,
    pub name: String,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new folder in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateFolderRequest {
    pub space_id: SpaceId,
    pub parent_id: Option<FolderId>,
    pub name: String,
}

/// Request payload to rename or move a folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateFolderRequest {
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<FolderId>, nullable = true)]
    pub parent_id: Option<Option<FolderId>>,
}

/// Lightweight document summary for list and tree views (omits full `content_md`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DocumentSummary {
    pub id: DocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub folder_id: Option<FolderId>,
    pub title: String,
    pub kind: DocumentKind,
    pub mime_type: String,
    pub size_bytes: i64,
    pub excerpt: String,
    pub version: i32,
    pub created_by: Option<UserId>,
    pub updated_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Full document payload including `content_md` and storage metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DocumentDetail {
    pub id: DocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub folder_id: Option<FolderId>,
    pub title: String,
    pub kind: DocumentKind,
    pub mime_type: String,
    pub size_bytes: i64,
    pub blob_key: Option<String>,
    pub content_md: String,
    pub version: i32,
    pub created_by: Option<UserId>,
    pub updated_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create a new markdown document in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateDocumentRequest {
    pub space_id: SpaceId,
    #[serde(default)]
    pub folder_id: Option<FolderId>,
    #[serde(default)]
    pub title: String,
    #[serde(default, alias = "content_markdown")]
    pub content_md: Option<String>,
}

/// Request payload to update a document's title, folder placement, or markdown body.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateDocumentRequest {
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<FolderId>, nullable = true)]
    pub folder_id: Option<Option<FolderId>>,
    pub content_md: Option<String>,
    /// Optional optimistic concurrency check; returns `409 Conflict` if mismatched.
    #[serde(default)]
    pub expected_version: Option<i32>,
}

/// Full-text search hit returned by PG17 `tsvector` search.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct KbSearchHit {
    pub document: DocumentSummary,
    pub snippet: String,
    pub rank: f32,
}

/// Compact citation reference linking a chat message or answer back to a KB document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DocumentCitation {
    pub document_id: DocumentId,
    pub title: String,
    pub space_id: SpaceId,
    pub excerpt: String,
}
