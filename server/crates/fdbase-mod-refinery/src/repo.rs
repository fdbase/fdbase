//! PostgreSQL 17 repository for `refinery_documents` and `refinery_chunks`.
//!
//! Strictly touches only `refinery_*` tables plus read-only kernel `spaces` / `space_members`
//! membership checks. Every list query carries an explicit `LIMIT`.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::refinery::{
    ChunkBbox, RefineryChunkView, RefineryDocumentSummary, RefinerySearchHit,
};
use fdbase_proto::{
    AppError, OrgId, RefineryChunkId, RefineryDocumentId, RefineryJobStatus, RefineryParserKind,
    SpaceId, UserId,
};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::build_search_snippet;
use crate::parser::ParsedRefineryChunk;

const DOC_COLS: &str = "id, org_id, space_id, source_uri, title, filename, mime_type, \
    size_bytes, content_sha256, blob_key, parser_kind, status, job_id, chunk_count, page_count, \
    error_message, created_by, created_at, updated_at";

const CHUNK_COLS: &str = "id, refinery_doc_id, org_id, space_id, source_uri, chunk_index, \
    heading_path_json, page_no, start_offset, end_offset, bbox_json, content, token_estimate, \
    created_at";

/// Access scope derived from an authenticated [`fdbase_proto::Principal`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

/// Internal document record including its `blob_key` for worker processing.
#[derive(Debug, Clone)]
pub(crate) struct RefineryDocumentRecord {
    pub(crate) summary: RefineryDocumentSummary,
    pub(crate) blob_key: Option<String>,
}

/// Parameters for idempotently upserting a `refinery_documents` row.
pub(crate) struct UpsertDocumentParams<'a> {
    pub(crate) id: RefineryDocumentId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) source_uri: &'a str,
    pub(crate) title: &'a str,
    pub(crate) filename: &'a str,
    pub(crate) mime_type: &'a str,
    pub(crate) size_bytes: i64,
    pub(crate) content_sha256: &'a str,
    pub(crate) blob_key: &'a str,
    pub(crate) parser_kind: RefineryParserKind,
    pub(crate) created_by: UserId,
}

/// Parameters for searching refined document chunks.
pub(crate) struct SearchChunksParams<'a> {
    pub(crate) scope: AccessScope,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
}

/// PostgreSQL 17 repository for `refinery_documents` and `refinery_chunks`.
#[derive(Debug, Clone)]
pub(crate) struct RefineryRepo {
    db: DbPool,
}

