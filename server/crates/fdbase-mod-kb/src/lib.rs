//! Pluggable L3 Knowledge Base & File Space module backed by PostgreSQL 17 and `BlobStore`.
//!
//! `fdbase-mod-kb` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! `fdbase-mod-chat` or `fdbase-core`.

mod domain;
mod repo;
pub mod service;
pub mod versions;

pub use fdbase_proto::dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentCitation, DocumentDetail, DocumentSummary,
    FolderSummary, KbSearchHit, UpdateDocumentRequest, UpdateFolderRequest,
};
pub use service::{
    DISPLAY_EXCERPT_MAX_CHARS, KbService, MAX_TEXT_EXTRACT_BYTES, MAX_UPLOAD_BYTES,
    PROMPT_CONTEXT_MAX_CHARS, ResolvedCitation, build_search_snippet, is_extractable_text_mime,
    make_excerpt, normalize_mime_type, sanitize_filename, truncate_chars,
};
pub use versions::{
    DEFAULT_VERSION_LIST_LIMIT, MAX_VERSION_LIST_LIMIT, PageVersionDetail, PageVersionListResponse,
    PageVersionSummary,
};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Pluggable L3 Knowledge Base business module descriptor.
#[derive(Debug, Default, Clone)]
pub struct KbModule;

