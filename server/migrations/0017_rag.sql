-- 0017_rag.sql
-- Hybrid Semantic Retrieval (RAG) storage: indexed documents and chunk embeddings.
-- Uses standard PostgreSQL 17 REAL[] vector storage so bare postgres:17-alpine
-- boots with zero errors when pgvector is absent, while remaining compatible
-- with pgvector-enabled deployments. Idempotent, expand-only.

CREATE TABLE IF NOT EXISTS rag_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_uri TEXT NOT NULL,
    title TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'indexing', 'ready', 'failed')),
    embedding_model TEXT NOT NULL DEFAULT 'local-ngram-128',
    embedding_dim INT NOT NULL DEFAULT 128,
    chunk_count BIGINT NOT NULL DEFAULT 0,
    job_id UUID,
    error_message TEXT,
    raw_payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_documents_org_space_uri
    ON rag_documents (org_id, space_id, source_uri);

CREATE INDEX IF NOT EXISTS idx_rag_documents_org_space_updated
    ON rag_documents (org_id, space_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_rag_documents_org_status
    ON rag_documents (org_id, status);

CREATE TABLE IF NOT EXISTS rag_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rag_doc_id UUID NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_uri TEXT NOT NULL,
    document_title TEXT NOT NULL,
    chunk_index INT NOT NULL,
    heading_path_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    page_no INT NOT NULL DEFAULT 1,
    content TEXT NOT NULL,
    embedding_vec REAL[] NOT NULL DEFAULT '{}'::real[],
    embedding_dim INT NOT NULL DEFAULT 128,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_chunks_doc_idx
    ON rag_chunks (rag_doc_id, chunk_index);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_org_space_uri
    ON rag_chunks (org_id, space_id, source_uri);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_fts
    ON rag_chunks USING GIN (
        to_tsvector('simple', coalesce(document_title, '') || ' ' || coalesce(content, ''))
    );

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 17),
    updated_at = now()
WHERE id = 1;
