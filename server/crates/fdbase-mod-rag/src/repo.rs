//! PostgreSQL 17 repository for `rag_documents` and `rag_chunks`.
//!
//! Strictly touches only `rag_*` tables plus read-only kernel `spaces` / `space_members`
//! membership checks and PostgreSQL system catalog extension probes (`pg_available_extensions`,
//! `pg_extension`). Every candidate/list query carries an explicit pre-retrieval SQL tenant,
//! space, and membership filter BEFORE `ORDER BY ... LIMIT`.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::rag::RagDocumentSummary;
use fdbase_proto::{
    AppError, OrgId, RagBackendMode, RagChunkId, RagDocumentId, RagIndexStatus, SpaceId, UserId,
};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

const DOC_COLS: &str = "id, org_id, space_id, source_uri, title, content_sha256, status, \
    embedding_model, embedding_dim, chunk_count, job_id, error_message, raw_payload_json, \
    created_by, created_at, updated_at";

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Internal document record including `raw_payload_json` for async worker processing.
#[derive(Debug, Clone)]
pub(crate) struct RagDocumentRecord {
    pub(crate) summary: RagDocumentSummary,
    pub(crate) raw_payload_json: Value,
}

/// Parameters for idempotently upserting a `rag_documents` row by `(org_id, space_id, source_uri)`.
pub(crate) struct UpsertRagDocumentParams<'a> {
    pub(crate) id: RagDocumentId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) source_uri: &'a str,
    pub(crate) title: &'a str,
    pub(crate) content_sha256: &'a str,
    pub(crate) embedding_model: &'a str,
    pub(crate) embedding_dim: i32,
    pub(crate) raw_payload_json: Value,
    pub(crate) created_by: UserId,
}

/// Prepared chunk row ready for atomic transactional insert into `rag_chunks`.
#[derive(Debug, Clone)]
pub(crate) struct PreparedRagChunk {
    pub(crate) chunk_index: i32,
    pub(crate) heading_path: Vec<String>,
    pub(crate) page_no: i32,
    pub(crate) content: String,
    pub(crate) embedding_vec: Vec<f32>,
    pub(crate) embedding_dim: i32,
}

/// Candidate chunk row returned by SQL-prefiltered lexical search.
#[derive(Debug, Clone)]
pub(crate) struct LexicalCandidateRow {
    pub(crate) chunk_id: RagChunkId,
    pub(crate) rag_doc_id: RagDocumentId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) source_uri: String,
    pub(crate) document_title: String,
    pub(crate) chunk_index: i32,
    pub(crate) heading_path: Vec<String>,
    pub(crate) page_no: i32,
    pub(crate) content: String,
    pub(crate) lexical_score: f64,
}

/// Candidate chunk row returned by SQL-prefiltered vector candidate fetch.
#[derive(Debug, Clone)]
pub(crate) struct VectorCandidateRow {
    pub(crate) chunk_id: RagChunkId,
    pub(crate) rag_doc_id: RagDocumentId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) source_uri: String,
    pub(crate) document_title: String,
    pub(crate) chunk_index: i32,
    pub(crate) heading_path: Vec<String>,
    pub(crate) page_no: i32,
    pub(crate) content: String,
    pub(crate) embedding_vec: Vec<f32>,
}

/// PostgreSQL 17 repository for `rag_documents` and `rag_chunks`.
#[derive(Debug, Clone)]
pub(crate) struct RagRepo {
    db: DbPool,
}

