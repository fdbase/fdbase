-- 0018_fitout_day2_ledger.sql: Layer 4 Turnkey Fit-Out Day-2 Evolution Engine.
-- 1. Adds org_id isolation columns to fitout_bundles and fitout_releases (Expand-and-Contract safe).
-- 2. Adds content-addressed blob_key reference to fitout_releases for L2 BlobStore .fdbpkg archive persistence & real asset rollback.
-- 3. Introduces fitout_asset_ledger to track canonical base_hash per materialized asset for Day-2 L5 customization drift protection and clean uninstall deactivation.

ALTER TABLE fitout_bundles
    ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_fitout_bundles_org_slug
    ON fitout_bundles (org_id, slug);

ALTER TABLE fitout_releases
    ADD COLUMN IF NOT EXISTS org_id   TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS blob_key TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_fitout_releases_org_slug_rev
    ON fitout_releases (org_id, fitout_slug, revision DESC);

CREATE TABLE IF NOT EXISTS fitout_asset_ledger (
    org_id               TEXT NOT NULL DEFAULT '',
    fitout_slug          TEXT NOT NULL,
    asset_kind           TEXT NOT NULL,
    asset_slug           TEXT NOT NULL,
    space_id             TEXT NOT NULL DEFAULT '',
    space_slug           TEXT NOT NULL DEFAULT '',
    resource_id          TEXT NOT NULL DEFAULT '',
    base_hash            TEXT NOT NULL DEFAULT '',
    last_applied_version TEXT NOT NULL DEFAULT '',
    metadata_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (org_id, fitout_slug, asset_kind, asset_slug)
);

CREATE INDEX IF NOT EXISTS idx_fitout_asset_ledger_org_slug
    ON fitout_asset_ledger (org_id, fitout_slug);
