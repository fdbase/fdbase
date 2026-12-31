-- 0008_plugins.sql
-- Core plugin switch states (organization defaults + optional per-space overrides).
-- Pure standard PostgreSQL 17, idempotent, Expand-only.

CREATE TABLE IF NOT EXISTS plugin_states (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NULL REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_states_org_unique
    ON plugin_states (org_id, plugin_id)
    WHERE space_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_states_space_unique
    ON plugin_states (org_id, space_id, plugin_id)
    WHERE space_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_plugin_states_org_space
    ON plugin_states (org_id, space_id);
