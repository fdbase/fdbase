//! PostgreSQL 17 + `BlobStore` backed Knowledge Base service: folder tree CRUD,
//! markdown document CRUD with versioning, binary file upload/download with text extraction,
//! hybrid CJK + English full-text search, and space-isolated `@` citation resolution.

use std::collections::HashMap;
use std::sync::Arc;

use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentCitation, DocumentDetail, DocumentSummary,
    FolderSummary, KbSearchHit, UpdateDocumentRequest, UpdateFolderRequest,
};
use fdbase_proto::{AppError, DocumentId, DocumentKind, FolderId, Principal, Role, SpaceId};
use tokio::sync::OnceCell;
use uuid::Uuid;

pub use crate::domain::{
    DISPLAY_EXCERPT_MAX_CHARS, MAX_TEXT_EXTRACT_BYTES, MAX_UPLOAD_BYTES, PROMPT_CONTEXT_MAX_CHARS,
    ResolvedCitation, build_search_snippet, is_extractable_text_mime, make_excerpt,
    normalize_mime_type, sanitize_filename, truncate_chars,
};
use crate::domain::{
    build_blob_key, deduplicate_doc_ids, extract_indexable_text, markdown_download_filename,
    normalize_create_document_title, normalize_search_limit, normalize_search_query,
    validate_document_title, validate_folder_name, validate_upload_size,
};
use crate::repo::{
    InsertFileDocumentParams, InsertMarkdownDocumentParams, KbRepo, ListDocumentsParams,
    SearchDocumentsParams, UpdateDocumentParams,
};
use crate::versions::{
    PageVersionDetail, PageVersionSummary, ensure_versions_schema, get_page_version,
    list_page_versions, record_initial_snapshot, record_update_snapshot, restore_page_version,
};

/// PostgreSQL 17 + `BlobStore` Knowledge Base service enforcing strict `org_id` + `space_id` isolation.
#[derive(Debug, Clone)]
pub struct KbService {
    repo: KbRepo,
    blobs: BlobStore,
    versions_ready: Arc<OnceCell<()>>,
}

impl KbService {
    /// Creates a new `KbService` backed by PostgreSQL 17 and `BlobStore`.
    #[must_use]
    pub fn new(db: DbPool, blobs: BlobStore) -> Self {
        Self {
            repo: KbRepo::new(db),
            blobs,
            versions_ready: Arc::new(OnceCell::new()),
        }
    }

