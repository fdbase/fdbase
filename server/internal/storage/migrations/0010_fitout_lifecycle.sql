-- 0010_fitout_lifecycle.sql: Layer 4 Turnkey Fit-Out Release History & 1-Click Rollback.
-- Records immutable sequential revisions for every install, upgrade, rollback, and uninstall
-- transition while Layer 5 Tenant Overlays remain untouched in fitout_tenant_overlays.

CREATE TABLE IF NOT EXISTS fitout_releases (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fitout_slug        TEXT NOT NULL,
    revision           INT NOT NULL,
    version            TEXT NOT NULL,
    action             TEXT NOT NULL,
    bundle_sha256      TEXT NOT NULL DEFAULT '',
    defaults_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    assets_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    manifest_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
    signature_key_id   TEXT NOT NULL DEFAULT '',
    schema_name        TEXT NOT NULL DEFAULT '',
    actor              TEXT NOT NULL DEFAULT '',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (fitout_slug, revision)
);

CREATE INDEX IF NOT EXISTS idx_fitout_releases_slug_rev
    ON fitout_releases (fitout_slug, revision DESC);
