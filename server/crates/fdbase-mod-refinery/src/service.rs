//! Asynchronous Document Refinery service orchestrating anti-OOM intake validation,
//! `BlobStore` persistence, `JobQueue` idempotent scheduling, transactional chunk replacement,
//! and space-isolated hybrid search.

use std::sync::Arc;

use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_platform::jobs::{EnqueueJobRequest, JobQueue};
use fdbase_proto::dto::refinery::{
    RefineryDocumentDetail, RefineryDocumentSummary, RefinerySearchHit, SubmitRefineryTextRequest,
};
use fdbase_proto::{
    AppError, OrgId, Principal, RefineryDocumentId, RefineryJobStatus, RefineryParserKind, Role,
    SpaceId,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::domain::{
    build_blob_key, compute_sha256_hex, normalize_search_limit, normalize_search_query,
    sanitize_error_message, sanitize_filename, validate_mime_and_magic, validate_source_uri,
    validate_title,
};
use crate::parser::{BuiltinRefineryParser, ExternalRefineryParser, parse_and_chunk_bytes};
use crate::repo::{AccessScope, RefineryRepo, SearchChunksParams, UpsertDocumentParams};

/// Background job type identifier for document refinery extraction.
pub const REFINERY_JOB_TYPE: &str = "refinery.extract_document";
/// Dedicated background job queue name for document refinery workers.
pub const REFINERY_QUEUE_NAME: &str = "refinery";

/// PostgreSQL 17 + `BlobStore` + `JobQueue` Document Refinery service.
#[derive(Clone)]
pub struct RefineryService {
    repo: RefineryRepo,
    blobs: BlobStore,
    jobs: JobQueue,
    external_parser: Option<Arc<dyn ExternalRefineryParser>>,
}

impl std::fmt::Debug for RefineryService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RefineryService")
            .field("has_external_parser", &self.external_parser.is_some())
            .finish_non_exhaustive()
    }
}

impl RefineryService {
    /// Creates a new [`RefineryService`] backed by PostgreSQL 17, `BlobStore`, and `JobQueue`.
    #[must_use]
    pub const fn new(db: DbPool, blobs: BlobStore, jobs: JobQueue) -> Self {
        Self {
            repo: RefineryRepo::new(db),
            blobs,
            jobs,
            external_parser: None,
        }
    }

