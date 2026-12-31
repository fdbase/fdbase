//! Hybrid Semantic Retrieval (RAG) service orchestrating async `JobQueue` indexing,
//! deterministic local or pluggable embeddings, SQL-prefiltered lexical & vector candidate
//! retrieval, and Reciprocal Rank Fusion (RRF).

use std::collections::HashMap;
use std::sync::Arc;

use fdbase_platform::db::DbPool;
use fdbase_platform::jobs::{EnqueueJobRequest, JobQueue};
use fdbase_proto::dto::rag::{
    IndexRagDocumentRequest, RagChunkInput, RagDocumentSummary, RagSearchHit, RagSearchRequest,
    RagSearchResponse, RagStatusResponse,
};
use fdbase_proto::{
    AppError, OrgId, Principal, RagBackendMode, RagChunkId, RagDocumentId, RagIndexStatus,
    RagSearchStrategy, Role, SpaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::domain::{
    DEFAULT_SNIPPET_CHARS, MAX_RAG_CHUNKS_PER_DOC, MAX_RAG_CONTENT_BYTES, build_rag_snippet,
    chunk_plain_text, compute_sha256_hex, normalize_search_limit, sanitize_error_message,
    sanitize_rag_text, validate_source_uri, validate_title,
};
use crate::embed::{
    EmbeddingProvider, LocalNgramEmbedder, RRF_K, cosine_similarity, rrf_fuse,
    validate_and_normalize_vector,
};
use crate::repo::{
    AccessScope, LexicalCandidateRow, PreparedRagChunk, RagRepo, UpsertRagDocumentParams,
    VectorCandidateRow,
};

/// Background job type identifier for RAG document indexing.
pub const RAG_JOB_TYPE: &str = "rag.index_document";
/// Dedicated background job queue name for RAG indexing workers.
pub const RAG_QUEUE_NAME: &str = "rag";

const LEXICAL_CANDIDATE_LIMIT: i64 = 60;
const VECTOR_CANDIDATE_LIMIT: i64 = 400;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingRagPayload {
    chunks: Vec<RagChunkInput>,
}

/// Metadata + content envelope merged across lexical and vector candidate legs.
struct MergedChunkMeta {
    chunk_id: RagChunkId,
    rag_doc_id: RagDocumentId,
    org_id: OrgId,
    space_id: SpaceId,
    source_uri: String,
    document_title: String,
    chunk_index: i32,
    heading_path: Vec<String>,
    page_no: i32,
    content: String,
    lexical_score: f64,
    vector_score: f64,
}

/// PostgreSQL 17 + `JobQueue` Hybrid Semantic Retrieval service.
#[derive(Clone)]
pub struct RagService {
    repo: RagRepo,
    jobs: JobQueue,
    embedder: Arc<dyn EmbeddingProvider>,
}

impl std::fmt::Debug for RagService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RagService")
            .field("embedding_model", &self.embedder.model_name())
            .field("embedding_dim", &self.embedder.dimension())
            .finish_non_exhaustive()
    }
}

impl RagService {
    /// Creates a new [`RagService`] backed by PostgreSQL 17, `JobQueue`, and the built-in
    /// deterministic [`LocalNgramEmbedder`].
    #[must_use]
    pub fn new(db: DbPool, jobs: JobQueue) -> Self {
        Self {
            repo: RagRepo::new(db),
            jobs,
            embedder: Arc::new(LocalNgramEmbedder::new()),
        }
    }

