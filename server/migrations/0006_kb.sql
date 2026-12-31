-- 0006_kb.sql
-- Knowledge base folders, markdown/file documents, and native PG17 full-text search.
-- Pure standard PostgreSQL 17, idempotent, zero pgvector or external extension dependency.
-- Expand-and-Contract: keeps schema_meta.min_compatible_version = '0.1.0' intact.

CREATE TABLE IF NOT EXISTS kb_folders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id UUID REFERENCES kb_folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kb_folders_org_space
    ON kb_folders (org_id, space_id);
CREATE INDEX IF NOT EXISTS idx_kb_folders_space_parent
    ON kb_folders (space_id, parent_id);

CREATE TABLE IF NOT EXISTS kb_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    folder_id UUID REFERENCES kb_folders(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'markdown' CHECK (kind IN ('markdown', 'file')),
    mime_type TEXT NOT NULL DEFAULT 'text/markdown',
    size_bytes BIGINT NOT NULL DEFAULT 0,
    blob_key TEXT,
    content_md TEXT NOT NULL DEFAULT '',
    search_tsv TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content_md, ''))
    ) STORED,
    version INT NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kb_documents_space_folder_updated
    ON kb_documents (space_id, folder_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_kb_documents_org_space
    ON kb_documents (org_id, space_id);
CREATE INDEX IF NOT EXISTS idx_kb_documents_search_tsv
    ON kb_documents USING GIN (search_tsv);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 6),
    updated_at = now()
WHERE id = 1;
