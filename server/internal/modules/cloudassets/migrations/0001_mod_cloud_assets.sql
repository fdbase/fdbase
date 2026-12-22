-- mod-cloud-assets: Official Independent Optional Module Schema (2 tables + idempotent space_files extensions)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='cloud-assets').
-- Follows ARCHITECTURE.md §4.3 DDL 4.

-- 1) Asset stores: at most one primary writer per space; mirror/cold can be mounted freely.
CREATE TABLE IF NOT EXISTS asset_stores (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug               TEXT NOT NULL,
    name               TEXT NOT NULL,
    provider           TEXT NOT NULL CHECK (provider IN ('gdrive', 'feishu_drive', 'onedrive', 'sharepoint', 's3', 'webdav')),
    role               TEXT NOT NULL DEFAULT 'mirror' CHECK (role IN ('primary', 'mirror', 'cold')),
    root_ref           TEXT NOT NULL,
    auth_mode          TEXT NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('oauth_user', 'oauth_app', 'service_account', 'tenant_app', 'access_key', 'none')),
    credentials_enc    TEXT,
    webhook_secret_enc TEXT,
    sync_mode          TEXT NOT NULL DEFAULT 'webhook_poll' CHECK (sync_mode IN ('webhook_poll', 'poll', 'manual')),
    sync_cursor        JSONB NOT NULL DEFAULT '{}'::jsonb,
    mirror_policy      JSONB NOT NULL DEFAULT '{"include":["**"],"exclude":[],"max_file_bytes":2147483648,"cache_policy":"hot_lru"}'::jsonb,
    quota_bytes        BIGINT NOT NULL DEFAULT 10737418240,
    used_bytes         BIGINT NOT NULL DEFAULT 0,
    status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'ready', 'error', 'paused', 'reauth_required')),
    last_synced_at     TIMESTAMPTZ,
    last_error         TEXT,
    created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug),
    CHECK (auth_mode = 'none' OR credentials_enc IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_stores_primary
    ON asset_stores (space_id) WHERE role = 'primary';
CREATE INDEX IF NOT EXISTS idx_asset_stores_space
    ON asset_stores (space_id, status);

-- 2) Sync run audit trail shared by initial/webhook/poll/manual delta syncs.
CREATE TABLE IF NOT EXISTS asset_store_sync_runs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL,
    store_id      UUID NOT NULL REFERENCES asset_stores(id) ON DELETE CASCADE,
    trigger       TEXT NOT NULL CHECK (trigger IN ('initial', 'webhook', 'poll', 'manual')),
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
    stats         JSONB NOT NULL DEFAULT '{}'::jsonb,
    cursor_before JSONB,
    cursor_after  JSONB,
    error         TEXT,
    started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_asset_sync_runs_store_time
    ON asset_store_sync_runs (store_id, started_at DESC);

-- 3) Space VFS soft-delete unique index + idempotent cloud asset mapping columns on space_files.
CREATE UNIQUE INDEX IF NOT EXISTS uq_space_files_path
    ON space_files (space_id, rel_path)
    WHERE deleted_at IS NULL;

ALTER TABLE space_files
    ALTER COLUMN sha256 DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS storage_id       UUID REFERENCES asset_stores(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS external_id      TEXT,
    ADD COLUMN IF NOT EXISTS external_rev     TEXT,
    ADD COLUMN IF NOT EXISTS sync_state       TEXT NOT NULL DEFAULT 'synced',
    ADD COLUMN IF NOT EXISTS cache_state      TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS replica_state    JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS cached_at        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_space_files_sync_state'
    ) THEN
        ALTER TABLE space_files
            ADD CONSTRAINT chk_space_files_sync_state
            CHECK (sync_state IN ('synced', 'uploading', 'downloading', 'conflict', 'error'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_space_files_cache_state'
    ) THEN
        ALTER TABLE space_files
            ADD CONSTRAINT chk_space_files_cache_state
            CHECK (cache_state IN ('none', 'partial', 'full', 'pinned'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_files_external
    ON space_files (storage_id, external_id)
    WHERE storage_id IS NOT NULL AND external_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_files_store_state
    ON space_files (storage_id, sync_state)
    WHERE deleted_at IS NULL;

-- 4) Ensure space_file_versions records remote external revisions idempotently.
ALTER TABLE space_file_versions
    ADD COLUMN IF NOT EXISTS external_rev TEXT;
