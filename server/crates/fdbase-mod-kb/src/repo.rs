//! PostgreSQL 17 repository queries and row mappers for `kb_folders` and `kb_documents`.
//!
//! Only touches Knowledge Base tables plus read-only kernel `spaces` / `space_members` checks.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::kb::{DocumentDetail, DocumentSummary, FolderSummary};
use fdbase_proto::{AppError, DocumentId, DocumentKind, FolderId, OrgId, SpaceId, UserId};
use sqlx::postgres::PgRow;
use sqlx::{Decode, Postgres, Row, Type};
use uuid::Uuid;

use crate::domain::{DISPLAY_EXCERPT_MAX_CHARS, escape_ilike_pattern, make_excerpt};

/// SQL predicate excluding documents whose `workspace_nodes` entry has been soft-archived
/// into Trash and has no active (`archived_at IS NULL`) replacement node.
const EXCLUDE_ARCHIVED_WORKSPACE_NODES_SQL: &str = "NOT (
    EXISTS (
        SELECT 1 FROM workspace_nodes wn
        WHERE wn.org_id = kb_documents.org_id
          AND wn.space_id = kb_documents.space_id
          AND wn.archived_at IS NOT NULL
          AND wn.target_uri IN (
              'fdb://' || kb_documents.space_id::text || '/page/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/file/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/kb/doc/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/pages/' || kb_documents.id::text
          )
    )
    AND NOT EXISTS (
        SELECT 1 FROM workspace_nodes wn_active
        WHERE wn_active.org_id = kb_documents.org_id
          AND wn_active.space_id = kb_documents.space_id
          AND wn_active.archived_at IS NULL
          AND wn_active.target_uri IN (
              'fdb://' || kb_documents.space_id::text || '/page/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/file/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/kb/doc/' || kb_documents.id::text,
              'fdb://' || kb_documents.space_id::text || '/pages/' || kb_documents.id::text
          )
    )
)";

/// Raw search hit row returned by PostgreSQL before snippet formatting.
#[derive(Debug, Clone)]
pub(crate) struct SearchHitRow {
    pub(crate) document: DocumentSummary,
    pub(crate) content_md: String,
    pub(crate) rank: f32,
}

/// Raw citation row returned by PostgreSQL before excerpt/prompt truncation.
#[derive(Debug, Clone)]
pub(crate) struct CitationRow {
    pub(crate) id: Uuid,
    pub(crate) space_id: SpaceId,
    pub(crate) title: String,
    pub(crate) content_md: String,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ListDocumentsParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) folder_id: Option<FolderId>,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct InsertMarkdownDocumentParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) folder_id: Option<FolderId>,
    pub(crate) title: &'a str,
    pub(crate) size_bytes: i64,
    pub(crate) content_md: &'a str,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct InsertFileDocumentParams<'a> {
    pub(crate) doc_id: DocumentId,
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) folder_id: Option<FolderId>,
    pub(crate) title: &'a str,
    pub(crate) mime_type: &'a str,
    pub(crate) size_bytes: i64,
    pub(crate) blob_key: &'a str,
    pub(crate) content_md: &'a str,
    pub(crate) created_by: UserId,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct UpdateDocumentParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) doc_id: DocumentId,
    pub(crate) title: &'a str,
    pub(crate) folder_id: Option<FolderId>,
    pub(crate) content_md: &'a str,
    pub(crate) size_bytes: i64,
    pub(crate) updated_by: UserId,
    pub(crate) expected_version: Option<i32>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct SearchDocumentsParams<'a> {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: Option<SpaceId>,
    pub(crate) query: &'a str,
    pub(crate) limit: i64,
    pub(crate) is_org_admin: bool,
    pub(crate) user_id: UserId,
}

/// PostgreSQL 17 repository for `kb_folders` and `kb_documents`.
#[derive(Debug, Clone)]
pub(crate) struct KbRepo {
    db: DbPool,
}

impl KbRepo {
    #[must_use]
    pub(crate) const fn new(db: DbPool) -> Self {
        Self { db }
    }

    #[must_use]
    pub(crate) const fn db(&self) -> &DbPool {
        &self.db
    }

    // ---- Folders ----