    async fn ensure_versions_ready(&self) -> Result<(), AppError> {
        let db = self.repo.db();
        self.versions_ready
            .get_or_try_init(|| async { ensure_versions_schema(db).await })
            .await
            .map(|_| ())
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

    // ========================================================================
    // Folders
    // ========================================================================

    /// Lists all folders within `(principal.org_id, space_id)`.
    pub async fn list_folders(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<FolderSummary>, AppError> {
        self.repo.list_folders(principal.org_id, space_id).await
    }

    /// Fetches a single folder scoped to `principal.org_id`.
    pub async fn get_folder(
        &self,
        principal: &Principal,
        folder_id: FolderId,
    ) -> Result<FolderSummary, AppError> {
        self.repo.get_folder(principal.org_id, folder_id).await
    }

    /// Creates a new folder in `req.space_id`, validating optional `parent_id` belongs to the
    /// same `(org_id, space_id)`.
    pub async fn create_folder(
        &self,
        principal: &Principal,
        req: CreateFolderRequest,
    ) -> Result<FolderSummary, AppError> {
        let name = validate_folder_name(&req.name)?;

        self.repo
            .ensure_space_in_org(principal.org_id, req.space_id)
            .await?;
        if let Some(parent_id) = req.parent_id {
            self.repo
                .ensure_folder_in_space(principal.org_id, req.space_id, parent_id)
                .await?;
        }

        self.repo
            .insert_folder(
                principal.org_id,
                req.space_id,
                req.parent_id,
                &name,
                principal.user_id,
            )
            .await
    }

    /// Updates a folder's name and/or parent placement, rejecting self-parent and ancestor cycles.
    pub async fn update_folder(
        &self,
        principal: &Principal,
        folder_id: FolderId,
        req: UpdateFolderRequest,
    ) -> Result<FolderSummary, AppError> {
        let existing = self.get_folder(principal, folder_id).await?;

        let new_name = match req.name {
            Some(raw) => validate_folder_name(&raw)?,
            None => existing.name,
        };

        let new_parent_id = match req.parent_id {
            Some(Some(pid)) => {
                if pid == folder_id {
                    return Err(AppError::BadRequest(
                        "folder cannot be its own parent".into(),
                    ));
                }
                self.repo
                    .ensure_folder_in_space(principal.org_id, existing.space_id, pid)
                    .await?;
                self.repo
                    .ensure_no_folder_cycle(principal.org_id, existing.space_id, folder_id, pid)
                    .await?;
                Some(pid)
            }
            Some(None) => None,
            None => existing.parent_id,
        };

        self.repo
            .update_folder(principal.org_id, folder_id, &new_name, new_parent_id)
            .await
    }

    /// Deletes a folder scoped to `principal.org_id`.
    pub async fn delete_folder(
        &self,
        principal: &Principal,
        folder_id: FolderId,
    ) -> Result<(), AppError> {
        self.repo.delete_folder(principal.org_id, folder_id).await
    }

    // ========================================================================
    // Markdown Documents
    // ========================================================================

    /// Lists documents scoped to `principal.org_id`, optionally filtered by `space_id` and `folder_id`.
    ///
    /// Non-admin members only see documents in spaces where they hold membership.
    pub async fn list_documents(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        folder_id: Option<FolderId>,
    ) -> Result<Vec<DocumentSummary>, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);
        self.repo
            .list_documents(ListDocumentsParams {
                org_id: principal.org_id,
                space_id,
                folder_id,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await
    }

    /// Fetches a full document scoped to `principal.org_id`.
    pub async fn get_document(
        &self,
        principal: &Principal,
        doc_id: DocumentId,
    ) -> Result<DocumentDetail, AppError> {
        self.repo.get_document(principal.org_id, doc_id).await
    }

    /// Creates a new markdown document and computes `size_bytes = content_md.len() as i64`.
    pub async fn create_document(
        &self,
        principal: &Principal,
        req: CreateDocumentRequest,
    ) -> Result<DocumentDetail, AppError> {
        let title = normalize_create_document_title(&req.title);

        self.repo
            .ensure_space_in_org(principal.org_id, req.space_id)
            .await?;
        if let Some(folder_id) = req.folder_id {
            self.repo
                .ensure_folder_in_space(principal.org_id, req.space_id, folder_id)
                .await?;
        }

        let content_md = req.content_md.unwrap_or_default();
        let size_bytes = content_md.len() as i64;

        let created = self
            .repo
            .insert_markdown_document(InsertMarkdownDocumentParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                folder_id: req.folder_id,
                title: &title,
                size_bytes,
                content_md: &content_md,
                created_by: principal.user_id,
            })
            .await?;

        self.ensure_versions_ready().await?;
        let _ = record_initial_snapshot(self.repo.db(), &created, principal.user_id).await?;

        Ok(created)
    }

    /// Updates a document's title, folder placement, or markdown body, incrementing `version`
    /// and refreshing `updated_by` and `size_bytes`.
    pub async fn update_document(
        &self,
        principal: &Principal,
        doc_id: DocumentId,
        req: UpdateDocumentRequest,
    ) -> Result<DocumentDetail, AppError> {
        let existing = self.get_document(principal, doc_id).await?;
        if let Some(expected) = req.expected_version
            && existing.version != expected
        {
            return Err(AppError::Conflict(format!(
                "document '{doc_id}' version conflict: expected {expected}, actual {}",
                existing.version
            )));
        }

        let new_title = match req.title {
            Some(raw) => validate_document_title(&raw)?,
            None => existing.title.clone(),
        };

        let new_folder_id = match req.folder_id {
            Some(Some(fid)) => {
                self.repo
                    .ensure_folder_in_space(principal.org_id, existing.space_id, fid)
                    .await?;
                Some(fid)
            }
            Some(None) => None,
            None => existing.folder_id,
        };

        let (new_content_md, new_size_bytes) = match req.content_md {
            Some(content) => {
                let size = if existing.kind == DocumentKind::Markdown {
                    content.len() as i64
                } else {
                    existing.size_bytes
                };
                (content, size)
            }
            None => (existing.content_md.clone(), existing.size_bytes),
        };

        let updated = self
            .repo
            .update_document(UpdateDocumentParams {
                org_id: principal.org_id,
                doc_id,
                title: &new_title,
                folder_id: new_folder_id,
                content_md: &new_content_md,
                size_bytes: new_size_bytes,
                updated_by: principal.user_id,
                expected_version: req.expected_version,
            })
            .await?;

        if updated.kind == DocumentKind::Markdown {
            self.ensure_versions_ready().await?;
            let _ = record_update_snapshot(self.repo.db(), &existing, &updated, principal.user_id)
                .await?;
        }

        Ok(updated)
    }

    // ========================================================================
    // Page Version History (W18)
    // ========================================================================

    /// Lists historical snapshots for a KB page ordered newest first.
    pub async fn list_page_versions(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        page_id: DocumentId,
        limit: i64,
    ) -> Result<Vec<PageVersionSummary>, AppError> {
        self.ensure_versions_ready().await?;
        list_page_versions(self.repo.db(), principal.org_id, space_id, page_id, limit).await
    }

    /// Fetches a single full KB page snapshot (`title` + `content_md`).
    pub async fn get_page_version(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        page_id: DocumentId,
        version_id: Uuid,
    ) -> Result<PageVersionDetail, AppError> {
        self.ensure_versions_ready().await?;
        get_page_version(
            self.repo.db(),
            principal.org_id,
            space_id,
            page_id,
            version_id,
        )
        .await
    }

    /// Restores a KB page to a historical snapshot, saving the current state as a snapshot first
    /// so every restore remains 100% reversible.
    pub async fn restore_page_version(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        page_id: DocumentId,
        version_id: Uuid,
    ) -> Result<DocumentDetail, AppError> {
        self.ensure_versions_ready().await?;
        restore_page_version(
            self.repo.db(),
            principal.org_id,
            space_id,
            page_id,
            version_id,
            principal.user_id,
        )
        .await
    }

    /// Deletes a document and removes any backing blob from `BlobStore`.
    pub async fn delete_document(
        &self,
        principal: &Principal,
        doc_id: DocumentId,
    ) -> Result<(), AppError> {
        let blob_key = self
            .repo
            .delete_document_returning_blob_key(principal.org_id, doc_id)
            .await?;

        if let Some(key) = blob_key {
            match self.blobs.delete(&key).await {
                Ok(()) | Err(AppError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
        }

        Ok(())
    }

    // ========================================================================
    // Binary File Upload / Download
    // ========================================================================

    /// Uploads a binary or text file into `BlobStore` under safe key `kb/{org_id}/{space_id}/{doc_id}`,
    /// extracting UTF-8 text into `content_md` for small text-like MIME types (`<= 512 KiB`).
    pub async fn upload_file(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        folder_id: Option<FolderId>,
        filename: &str,
        mime_type: &str,
        bytes: Vec<u8>,
    ) -> Result<DocumentDetail, AppError> {
        validate_upload_size(bytes.len())?;

        let clean_filename = sanitize_filename(filename)?;
        let normalized_mime = normalize_mime_type(mime_type);

        self.repo
            .ensure_space_in_org(principal.org_id, space_id)
            .await?;
        if let Some(fid) = folder_id {
            self.repo
                .ensure_folder_in_space(principal.org_id, space_id, fid)
                .await?;
        }

        let doc_id = DocumentId::new();
        let blob_key = build_blob_key(principal.org_id, space_id, doc_id);
        let size_bytes = bytes.len() as i64;
        let extracted_content = extract_indexable_text(&normalized_mime, &bytes);

        self.blobs.put(&blob_key, bytes).await?;

        let insert_res = self
            .repo
            .insert_file_document(InsertFileDocumentParams {
                doc_id,
                org_id: principal.org_id,
                space_id,
                folder_id,
                title: &clean_filename,
                mime_type: &normalized_mime,
                size_bytes,
                blob_key: &blob_key,
                content_md: &extracted_content,
                created_by: principal.user_id,
            })
            .await;

        match insert_res {
            Ok(doc) => Ok(doc),
            Err(err) => {
                let _ = self.blobs.delete(&blob_key).await;
                Err(err)
            }
        }
    }

    /// Downloads a document's raw bytes, returning `(filename, mime_type, bytes)`.
    pub async fn download_file(
        &self,
        principal: &Principal,
        doc_id: DocumentId,
    ) -> Result<(String, String, Vec<u8>), AppError> {
        let doc = self.get_document(principal, doc_id).await?;
        match doc.kind {
            DocumentKind::File => {
                let blob_key = doc.blob_key.ok_or_else(|| {
                    AppError::Internal(format!("file document '{doc_id}' is missing blob_key"))
                })?;
                let bytes = self.blobs.get(&blob_key).await?;
                Ok((doc.title, doc.mime_type, bytes))
            }
            DocumentKind::Markdown => Ok((
                markdown_download_filename(&doc.title),
                "text/markdown; charset=utf-8".to_string(),
                doc.content_md.into_bytes(),
            )),
        }
    }

    // ========================================================================
    // Hybrid Full-Text Search (CJK + English)
    // ========================================================================

    /// Searches knowledge base documents using PG17 `tsvector` combined with `ILIKE` substring
    /// matching so both English tokens and CJK phrases match accurately without external indexes.
    pub async fn search(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
    ) -> Result<Vec<KbSearchHit>, AppError> {
        let Some(trimmed) = normalize_search_query(query) else {
            return Ok(Vec::new());
        };

        let effective_limit = normalize_search_limit(limit);
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);

        let rows = self
            .repo
            .search_documents(SearchDocumentsParams {
                org_id: principal.org_id,
                space_id,
                query: trimmed,
                limit: effective_limit,
                is_org_admin,
                user_id: principal.user_id,
            })
            .await?;

        Ok(rows
            .into_iter()
            .map(|row| {
                let snippet = build_search_snippet(&row.document.title, &row.content_md, trimmed);
                KbSearchHit {
                    document: row.document,
                    snippet,
                    rank: row.rank,
                }
            })
            .collect())
    }

    // ========================================================================
    // Citation Resolver (for Chat `@` citations)
    // ========================================================================

    /// Resolves `@`-referenced documents strictly within `(principal.org_id, space_id)` and
    /// returns compact [`DocumentCitation`] records with UTF-8-safe display excerpts.
    pub async fn resolve_citations(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        doc_ids: &[DocumentId],
    ) -> Result<Vec<DocumentCitation>, AppError> {
        let resolved = self
            .resolve_citations_with_context(principal, space_id, doc_ids)
            .await?;
        Ok(resolved.into_iter().map(|item| item.citation).collect())
    }

    /// Resolves `@`-referenced documents strictly within `(principal.org_id, space_id)`,
    /// returning both the concise 240-char display [`DocumentCitation`] and up to 2000 chars of
    /// UTF-8-safe `prompt_content` for LLM context injection.
    pub async fn resolve_citations_with_context(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        doc_ids: &[DocumentId],
    ) -> Result<Vec<ResolvedCitation>, AppError> {
        if doc_ids.is_empty() {
            return Ok(Vec::new());
        }

        let ordered_uuids = deduplicate_doc_ids(doc_ids);
        let rows = self
            .repo
            .fetch_citation_rows(principal.org_id, space_id, &ordered_uuids)
            .await?;

        let mut by_id: HashMap<Uuid, ResolvedCitation> = HashMap::with_capacity(rows.len());
        for row in rows {
            let excerpt = make_excerpt(&row.content_md, DISPLAY_EXCERPT_MAX_CHARS);
            let prompt_content = truncate_chars(row.content_md.trim(), PROMPT_CONTEXT_MAX_CHARS);

            by_id.insert(
                row.id,
                ResolvedCitation {
                    citation: DocumentCitation {
                        document_id: DocumentId::from_uuid(row.id),
                        title: row.title,
                        space_id: row.space_id,
                        excerpt,
                    },
                    prompt_content,
                },
            );
        }

        let mut results = Vec::with_capacity(by_id.len());
        for uuid in ordered_uuids {
            if let Some(item) = by_id.remove(&uuid) {
                results.push(item);
            }
        }
        Ok(results)
    }
}