impl RagRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    /// Probes PostgreSQL system catalogs for `pgvector` availability and installation status.
    /// Never fails on bare PostgreSQL 17 without `pgvector`.
    pub(crate) async fn probe_backend_mode(
        &self,
    ) -> Result<(RagBackendMode, bool, bool), AppError> {
        let available: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector')",
        )
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("probing pg_available_extensions for vector", e))?;

        let installed: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')",
        )
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("probing pg_extension for vector", e))?;

        let mode = if installed {
            RagBackendMode::PgVector
        } else {
            RagBackendMode::PurePgFallback
        };
        Ok((mode, available, installed))
    }

    pub(crate) async fn ensure_space_access(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let sql = "SELECT EXISTS(SELECT 1 FROM spaces s WHERE s.id = $1 AND s.org_id = $2 \
                   AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                       WHERE sm.space_id = s.id AND sm.user_id = $4)))";
        let exists: bool = sqlx::query_scalar(sql)
            .bind(space_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("checking space access", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn count_stats(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
    ) -> Result<(i64, i64), AppError> {
        let doc_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::BIGINT FROM rag_documents d \
             WHERE d.org_id = $1 \
               AND ($2::UUID IS NULL OR d.space_id = $2) \
               AND ($3::BOOLEAN OR EXISTS ( \
                   SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = d.space_id AND sm.user_id = $4 \
               ))",
        )
        .bind(scope.org_id.as_uuid())
        .bind(space_id.map(|s| s.as_uuid()))
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("counting rag documents", e))?;

        let chunk_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::BIGINT FROM rag_chunks c \
             WHERE c.org_id = $1 \
               AND ($2::UUID IS NULL OR c.space_id = $2) \
               AND ($3::BOOLEAN OR EXISTS ( \
                   SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = c.space_id AND sm.user_id = $4 \
               ))",
        )
        .bind(scope.org_id.as_uuid())
        .bind(space_id.map(|s| s.as_uuid()))
        .bind(scope.is_org_admin)
        .bind(scope.user_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|e| db_err("counting rag chunks", e))?;

        Ok((doc_count, chunk_count))
    }

    pub(crate) async fn upsert_document(
        &self,
        p: UpsertRagDocumentParams<'_>,
    ) -> Result<RagDocumentRecord, AppError> {
        let sql = format!(
            "INSERT INTO rag_documents ( \
                id, org_id, space_id, source_uri, title, content_sha256, status, \
                embedding_model, embedding_dim, raw_payload_json, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10) \
             ON CONFLICT (org_id, space_id, source_uri) DO UPDATE \
             SET title = EXCLUDED.title, \
                 content_sha256 = EXCLUDED.content_sha256, \
                 status = 'queued', \
                 embedding_model = EXCLUDED.embedding_model, \
                 embedding_dim = EXCLUDED.embedding_dim, \
                 raw_payload_json = EXCLUDED.raw_payload_json, \
                 error_message = NULL, \
                 updated_at = now() \
             RETURNING {DOC_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.source_uri)
            .bind(p.title)
            .bind(p.content_sha256)
            .bind(p.embedding_model)
            .bind(p.embedding_dim)
            .bind(p.raw_payload_json)
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("upserting rag document", e))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn set_job_id(
        &self,
        org_id: OrgId,
        doc_id: RagDocumentId,
        job_id: Uuid,
    ) -> Result<RagDocumentSummary, AppError> {
        let sql = format!(
            "UPDATE rag_documents \
             SET job_id = $1, updated_at = now() \
             WHERE id = $2 AND org_id = $3 \
             RETURNING {DOC_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(job_id)
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("updating rag job_id", e))?
            .ok_or_else(|| AppError::NotFound(format!("rag document '{doc_id}' not found")))?;
        Ok(row_to_doc_record(&row)?.summary)
    }

    pub(crate) async fn get_document_internal(
        &self,
        org_id: OrgId,
        doc_id: RagDocumentId,
    ) -> Result<RagDocumentRecord, AppError> {
        let sql = format!(
            "SELECT {DOC_COLS} FROM rag_documents \
             WHERE id = $1 AND org_id = $2"
        );
        let row = sqlx::query(&sql)
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching rag document for indexing", e))?
            .ok_or_else(|| AppError::NotFound(format!("rag document '{doc_id}' not found")))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn list_documents(
        &self,
        scope: AccessScope,
        space_id: SpaceId,
        source_uri: Option<&str>,
    ) -> Result<Vec<RagDocumentSummary>, AppError> {
        let sql = format!(
            "SELECT {DOC_COLS} FROM rag_documents d \
             WHERE d.org_id = $1 \
               AND d.space_id = $2 \
               AND ($3::TEXT IS NULL OR d.source_uri = $3) \
               AND ($4::BOOLEAN OR EXISTS ( \
                   SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = d.space_id AND sm.user_id = $5 \
               )) \
             ORDER BY d.updated_at DESC, d.created_at DESC \
             LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(source_uri)
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing rag documents", e))?;
        rows.iter()
            .map(|row| Ok(row_to_doc_record(row)?.summary))
            .collect()
    }

    pub(crate) async fn mark_indexing(
        &self,
        org_id: OrgId,
        doc_id: RagDocumentId,
    ) -> Result<(), AppError> {
        let res = sqlx::query(
            "UPDATE rag_documents \
             SET status = 'indexing', error_message = NULL, updated_at = now() \
             WHERE id = $1 AND org_id = $2",
        )
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking rag document indexing", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "rag document '{doc_id}' not found"
            )));
        }
        Ok(())
    }

    pub(crate) async fn mark_failed(
        &self,
        org_id: OrgId,
        doc_id: RagDocumentId,
        error_message: &str,
    ) -> Result<(), AppError> {
        let _ = sqlx::query(
            "UPDATE rag_documents \
             SET status = 'failed', error_message = $1, updated_at = now() \
             WHERE id = $2 AND org_id = $3",
        )
        .bind(error_message)
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking rag document failed", e))?;
        Ok(())
    }

    /// Atomically replaces all chunks for `doc_id`, clears `raw_payload_json`, and marks
    /// `status = 'ready'` inside a single PostgreSQL transaction.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn replace_chunks_and_mark_ready(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        doc_id: RagDocumentId,
        source_uri: &str,
        document_title: &str,
        embedding_model: &str,
        embedding_dim: i32,
        chunks: &[PreparedRagChunk],
    ) -> Result<RagDocumentSummary, AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting rag replace-chunks tx", e))?;

        sqlx::query("DELETE FROM rag_chunks WHERE rag_doc_id = $1 AND org_id = $2")
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("clearing old rag chunks", e))?;

        let insert_sql = "INSERT INTO rag_chunks ( \
                id, rag_doc_id, org_id, space_id, source_uri, document_title, \
                chunk_index, heading_path_json, page_no, content, embedding_vec, embedding_dim \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             ON CONFLICT (rag_doc_id, chunk_index) DO UPDATE \
             SET document_title = EXCLUDED.document_title, \
                 heading_path_json = EXCLUDED.heading_path_json, \
                 page_no = EXCLUDED.page_no, \
                 content = EXCLUDED.content, \
                 embedding_vec = EXCLUDED.embedding_vec, \
                 embedding_dim = EXCLUDED.embedding_dim";

        for chunk in chunks {
            let heading_json = serde_json::to_value(&chunk.heading_path).map_err(|e| {
                AppError::Internal(format!("failed serializing heading_path_json: {e}"))
            })?;
            sqlx::query(insert_sql)
                .bind(RagChunkId::new().as_uuid())
                .bind(doc_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(source_uri)
                .bind(document_title)
                .bind(chunk.chunk_index)
                .bind(heading_json)
                .bind(chunk.page_no)
                .bind(&chunk.content)
                .bind(&chunk.embedding_vec)
                .bind(chunk.embedding_dim)
                .execute(&mut *tx)
                .await
                .map_err(|e| db_err("inserting rag chunk", e))?;
        }

        let chunk_count = i64::try_from(chunks.len()).unwrap_or(i64::MAX);
        let update_doc_sql = format!(
            "UPDATE rag_documents \
             SET status = 'ready', \
                 embedding_model = $1, \
                 embedding_dim = $2, \
                 chunk_count = $3, \
                 raw_payload_json = '{{}}'::jsonb, \
                 error_message = NULL, \
                 updated_at = now() \
             WHERE id = $4 AND org_id = $5 \
             RETURNING {DOC_COLS}"
        );
        let doc_row = sqlx::query(&update_doc_sql)
            .bind(embedding_model)
            .bind(embedding_dim)
            .bind(chunk_count)
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("marking rag document ready", e))?
            .ok_or_else(|| AppError::NotFound(format!("rag document '{doc_id}' not found")))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing rag replace-chunks tx", e))?;

        Ok(row_to_doc_record(&doc_row)?.summary)
    }

    /// SQL-prefiltered lexical candidate retrieval (`tsvector` + CJK `ILIKE`).
    /// Enforces `org_id`, optional `space_id`, and `space_members` membership BEFORE `ORDER BY ... LIMIT`.
    pub(crate) async fn search_lexical_candidates(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
    ) -> Result<Vec<LexicalCandidateRow>, AppError> {
        let sql = "SELECT c.id, c.rag_doc_id, c.org_id, c.space_id, c.source_uri, \
                          c.document_title, c.chunk_index, c.heading_path_json, c.page_no, c.content, \
                          (ts_rank(to_tsvector('simple', coalesce(c.document_title, '') || ' ' || coalesce(c.content, '')), \
                                   plainto_tsquery('simple', $5)) \
                           + CASE WHEN c.content ILIKE '%' || $5 || '%' THEN 0.8 ELSE 0.0 END \
                           + CASE WHEN c.document_title ILIKE '%' || $5 || '%' THEN 0.5 ELSE 0.0 END)::DOUBLE PRECISION AS lexical_score \
                   FROM rag_chunks c \
                   WHERE c.org_id = $1 \
                     AND ($2::UUID IS NULL OR c.space_id = $2) \
                     AND ($3::BOOLEAN OR EXISTS ( \
                         SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = c.space_id AND sm.user_id = $4 \
                     )) \
                     AND (to_tsvector('simple', coalesce(c.document_title, '') || ' ' || coalesce(c.content, '')) @@ plainto_tsquery('simple', $5) \
                          OR c.content ILIKE '%' || $5 || '%' \
                          OR c.document_title ILIKE '%' || $5 || '%') \
                   ORDER BY lexical_score DESC, c.created_at DESC \
                   LIMIT $6";

        let rows = sqlx::query(sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.map(|s| s.as_uuid()))
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .bind(query)
            .bind(limit)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("searching rag lexical candidates", e))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_lexical_candidate(row)?);
        }
        Ok(out)
    }

    /// SQL-prefiltered vector candidate fetch (bounded `LIMIT`, matching `embedding_dim`).
    /// Enforces `org_id`, optional `space_id`, and `space_members` membership BEFORE `ORDER BY ... LIMIT`.
    pub(crate) async fn fetch_vector_candidates(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
        embedding_dim: i32,
        limit: i64,
    ) -> Result<Vec<VectorCandidateRow>, AppError> {
        let sql = "SELECT c.id, c.rag_doc_id, c.org_id, c.space_id, c.source_uri, \
                          c.document_title, c.chunk_index, c.heading_path_json, c.page_no, \
                          c.content, c.embedding_vec \
                   FROM rag_chunks c \
                   WHERE c.org_id = $1 \
                     AND ($2::UUID IS NULL OR c.space_id = $2) \
                     AND ($3::BOOLEAN OR EXISTS ( \
                         SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = c.space_id AND sm.user_id = $4 \
                     )) \
                     AND c.embedding_dim = $5 \
                     AND cardinality(c.embedding_vec) > 0 \
                   ORDER BY c.created_at DESC \
                   LIMIT $6";

        let rows = sqlx::query(sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.map(|s| s.as_uuid()))
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .bind(embedding_dim)
            .bind(limit)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("fetching rag vector candidates", e))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_vector_candidate(row)?);
        }
        Ok(out)
    }

    pub(crate) async fn delete_document(
        &self,
        scope: AccessScope,
        doc_id: RagDocumentId,
    ) -> Result<SpaceId, AppError> {
        let sql = "DELETE FROM rag_documents \
                   WHERE id = $1 AND org_id = $2 \
                     AND ($3::BOOLEAN OR EXISTS ( \
                         SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = rag_documents.space_id AND sm.user_id = $4 \
                     )) \
                   RETURNING space_id";
        let row = sqlx::query(sql)
            .bind(doc_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting rag document", e))?
            .ok_or_else(|| AppError::NotFound(format!("rag document '{doc_id}' not found")))?;
        let space_uuid: Uuid = col(&row, "rag_documents", "space_id")?;
        Ok(SpaceId::from_uuid(space_uuid))
    }

    pub(crate) async fn delete_by_source_uri(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        source_uri: &str,
    ) -> Result<u64, AppError> {
        let res = sqlx::query(
            "DELETE FROM rag_documents \
             WHERE org_id = $1 AND space_id = $2 AND source_uri = $3",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(source_uri)
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("deleting rag document by source_uri", e))?;
        Ok(res.rows_affected())
    }

    pub(crate) async fn delete_space_rag(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        let res = sqlx::query(
            "DELETE FROM rag_documents \
             WHERE org_id = $1 AND space_id = $2",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("deleting space rag documents", e))?;
        Ok(res.rows_affected())
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|e| AppError::Internal(format!("invalid {table}.{name}: {e}")))
}

