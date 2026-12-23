-- 0001_mod_kb.sql: Layer 3 Knowledge Base / Space VFS & Share Links tables.
-- Owned exclusively by internal/modules/kb. Strictly idempotent Expand-and-Contract DDL
-- so both fresh databases and legacy deployments upgrading from pre-boundary 0001_init.sql succeed cleanly.
-- fdbase:risk=safe

-- 1. space_folders
CREATE TABLE IF NOT EXISTS space_folders (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    parent_path    TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    pinned         BOOLEAN NOT NULL DEFAULT FALSE,
    trash_batch_id UUID,
    deleted_at     TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_folders_path
    ON space_folders (space_id, rel_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_parent
    ON space_folders (space_id, parent_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_rel_prefix
    ON space_folders (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_trash_batch
    ON space_folders (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;

-- 2. space_files
CREATE TABLE IF NOT EXISTS space_files (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id              UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path              TEXT NOT NULL,
    parent_path           TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    size_bytes            BIGINT NOT NULL DEFAULT 0,
    mime_type             TEXT NOT NULL DEFAULT 'application/octet-stream',
    sha256                TEXT,
    blob_key              TEXT,
    pinned                BOOLEAN NOT NULL DEFAULT FALSE,
    trash_batch_id        UUID,
    refinery_tier         TEXT NOT NULL DEFAULT 'meta_only'
                          CONSTRAINT chk_space_files_refinery_tier
                          CHECK (refinery_tier IN ('meta_only', 'tier0_builtin', 'tier1_sidecar', 'tier2_vlm', 'full')),
    refinery_status       TEXT NOT NULL DEFAULT 'pending',
    refinery_cache_sha256 TEXT,
    refinery_engine       TEXT NOT NULL DEFAULT '',
    refinery_profile_hash TEXT NOT NULL DEFAULT '',
    refinery_error        TEXT NOT NULL DEFAULT '',
    refinery_warnings     JSONB NOT NULL DEFAULT '[]'::jsonb,
    refinery_meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
    chunks_count          INT NOT NULL DEFAULT 0,
    last_job_id           TEXT NOT NULL DEFAULT '',
    refined_at            TIMESTAMPTZ,
    deleted_at            TIMESTAMPTZ,
    updated_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE space_files
    ADD COLUMN IF NOT EXISTS blob_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_files_path
    ON space_files (space_id, rel_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_space_active
    ON space_files (space_id, updated_at DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_parent
    ON space_files (space_id, parent_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_rel_prefix
    ON space_files (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_trash_batch
    ON space_files (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_refinery_status
    ON space_files (space_id, refinery_status)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_blob_key
    ON space_files (blob_key)
    WHERE blob_key IS NOT NULL;

-- 3. space_file_versions
CREATE TABLE IF NOT EXISTS space_file_versions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_id       UUID NOT NULL REFERENCES space_files(id) ON DELETE CASCADE,
    version_no    INT NOT NULL,
    sha256        TEXT,
    blob_key      TEXT,
    external_rev  TEXT,
    size_bytes    BIGINT NOT NULL DEFAULT 0,
    note          TEXT NOT NULL DEFAULT '',
    snapshot_path TEXT NOT NULL DEFAULT '',
    created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (file_id, version_no)
);

ALTER TABLE space_file_versions
    ADD COLUMN IF NOT EXISTS blob_key TEXT;

CREATE INDEX IF NOT EXISTS idx_space_file_versions_file
    ON space_file_versions (file_id, version_no DESC);

-- 4. share_links
CREATE TABLE IF NOT EXISTS share_links (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    token_hash     BYTEA NOT NULL UNIQUE,
    target_type    TEXT NOT NULL CHECK (target_type IN ('file', 'table_view', 'table_form')),
    target_id      UUID NOT NULL,
    display_locale TEXT,
    password_hash  TEXT,
    watermark_text TEXT NOT NULL DEFAULT '',
    allow_download BOOLEAN NOT NULL DEFAULT true,
    max_views      INT,
    view_count     INT NOT NULL DEFAULT 0,
    expires_at     TIMESTAMPTZ,
    revoked_at     TIMESTAMPTZ,
    created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_share_links_space
    ON share_links (space_id, target_type, target_id)
    WHERE revoked_at IS NULL;
