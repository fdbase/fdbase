//! L3 Hybrid Semantic Retrieval module (`fdbase-mod-rag`): vector embeddings and PostgreSQL 17
//! full-text RRF hybrid search with automatic pure-PG fallback when `pgvector` is unavailable.
//!
//! `fdbase-mod-rag` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
pub mod embed;
mod repo;
pub mod service;

pub use domain::{
    CHUNK_OVERLAP_CHARS, DEFAULT_CHUNK_CHARS, DEFAULT_SEARCH_LIMIT, DEFAULT_SNIPPET_CHARS,
    MAX_RAG_CHUNKS_PER_DOC, MAX_RAG_CONTENT_BYTES, MAX_SEARCH_LIMIT, build_rag_snippet,
    chunk_plain_text, compute_sha256_hex, normalize_search_limit, sanitize_rag_text,
};
pub use embed::{
    DEFAULT_EMBEDDING_DIM, DEFAULT_EMBEDDING_MODEL, EmbeddingProvider, LocalNgramEmbedder,
    MAX_CUSTOM_EMBEDDING_DIM, RRF_K, cosine_similarity, rrf_fuse, validate_and_normalize_vector,
};
pub use fdbase_proto::dto::rag::{
    IndexRagDocumentRequest, RagChunkInput, RagDocumentSummary, RagSearchHit, RagSearchRequest,
    RagSearchResponse, RagStatusResponse,
};
pub use service::{RAG_JOB_TYPE, RAG_QUEUE_NAME, RagService};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Hybrid Semantic Retrieval (RAG) module.
#[derive(Debug, Default, Clone, Copy)]
pub struct RagModule;

impl RagModule {
    pub const MODULE_ID: &'static str = "rag";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for RagModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "RAG",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::Duration;

    use fdbase_platform::db::DbPool;
    use fdbase_platform::jobs::{BackoffPolicy, ClaimConfig, JobQueue, JobWorkerLoop};
    use fdbase_proto::{
        AppError, OrgId, Principal, RagBackendMode, RagIndexStatus, RagSearchStrategy, Role,
        SessionId, SpaceId, UserId,
    };
    use uuid::Uuid;

    use super::*;

