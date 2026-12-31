-- 0016_refinery.sql
-- Asynchronous document refinery records and layout-aware chunks with heading hierarchy,
-- page/offset provenance, normalized bounding boxes, and full-text search.
-- Pure standard PostgreSQL 17, idempotent, expand-only.

CREATE TABLE IF NOT EXISTS refinery_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_uri TEXT NOT NULL,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    content_sha256 TEXT NOT NULL,
    blob_key TEXT,
    parser_kind TEXT NOT NULL DEFAULT 'builtin'
        CHECK (parser_kind IN ('builtin', 'wire_external')),
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
    job_id UUID,
    chunk_count BIGINT NOT NULL DEFAULT 0,
    page_count INT NOT NULL DEFAULT 0,
    error_message TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_refinery_documents_dedup
    ON refinery_documents (org_id, space_id, source_uri, content_sha256);

CREATE INDEX IF NOT EXISTS idx_refinery_documents_org_space_updated
    ON refinery_documents (org_id, space_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_refinery_documents_org_status
    ON refinery_documents (org_id, status);

CREATE TABLE IF NOT EXISTS refinery_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    refinery_doc_id UUID NOT NULL REFERENCES refinery_documents(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_uri TEXT NOT NULL,
    chunk_index INT NOT NULL,
    heading_path_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    page_no INT NOT NULL DEFAULT 1,
    start_offset INT NOT NULL DEFAULT 0,
    end_offset INT NOT NULL DEFAULT 0,
    bbox_json JSONB,
    content TEXT NOT NULL,
    token_estimate INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_refinery_chunks_doc_idx
    ON refinery_chunks (refinery_doc_id, chunk_index);

CREATE INDEX IF NOT EXISTS idx_refinery_chunks_org_space_uri
    ON refinery_chunks (org_id, space_id, source_uri);

CREATE INDEX IF NOT EXISTS idx_refinery_chunks_fts
    ON refinery_chunks USING GIN (
        to_tsvector('simple', coalesce(content, ''))
    );

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 16),
    updated_at = now()
WHERE id = 1;
