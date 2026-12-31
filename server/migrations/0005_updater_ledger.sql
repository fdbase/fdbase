-- 0005_updater_ledger.sql
-- Release manifest cache, upgrade execution ledger, and schema version bump.
-- Pure standard PostgreSQL 17, idempotent.

CREATE TABLE IF NOT EXISTS update_releases (
    version TEXT PRIMARY KEY,
    channel TEXT NOT NULL DEFAULT 'stable',
    notes_md TEXT NOT NULL DEFAULT '',
    manifest_json JSONB NOT NULL,
    published_at TIMESTAMPTZ,
    discovered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_update_releases_channel_published
    ON update_releases (channel, published_at DESC);

CREATE TABLE IF NOT EXISTS update_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    from_version TEXT NOT NULL,
    to_version TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('docker', 'binary')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'backing_up', 'applying', 'verifying', 'succeeded', 'rolled_back', 'failed')),
    backup_ref TEXT,
    error_message TEXT,
    started_by UUID REFERENCES users(id) ON DELETE SET NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_update_jobs_started_at
    ON update_jobs (started_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 5),
    updated_at = now()
WHERE id = 1;
