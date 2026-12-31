//! Asynchronous document refinery, layout-aware chunks, and search hit DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    OrgId, RefineryChunkId, RefineryDocumentId, RefineryJobStatus, RefineryParserKind, SpaceId,
    UserId,
};

/// Normalized bounding box provenance for an extracted document chunk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ChunkBbox {
    pub page: i32,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Summary view of an asynchronous document refinery record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RefineryDocumentSummary {
    pub id: RefineryDocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub title: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub content_sha256: String,
    pub parser_kind: RefineryParserKind,
    pub status: RefineryJobStatus,
    pub job_id: Option<Uuid>,
    pub chunk_count: i64,
    pub page_count: i32,
    pub error_message: Option<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Extracted document chunk with heading hierarchy, offsets, and optional bounding box provenance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RefineryChunkView {
    pub id: RefineryChunkId,
    pub refinery_doc_id: RefineryDocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub chunk_index: i32,
    pub heading_path: Vec<String>,
    pub page_no: i32,
    pub start_offset: i32,
    pub end_offset: i32,
    pub bbox: Option<ChunkBbox>,
    pub content: String,
    pub token_estimate: i32,
    pub created_at: DateTime<Utc>,
}

/// Full refinery document detail including its ordered chunks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RefineryDocumentDetail {
    pub document: RefineryDocumentSummary,
    pub chunks: Vec<RefineryChunkView>,
}

/// Request payload to submit inline text/markdown content into the document refinery pipeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SubmitRefineryTextRequest {
    pub space_id: SpaceId,
    pub source_uri: String,
    pub title: String,
    pub filename: Option<String>,
    pub mime_type: Option<String>,
    pub content: String,
    pub parser_kind: Option<RefineryParserKind>,
}

/// Ranked full-text search hit across refined document chunks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RefinerySearchHit {
    pub chunk: RefineryChunkView,
    pub document_title: String,
    pub snippet: String,
    pub rank: f64,
}