    /// Attaches an optional Wire v2 external parser hook for `wire_external` documents.
    #[must_use]
    pub fn with_external_parser(mut self, parser: Arc<dyn ExternalRefineryParser>) -> Self {
        self.external_parser = Some(parser);
        self
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    /// Returns a reference to the underlying blob store.
    #[must_use]
    pub const fn blobs(&self) -> &BlobStore {
        &self.blobs
    }

    /// Returns a reference to the underlying background job queue.
    #[must_use]
    pub const fn jobs(&self) -> &JobQueue {
        &self.jobs
    }

    /// Submits inline text/markdown content into the asynchronous refinery pipeline.
    pub async fn submit_text(
        &self,
        principal: &Principal,
        req: SubmitRefineryTextRequest,
    ) -> Result<RefineryDocumentDetail, AppError> {
        let mime_type = req
            .mime_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("text/markdown");
        let default_ext = if mime_type.eq_ignore_ascii_case("text/plain") {
            "txt"
        } else if mime_type.eq_ignore_ascii_case("text/html") {
            "html"
        } else if mime_type.eq_ignore_ascii_case("text/csv") {
            "csv"
        } else if mime_type.eq_ignore_ascii_case("application/json") {
            "json"
        } else {
            "md"
        };
        let fallback_filename = format!("document.{default_ext}");
        let filename = req.filename.as_deref().unwrap_or(&fallback_filename);
        let parser_kind = req.parser_kind.unwrap_or(RefineryParserKind::Builtin);

        self.submit_bytes(
            principal,
            req.space_id,
            &req.source_uri,
            &req.title,
            filename,
            mime_type,
            req.content.into_bytes(),
            parser_kind,
        )
        .await
    }

    /// Submits raw document bytes into the asynchronous refinery pipeline with strict anti-OOM
    /// size (`<= 16 MiB`) and MIME/magic-byte validation BEFORE touching `BlobStore` or DB.
    #[allow(clippy::too_many_arguments)]
    pub async fn submit_bytes(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        source_uri: &str,
        title: &str,
        filename: &str,
        mime_type: &str,
        bytes: Vec<u8>,
        parser_kind: RefineryParserKind,
    ) -> Result<RefineryDocumentDetail, AppError> {
        // Anti-OOM & MIME/magic guard MUST execute before any BlobStore or DB write.
        let normalized_mime = validate_mime_and_magic(mime_type, &bytes)?;
        let clean_uri = validate_source_uri(source_uri)?;
        let clean_title = validate_title(title)?;
        let clean_filename = sanitize_filename(filename)?;

        let scope = access_scope(principal);
        self.repo.ensure_space_access(scope, space_id).await?;

        let content_sha256 = compute_sha256_hex(&bytes);
        let size_bytes = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
        let candidate_id = RefineryDocumentId::new();
        let candidate_blob_key = build_blob_key(principal.org_id, space_id, candidate_id);

        let record = self
            .repo
            .upsert_document(UpsertDocumentParams {
                id: candidate_id,
                org_id: principal.org_id,
                space_id,
                source_uri: &clean_uri,
                title: &clean_title,
                filename: &clean_filename,
                mime_type: &normalized_mime,
                size_bytes,
                content_sha256: &content_sha256,
                blob_key: &candidate_blob_key,
                parser_kind,
                created_by: principal.user_id,
            })
            .await?;

        let doc_id = record.summary.id;
        let blob_key = record.blob_key.unwrap_or(candidate_blob_key);
        self.blobs.put(&blob_key, bytes).await?;

        let idem_key = format!("refinery:{doc_id}:{content_sha256}");
        let job = self
            .jobs
            .enqueue(
                &EnqueueJobRequest::new(
                    principal.org_id,
                    REFINERY_JOB_TYPE,
                    json!({
                        "org_id": principal.org_id,
                        "doc_id": doc_id,
                    }),
                )
                .with_space_id(space_id)
                .with_queue(REFINERY_QUEUE_NAME)
                .with_idempotency_key(idem_key),
            )
            .await?;

        let summary = self
            .repo
            .set_job_id(principal.org_id, doc_id, job.id)
            .await?;
        let chunks = self.repo.list_chunks(principal.org_id, doc_id).await?;

        Ok(RefineryDocumentDetail {
            document: summary,
            chunks,
        })
    }

    /// Idempotent worker handler that extracts chunks from the stored blob and atomically
    /// replaces all rows in `refinery_chunks` inside a single PostgreSQL transaction.
    pub async fn process_document(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentDetail, AppError> {
        let record = self.repo.get_document_internal(org_id, doc_id).await?;
        self.repo.mark_processing(org_id, doc_id).await?;

        let blob_key = match record.blob_key {
            Some(key) if !key.trim().is_empty() => key,
            _ => {
                let msg = "refinery document is missing backing blob_key";
                let _ = self.repo.mark_failed(org_id, doc_id, msg).await;
                return Err(AppError::Internal(msg.into()));
            }
        };

        let bytes = match self.blobs.get(&blob_key).await {
            Ok(data) => data,
            Err(err) => {
                let sanitized = sanitize_error_message(&err.to_string());
                let _ = self.repo.mark_failed(org_id, doc_id, &sanitized).await;
                return Err(err);
            }
        };

        let parsed_res = match (record.summary.parser_kind, &self.external_parser) {
            (RefineryParserKind::WireExternal, Some(ext)) => {
                ext.parse(&record.summary.mime_type, &bytes)
            }
            (RefineryParserKind::WireExternal, None) => {
                BuiltinRefineryParser.parse(&record.summary.mime_type, &bytes)
            }
            (RefineryParserKind::Builtin, _) => {
                parse_and_chunk_bytes(&record.summary.mime_type, &bytes)
            }
        };

        let parsed = match parsed_res {
            Ok(output) => output,
            Err(err) => {
                let sanitized = sanitize_error_message(&err.to_string());
                let _ = self.repo.mark_failed(org_id, doc_id, &sanitized).await;
                return Err(err);
            }
        };

        let (summary, chunks) = self
            .repo
            .replace_chunks_and_mark_ready(
                org_id,
                record.summary.space_id,
                doc_id,
                &record.summary.source_uri,
                &parsed.chunks,
                parsed.page_count,
            )
            .await?;

        Ok(RefineryDocumentDetail {
            document: summary,
            chunks,
        })
    }

    /// Convenience payload adapter for `JobWorkerLoop` / `JobQueue` workers.
    pub async fn process_job_payload(&self, payload: &Value) -> Result<Value, AppError> {
        let org_raw = payload
            .get("org_id")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::BadRequest("missing org_id in refinery job payload".into()))?;
        let doc_raw = payload
            .get("doc_id")
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::BadRequest("missing doc_id in refinery job payload".into()))?;

        let org_id: OrgId = org_raw
            .parse()
            .map_err(|_| AppError::BadRequest(format!("invalid org_id '{org_raw}'")))?;
        let doc_id: RefineryDocumentId = doc_raw
            .parse()
            .map_err(|_| AppError::BadRequest(format!("invalid doc_id '{doc_raw}'")))?;

        let detail = self.process_document(org_id, doc_id).await?;
        Ok(json!({
            "doc_id": detail.document.id,
            "status": detail.document.status,
            "chunk_count": detail.document.chunk_count,
            "page_count": detail.document.page_count,
        }))
    }

