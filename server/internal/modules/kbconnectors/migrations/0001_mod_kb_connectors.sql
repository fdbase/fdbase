-- fdbase:risk=safe
-- mod-kb-connectors: Layer 3 Enterprise Knowledge Base External Connector Coordinator
-- Namespace isolation: tracked via module_schema_migrations(module_slug='kb-connectors').
-- Zero cross-brick foreign keys: references only Layer 1 core tables (organizations, spaces, users)
-- and intra-module kb_connector_bindings.

-- 1) Connector bindings per space (credentials stored strictly encrypted via L1 Vault row-level AAD).
CREATE TABLE IF NOT EXISTS kb_connector_bindings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_slug     TEXT NOT NULL,
    name            TEXT NOT NULL,
    root_ref        TEXT NOT NULL,
    sync_mode       TEXT NOT NULL DEFAULT 'mirror_index'
                    CHECK (sync_mode IN ('mirror_index', 'federated_live')),
    schedule_cron   TEXT NOT NULL DEFAULT '',
    sync_cursor     TEXT NOT NULL DEFAULT '',
    acl_mirror_mode TEXT NOT NULL DEFAULT 'intersection'
                    CHECK (acl_mirror_mode IN ('intersection', 'space_only', 'strict_external')),
    credentials_enc TEXT,
    egress_domains  TEXT[] NOT NULL DEFAULT '{}',
    config          JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'ready', 'syncing', 'error', 'paused', 'reauth_required')),
    last_synced_at  TIMESTAMPTZ,
    last_error      TEXT,
    created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, plugin_slug, root_ref)
);

CREATE INDEX IF NOT EXISTS idx_kb_connector_bindings_space
    ON kb_connector_bindings (space_id, status);

CREATE INDEX IF NOT EXISTS idx_kb_connector_bindings_plugin
    ON kb_connector_bindings (plugin_slug, status);

-- 2) Mirrored external knowledge document catalog with projected unified ACL principals (GIN indexed).
CREATE TABLE IF NOT EXISTS kb_connector_documents (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    binding_id         UUID NOT NULL REFERENCES kb_connector_bindings(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    external_id        TEXT NOT NULL,
    external_rev       TEXT NOT NULL DEFAULT '',
    title              TEXT NOT NULL DEFAULT '',
    rel_path           TEXT NOT NULL DEFAULT '',
    external_url       TEXT NOT NULL DEFAULT '',
    blob_key           TEXT NOT NULL DEFAULT '',
    mime_type          TEXT NOT NULL DEFAULT 'text/markdown',
    allowed_principals TEXT[] NOT NULL DEFAULT '{}',
    metadata           JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at         TIMESTAMPTZ,
    synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (binding_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_kb_connector_docs_acl_gin
    ON kb_connector_documents USING GIN (allowed_principals)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_kb_connector_docs_space_binding
    ON kb_connector_documents (space_id, binding_id)
    WHERE deleted_at IS NULL;

-- 3) Connector sync execution audit trail.
CREATE TABLE IF NOT EXISTS kb_connector_sync_runs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    binding_id  UUID NOT NULL REFERENCES kb_connector_bindings(id) ON DELETE CASCADE,
    trigger     TEXT NOT NULL DEFAULT 'manual'
                CHECK (trigger IN ('initial', 'manual', 'schedule', 'webhook')),
    status      TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
    stats       JSONB NOT NULL DEFAULT '{}'::jsonb,
    error       TEXT,
    started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_kb_connector_sync_runs_binding_time
    ON kb_connector_sync_runs (binding_id, started_at DESC);