    pub(crate) async fn list_folders(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<Vec<FolderSummary>, AppError> {
        let rows = sqlx::query(
            "SELECT id, org_id, space_id, parent_id, name, created_by, created_at, updated_at
             FROM kb_folders WHERE org_id = $1 AND space_id = $2 ORDER BY name ASC, created_at ASC",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing kb folders: {err}")))?;
        rows.iter().map(row_to_folder_summary).collect()
    }

    pub(crate) async fn get_folder(
        &self,
        org_id: OrgId,
        folder_id: FolderId,
    ) -> Result<FolderSummary, AppError> {
        let row = sqlx::query(
            "SELECT id, org_id, space_id, parent_id, name, created_by, created_at, updated_at
             FROM kb_folders WHERE id = $1 AND org_id = $2",
        )
        .bind(folder_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching kb folder: {err}")))?;
        match row {
            Some(r) => row_to_folder_summary(&r),
            None => Err(AppError::NotFound(format!(
                "folder '{folder_id}' not found"
            ))),
        }
    }

    pub(crate) async fn insert_folder(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        parent_id: Option<FolderId>,
        name: &str,
        created_by: UserId,
    ) -> Result<FolderSummary, AppError> {
        let row = sqlx::query(
            "INSERT INTO kb_folders (org_id, space_id, parent_id, name, created_by)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, org_id, space_id, parent_id, name, created_by, created_at, updated_at",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(parent_id.map(|id| id.as_uuid()))
        .bind(name)
        .bind(created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating kb folder: {err}")))?;
        row_to_folder_summary(&row)
    }

    pub(crate) async fn update_folder(
        &self,
        org_id: OrgId,
        folder_id: FolderId,
        name: &str,
        parent_id: Option<FolderId>,
    ) -> Result<FolderSummary, AppError> {
        let row = sqlx::query(
            "UPDATE kb_folders SET name = $1, parent_id = $2, updated_at = now()
             WHERE id = $3 AND org_id = $4
             RETURNING id, org_id, space_id, parent_id, name, created_by, created_at, updated_at",
        )
        .bind(name)
        .bind(parent_id.map(|id| id.as_uuid()))
        .bind(folder_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating kb folder: {err}")))?;
        match row {
            Some(r) => row_to_folder_summary(&r),
            None => Err(AppError::NotFound(format!(
                "folder '{folder_id}' not found"
            ))),
        }
    }

    pub(crate) async fn delete_folder(
        &self,
        org_id: OrgId,
        folder_id: FolderId,
    ) -> Result<(), AppError> {
        let result = sqlx::query("DELETE FROM kb_folders WHERE id = $1 AND org_id = $2")
            .bind(folder_id.as_uuid())
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed deleting kb folder: {err}")))?;
        if result.rows_affected() == 0 {
            return Err(AppError::NotFound(format!(
                "folder '{folder_id}' not found"
            )));
        }
        Ok(())
    }

    // ---- Documents ----

    pub(crate) async fn list_documents(
        &self,
        params: ListDocumentsParams,
    ) -> Result<Vec<DocumentSummary>, AppError> {
        let sql = format!(
            "SELECT id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                    content_md, version, created_by, updated_by, created_at, updated_at
             FROM kb_documents
             WHERE org_id = $1
               AND ($2::UUID IS NULL OR space_id = $2)
               AND ($3::UUID IS NULL OR folder_id = $3)
               AND ($4::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = kb_documents.space_id AND sm.user_id = $5
               ))
               AND {EXCLUDE_ARCHIVED_WORKSPACE_NODES_SQL}
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 500"
        );
        let rows = sqlx::query(&sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.map(|id| id.as_uuid()))
            .bind(params.folder_id.map(|id| id.as_uuid()))
            .bind(params.is_org_admin)
            .bind(params.user_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed listing kb documents: {err}")))?;
        rows.iter().map(row_to_document_summary).collect()
    }

    pub(crate) async fn get_document(
        &self,
        org_id: OrgId,
        doc_id: DocumentId,
    ) -> Result<DocumentDetail, AppError> {
        let row = sqlx::query(
            "SELECT id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                    blob_key, content_md, version, created_by, updated_by, created_at, updated_at
             FROM kb_documents WHERE id = $1 AND org_id = $2",
        )
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching kb document: {err}")))?;
        match row {
            Some(r) => row_to_document_detail(&r),
            None => Err(AppError::NotFound(format!("document '{doc_id}' not found"))),
        }
    }

    pub(crate) async fn insert_markdown_document(
        &self,
        params: InsertMarkdownDocumentParams<'_>,
    ) -> Result<DocumentDetail, AppError> {
        let row = sqlx::query(
            "INSERT INTO kb_documents (
                 org_id, space_id, folder_id, title, kind, mime_type,
                 size_bytes, blob_key, content_md, version, created_by, updated_by
             )
             VALUES ($1, $2, $3, $4, 'markdown', 'text/markdown', $5, NULL, $6, 1, $7, $7)
             RETURNING id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                       blob_key, content_md, version, created_by, updated_by, created_at, updated_at",
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.folder_id.map(|id| id.as_uuid()))
        .bind(params.title)
        .bind(params.size_bytes)
        .bind(params.content_md)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating kb document: {err}")))?;
        row_to_document_detail(&row)
    }

    pub(crate) async fn insert_file_document(
        &self,
        params: InsertFileDocumentParams<'_>,
    ) -> Result<DocumentDetail, AppError> {
        let row = sqlx::query(
            "INSERT INTO kb_documents (
                 id, org_id, space_id, folder_id, title, kind, mime_type,
                 size_bytes, blob_key, content_md, version, created_by, updated_by
             )
             VALUES ($1, $2, $3, $4, $5, 'file', $6, $7, $8, $9, 1, $10, $10)
             RETURNING id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                       blob_key, content_md, version, created_by, updated_by, created_at, updated_at",
        )
        .bind(params.doc_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.folder_id.map(|id| id.as_uuid()))
        .bind(params.title)
        .bind(params.mime_type)
        .bind(params.size_bytes)
        .bind(params.blob_key)
        .bind(params.content_md)
        .bind(params.created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed saving uploaded kb file metadata: {err}"))
        })?;
        row_to_document_detail(&row)
    }

    pub(crate) async fn update_document(
        &self,
        params: UpdateDocumentParams<'_>,
    ) -> Result<DocumentDetail, AppError> {
        let row = sqlx::query(
            "UPDATE kb_documents
             SET title = $1, folder_id = $2, content_md = $3, size_bytes = $4,
                 version = version + 1, updated_by = $5, updated_at = now()
             WHERE id = $6 AND org_id = $7
               AND ($8::INT IS NULL OR version = $8)
             RETURNING id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                       blob_key, content_md, version, created_by, updated_by, created_at, updated_at",
        )
        .bind(params.title)
        .bind(params.folder_id.map(|id| id.as_uuid()))
        .bind(params.content_md)
        .bind(params.size_bytes)
        .bind(params.updated_by.as_uuid())
        .bind(params.doc_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.expected_version)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating kb document: {err}")))?;
        match row {
            Some(r) => row_to_document_detail(&r),
            None => {
                if let Some(expected) = params.expected_version {
                    let current: Option<i32> = sqlx::query_scalar(
                        "SELECT version FROM kb_documents WHERE id = $1 AND org_id = $2",
                    )
                    .bind(params.doc_id.as_uuid())
                    .bind(params.org_id.as_uuid())
                    .fetch_optional(self.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!(
                            "failed checking kb document version after conflict: {err}"
                        ))
                    })?;
                    if let Some(actual) = current {
                        return Err(AppError::Conflict(format!(
                            "document '{}' version conflict: expected {expected}, actual {actual}",
                            params.doc_id
                        )));
                    }
                }
                Err(AppError::NotFound(format!(
                    "document '{}' not found",
                    params.doc_id
                )))
            }
        }
    }

    pub(crate) async fn delete_document_returning_blob_key(
        &self,
        org_id: OrgId,
        doc_id: DocumentId,
    ) -> Result<Option<String>, AppError> {
        let row = sqlx::query(
            "DELETE FROM kb_documents WHERE id = $1 AND org_id = $2 RETURNING blob_key",
        )
        .bind(doc_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed deleting kb document: {err}")))?;
        let Some(row) = row else {
            return Err(AppError::NotFound(format!("document '{doc_id}' not found")));
        };
        col(&row, "kb_documents", "blob_key")
    }

    // ---- Search & Citations ----

    pub(crate) async fn search_documents(
        &self,
        params: SearchDocumentsParams<'_>,
    ) -> Result<Vec<SearchHitRow>, AppError> {
        let ilike_pattern = format!("%{}%", escape_ilike_pattern(params.query));
        let sql = format!(
            "SELECT id, org_id, space_id, folder_id, title, kind, mime_type, size_bytes,
                    content_md, version, created_by, updated_by, created_at, updated_at,
                    (ts_rank(search_tsv, plainto_tsquery('simple', $3))
                     + CASE WHEN title ILIKE $7 ESCAPE '\\' THEN 1.0 ELSE 0.0 END
                     + CASE WHEN content_md ILIKE $7 ESCAPE '\\' THEN 0.25 ELSE 0.0 END
                    )::REAL AS rank
             FROM kb_documents
             WHERE org_id = $1
               AND ($2::UUID IS NULL OR space_id = $2)
               AND ($5::BOOLEAN OR EXISTS (
                   SELECT 1 FROM space_members sm
                   WHERE sm.space_id = kb_documents.space_id AND sm.user_id = $6
               ))
               AND {EXCLUDE_ARCHIVED_WORKSPACE_NODES_SQL}
               AND (search_tsv @@ plainto_tsquery('simple', $3)
                    OR title ILIKE $7 ESCAPE '\\'
                    OR content_md ILIKE $7 ESCAPE '\\')
             ORDER BY rank DESC, updated_at DESC
             LIMIT $4"
        );
        let rows = sqlx::query(&sql)
            .bind(params.org_id.as_uuid())
            .bind(params.space_id.map(|id| id.as_uuid()))
            .bind(params.query)
            .bind(params.limit)
            .bind(params.is_org_admin)
            .bind(params.user_id.as_uuid())
            .bind(&ilike_pattern)
            .fetch_all(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed searching kb documents: {err}")))?;

        let mut hits = Vec::with_capacity(rows.len());
        for row in &rows {
            let content_md: String = col(row, "kb_documents", "content_md")?;
            let rank: f32 = row
                .try_get("rank")
                .map_err(|err| AppError::Internal(format!("invalid search rank: {err}")))?;
            hits.push(SearchHitRow {
                document: row_to_document_summary(row)?,
                content_md,
                rank,
            });
        }
        Ok(hits)
    }

    pub(crate) async fn fetch_citation_rows(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        doc_uuids: &[Uuid],
    ) -> Result<Vec<CitationRow>, AppError> {
        let rows = sqlx::query(
            "SELECT id, space_id, title, content_md FROM kb_documents
             WHERE org_id = $1 AND space_id = $2 AND id = ANY($3)",
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(doc_uuids)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed resolving kb citations: {err}")))?;

        let mut citations = Vec::with_capacity(rows.len());
        for row in &rows {
            citations.push(CitationRow {
                id: col(row, "kb_documents", "id")?,
                space_id: SpaceId::from_uuid(col(row, "kb_documents", "space_id")?),
                title: col(row, "kb_documents", "title")?,
                content_md: col(row, "kb_documents", "content_md")?,
            });
        }
        Ok(citations)
    }

    // ---- Ownership & Hierarchy Guards ----

    pub(crate) async fn ensure_space_in_org(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed checking space ownership: {err}"))
                })?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    pub(crate) async fn ensure_folder_in_space(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        folder_id: FolderId,
    ) -> Result<(), AppError> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM kb_folders WHERE id = $1 AND org_id = $2 AND space_id = $3)",
        )
        .bind(folder_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking kb folder ownership: {err}")))?;
        if !exists {
            return Err(AppError::NotFound(format!(
                "folder '{folder_id}' not found in space '{space_id}'"
            )));
        }
        Ok(())
    }

    pub(crate) async fn ensure_no_folder_cycle(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        folder_id: FolderId,
        proposed_parent_id: FolderId,
    ) -> Result<(), AppError> {
        let has_cycle: bool = sqlx::query_scalar(
            "WITH RECURSIVE ancestors AS (
                 SELECT id, parent_id FROM kb_folders
                 WHERE id = $1 AND org_id = $2 AND space_id = $3
                 UNION ALL
                 SELECT f.id, f.parent_id FROM kb_folders f
                 INNER JOIN ancestors a ON f.id = a.parent_id
                 WHERE f.org_id = $2 AND f.space_id = $3
             )
             SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = $4)",
        )
        .bind(proposed_parent_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(folder_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed checking kb folder cycle: {err}")))?;
        if has_cycle {
            return Err(AppError::BadRequest(
                "moving folder under its own descendant would create a cycle".into(),
            ));
        }
        Ok(())
    }
}

