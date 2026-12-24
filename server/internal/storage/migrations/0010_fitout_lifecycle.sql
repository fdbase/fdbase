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

-- Detach destructive ON DELETE CASCADE FK from fitout_tenant_overlays.fitout_slug -> fitout_bundles(slug)
-- so uninstalling a Fit-Out bundle never cascade-destroys Layer 5 Tenant Overlays across organizations
-- or when purge_overlays=false. Write-time bundle existence is enforced by overlay.Store.GetBundle.
DO $fdbase_l4$
DECLARE
    con_rec RECORD;
BEGIN
    FOR con_rec IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class src ON src.oid = c.conrelid
        JOIN pg_class dst ON dst.oid = c.confrelid
        JOIN pg_namespace ns ON ns.oid = src.relnamespace
        WHERE c.contype = 'f'
          AND ns.nspname = current_schema()
          AND src.relname = 'fitout_tenant_overlays'
          AND dst.relname = 'fitout_bundles'
    LOOP
        EXECUTE format('ALTER TABLE %I.fitout_tenant_overlays DROP CONSTRAINT IF EXISTS %I', current_schema(), con_rec.conname);
    END LOOP;
END $fdbase_l4$;
