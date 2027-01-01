-- 0044_kb_page_versions.sql
-- Formal idempotent Expand-and-Contract migration for W18 KB page version history snapshots.
-- Pure standard PostgreSQL 17.

CREATE TABLE IF NOT EXISTS kb_page_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    page_id UUID NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
    version_num INT NOT NULL,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL DEFAULT '',
    char_count INT NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (page_id, version_num)
);

CREATE INDEX IF NOT EXISTS idx_kb_page_versions_org_space_page_ver
    ON kb_page_versions (org_id, space_id, page_id, version_num DESC, created_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 44),
    updated_at = now()
WHERE id = 1;