fn col<'r, T>(row: &'r PgRow, table: &str, name: &str) -> Result<T, AppError>
where
    T: Decode<'r, Postgres> + Type<Postgres>,
{
    row.try_get(name)
        .map_err(|err| AppError::Internal(format!("invalid {table}.{name}: {err}")))
}

fn row_to_folder_summary(row: &PgRow) -> Result<FolderSummary, AppError> {
    Ok(FolderSummary {
        id: FolderId::from_uuid(col(row, "kb_folders", "id")?),
        org_id: OrgId::from_uuid(col(row, "kb_folders", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_folders", "space_id")?),
        parent_id: col::<Option<Uuid>>(row, "kb_folders", "parent_id")?.map(FolderId::from_uuid),
        name: col(row, "kb_folders", "name")?,
        created_by: col::<Option<Uuid>>(row, "kb_folders", "created_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "kb_folders", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "kb_folders", "updated_at")?,
    })
}

fn row_to_document_summary(row: &PgRow) -> Result<DocumentSummary, AppError> {
    let kind_raw: String = col(row, "kb_documents", "kind")?;
    let content_md: String = col(row, "kb_documents", "content_md")?;
    Ok(DocumentSummary {
        id: DocumentId::from_uuid(col(row, "kb_documents", "id")?),
        org_id: OrgId::from_uuid(col(row, "kb_documents", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_documents", "space_id")?),
        folder_id: col::<Option<Uuid>>(row, "kb_documents", "folder_id")?.map(FolderId::from_uuid),
        title: col(row, "kb_documents", "title")?,
        kind: kind_raw.parse::<DocumentKind>()?,
        mime_type: col(row, "kb_documents", "mime_type")?,
        size_bytes: col(row, "kb_documents", "size_bytes")?,
        excerpt: make_excerpt(&content_md, DISPLAY_EXCERPT_MAX_CHARS),
        version: col(row, "kb_documents", "version")?,
        created_by: col::<Option<Uuid>>(row, "kb_documents", "created_by")?.map(UserId::from_uuid),
        updated_by: col::<Option<Uuid>>(row, "kb_documents", "updated_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "kb_documents", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "kb_documents", "updated_at")?,
    })
}

fn row_to_document_detail(row: &PgRow) -> Result<DocumentDetail, AppError> {
    let kind_raw: String = col(row, "kb_documents", "kind")?;
    Ok(DocumentDetail {
        id: DocumentId::from_uuid(col(row, "kb_documents", "id")?),
        org_id: OrgId::from_uuid(col(row, "kb_documents", "org_id")?),
        space_id: SpaceId::from_uuid(col(row, "kb_documents", "space_id")?),
        folder_id: col::<Option<Uuid>>(row, "kb_documents", "folder_id")?.map(FolderId::from_uuid),
        title: col(row, "kb_documents", "title")?,
        kind: kind_raw.parse::<DocumentKind>()?,
        mime_type: col(row, "kb_documents", "mime_type")?,
        size_bytes: col(row, "kb_documents", "size_bytes")?,
        blob_key: col(row, "kb_documents", "blob_key")?,
        content_md: col(row, "kb_documents", "content_md")?,
        version: col(row, "kb_documents", "version")?,
        created_by: col::<Option<Uuid>>(row, "kb_documents", "created_by")?.map(UserId::from_uuid),
        updated_by: col::<Option<Uuid>>(row, "kb_documents", "updated_by")?.map(UserId::from_uuid),
        created_at: col::<DateTime<Utc>>(row, "kb_documents", "created_at")?,
        updated_at: col::<DateTime<Utc>>(row, "kb_documents", "updated_at")?,
    })
}
