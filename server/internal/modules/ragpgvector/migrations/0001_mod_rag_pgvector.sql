-- 0001_mod_rag_pgvector.sql: Optional Layer 3 Hybrid RAG & PGVector Index (`document_chunks`).
-- Owned exclusively by internal/modules/ragpgvector. Pure standard PG17 deployments without
-- pgvector fall back cleanly to TEXT embedding placeholder + PG dual-track FTS.
-- fdbase:risk=safe

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_chunks (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_provider    TEXT NOT NULL DEFAULT 'vfs',
    source_kind        TEXT NOT NULL DEFAULT 'file',
    source_uri         TEXT NOT NULL,
    source_rev         TEXT NOT NULL DEFAULT '',
    chunk_index        INT NOT NULL,
    parent_chunk_index INT NOT NULL DEFAULT -1,
    block_type         TEXT NOT NULL DEFAULT 'paragraph',
    heading_path       TEXT NOT NULL DEFAULT '',
    content            TEXT NOT NULL,
    anchor_meta        JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding_dim      INT,
    embedding_model    TEXT NOT NULL DEFAULT '',
    search_tokens      TSVECTOR NOT NULL DEFAULT ''::tsvector,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, source_provider, source_uri, chunk_index)
) WITH (autovacuum_vacuum_scale_factor = 0.05);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS embedding vector;
    ELSE
        ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS embedding TEXT;
    END IF;
END $$;

-- Drop redundant legacy index covered by UNIQUE (space_id, ...).
DROP INDEX IF EXISTS idx_document_chunks_space;

CREATE INDEX IF NOT EXISTS idx_document_chunks_space_provider
    ON document_chunks (space_id, source_provider, source_kind);
CREATE INDEX IF NOT EXISTS idx_document_chunks_fts
    ON document_chunks USING gin (search_tokens);
CREATE INDEX IF NOT EXISTS idx_document_chunks_parent_idx
    ON document_chunks (space_id, source_provider, source_uri, parent_chunk_index)
    WHERE parent_chunk_index >= 0;
