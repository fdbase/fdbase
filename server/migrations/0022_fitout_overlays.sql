-- 0022_fitout_overlays.sql
-- L2 declarative Fitout installations and RFC 7396 L4 vendor / L5 tenant overlay revisions.
-- Pure PostgreSQL 17, expand-only and idempotent.

CREATE TABLE IF NOT EXISTS fitout_installs (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    pack_id TEXT NOT NULL,
    pack_name TEXT NOT NULL,
    version TEXT NOT NULL,
    asset_kind TEXT NOT NULL CHECK (asset_kind IN ('template', 'theme', 'fitout')),
    base_manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    l4_vendor_overlay_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    l5_tenant_overlay_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    effective_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'installed'
        CHECK (status IN ('installed', 'upgraded', 'rolled_back', 'failed')),
    installed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, pack_id)
);

CREATE INDEX IF NOT EXISTS idx_fitout_installs_org_space
    ON fitout_installs (org_id, space_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS fitout_overlay_revisions (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    install_id UUID NOT NULL REFERENCES fitout_installs(id) ON DELETE CASCADE,
    layer TEXT NOT NULL CHECK (layer IN ('l4_vendor', 'l5_tenant')),
    version_tag TEXT NOT NULL,
    patch_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    applied_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fitout_overlay_revisions_install
    ON fitout_overlay_revisions (org_id, install_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fitout_overlay_revisions_org_space
    ON fitout_overlay_revisions (org_id, space_id, created_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 22),
    updated_at = now()
WHERE id = 1;
