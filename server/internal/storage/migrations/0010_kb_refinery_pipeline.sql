-- FDBase Knowledge Base: 3-Tier Refinery Pipeline Metadata, Canonical IR Profile Hash & Structural Chunks
-- Idempotent migration (PG17) — smoothly upgrades legacy refinery_tier='full' and refinery_status='ready'.

-- 1. Expand space_files refinery observability and profile-aware cache metadata
ALTER TABLE space_files
    ADD COLUMN IF NOT EXISTS refinery_engine       TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS refinery_profile_hash TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS refinery_error        TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS refinery_warnings     JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS refinery_meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS chunks_count          INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_job_id           TEXT NOT NULL DEFAULT '';

-- Drop legacy narrow CHECK constraint on refinery_tier before data migration
DO $$
DECLARE
    cname TEXT;
BEGIN
    FOR cname IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'space_files'::regclass
          AND contype = 'c'
          AND conname = 'chk_space_files_refinery_tier'
    LOOP
        EXECUTE format('ALTER TABLE space_files DROP CONSTRAINT %I', cname);
    END LOOP;
END $$;

-- Smoothly migrate legacy values to normalized pipeline tiers/statuses
UPDATE space_files
SET refinery_tier = 'tier1_sidecar'
WHERE refinery_tier = 'full';

UPDATE space_files
SET refinery_status = 'indexed'
WHERE refinery_status = 'ready';

-- Re-add expanded CHECK constraint (retaining 'full' for backward-compatible callers/tests)
ALTER TABLE space_files
    ADD CONSTRAINT chk_space_files_refinery_tier
    CHECK (refinery_tier IN ('meta_only', 'tier0_builtin', 'tier1_sidecar', 'tier2_vlm', 'full'));

CREATE INDEX IF NOT EXISTS idx_space_files_refinery_status
    ON space_files (space_id, refinery_status)
    WHERE deleted_at IS NULL;

-- 2. spaces: per-space refinery policy configuration
ALTER TABLE spaces
    ADD COLUMN IF NOT EXISTS refinery_policy JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 3. document_chunks: parent-child chunk hierarchy & structural block type
ALTER TABLE document_chunks
    ADD COLUMN IF NOT EXISTS parent_chunk_index INT NOT NULL DEFAULT -1,
    ADD COLUMN IF NOT EXISTS block_type         TEXT NOT NULL DEFAULT 'paragraph';

CREATE INDEX IF NOT EXISTS idx_document_chunks_parent_idx
    ON document_chunks (space_id, source_provider, source_uri, parent_chunk_index)
    WHERE parent_chunk_index >= 0;