    /// Overrides the default local embedder with a custom [`EmbeddingProvider`].
    #[must_use]
    pub fn with_embedder(mut self, embedder: Arc<dyn EmbeddingProvider>) -> Self {
        self.embedder = embedder;
        self
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    /// Returns a reference to the underlying background job queue.
    #[must_use]
    pub const fn jobs(&self) -> &JobQueue {
        &self.jobs
    }

    /// Probes PostgreSQL for `pgvector` availability and installation without failing on bare PG17.
    pub async fn probe_backend_mode(&self) -> Result<(RagBackendMode, bool, bool), AppError> {
        self.repo.probe_backend_mode().await
    }

    /// Returns RAG backend status and tenant/space-scoped document & chunk counts.
    pub async fn status(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
    ) -> Result<RagStatusResponse, AppError> {
        let scope = access_scope(principal);
        if let Some(sid) = space_id {
            self.repo.ensure_space_access(scope, sid).await?;
        }
        let (mode, pgvector_available, pgvector_installed) = self.probe_backend_mode().await?;
        let (document_count, chunk_count) = self.repo.count_stats(scope, space_id).await?;
        Ok(RagStatusResponse {
            mode,
            pgvector_available,
            pgvector_installed,
            embedding_dim: self.embedder.dimension(),
            document_count,
            chunk_count,
        })
    }

    /// Fetches a single RAG document summary after enforcing tenant and space access.
    pub async fn get_document(
        &self,
        principal: &Principal,
        doc_id: RagDocumentId,
    ) -> Result<RagDocumentSummary, AppError> {
        let scope = access_scope(principal);
        let record = self
            .repo
            .get_document_internal(principal.org_id, doc_id)
            .await?;
        self.repo
            .ensure_space_access(scope, record.summary.space_id)
            .await?;
        Ok(record.summary)
    }

    /// Lists indexed RAG documents in a specific space (bounded `LIMIT 200`).
    pub async fn list_documents(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        source_uri: Option<&str>,
    ) -> Result<Vec<RagDocumentSummary>, AppError> {
        let scope = access_scope(principal);
        self.repo.ensure_space_access(scope, space_id).await?;
        let uri_filter = source_uri.map(str::trim).filter(|s| !s.is_empty());
        self.repo.list_documents(scope, space_id, uri_filter).await
    }

    /// Validates input size, URI, and vectors; upserts `rag_documents` by
    /// `(org_id, space_id, source_uri)`; and enqueues an idempotent async indexing job.
    pub async fn submit_index(
        &self,
        principal: &Principal,
        req: IndexRagDocumentRequest,
    ) -> Result<RagDocumentSummary, AppError> {
        let clean_uri = validate_source_uri(&req.source_uri)?;
        let clean_title = validate_title(&req.title)?;
        let scope = access_scope(principal);
        self.repo.ensure_space_access(scope, req.space_id).await?;

        let (sanitized_chunks, inferred_dim) = prepare_incoming_chunks(
            req.content.as_deref(),
            req.chunks,
            self.embedder.dimension(),
        )?;

        let payload = PendingRagPayload {
            chunks: sanitized_chunks,
        };
        let payload_bytes = serde_json::to_vec(&payload)
            .map_err(|e| AppError::Internal(format!("failed serializing rag payload: {e}")))?;
        let content_sha256 = compute_sha256_hex(&payload_bytes);
        let raw_payload_json = serde_json::to_value(&payload)
            .map_err(|e| AppError::Internal(format!("failed encoding rag payload json: {e}")))?;

        let embedding_model = req
            .embedding_model
            .as_deref()
            .map(sanitize_rag_text)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.embedder.model_name().to_string());

        let embedding_dim = i32::try_from(inferred_dim)
            .map_err(|_| AppError::BadRequest("embedding dimension overflow".into()))?;

        let record = self
            .repo
            .upsert_document(UpsertRagDocumentParams {
                id: RagDocumentId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                source_uri: &clean_uri,
                title: &clean_title,
                content_sha256: &content_sha256,
                embedding_model: &embedding_model,
                embedding_dim,
                raw_payload_json,
                created_by: principal.user_id,
            })
            .await?;

        let doc_id = record.summary.id;
        let idem_key = format!("rag:{doc_id}:{content_sha256}");
        let job = self
            .jobs
            .enqueue(
                &EnqueueJobRequest::new(
                    principal.org_id,
                    RAG_JOB_TYPE,
                    json!({
                        "org_id": principal.org_id,
                        "doc_id": doc_id,
                    }),
                )
                .with_space_id(req.space_id)
                .with_queue(RAG_QUEUE_NAME)
                .with_idempotency_key(idem_key),
            )
            .await?;

        self.repo.set_job_id(principal.org_id, doc_id, job.id).await
    }