    #[test]
    fn module_metadata_matches_rag_contract() {
        let module = RagModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "rag");
        assert_eq!(meta.name, "RAG");
    }

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: format!("rag-user-{user_id}@fdbase.local"),
            display_name: "RAG Tester".to_string(),
            session_id: SessionId::new(),
        }
    }

    async fn seed_org_with_two_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, Principal, SpaceId, SpaceId), Box<dyn std::error::Error>>
    {
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_a_id = UserId::new();
        let member_b_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("rag-org-{suffix}"))
            .bind(format!("RAG Org {suffix}"))
            .execute(db.pool())
            .await?;

        for (uid, email, role) in [
            (owner_id, format!("owner-{suffix}@fdbase.local"), "owner"),
            (
                member_a_id,
                format!("member-a-{suffix}@fdbase.local"),
                "member",
            ),
            (
                member_b_id,
                format!("member-b-{suffix}@fdbase.local"),
                "member",
            ),
        ] {
            sqlx::query(
                "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(uid.as_uuid())
            .bind(org_id.as_uuid())
            .bind(email)
            .bind("Tester")
            .bind("argon2-placeholder")
            .bind(role)
            .execute(db.pool())
            .await?;
        }

        for (sid, slug, name) in [
            (space_a, format!("rag-space-a-{suffix}"), "Space A"),
            (space_b, format!("rag-space-b-{suffix}"), "Space B"),
        ] {
            sqlx::query(
                "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(sid.as_uuid())
            .bind(org_id.as_uuid())
            .bind(slug)
            .bind(name)
            .bind(owner_id.as_uuid())
            .execute(db.pool())
            .await?;
        }

        // member_a -> ONLY space_a; member_b -> ONLY space_b
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_a.as_uuid())
        .bind(member_a_id.as_uuid())
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_b.as_uuid())
        .bind(member_b_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            make_principal(org_id, owner_id, Role::Owner),
            make_principal(org_id, member_a_id, Role::Member),
            make_principal(org_id, member_b_id, Role::Member),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_rag_pipeline_hybrid_rrf_cross_space_zero_leak_and_cleanup()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let jobs = JobQueue::new(db.clone());
        let service = RagService::new(db.clone(), jobs.clone());

        let (owner, member_a, member_b, space_a, space_b) =
            seed_org_with_two_spaces(&db, &suffix).await?;

        // 1. Bare PG17 probe succeeds cleanly with PurePgFallback (unless pgvector installed)
        let (mode, _avail, installed) = service.probe_backend_mode().await?;
        if !installed {
            assert_eq!(mode, RagBackendMode::PurePgFallback);
        }

        // 2. Submit English + CJK document in Space A (also containing bidi spoof control chars)
        let submitted_en_cjk = service
            .submit_index(
                &owner,
                IndexRagDocumentRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/rag-guide".to_string(),
                    title: "混合语义检索指南".to_string(),
                    content: Some(
                        "# Hybrid Retrieval\n\
                         PostgreSQL 17 RRF fusion combines lexical tsvector and cosine vector search.\n\
                         ## 中文特性\n\
                         支持零泄露租户预过滤与\u{202E}确定性向量索引。"
                            .to_string(),
                    ),
                    chunks: None,
                    embedding_model: None,
                },
            )
            .await?;
        assert_eq!(submitted_en_cjk.status, RagIndexStatus::Queued);
        assert!(submitted_en_cjk.job_id.is_some());

        // 3. Submit Space A secret document with explicit high-dim vector & unique codeword
        let secret_codeword = format!("ZEPHYR_SECRET_VAULT_{suffix}");
        let secret_vec: Vec<f32> = (0..16).map(|i| if i == 3 { 1.0 } else { 0.05 }).collect();
        let submitted_secret = service
            .submit_index(
                &owner,
                IndexRagDocumentRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/space-a-secret".to_string(),
                    title: "Space A Top Secret".to_string(),
                    content: None,
                    chunks: Some(vec![RagChunkInput {
                        chunk_index: 0,
                        heading_path: vec!["Confidential".to_string()],
                        page_no: Some(1),
                        content: format!("Classified launch key: {secret_codeword}"),
                        embedding: Some(secret_vec.clone()),
                    }]),
                    embedding_model: Some("custom-16d".to_string()),
                },
            )
            .await?;
        assert_eq!(submitted_secret.status, RagIndexStatus::Queued);
        assert_eq!(submitted_secret.embedding_dim, 16);

        // 4. Reject NaN vector before DB write
        let nan_err = service
            .submit_index(
                &owner,
                IndexRagDocumentRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/bad-vec".to_string(),
                    title: "Bad Vec".to_string(),
                    content: None,
                    chunks: Some(vec![RagChunkInput {
                        chunk_index: 0,
                        heading_path: vec![],
                        page_no: Some(1),
                        content: "bad vector".to_string(),
                        embedding: Some(vec![0.1, f32::NAN]),
                    }]),
                    embedding_model: None,
                },
            )
            .await;
        assert!(matches!(nan_err, Err(AppError::BadRequest(_))));

        // 5. Drain JobQueue via JobWorkerLoop -> process_job_payload
        let worker_loop = JobWorkerLoop::new(
            jobs.clone(),
            ClaimConfig::new(
                format!("rag-worker-{suffix}"),
                RAG_QUEUE_NAME,
                Duration::from_secs(10),
            ),
            BackoffPolicy::default(),
        );
        let mut drained = 0usize;
        while worker_loop
            .run_once(|job| {
                let svc = service.clone();
                async move {
                    if job.job_type != RAG_JOB_TYPE {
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

        // Verify status and list_documents
        let status_a = service.status(&member_a, Some(space_a)).await?;
        assert_eq!(status_a.document_count, 2);
        assert!(status_a.chunk_count >= 2);

        let docs_a = service.list_documents(&member_a, space_a, None).await?;
        assert_eq!(docs_a.len(), 2);
        assert!(docs_a.iter().all(|d| d.status == RagIndexStatus::Ready));

        // 6. Hybrid RRF search for English & CJK queries by member_a
        let en_res = service
            .search(
                &member_a,
                RagSearchRequest {
                    space_id: Some(space_a),
                    query: "PostgreSQL RRF fusion vector search".to_string(),
                    query_vector: None,
                    limit: Some(5),
                    strategy: Some(RagSearchStrategy::Hybrid),
                },
            )
            .await?;
        assert!(!en_res.hits.is_empty());
        assert_eq!(en_res.hits[0].source_uri, "kb://doc/rag-guide");
        assert!(en_res.hits[0].rrf_score > 0.0);

        let cjk_res = service
            .search(
                &member_a,
                RagSearchRequest {
                    space_id: Some(space_a),
                    query: "租户预过滤".to_string(),
                    query_vector: None,
                    limit: Some(5),
                    strategy: Some(RagSearchStrategy::Hybrid),
                },
            )
            .await?;
        assert!(!cjk_res.hits.is_empty());
        assert!(!cjk_res.hits[0].content.contains('\u{202E}'));
        assert!(!cjk_res.hits[0].snippet.contains('\u{202E}'));

        // 7. CROSS-SPACE VECTOR ZERO-LEAK PROOF:
        // member_a CAN find the secret with exact vector + codeword
        let member_a_secret = service
            .search(
                &member_a,
                RagSearchRequest {
                    space_id: None,
                    query: secret_codeword.clone(),
                    query_vector: Some(secret_vec.clone()),
                    limit: Some(10),
                    strategy: Some(RagSearchStrategy::Hybrid),
                },
            )
            .await?;
        assert_eq!(member_a_secret.hits.len(), 1);
        assert!(member_a_secret.hits[0].content.contains(&secret_codeword));

        // member_b (Space B only) querying with the EXACT same vector & codeword -> 0 hits!
        for target_space in [None, Some(space_a), Some(space_b)] {
            let leak_check = service
                .search(
                    &member_b,
                    RagSearchRequest {
                        space_id: target_space,
                        query: secret_codeword.clone(),
                        query_vector: Some(secret_vec.clone()),
                        limit: Some(10),
                        strategy: Some(RagSearchStrategy::Hybrid),
                    },
                )
                .await?;
            assert!(
                leak_check.hits.is_empty(),
                "cross-space leak detected for target_space={target_space:?}"
            );
        }

        // 8. Re-indexing same source_uri updates cleanly in place with zero orphan duplicates
        let reindexed = service
            .submit_index(
                &owner,
                IndexRagDocumentRequest {
                    space_id: space_a,
                    source_uri: "kb://doc/rag-guide".to_string(),
                    title: "混合语义检索指南 v2".to_string(),
                    content: Some("Updated v2 content for hybrid search.".to_string()),
                    chunks: None,
                    embedding_model: None,
                },
            )
            .await?;
        assert_eq!(reindexed.id, submitted_en_cjk.id);
        let ready_v2 = service.process_document(owner.org_id, reindexed.id).await?;
        assert_eq!(ready_v2.status, RagIndexStatus::Ready);
        assert_eq!(ready_v2.chunk_count, 1);

        // 9. delete_by_source_uri removes chunks immediately -> 0 hits on subsequent search
        let deleted_secret = service
            .delete_by_source_uri(owner.org_id, space_a, "kb://doc/space-a-secret")
            .await?;
        assert_eq!(deleted_secret, 1);

        let after_delete_hits = service
            .search(
                &member_a,
                RagSearchRequest {
                    space_id: Some(space_a),
                    query: secret_codeword,
                    query_vector: Some(secret_vec),
                    limit: Some(10),
                    strategy: Some(RagSearchStrategy::Hybrid),
                },
            )
            .await?;
        assert!(after_delete_hits.hits.is_empty());

        // 10. delete_space_rag cleans up all remaining documents & chunks in space_a
        let deleted_space = service.delete_space_rag(owner.org_id, space_a).await?;
        assert_eq!(deleted_space, 1);

        let final_status = service.status(&owner, Some(space_a)).await?;
        assert_eq!(final_status.document_count, 0);
        assert_eq!(final_status.chunk_count, 0);

        // Cleanup test org
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(owner.org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
