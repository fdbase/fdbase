-- 0009_fitout_overlays.sql: Three-Layer Fit-Out Overlay Engine persistence.
-- Layer 1 (Base) <- Layer 2 (fitout_bundles) <- Layer 3 (fitout_tenant_overlays).
-- Tenant overlays are stored strictly as top-layer RFC 7396 merge patch documents
-- so upgrading a Fit-Out bundle (e.g. v1.0 -> v1.1) never mutates or clobbers
-- org/space customizations.

CREATE TABLE IF NOT EXISTS fitout_bundles (
    slug          TEXT PRIMARY KEY,
    version       TEXT NOT NULL,
    display_name  TEXT NOT NULL DEFAULT '',
    base_defaults JSONB NOT NULL DEFAULT '{}'::jsonb,
    bundle_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    schema_name   TEXT NOT NULL DEFAULT '',
    installed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fitout_tenant_overlays (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL,
    space_id    TEXT NOT NULL DEFAULT '',
    fitout_slug TEXT NOT NULL REFERENCES fitout_bundles(slug) ON DELETE CASCADE,
    patch_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_by  TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, space_id, fitout_slug)
);

CREATE INDEX IF NOT EXISTS idx_fitout_tenant_overlays_org_slug
    ON fitout_tenant_overlays (org_id, fitout_slug);