    /// Idempotent worker handler that computes/normalizes chunk embeddings, atomically replaces
    /// `rag_chunks` in a single transaction, clears `raw_payload_json`, and marks `ready`.
    pub async fn process_document(
        &self,
        org_id: OrgId,
        doc_id: RagDocumentId,
    ) -> Result<RagDocumentSummary, AppError> {
        let record = self.repo.get_document_internal(org_id, doc_id).await?;

        // Idempotent no-op if already ready and raw payload was cleared.
        if record.summary.status == RagIndexStatus::Ready
            && record
                .raw_payload_json
                .as_object()
                .is_some_and(serde_json::Map::is_empty)
        {
            return Ok(record.summary);
        }

        self.repo.mark_indexing(org_id, doc_id).await?;

        let parsed: PendingRagPayload = match serde_json::from_value(record.raw_payload_json) {
            Ok(p) => p,
            Err(err) => {
                let msg = sanitize_error_message(&format!("invalid rag raw_payload_json: {err}"));
                let _ = self.repo.mark_failed(org_id, doc_id, &msg).await;
                return Err(AppError::Internal(msg));
            }
        };

        let built = self.embed_chunks(&record.summary.title, &parsed.chunks);
        let (prepared_chunks, final_dim) = match built {
            Ok(pair) => pair,
            Err(err) => {
                let msg = sanitize_error_message(&err.to_string());
                let _ = self.repo.mark_failed(org_id, doc_id, &msg).await;
                return Err(err);
            }
        };

        let embedding_dim = i32::try_from(final_dim)
            .map_err(|_| AppError::BadRequest("embedding dimension overflow".into()))?;

        self.repo
            .replace_chunks_and_mark_ready(
                org_id,
                record.summary.space_id,
                doc_id,
                &record.summary.source_uri,
                &record.summary.title,
                &record.summary.embedding_model,
                embedding_dim,
                &prepared_chunks,
            )
            .await
    }