impl RefineryRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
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

    pub(crate) async fn upsert_document(
        &self,
        p: UpsertDocumentParams<'_>,
    ) -> Result<RefineryDocumentRecord, AppError> {
        let sql = format!(
            "INSERT INTO refinery_documents ( \
                id, org_id, space_id, source_uri, title, filename, mime_type, size_bytes, \
                content_sha256, blob_key, parser_kind, status, created_by \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12) \
             ON CONFLICT (org_id, space_id, source_uri, content_sha256) DO UPDATE \
             SET title = EXCLUDED.title, \
                 filename = EXCLUDED.filename, \
                 mime_type = EXCLUDED.mime_type, \
                 size_bytes = EXCLUDED.size_bytes, \
                 blob_key = COALESCE(refinery_documents.blob_key, EXCLUDED.blob_key), \
                 parser_kind = EXCLUDED.parser_kind, \
                 updated_at = now() \
             RETURNING {DOC_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(p.id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.source_uri)
            .bind(p.title)
            .bind(p.filename)
            .bind(p.mime_type)
            .bind(p.size_bytes)
            .bind(p.content_sha256)
            .bind(p.blob_key)
            .bind(p.parser_kind.as_str())
            .bind(p.created_by.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| db_err("upserting refinery document", e))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn set_job_id(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
        job_id: Uuid,
    ) -> Result<RefineryDocumentSummary, AppError> {
        let sql = format!(
            "UPDATE refinery_documents \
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
            .map_err(|e| db_err("updating refinery job_id", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;
        Ok(row_to_doc_record(&row)?.summary)
    }

    pub(crate) async fn get_document(
        &self,
        scope: AccessScope,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentRecord, AppError> {
        let sql = format!(
            "SELECT {DOC_COLS} FROM refinery_documents d \
             WHERE d.id = $1 AND d.org_id = $2 \
               AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = d.space_id AND sm.user_id = $4))"
        );
        let row = sqlx::query(&sql)
            .bind(doc_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching refinery document", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn get_document_internal(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentRecord, AppError> {
        let sql = format!(
            "SELECT {DOC_COLS} FROM refinery_documents \
             WHERE id = $1 AND org_id = $2"
        );
        let row = sqlx::query(&sql)
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("fetching refinery document for processing", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn list_documents(
        &self,
        scope: AccessScope,
        space_id: Option<SpaceId>,
        source_uri: Option<&str>,
        status: Option<RefineryJobStatus>,
    ) -> Result<Vec<RefineryDocumentSummary>, AppError> {
        let sql = format!(
            "SELECT {DOC_COLS} FROM refinery_documents d \
             WHERE d.org_id = $1 \
               AND ($2::UUID IS NULL OR d.space_id = $2) \
               AND ($3::TEXT IS NULL OR d.source_uri = $3) \
               AND ($4::TEXT IS NULL OR d.status = $4) \
               AND ($5::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = d.space_id AND sm.user_id = $6)) \
             ORDER BY d.updated_at DESC, d.created_at DESC \
             LIMIT 200"
        );
        let rows = sqlx::query(&sql)
            .bind(scope.org_id.as_uuid())
            .bind(space_id.map(|s| s.as_uuid()))
            .bind(source_uri)
            .bind(status.map(|s| s.as_str()))
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing refinery documents", e))?;
        rows.iter()
            .map(|row| Ok(row_to_doc_record(row)?.summary))
            .collect()
    }

    pub(crate) async fn list_chunks(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
    ) -> Result<Vec<RefineryChunkView>, AppError> {
        let sql = format!(
            "SELECT {CHUNK_COLS} FROM refinery_chunks \
             WHERE refinery_doc_id = $1 AND org_id = $2 \
             ORDER BY chunk_index ASC \
             LIMIT 500"
        );
        let rows = sqlx::query(&sql)
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("listing refinery chunks", e))?;
        rows.iter().map(row_to_chunk_view).collect()
    }

    pub(crate) async fn mark_processing(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
    ) -> Result<(), AppError> {
        let res = sqlx::query(
            "UPDATE refinery_documents \
             SET status = 'processing', error_message = NULL, updated_at = now() \
             WHERE id = $1 AND org_id = $2",
        )
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking refinery document processing", e))?;
        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "refinery document '{doc_id}' not found"
            )));
        }
        Ok(())
    }

    /// Atomically replaces all chunks for `doc_id` and transitions status to `ready`
    /// inside a single PostgreSQL transaction, guaranteeing zero duplicate chunk rows
    /// on retries or repeated invocations.
    pub(crate) async fn replace_chunks_and_mark_ready(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        doc_id: RefineryDocumentId,
        source_uri: &str,
        chunks: &[ParsedRefineryChunk],
        page_count: i32,
    ) -> Result<(RefineryDocumentSummary, Vec<RefineryChunkView>), AppError> {
        let mut tx = self
            .db
            .pool()
            .begin()
            .await
            .map_err(|e| db_err("starting refinery replace-chunks tx", e))?;

        sqlx::query("DELETE FROM refinery_chunks WHERE refinery_doc_id = $1 AND org_id = $2")
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(|e| db_err("clearing old refinery chunks", e))?;

        let insert_sql = format!(
            "INSERT INTO refinery_chunks ( \
                id, refinery_doc_id, org_id, space_id, source_uri, chunk_index, \
                heading_path_json, page_no, start_offset, end_offset, bbox_json, \
                content, token_estimate \
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) \
             ON CONFLICT (refinery_doc_id, chunk_index) DO UPDATE \
             SET heading_path_json = EXCLUDED.heading_path_json, \
                 page_no = EXCLUDED.page_no, \
                 start_offset = EXCLUDED.start_offset, \
                 end_offset = EXCLUDED.end_offset, \
                 bbox_json = EXCLUDED.bbox_json, \
                 content = EXCLUDED.content, \
                 token_estimate = EXCLUDED.token_estimate \
             RETURNING {CHUNK_COLS}"
        );

        let mut persisted_chunks = Vec::with_capacity(chunks.len());
        for chunk in chunks {
            let heading_json = serde_json::to_value(&chunk.heading_path).map_err(|e| {
                AppError::Internal(format!("failed serializing heading_path_json: {e}"))
            })?;
            let bbox_json = chunk
                .bbox
                .as_ref()
                .map(|b| {
                    serde_json::to_value(b).map_err(|e| {
                        AppError::Internal(format!("failed serializing bbox_json: {e}"))
                    })
                })
                .transpose()?;

            let row = sqlx::query(&insert_sql)
                .bind(RefineryChunkId::new().as_uuid())
                .bind(doc_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(space_id.as_uuid())
                .bind(source_uri)
                .bind(chunk.chunk_index)
                .bind(heading_json)
                .bind(chunk.page_no)
                .bind(chunk.start_offset)
                .bind(chunk.end_offset)
                .bind(bbox_json)
                .bind(&chunk.content)
                .bind(chunk.token_estimate)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| db_err("inserting refinery chunk", e))?;
            persisted_chunks.push(row_to_chunk_view(&row)?);
        }

        let chunk_count = i64::try_from(persisted_chunks.len()).unwrap_or(i64::MAX);
        let update_doc_sql = format!(
            "UPDATE refinery_documents \
             SET status = 'ready', chunk_count = $1, page_count = $2, \
                 error_message = NULL, updated_at = now() \
             WHERE id = $3 AND org_id = $4 \
             RETURNING {DOC_COLS}"
        );
        let doc_row = sqlx::query(&update_doc_sql)
            .bind(chunk_count)
            .bind(page_count.max(1))
            .bind(doc_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_err("marking refinery document ready", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;

        tx.commit()
            .await
            .map_err(|e| db_err("committing refinery replace-chunks tx", e))?;

        Ok((row_to_doc_record(&doc_row)?.summary, persisted_chunks))
    }

    pub(crate) async fn mark_failed(
        &self,
        org_id: OrgId,
        doc_id: RefineryDocumentId,
        error_message: &str,
    ) -> Result<(), AppError> {
        let _ = sqlx::query(
            "UPDATE refinery_documents \
             SET status = 'failed', error_message = $1, updated_at = now() \
             WHERE id = $2 AND org_id = $3",
        )
        .bind(error_message)
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("marking refinery document failed", e))?;
        Ok(())
    }

    pub(crate) async fn reset_for_reprocess(
        &self,
        scope: AccessScope,
        doc_id: RefineryDocumentId,
    ) -> Result<RefineryDocumentRecord, AppError> {
        let sql = format!(
            "UPDATE refinery_documents \
             SET status = 'queued', error_message = NULL, updated_at = now() \
             WHERE id = $1 AND org_id = $2 \
               AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                   WHERE sm.space_id = refinery_documents.space_id AND sm.user_id = $4)) \
             RETURNING {DOC_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(doc_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("resetting refinery document for reprocess", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;
        row_to_doc_record(&row)
    }

    pub(crate) async fn delete_document_returning_blob_key(
        &self,
        scope: AccessScope,
        doc_id: RefineryDocumentId,
    ) -> Result<Option<String>, AppError> {
        let sql = "DELETE FROM refinery_documents \
                   WHERE id = $1 AND org_id = $2 \
                     AND ($3::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = refinery_documents.space_id AND sm.user_id = $4)) \
                   RETURNING blob_key";
        let row = sqlx::query(sql)
            .bind(doc_id.as_uuid())
            .bind(scope.org_id.as_uuid())
            .bind(scope.is_org_admin)
            .bind(scope.user_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deleting refinery document", e))?
            .ok_or_else(|| AppError::NotFound(format!("refinery document '{doc_id}' not found")))?;
        col(&row, "refinery_documents", "blob_key")
    }

    pub(crate) async fn delete_space_refinery(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(u64, Vec<String>), AppError> {
        let rows = sqlx::query(
            "DELETE FROM refinery_documents \
             WHERE org_id = $1 AND space_id = $2 \
             RETURNING blob_key",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|e| db_err("deleting space refinery documents", e))?;

        let count = u64::try_from(rows.len()).unwrap_or(u64::MAX);
        let mut blob_keys = Vec::new();
        for row in &rows {
            if let Some(key) = col::<Option<String>>(row, "refinery_documents", "blob_key")? {
                blob_keys.push(key);
            }
        }
        Ok((count, blob_keys))
    }

    pub(crate) async fn search_chunks(
        &self,
        p: SearchChunksParams<'_>,
    ) -> Result<Vec<RefinerySearchHit>, AppError> {
        let sql = "SELECT c.id, c.refinery_doc_id, c.org_id, c.space_id, c.source_uri, \
                          c.chunk_index, c.heading_path_json, c.page_no, c.start_offset, \
                          c.end_offset, c.bbox_json, c.content, c.token_estimate, c.created_at, \
                          d.title AS document_title, \
                          (ts_rank(to_tsvector('simple', coalesce(c.content, '')), \
                                   plainto_tsquery('simple', $3)) \
                           + CASE WHEN c.content ILIKE '%' || $3 || '%' THEN 0.8 ELSE 0.0 END \
                           + CASE WHEN d.title ILIKE '%' || $3 || '%' THEN 0.5 ELSE 0.0 END)::DOUBLE PRECISION AS rank \
                   FROM refinery_chunks c \
                   JOIN refinery_documents d ON d.id = c.refinery_doc_id \
                   WHERE c.org_id = $1 \
                     AND ($2::UUID IS NULL OR c.space_id = $2) \
                     AND ($5::BOOLEAN OR EXISTS (SELECT 1 FROM space_members sm \
                         WHERE sm.space_id = c.space_id AND sm.user_id = $6)) \
                     AND (to_tsvector('simple', coalesce(c.content, '')) @@ plainto_tsquery('simple', $3) \
                          OR c.content ILIKE '%' || $3 || '%' \
                          OR d.title ILIKE '%' || $3 || '%') \
                   ORDER BY rank DESC, c.created_at DESC \
                   LIMIT $4";
        let rows = sqlx::query(sql)
            .bind(p.scope.org_id.as_uuid())
            .bind(p.space_id.map(|s| s.as_uuid()))
            .bind(p.query)
            .bind(p.limit)
            .bind(p.scope.is_org_admin)
            .bind(p.scope.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("searching refinery chunks", e))?;

        let mut hits = Vec::with_capacity(rows.len());
        for row in &rows {
            let chunk = row_to_chunk_view(row)?;
            let document_title: String = col(row, "refinery_documents", "document_title")?;
            let rank: f64 = col(row, "refinery_chunks", "rank")?;
            let snippet = build_search_snippet(&chunk.content, p.query);
            hits.push(RefinerySearchHit {
                chunk,
                document_title,
                snippet,
                rank,
            });
        }
        Ok(hits)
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

fn row_to_doc_record(row: &PgRow) -> Result<RefineryDocumentRecord, AppError> {
    let parser_kind_raw: String = col(row, "refinery_documents", "parser_kind")?;
    let status_raw: String = col(row, "refinery_documents", "status")?;
    let blob_key: Option<String> = col(row, "refinery_documents", "blob_key")?;
    let summary = RefineryDocumentSummary {
        id: RefineryDocumentId::from_uuid(col(row, "refinery_documents", "id")?),
        org_id: OrgId::from_uuid(col(row, "refinery_documents", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "refinery_documents", "space_id")?),
        source_uri: col(row, "refinery_documents", "source_uri")?,
        title: col(row, "refinery_documents", "title")?,
        filename: col(row, "refinery_documents", "filename")?,
        mime_type: col(row, "refinery_documents", "mime_type")?,
        size_bytes: col(row, "refinery_documents", "size_bytes")?,
        content_sha256: col(row, "refinery_documents", "content_sha256")?,
        parser_kind: parser_kind_raw.parse::<RefineryParserKind>()?,
        status: status_raw.parse::<RefineryJobStatus>()?,
        job_id: col(row, "refinery_documents", "job_id")?,
        chunk_count: col(row, "refinery_documents", "chunk_count")?,
        page_count: col(row, "refinery_documents", "page_count")?,
        error_message: col(row, "refinery_documents", "error_message")?,
        created_by: col::<Option<Uuid>>(row, "refinery_documents", "created_by")?
            .map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "refinery_documents", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "refinery_documents", "updated_at")?,
    };
    Ok(RefineryDocumentRecord { summary, blob_key })
}

fn row_to_chunk_view(row: &PgRow) -> Result<RefineryChunkView, AppError> {
    let heading_val: serde_json::Value = col(row, "refinery_chunks", "heading_path_json")?;
    let heading_path: Vec<String> = serde_json::from_value(heading_val).map_err(|e| {
        AppError::Internal(format!("invalid refinery_chunks.heading_path_json: {e}"))
    })?;
    let bbox_val: Option<serde_json::Value> = col(row, "refinery_chunks", "bbox_json")?;
    let bbox: Option<ChunkBbox> = bbox_val
        .map(|v| {
            serde_json::from_value(v)
                .map_err(|e| AppError::Internal(format!("invalid refinery_chunks.bbox_json: {e}")))
        })
        .transpose()?;

    Ok(RefineryChunkView {
        id: RefineryChunkId::from_uuid(col(row, "refinery_chunks", "id")?),
        refinery_doc_id: RefineryDocumentId::from_uuid(col(
            row,
            "refinery_chunks",
            "refinery_doc_id",
        )?),
        org_id: OrgId::from_uuid(col(row, "refinery_chunks", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "refinery_chunks", "space_id")?),
        source_uri: col(row, "refinery_chunks", "source_uri")?,
        chunk_index: col(row, "refinery_chunks", "chunk_index")?,
        heading_path,
        page_no: col(row, "refinery_chunks", "page_no")?,
        start_offset: col(row, "refinery_chunks", "start_offset")?,
        end_offset: col(row, "refinery_chunks", "end_offset")?,
        bbox,
        content: col(row, "refinery_chunks", "content")?,
        token_estimate: col(row, "refinery_chunks", "token_estimate")?,
        created_at: col::<DateTime<Utc>>(row, "refinery_chunks", "created_at")?,
    })
}
