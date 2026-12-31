-- 0029_memory_tiers_tombstones_and_versions.sql
-- ADR-0006 P1 Wave 2: MemoryHub tiers, tombstones, version history, CAS, and CJK recall.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') THEN
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
    END IF;
EXCEPTION
    WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN NULL;
END $$;

ALTER TABLE memory_entries
    ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'cold_note'
        CHECK (tier IN ('hot_index', 'cold_note')),
    ADD COLUMN IF NOT EXISTS topic_path TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS summary_line TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS content_fingerprint TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS author_kind TEXT NOT NULL DEFAULT 'user'
        CHECK (author_kind IN ('user', 'agent_hitl', 'dream', 'import', 'system')),
    ADD COLUMN IF NOT EXISTS token_estimate INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS redaction_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS version_rev BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS supersedes_id UUID REFERENCES memory_entries(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS access_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_memory_entries_hot_tier
    ON memory_entries (org_id, space_id, tier, updated_at DESC)
    WHERE forgotten_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_memory_entries_fingerprint
    ON memory_entries (org_id, space_id, content_fingerprint)
    WHERE forgotten_at IS NULL AND content_fingerprint <> '';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        CREATE INDEX IF NOT EXISTS idx_memory_entries_content_trgm
            ON memory_entries USING GIN (content gin_trgm_ops);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS memory_entry_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entry_id UUID NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
    org_id UUID NOT NULL,
    space_id UUID NOT NULL,
    version_rev BIGINT NOT NULL,
    content TEXT NOT NULL,
    summary_line TEXT NOT NULL DEFAULT '',
    tier TEXT NOT NULL,
    topic_path TEXT NOT NULL DEFAULT '',
    author_kind TEXT NOT NULL,
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    change_reason TEXT NOT NULL DEFAULT 'edit',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_entry_versions_entry
    ON memory_entry_versions (entry_id, version_rev DESC);

CREATE TABLE IF NOT EXISTS memory_tombstones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    source_uri TEXT NOT NULL DEFAULT '',
    forgotten_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, space_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_memory_tombstones_source
    ON memory_tombstones (org_id, space_id, source_uri)
    WHERE source_uri <> '';

ALTER TABLE memory_provider_bindings
    ADD COLUMN IF NOT EXISTS memory_rev BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS hot_token_cap INTEGER NOT NULL DEFAULT 1200,
    ADD COLUMN IF NOT EXISTS index_token_cap INTEGER NOT NULL DEFAULT 800;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 29),
    updated_at = now()
WHERE id = 1;