    /// Adapter for `JobWorkerLoop` to process a `rag.index_document` job payload.
    pub async fn process_job_payload(&self, payload: &Value) -> Result<Value, AppError> {
        let org_raw = payload
            .get("org_id")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::BadRequest("missing org_id in rag job payload".into()))?;
        let doc_raw = payload
            .get("doc_id")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::BadRequest("missing doc_id in rag job payload".into()))?;

        let org_id: OrgId = org_raw
            .parse()
            .map_err(|_| AppError::BadRequest(format!("invalid org_id '{org_raw}'")))?;
        let doc_id: RagDocumentId = doc_raw
            .parse()
            .map_err(|_| AppError::BadRequest(format!("invalid doc_id '{doc_raw}'")))?;

        let summary = self.process_document(org_id, doc_id).await?;
        Ok(json!({
            "doc_id": summary.id,
            "status": summary.status,
            "chunk_count": summary.chunk_count,
            "embedding_dim": summary.embedding_dim,
        }))
    }

    /// Executes strictly SQL-prefiltered lexical, vector, or hybrid RRF search across
    /// indexed RAG chunks with zero cross-tenant or cross-space leakage.
    pub async fn search(
        &self,
        principal: &Principal,
        req: RagSearchRequest,
    ) -> Result<RagSearchResponse, AppError> {
        let (mode, _, _) = self.probe_backend_mode().await?;
        let strategy = req.strategy.unwrap_or(RagSearchStrategy::Hybrid);
        let limit = normalize_search_limit(req.limit);
        let clean_query = sanitize_rag_text(req.query.trim());

        let explicit_query_vec = req
            .query_vector
            .as_deref()
            .map(validate_and_normalize_vector)
            .transpose()?;

        if clean_query.is_empty() && explicit_query_vec.is_none() {
            return Ok(RagSearchResponse {
                mode,
                strategy,
                query: clean_query,
                hits: Vec::new(),
            });
        }

        let scope = access_scope(principal);
        let mut meta_map: HashMap<RagChunkId, MergedChunkMeta> = HashMap::new();
        let mut lexical_ranks: Vec<(RagChunkId, f64)> = Vec::new();
        let mut vector_ranks: Vec<(RagChunkId, f64)> = Vec::new();

        // 1. Lexical candidate leg (strictly SQL-prefiltered)
        if matches!(
            strategy,
            RagSearchStrategy::Hybrid | RagSearchStrategy::Lexical
        ) && !clean_query.is_empty()
        {
            let lex_rows = self
                .repo
                .search_lexical_candidates(
                    scope,
                    req.space_id,
                    &clean_query,
                    LEXICAL_CANDIDATE_LIMIT,
                )
                .await?;
            for row in lex_rows {
                lexical_ranks.push((row.chunk_id, row.lexical_score));
                insert_lexical_meta(&mut meta_map, row);
            }
        }

        // 2. Vector candidate leg (strictly SQL-prefiltered)
        if matches!(
            strategy,
            RagSearchStrategy::Hybrid | RagSearchStrategy::Vector
        ) {
            let query_vec = match explicit_query_vec {
                Some(v) => v,
                None => self.embedder.embed(&clean_query)?,
            };
            let query_dim = i32::try_from(query_vec.len())
                .map_err(|_| AppError::BadRequest("query_vector dimension overflow".into()))?;
            let vec_rows = self
                .repo
                .fetch_vector_candidates(scope, req.space_id, query_dim, VECTOR_CANDIDATE_LIMIT)
                .await?;

            let mut scored: Vec<(VectorCandidateRow, f64)> = vec_rows
                .into_iter()
                .filter_map(|row| {
                    let sim = cosine_similarity(&query_vec, &row.embedding_vec);
                    if sim > 0.0 { Some((row, sim)) } else { None }
                })
                .collect();

            scored.sort_by(|a, b| {
                b.1.total_cmp(&a.1)
                    .then_with(|| a.0.chunk_id.as_uuid().cmp(&b.0.chunk_id.as_uuid()))
            });

            for (row, sim) in scored.into_iter().take(LEXICAL_CANDIDATE_LIMIT as usize) {
                vector_ranks.push((row.chunk_id, sim));
                insert_vector_meta(&mut meta_map, row, sim);
            }
        }

        // 3. Reciprocal Rank Fusion
        let fused = match strategy {
            RagSearchStrategy::Hybrid => rrf_fuse(&lexical_ranks, &vector_ranks, RRF_K),
            RagSearchStrategy::Lexical => rrf_fuse(&lexical_ranks, &[], RRF_K),
            RagSearchStrategy::Vector => rrf_fuse(&[], &vector_ranks, RRF_K),
        };

        let mut hits = Vec::with_capacity(limit.min(fused.len()));
        for (chunk_id, rrf_score) in fused.into_iter().take(limit) {
            if let Some(meta) = meta_map.remove(&chunk_id) {
                let safe_title = sanitize_rag_text(&meta.document_title);
                let safe_content = sanitize_rag_text(&meta.content);
                let snippet = build_rag_snippet(&safe_content, &clean_query, DEFAULT_SNIPPET_CHARS);
                hits.push(RagSearchHit {
                    chunk_id: meta.chunk_id,
                    rag_doc_id: meta.rag_doc_id,
                    org_id: meta.org_id,
                    space_id: meta.space_id,
                    source_uri: meta.source_uri,
                    document_title: safe_title,
                    chunk_index: meta.chunk_index,
                    heading_path: meta.heading_path,
                    page_no: meta.page_no,
                    snippet,
                    content: safe_content,
                    lexical_score: meta.lexical_score,
                    vector_score: meta.vector_score,
                    rrf_score,
                });
            }
        }

        Ok(RagSearchResponse {
            mode,
            strategy,
            query: clean_query,
            hits,
        })
    }

    /// Deletes a single RAG document (cascading its chunks) and returns its `SpaceId`.
    pub async fn delete_document(
        &self,
        principal: &Principal,
        doc_id: RagDocumentId,
    ) -> Result<SpaceId, AppError> {
        let scope = access_scope(principal);
        self.repo.delete_document(scope, doc_id).await
    }

    /// Synchronously removes indexed RAG documents/chunks matching `(org_id, space_id, source_uri)`.
    /// Designed for immediate index cleanup when an upstream document is deleted.
    pub async fn delete_by_source_uri(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        source_uri: &str,
    ) -> Result<u64, AppError> {
        let clean_uri = validate_source_uri(source_uri)?;
        self.repo
            .delete_by_source_uri(org_id, space_id, &clean_uri)
            .await
    }

    /// Deletes all `rag_documents` and `rag_chunks` belonging to `(org_id, space_id)`.
    /// Designed for `SpaceDeleteHook` cleanup.
    pub async fn delete_space_rag(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_rag(org_id, space_id).await
    }

    fn embed_chunks(
        &self,
        doc_title: &str,
        chunks: &[RagChunkInput],
    ) -> Result<(Vec<PreparedRagChunk>, usize), AppError> {
        let mut prepared = Vec::with_capacity(chunks.len());
        let mut resolved_dim: Option<usize> = None;

        for (idx, chunk) in chunks.iter().enumerate() {
            let safe_content = sanitize_rag_text(&chunk.content);
            let safe_headings: Vec<String> = chunk
                .heading_path
                .iter()
                .map(|h| sanitize_rag_text(h))
                .collect();

            let embedding_vec = match &chunk.embedding {
                Some(raw) => validate_and_normalize_vector(raw)?,
                None => {
                    let embed_text = if safe_headings.is_empty() {
                        format!("{doc_title}\n{safe_content}")
                    } else {
                        format!("{doc_title}\n{}\n{safe_content}", safe_headings.join(" > "))
                    };
                    self.embedder.embed(&embed_text)?
                }
            };

            let vec_dim = embedding_vec.len();
            if let Some(prev) = resolved_dim {
                if prev != vec_dim {
                    return Err(AppError::BadRequest(format!(
                        "inconsistent chunk embedding dimensions: expected {prev}, got {vec_dim}"
                    )));
                }
            } else {
                resolved_dim = Some(vec_dim);
            }

            let embedding_dim = i32::try_from(vec_dim)
                .map_err(|_| AppError::BadRequest("embedding dimension overflow".into()))?;
            let chunk_index = if chunk.chunk_index >= 0 {
                chunk.chunk_index
            } else {
                i32::try_from(idx).unwrap_or(i32::MAX)
            };

            prepared.push(PreparedRagChunk {
                chunk_index,
                heading_path: safe_headings,
                page_no: chunk.page_no.unwrap_or(1).max(1),
                content: safe_content,
                embedding_vec,
                embedding_dim,
            });
        }

        let final_dim = resolved_dim.unwrap_or_else(|| self.embedder.dimension());
        Ok((prepared, final_dim))
    }
}

