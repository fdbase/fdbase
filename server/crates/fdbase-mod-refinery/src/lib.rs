//! L3 Document Refinery module (`fdbase-mod-refinery`): asynchronous unstructured document
//! ingestion, heading-aware chunking, and page/bounding-box provenance tracking.
//!
//! `fdbase-mod-refinery` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
pub mod parser;
mod repo;
pub mod service;

pub use domain::{
    ALLOWED_REFINERY_MIMES, CHUNK_OVERLAP_CHARS, DEFAULT_CHUNK_CHARS, MAX_CHUNKS_PER_DOC,
    MAX_REFINERY_BYTES, MIME_DOCX, build_blob_key, build_search_snippet, compute_sha256_hex,
    estimate_tokens, has_executable_magic, normalize_mime_type, sanitize_filename,
    validate_mime_and_magic, validate_payload_size,
};
pub use fdbase_proto::dto::refinery::{
    ChunkBbox, RefineryChunkView, RefineryDocumentDetail, RefineryDocumentSummary,
    RefinerySearchHit, SubmitRefineryTextRequest,
};
pub use parser::{
    BuiltinRefineryParser, ExternalRefineryParser, ParsedRefineryChunk, ParsedRefineryOutput,
    parse_and_chunk_bytes,
};
pub use service::{REFINERY_JOB_TYPE, REFINERY_QUEUE_NAME, RefineryService};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Document Refinery module.
#[derive(Debug, Default, Clone, Copy)]
pub struct RefineryModule;

impl RefineryModule {
    pub const MODULE_ID: &'static str = "refinery";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for RefineryModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Refinery",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::Duration;

    use fdbase_platform::blob::BlobStore;
    use fdbase_platform::db::DbPool;
    use fdbase_platform::jobs::{BackoffPolicy, ClaimConfig, JobQueue, JobWorkerLoop};
    use fdbase_proto::{
        AppError, OrgId, Principal, RefineryJobStatus, RefineryParserKind, Role, SessionId,
        SpaceId, UserId,
    };
    use uuid::Uuid;

    use super::*;