    /// Lists refinery documents scoped to `principal` (bounded `LIMIT 200`).
    pub async fn list_documents(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        source_uri: Option<&str>,
        status: Option<RefineryJobStatus>,
    ) -> Result<Vec<RefineryDocumentSummary>, AppError> {
        let scope = access_scope(principal);
        let uri_filter = source_uri.map(str::trim).filter(|s| !s.is_empty());
        self.repo
            .list_documents(scope, space_id, uri_filter, status)
            .await
    }

    /// Fetches a refinery document along with its ordered chunks (bounded `LIMIT 500`).
    pub async fn get_document_detail(
        &self,
        principal: &Principal,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentDetail, AppError> {
        let scope = access_scope(principal);
        let record = self.repo.get_document(scope, doc_id).await?;
        let chunks = self.repo.list_chunks(principal.org_id, doc_id).await?;
        Ok(RefineryDocumentDetail {
            document: record.summary,
            chunks,
        })
    }

    /// Resets a document to `queued` and enqueues a fresh extraction job.
    pub async fn reprocess_document(
        &self,
        principal: &Principal,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentDetail, AppError> {
        let scope = access_scope(principal);
        let record = self.repo.reset_for_reprocess(scope, doc_id).await?;

        let reprocess_key = format!("refinery:{doc_id}:reprocess:{}", Uuid::new_v4().simple());
        let job = self
            .jobs
            .enqueue(
                &EnqueueJobRequest::new(
                    principal.org_id,
                    REFINERY_JOB_TYPE,
                    json!({
                        "org_id": principal.org_id,
                        "doc_id": doc_id,
                    }),
                )
                .with_space_id(record.summary.space_id)
                .with_queue(REFINERY_QUEUE_NAME)
                .with_idempotency_key(reprocess_key),
            )
            .await?;

        let summary = self
            .repo
            .set_job_id(principal.org_id, doc_id, job.id)
            .await?;
        let chunks = self.repo.list_chunks(principal.org_id, doc_id).await?;

        Ok(RefineryDocumentDetail {
            document: summary,
            chunks,
        })
    }

    /// Deletes a refinery document (cascading its chunks) and cleans up its backing blob.
    pub async fn delete_document(
        &self,
        principal: &Principal,
        doc_id: RefineryDocumentId,
    ) -> Result<(), AppError> {
        let scope = access_scope(principal);
        let blob_key = self
            .repo
            .delete_document_returning_blob_key(scope, doc_id)
            .await?;
        if let Some(key) = blob_key {
            match self.blobs.delete(&key).await {
                Ok(()) | Err(AppError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    /// Searches refined chunks using hybrid PG17 `tsvector` + `ILIKE` matching (CJK-friendly),
    /// enforcing strict org and non-admin space membership isolation.
    pub async fn search_chunks(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
    ) -> Result<Vec<RefinerySearchHit>, AppError> {
        let Some(trimmed) = normalize_search_query(query) else {
            return Ok(Vec::new());
        };
        let scope = access_scope(principal);
        let effective_limit = normalize_search_limit(limit);
        self.repo
            .search_chunks(SearchChunksParams {
                scope,
                space_id,
                query: trimmed,
                limit: effective_limit,
            })
            .await
    }

    /// Deletes all refinery documents, chunks, and backing blobs belonging to `(org_id, space_id)`.
    /// Designed for `SpaceDeleteHook` cleanup.
    pub async fn delete_space_refinery(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let (deleted_count, blob_keys) = self.repo.delete_space_refinery(org_id, space_id).await?;
        for key in blob_keys {
            match self.blobs.delete(&key).await {
                Ok(()) | Err(AppError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(deleted_count)
    }
}

fn access_scope(principal: &Principal) -> AccessScope {
    AccessScope {
        org_id: principal.org_id,
        user_id: principal.user_id,
        is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
    }
}