fn prepare_incoming_chunks(
    raw_content: Option<&str>,
    raw_chunks: Option<Vec<RagChunkInput>>,
    default_dim: usize,
) -> Result<(Vec<RagChunkInput>, usize), AppError> {
    if let Some(chunks) = raw_chunks {
        if chunks.is_empty() {
            return Err(AppError::BadRequest(
                "chunks must not be empty when provided".into(),
            ));
        }
        if chunks.len() > MAX_RAG_CHUNKS_PER_DOC {
            return Err(AppError::BadRequest(format!(
                "chunk count {} exceeds maximum {MAX_RAG_CHUNKS_PER_DOC}",
                chunks.len()
            )));
        }

        let mut total_bytes = 0usize;
        let mut explicit_dim: Option<usize> = None;
        let mut sanitized = Vec::with_capacity(chunks.len());

        for (idx, chunk) in chunks.into_iter().enumerate() {
            let safe_content = sanitize_rag_text(&chunk.content);
            if safe_content.trim().is_empty() {
                return Err(AppError::BadRequest(format!(
                    "chunk {idx} content must not be empty"
                )));
            }
            total_bytes = total_bytes.saturating_add(safe_content.len());
            if total_bytes > MAX_RAG_CONTENT_BYTES {
                return Err(AppError::BadRequest(format!(
                    "total chunk content exceeds maximum {MAX_RAG_CONTENT_BYTES} bytes"
                )));
            }

            let normalized_vec = match chunk.embedding {
                Some(ref raw_vec) => {
                    let v = validate_and_normalize_vector(raw_vec)?;
                    if let Some(prev) = explicit_dim {
                        if prev != v.len() {
                            return Err(AppError::BadRequest(format!(
                                "inconsistent explicit embedding dimensions: {prev} vs {}",
                                v.len()
                            )));
                        }
                    } else {
                        explicit_dim = Some(v.len());
                    }
                    Some(v)
                }
                None => None,
            };

            let safe_headings = chunk
                .heading_path
                .into_iter()
                .map(|h| sanitize_rag_text(&h))
                .collect();

            sanitized.push(RagChunkInput {
                chunk_index: chunk.chunk_index,
                heading_path: safe_headings,
                page_no: Some(chunk.page_no.unwrap_or(1).max(1)),
                content: safe_content,
                embedding: normalized_vec,
            });
        }

        return Ok((sanitized, explicit_dim.unwrap_or(default_dim)));
    }

    let content = raw_content.ok_or_else(|| {
        AppError::BadRequest("either 'content' or 'chunks' must be provided".into())
    })?;
    if content.len() > MAX_RAG_CONTENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "content size {} exceeds maximum {MAX_RAG_CONTENT_BYTES} bytes",
            content.len()
        )));
    }
    let chunks = chunk_plain_text(content);
    if chunks.is_empty() {
        return Err(AppError::BadRequest("content must not be empty".into()));
    }
    Ok((chunks, default_dim))
}