impl KbModule {
    pub const MODULE_ID: &'static str = "kb";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for KbModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Knowledge Base",
            version: "0.2.0",
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::blob::BlobStore;
    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, DocumentKind, OrgId, Principal, Role, SessionId, SpaceId, UserId,
    };
    use uuid::Uuid;

    use super::*;

    fn test_principal(org_id: OrgId, user_id: UserId) -> Principal {
        Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: "kb-owner@fdbase.local".to_string(),
            display_name: "KB Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn kb_module_implements_fdb_module_contract() -> Result<(), Box<dyn std::error::Error>> {
        let module = KbModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "kb");
        assert_eq!(meta.name, "Knowledge Base");
        assert_eq!(meta.version, "0.2.0");
        module.on_shutdown()?;
        Ok(())
    }

    #[test]
    fn helpers_handle_utf8_cjk_filenames_and_mime_types() -> Result<(), Box<dyn std::error::Error>>
    {
        assert_eq!(sanitize_filename("../../evil/notes.md")?, "notes.md");
        assert_eq!(sanitize_filename("C:\\Users\\demo\\架构.txt")?, "架构.txt");
        assert!(matches!(
            sanitize_filename("   "),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            sanitize_filename(".."),
            Err(AppError::BadRequest(_))
        ));

        assert!(is_extractable_text_mime("text/markdown; charset=utf-8"));
        assert!(is_extractable_text_mime("application/json"));
        assert!(is_extractable_text_mime("text/csv"));
        assert!(is_extractable_text_mime("application/yaml"));
        assert!(!is_extractable_text_mime("application/pdf"));
        assert!(!is_extractable_text_mime("image/png"));

        let long_cjk = "知识库架构设计文档".repeat(40);
        let excerpt = make_excerpt(&long_cjk, DISPLAY_EXCERPT_MAX_CHARS);
        assert!(excerpt.ends_with('…'));
        assert_eq!(excerpt.chars().count(), DISPLAY_EXCERPT_MAX_CHARS + 1);

        let snippet = build_search_snippet(
            "部署手册",
            "本文介绍 PostgreSQL 17 知识库全文检索与多空间隔离机制，支持中文和英文混合查询。",
            "全文检索",
        );
        assert!(snippet.contains("全文检索"));
        Ok(())
    }

    async fn seed_org_user_two_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("kb-test-org-{suffix}"))
            .bind(format!("KB Test Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("kb-owner-{suffix}@fdbase.local"))
        .bind("KB Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_a.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-a-{suffix}"))
        .bind("Space A")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_b.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-b-{suffix}"))
        .bind("Space B")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((test_principal(org_id, user_id), space_a, space_b))
    }

    #[tokio::test]
    async fn pg17_kb_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-kb-test-{suffix}"));
        let blobs = BlobStore::new_local(&tmp_dir)?;
        let service = KbService::new(db.clone(), blobs.clone());

        let (principal, space_a, space_b) = seed_org_user_two_spaces(&db, &suffix).await?;

        // 1. Folder tree CRUD + self-parent & descendant cycle protection
        let root_folder = service
            .create_folder(
                &principal,
                CreateFolderRequest {
                    space_id: space_a,
                    parent_id: None,
                    name: "Architecture".to_string(),
                },
            )
            .await?;
        assert!(root_folder.parent_id.is_none());

        let child_folder = service
            .create_folder(
                &principal,
                CreateFolderRequest {
                    space_id: space_a,
                    parent_id: Some(root_folder.id),
                    name: "RFCs".to_string(),
                },
            )
            .await?;
        assert_eq!(child_folder.parent_id, Some(root_folder.id));

        // Cross-space parent must fail
        let cross_parent = service
            .create_folder(
                &principal,
                CreateFolderRequest {
                    space_id: space_b,
                    parent_id: Some(root_folder.id),
                    name: "Illegal Cross Parent".to_string(),
                },
            )
            .await;
        assert!(matches!(cross_parent, Err(AppError::NotFound(_))));

        // Self-parent cycle must fail
        let self_cycle = service
            .update_folder(
                &principal,
                root_folder.id,
                UpdateFolderRequest {
                    name: None,
                    parent_id: Some(Some(root_folder.id)),
                },
            )
            .await;
        assert!(matches!(self_cycle, Err(AppError::BadRequest(_))));

        // Ancestor/descendant cycle must fail
        let descendant_cycle = service
            .update_folder(
                &principal,
                root_folder.id,
                UpdateFolderRequest {
                    name: None,
                    parent_id: Some(Some(child_folder.id)),
                },
            )
            .await;
        assert!(matches!(descendant_cycle, Err(AppError::BadRequest(_))));

        // Rename child and move to root
        let moved_child = service
            .update_folder(
                &principal,
                child_folder.id,
                UpdateFolderRequest {
                    name: Some("RFC Archive".to_string()),
                    parent_id: Some(None),
                },
            )
            .await?;
        assert_eq!(moved_child.name, "RFC Archive");
        assert!(moved_child.parent_id.is_none());

        let folders_a = service.list_folders(&principal, space_a).await?;
        assert_eq!(folders_a.len(), 2);

        // 2. Markdown document CRUD + version increment
        let doc_a = service
            .create_document(
                &principal,
                CreateDocumentRequest {
                    space_id: space_a,
                    folder_id: Some(root_folder.id),
                    title: "微核架构指南".to_string(),
                    content_md: Some(
                        "# 微核设计\nFDBase Rust 采用三层窄腰架构与 PostgreSQL 17 全文检索。"
                            .to_string(),
                    ),
                },
            )
            .await?;
        assert_eq!(doc_a.kind, DocumentKind::Markdown);
        assert_eq!(doc_a.version, 1);
        assert_eq!(doc_a.size_bytes, doc_a.content_md.len() as i64);

        let updated_doc_a = service
            .update_document(
                &principal,
                doc_a.id,
                UpdateDocumentRequest {
                    title: Some("微核架构指南 v2".to_string()),
                    folder_id: None,
                    content_md: Some(
                        "# 微核设计 v2\nFDBase Rust microkernel uses PostgreSQL 17 tsvector and 中文混合检索."
                            .to_string(),
                    ),
                    expected_version: Some(1),
                },
            )
            .await?;
        assert_eq!(updated_doc_a.version, 2);
        assert_eq!(
            updated_doc_a.size_bytes,
            updated_doc_a.content_md.len() as i64
        );

        // Optimistic lock mismatch returns 409 Conflict
        let stale_update = service
            .update_document(
                &principal,
                doc_a.id,
                UpdateDocumentRequest {
                    title: Some("Stale Title".to_string()),
                    folder_id: None,
                    content_md: None,
                    expected_version: Some(1),
                },
            )
            .await;
        assert!(matches!(stale_update, Err(AppError::Conflict(_))));

        let (md_name, md_mime, md_bytes) = service.download_file(&principal, doc_a.id).await?;
        assert_eq!(md_name, "微核架构指南 v2.md");
        assert_eq!(md_mime, "text/markdown; charset=utf-8");
        assert_eq!(String::from_utf8(md_bytes)?, updated_doc_a.content_md);

        // 2b. Page version history: auto-snapshot, deduplication, detail fetch & reversible restore
        let dup_update = service
            .update_document(
                &principal,
                doc_a.id,
                UpdateDocumentRequest {
                    title: Some(updated_doc_a.title.clone()),
                    folder_id: None,
                    content_md: Some(updated_doc_a.content_md.clone()),
                    expected_version: None,
                },
            )
            .await?;
        assert_eq!(dup_update.content_md, updated_doc_a.content_md);

        let versions = service
            .list_page_versions(&principal, space_a, doc_a.id, 50)
            .await?;
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].version_num, 2);
        assert_eq!(versions[1].version_num, 1);

        let v1_detail = service
            .get_page_version(&principal, space_a, doc_a.id, versions[1].id)
            .await?;
        assert_eq!(v1_detail.title, "微核架构指南");
        assert!(v1_detail.content_md.contains("三层窄腰架构"));

        let restored_doc = service
            .restore_page_version(&principal, space_a, doc_a.id, versions[1].id)
            .await?;
        assert_eq!(restored_doc.title, "微核架构指南");
        assert_eq!(restored_doc.content_md, v1_detail.content_md);

        let versions_after_restore = service
            .list_page_versions(&principal, space_a, doc_a.id, 50)
            .await?;
        assert_eq!(versions_after_restore.len(), 3);
        assert_eq!(versions_after_restore[0].version_num, 3);
        assert_eq!(versions_after_restore[1].version_num, 2);

        // Restore back to v2 so downstream search assertions test v2 text
        let re_restored = service
            .restore_page_version(&principal, space_a, doc_a.id, versions[0].id)
            .await?;
        assert_eq!(re_restored.title, "微核架构指南 v2");

        // 3. Binary file upload / download + UTF-8 text extraction + blob cleanup on delete
        let text_upload = service
            .upload_file(
                &principal,
                space_a,
                Some(root_folder.id),
                "../unsafe/release-notes.txt",
                "text/plain; charset=utf-8",
                b"Release v0.2.0 adds Knowledge Base and CJK search.".to_vec(),
            )
            .await?;
        assert_eq!(text_upload.title, "release-notes.txt");
        assert_eq!(text_upload.kind, DocumentKind::File);
        assert!(text_upload.content_md.contains("Knowledge Base"));
        let text_blob_key = text_upload
            .blob_key
            .clone()
            .ok_or("expected blob_key on uploaded file")?;
        assert_eq!(
            text_blob_key,
            format!("kb/{}/{}/{}", principal.org_id, space_a, text_upload.id)
        );
        assert!(blobs.exists(&text_blob_key).await?);

        let bin_payload = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        let bin_upload = service
            .upload_file(
                &principal,
                space_a,
                None,
                "diagram.png",
                "image/png",
                bin_payload.clone(),
            )
            .await?;
        assert!(bin_upload.content_md.is_empty());
        let (dl_name, dl_mime, dl_bytes) = service.download_file(&principal, bin_upload.id).await?;
        assert_eq!(dl_name, "diagram.png");
        assert_eq!(dl_mime, "image/png");
        assert_eq!(dl_bytes, bin_payload);

        let bin_blob_key = bin_upload
            .blob_key
            .clone()
            .ok_or("expected blob_key on binary upload")?;
        assert!(blobs.exists(&bin_blob_key).await?);

        // Oversized upload must be rejected
        let oversized = service
            .upload_file(
                &principal,
                space_a,
                None,
                "huge.bin",
                "application/octet-stream",
                vec![0u8; MAX_UPLOAD_BYTES + 1],
            )
            .await;
        assert!(matches!(oversized, Err(AppError::BadRequest(_))));

        // 4. Hybrid Chinese + English search
        let cjk_hits = service
            .search(&principal, Some(space_a), "中文混合检索", 10)
            .await?;
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].document.id, doc_a.id);
        assert!(cjk_hits[0].snippet.contains("中文混合检索"));

        let en_hits = service
            .search(&principal, Some(space_a), "microkernel", 10)
            .await?;
        assert_eq!(en_hits.len(), 1);
        assert_eq!(en_hits[0].document.id, doc_a.id);

        let uploaded_text_hits = service
            .search(&principal, Some(space_a), "Knowledge Base", 10)
            .await?;
        assert_eq!(uploaded_text_hits.len(), 1);
        assert_eq!(uploaded_text_hits[0].document.id, text_upload.id);

        // 4b. ILIKE wildcard escaping: 100% and user_id must match literally, not as wildcards.
        let literal_pct_doc = service
            .create_document(
                &principal,
                CreateDocumentRequest {
                    space_id: space_a,
                    folder_id: None,
                    title: "SLA 100% metric".to_string(),
                    content_md: Some(
                        "Columns include user_id and literal 100% target.".to_string(),
                    ),
                },
            )
            .await?;
        let decoy_doc = service
            .create_document(
                &principal,
                CreateDocumentRequest {
                    space_id: space_a,
                    folder_id: None,
                    title: "SLA 1000 metric".to_string(),
                    content_md: Some("Columns include userXid and 1000 items.".to_string()),
                },
            )
            .await?;

        let pct_hits = service
            .search(&principal, Some(space_a), "100%", 10)
            .await?;
        assert_eq!(pct_hits.len(), 1);
        assert_eq!(pct_hits[0].document.id, literal_pct_doc.id);

        let underscore_hits = service
            .search(&principal, Some(space_a), "user_id", 10)
            .await?;
        assert_eq!(underscore_hits.len(), 1);
        assert_eq!(underscore_hits[0].document.id, literal_pct_doc.id);

        let bare_pct_hits = service.search(&principal, Some(space_a), "%", 10).await?;
        assert_eq!(bare_pct_hits.len(), 1);
        assert_eq!(bare_pct_hits[0].document.id, literal_pct_doc.id);

        // 4c. Archived workspace node excludes doc from search_documents & list_documents.
        sqlx::query(
            "INSERT INTO workspace_nodes
                 (org_id, space_id, position, provider_plugin, node_kind, target_uri, title_cache, archived_at)
             VALUES ($1, $2, 100.0, 'core.workspace', 'page', $3, $4, now())",
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_a.as_uuid())
        .bind(format!("fdb://{space_a}/page/{}", literal_pct_doc.id))
        .bind(&literal_pct_doc.title)
        .execute(db.pool())
        .await?;

        let after_archive_search = service
            .search(&principal, Some(space_a), "user_id", 10)
            .await?;
        assert!(
            after_archive_search.is_empty(),
            "archived workspace page must not leak into kb search"
        );
        let after_archive_list = service
            .list_documents(&principal, Some(space_a), None)
            .await?;
        assert!(
            !after_archive_list
                .iter()
                .any(|d| d.id == literal_pct_doc.id),
            "archived workspace page must not leak into list_documents"
        );

        service
            .delete_document(&principal, literal_pct_doc.id)
            .await?;
        service.delete_document(&principal, decoy_doc.id).await?;

        // 5. Cross-space citation isolation!
        let doc_b = service
            .create_document(
                &principal,
                CreateDocumentRequest {
                    space_id: space_b,
                    folder_id: None,
                    title: "Secret Space B Doc".to_string(),
                    content_md: Some("Top secret content in Space B".to_string()),
                },
            )
            .await?;

        let citations_in_a = service
            .resolve_citations(&principal, space_a, &[doc_a.id, doc_b.id, text_upload.id])
            .await?;
        assert_eq!(citations_in_a.len(), 2);
        assert!(citations_in_a.iter().all(|c| c.space_id == space_a));
        assert!(!citations_in_a.iter().any(|c| c.document_id == doc_b.id));

        // 6. Delete binary upload and verify blob is cleaned up from BlobStore
        service.delete_document(&principal, bin_upload.id).await?;
        assert!(!blobs.exists(&bin_blob_key).await?);

        // Delete remaining docs & folders
        service.delete_document(&principal, text_upload.id).await?;
        assert!(!blobs.exists(&text_blob_key).await?);
        service.delete_folder(&principal, moved_child.id).await?;
        service.delete_folder(&principal, root_folder.id).await?;

        // Clean up test org & temp dir
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;
        let _ = std::fs::remove_dir_all(&tmp_dir);

        Ok(())
    }
}