    #[test]
    fn module_metadata_matches_refinery_contract() {
        let module = RefineryModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "refinery");
        assert_eq!(meta.name, "Refinery");
    }

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: format!("user-{}@fdbase.local", user_id),
            display_name: "Refinery Tester".to_string(),
            session_id: SessionId::new(),
        }
    }

    async fn seed_org_with_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("refinery-org-{suffix}"))
            .bind(format!("Refinery Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(owner_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("owner-{suffix}@fdbase.local"))
        .bind("Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'member')",
        )
        .bind(member_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("member-{suffix}@fdbase.local"))
        .bind("Member")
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
        .bind(owner_id.as_uuid())
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_b.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-b-{suffix}"))
        .bind("Space B")
        .bind(owner_id.as_uuid())
        .execute(db.pool())
        .await?;

        // Grant member access ONLY to space_a
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_a.as_uuid())
        .bind(member_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            make_principal(org_id, owner_id, Role::Owner),
            make_principal(org_id, member_id, Role::Member),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_refinery_pipeline_idempotency_search_and_isolation()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let tmp_dir = std::env::temp_dir().join(format!("fdbase-refinery-test-{suffix}"));
        let blobs = BlobStore::new_local(&tmp_dir)?;
        let jobs = JobQueue::new(db.clone());
        let service = RefineryService::new(db.clone(), blobs.clone(), jobs.clone());

        let (owner, member, space_a, space_b) = seed_org_with_spaces(&db, &suffix).await?;
        let (other_org_owner, _, _, _) =
            seed_org_with_spaces(&db, &format!("other-{suffix}")).await?;

        // 1. Anti-OOM & hostile binary rejection BEFORE blob/DB write
        let elf_res = service
            .submit_bytes(
                &owner,
                space_a,
                "kb://doc/evil",
                "Evil",
                "evil.txt",
                "text/plain",
                b"\x7fELF\x02\x01\x01\x00".to_vec(),
                RefineryParserKind::Builtin,
            )
            .await;
        assert!(matches!(elf_res, Err(AppError::BadRequest(_))));

        // 2. Submit Markdown document with multi-level headings, page break & CJK
        let md_content = "\
# 产品白皮书
## 核心引擎
FDBase 文档精炼管线支持版面感知分块与坐标溯源。

--- page 2 ---
## 运维指南
支持幂等重试与零重复分块保障。
";
        let submitted_md = service
            .submit_text(
                &owner,
                SubmitRefineryTextRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/whitepaper".to_string(),
                    title: "产品白皮书".to_string(),
                    filename: Some("whitepaper.md".to_string()),
                    mime_type: Some("text/markdown".to_string()),
                    content: md_content.to_string(),
                    parser_kind: Some(RefineryParserKind::Builtin),
                },
            )
            .await?;
        assert_eq!(submitted_md.document.status, RefineryJobStatus::Queued);
        assert!(submitted_md.document.job_id.is_some());

        // 3. Submit PDF document in space_b (hidden from non-member)
        let pdf_bytes = b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nBT (Confidential Space B PDF Report) Tj ET\n%%EOF";
        let submitted_pdf = service
            .submit_bytes(
                &owner,
                space_b,
                "kb://doc/secret-pdf",
                "Secret PDF",
                "secret.pdf",
                "application/pdf",
                pdf_bytes.to_vec(),
                RefineryParserKind::Builtin,
            )
            .await?;
        assert_eq!(submitted_pdf.document.status, RefineryJobStatus::Queued);

        // 4. Process via JobWorkerLoop -> process_job_payload
        let worker_loop = JobWorkerLoop::new(
            jobs.clone(),
            ClaimConfig::new(
                format!("refinery-worker-{suffix}"),
                REFINERY_QUEUE_NAME,
                Duration::from_secs(10),
            ),
            BackoffPolicy::default(),
        );
        let mut drained = 0usize;
        while worker_loop
            .run_once(|job| {
                let svc = service.clone();
                async move {
                    if job.job_type != REFINERY_JOB_TYPE {
                        return Ok(None);
                    }
                    svc.process_job_payload(&job.payload_json)
                        .await
                        .map(Some)
                        .map_err(|e| e.to_string())
                }
            })
            .await?
        {
            drained += 1;
            if drained > 10 {
                break;
            }
        }
        assert!(drained >= 2);

        let md_detail = service
            .get_document_detail(&owner, submitted_md.document.id)
            .await?;
        assert_eq!(md_detail.document.status, RefineryJobStatus::Ready);
        assert_eq!(md_detail.document.page_count, 2);
        assert_eq!(md_detail.chunks.len(), 2);
        assert_eq!(
            md_detail.chunks[0].heading_path,
            vec!["产品白皮书", "核心引擎"]
        );
        assert_eq!(md_detail.chunks[0].page_no, 1);
        assert!(md_detail.chunks[0].bbox.is_some());
        assert_eq!(
            md_detail.chunks[1].heading_path,
            vec!["产品白皮书", "运维指南"]
        );
        assert_eq!(md_detail.chunks[1].page_no, 2);

        let pdf_detail = service
            .get_document_detail(&owner, submitted_pdf.document.id)
            .await?;
        assert_eq!(pdf_detail.document.status, RefineryJobStatus::Ready);
        assert!(
            pdf_detail
                .chunks
                .iter()
                .any(|c| c.content.contains("Confidential Space B PDF Report"))
        );

        // 5. STRICT IDEMPOTENCY: re-submit exact same document AND re-run process_document 3 times
        let resubmitted = service
            .submit_text(
                &owner,
                SubmitRefineryTextRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/whitepaper".to_string(),
                    title: "产品白皮书".to_string(),
                    filename: Some("whitepaper.md".to_string()),
                    mime_type: Some("text/markdown".to_string()),
                    content: md_content.to_string(),
                    parser_kind: Some(RefineryParserKind::Builtin),
                },
            )
            .await?;
        assert_eq!(resubmitted.document.id, submitted_md.document.id);
        assert_eq!(resubmitted.document.job_id, submitted_md.document.job_id);

        for _ in 0..3 {
            let rerun = service
                .process_document(owner.org_id, submitted_md.document.id)
                .await?;
            assert_eq!(rerun.document.chunk_count, 2);
            assert_eq!(rerun.chunks.len(), 2);
        }

        let db_chunk_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::BIGINT FROM refinery_chunks WHERE refinery_doc_id = $1",
        )
        .bind(submitted_md.document.id.as_uuid())
        .fetch_one(db.pool())
        .await?;
        assert_eq!(db_chunk_rows, 2, "zero duplicate chunk rows on retries");

        // 6. CJK hybrid search & cross-space / cross-org isolation
        let member_hits = service
            .search_chunks(&member, None, "版面感知分块", 10)
            .await?;
        assert_eq!(member_hits.len(), 1);
        assert_eq!(
            member_hits[0].chunk.refinery_doc_id,
            submitted_md.document.id
        );

        // Member is NOT in space_b -> must NOT see Confidential Space B PDF
        let member_secret_hits = service
            .search_chunks(&member, None, "Confidential Space B", 10)
            .await?;
        assert!(member_secret_hits.is_empty());

        let member_secret_get = service
            .get_document_detail(&member, submitted_pdf.document.id)
            .await;
        assert!(matches!(member_secret_get, Err(AppError::NotFound(_))));

        // Other org must NOT see anything from owner's org
        let other_org_get = service
            .get_document_detail(&other_org_owner, submitted_md.document.id)
            .await;
        assert!(matches!(other_org_get, Err(AppError::NotFound(_))));

        // 7. Reprocess document resets status to queued and assigns a new job_id
        let reprocessed = service
            .reprocess_document(&owner, submitted_md.document.id)
            .await?;
        assert_eq!(reprocessed.document.status, RefineryJobStatus::Queued);
        assert_ne!(reprocessed.document.job_id, submitted_md.document.job_id);

        // 8. Space cleanup hook deletes docs, chunks, and blobs
        let blob_key_a = build_blob_key(owner.org_id, space_a, submitted_md.document.id);
        assert!(blobs.exists(&blob_key_a).await?);
        let deleted_space_a = service.delete_space_refinery(owner.org_id, space_a).await?;
        assert_eq!(deleted_space_a, 1);
        assert!(!blobs.exists(&blob_key_a).await?);

        // Delete remaining doc in space_b
        service
            .delete_document(&owner, submitted_pdf.document.id)
            .await?;
        let remaining = service.list_documents(&owner, None, None, None).await?;
        assert!(remaining.is_empty());

        // Cleanup test orgs & temp dir
        sqlx::query("DELETE FROM orgs WHERE id = ANY($1)")
            .bind(vec![
                owner.org_id.as_uuid(),
                other_org_owner.org_id.as_uuid(),
            ])
            .execute(db.pool())
            .await?;
        let _ = std::fs::remove_dir_all(&tmp_dir);

        Ok(())
    }
}