fn insert_lexical_meta(map: &mut HashMap<RagChunkId, MergedChunkMeta>, row: LexicalCandidateRow) {
    map.entry(row.chunk_id)
        .and_modify(|m| {
            m.lexical_score = row.lexical_score;
        })
        .or_insert_with(|| MergedChunkMeta {
            chunk_id: row.chunk_id,
            rag_doc_id: row.rag_doc_id,
            org_id: row.org_id,
            space_id: row.space_id,
            source_uri: row.source_uri,
            document_title: row.document_title,
            chunk_index: row.chunk_index,
            heading_path: row.heading_path,
            page_no: row.page_no,
            content: row.content,
            lexical_score: row.lexical_score,
            vector_score: 0.0,
        });
}

fn insert_vector_meta(
    map: &mut HashMap<RagChunkId, MergedChunkMeta>,
    row: VectorCandidateRow,
    vector_score: f64,
) {
    map.entry(row.chunk_id)
        .and_modify(|m| {
            m.vector_score = vector_score;
        })
        .or_insert_with(|| MergedChunkMeta {
            chunk_id: row.chunk_id,
            rag_doc_id: row.rag_doc_id,
            org_id: row.org_id,
            space_id: row.space_id,
            source_uri: row.source_uri,
            document_title: row.document_title,
            chunk_index: row.chunk_index,
            heading_path: row.heading_path,
            page_no: row.page_no,
            content: row.content,
            lexical_score: 0.0,
            vector_score,
        });
}

fn access_scope(principal: &Principal) -> AccessScope {
    AccessScope {
        org_id: principal.org_id,
        user_id: principal.user_id,
        is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
    }
}
