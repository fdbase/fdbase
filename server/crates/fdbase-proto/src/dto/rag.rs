//! Hybrid semantic retrieval (RAG) DTOs: backend status, indexed documents, chunks, and RRF search.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    OrgId, RagBackendMode, RagChunkId, RagDocumentId, RagIndexStatus, RagSearchStrategy, SpaceId,
    UserId,
};

/// Current RAG retrieval backend status and index statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RagStatusResponse {
    pub mode: RagBackendMode,
    pub pgvector_available: bool,
    pub pgvector_installed: bool,
    pub embedding_dim: usize,
    pub document_count: i64,
    pub chunk_count: i64,
}

/// Summary of an indexed RAG document record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RagDocumentSummary {
    pub id: RagDocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub title: String,
    pub content_sha256: String,
    pub status: RagIndexStatus,
    pub embedding_model: String,
    pub embedding_dim: i32,
    pub chunk_count: i64,
    pub job_id: Option<Uuid>,
    pub error_message: Option<String>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Pre-chunked input item with optional caller-supplied embedding vector.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RagChunkInput {
    pub chunk_index: i32,
    pub heading_path: Vec<String>,
    pub page_no: Option<i32>,
    pub content: String,
    pub embedding: Option<Vec<f32>>,
}

/// Request payload to index a document (raw content or pre-split chunks) into RAG storage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct IndexRagDocumentRequest {
    pub space_id: SpaceId,
    pub source_uri: String,
    pub title: String,
    pub content: Option<String>,
    pub chunks: Option<Vec<RagChunkInput>>,
    pub embedding_model: Option<String>,
}

/// Request payload to execute lexical, vector, or hybrid RRF search across indexed RAG chunks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RagSearchRequest {
    pub space_id: Option<SpaceId>,
    pub query: String,
    pub query_vector: Option<Vec<f32>>,
    pub limit: Option<usize>,
    pub strategy: Option<RagSearchStrategy>,
}

/// Ranked chunk match returned by RAG search with lexical, vector, and RRF scores.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RagSearchHit {
    pub chunk_id: RagChunkId,
    pub rag_doc_id: RagDocumentId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub document_title: String,
    pub chunk_index: i32,
    pub heading_path: Vec<String>,
    pub page_no: i32,
    pub snippet: String,
    pub content: String,
    pub lexical_score: f64,
    pub vector_score: f64,
    pub rrf_score: f64,
}

/// Response payload returned by RAG search including active backend mode and ranked hits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RagSearchResponse {
    pub mode: RagBackendMode,
    pub strategy: RagSearchStrategy,
    pub query: String,
    pub hits: Vec<RagSearchHit>,
}