fn row_to_doc_record(row: &PgRow) -> Result<RagDocumentRecord, AppError> {
    let status_raw: String = col(row, "rag_documents", "status")?;
    let raw_payload_json: Value = col(row, "rag_documents", "raw_payload_json")?;
    let summary = RagDocumentSummary {
        id: RagDocumentId::from_uuid(col(row, "rag_documents", "id")?),
        org_id: OrgId::from_uuid(col(row, "rag_documents", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "rag_documents", "space_id")?),
        source_uri: col(row, "rag_documents", "source_uri")?,
        title: col(row, "rag_documents", "title")?,
        content_sha256: col(row, "rag_documents", "content_sha256")?,
        status: status_raw.parse::<RagIndexStatus>()?,
        embedding_model: col(row, "rag_documents", "embedding_model")?,
        embedding_dim: col(row, "rag_documents", "embedding_dim")?,
        chunk_count: col(row, "rag_documents", "chunk_count")?,
        job_id: col(row, "rag_documents", "job_id")?,
        error_message: col(row, "rag_documents", "error_message")?,
        created_by: col::<Option<Uuid>>(row, "rag_documents", "created_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "rag_documents", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "rag_documents", "updated_at")?,
    };
    Ok(RagDocumentRecord {
        summary,
        raw_payload_json,
    })
}

fn parse_heading_path(row: &PgRow) -> Result<Vec<String>, AppError> {
    let val: Value = col(row, "rag_chunks", "heading_path_json")?;
    serde_json::from_value(val)
        .map_err(|e| AppError::Internal(format!("invalid rag_chunks.heading_path_json: {e}")))
}

fn row_to_lexical_candidate(row: &PgRow) -> Result<LexicalCandidateRow, AppError> {
    Ok(LexicalCandidateRow {
        chunk_id: RagChunkId::from_uuid(col(row, "rag_chunks", "id")?),
        rag_doc_id: RagDocumentId::from_uuid(col(row, "rag_chunks", "rag_doc_id")?),
        org_id: OrgId::from_uuid(col(row, "rag_chunks", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "rag_chunks", "space_id")?),
        source_uri: col(row, "rag_chunks", "source_uri")?,
        document_title: col(row, "rag_chunks", "document_title")?,
        chunk_index: col(row, "rag_chunks", "chunk_index")?,
        heading_path: parse_heading_path(row)?,
        page_no: col(row, "rag_chunks", "page_no")?,
        content: col(row, "rag_chunks", "content")?,
        lexical_score: col(row, "rag_chunks", "lexical_score")?,
    })
}

fn row_to_vector_candidate(row: &PgRow) -> Result<VectorCandidateRow, AppError> {
    Ok(VectorCandidateRow {
        chunk_id: RagChunkId::from_uuid(col(row, "rag_chunks", "id")?),
        rag_doc_id: RagDocumentId::from_uuid(col(row, "rag_chunks", "rag_doc_id")?),
        org_id: OrgId::from_uuid(col(row, "rag_chunks", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "rag_chunks", "space_id")?),
        source_uri: col(row, "rag_chunks", "source_uri")?,
        document_title: col(row, "rag_chunks", "document_title")?,
        chunk_index: col(row, "rag_chunks", "chunk_index")?,
        heading_path: parse_heading_path(row)?,
        page_no: col(row, "rag_chunks", "page_no")?,
        content: col(row, "rag_chunks", "content")?,
        embedding_vec: col(row, "rag_chunks", "embedding_vec")?,
    })
}
