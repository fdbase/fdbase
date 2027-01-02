-- 0052_plugin_platform_v3.sql
-- VSCode-grade Plugin Platform (ADR-0013):
--   1. Installed external plugin registry & verified artifact metadata
--   2. Scoped plugin KV storage (PgIsolationMode::ModuleNamespace)
--   3. Vault secret bindings for Manifest vault_secrets declarations
--   4. Lightweight PG17 CAS lease locks (host.locks)
--   5. Public anonymous route bindings & hashed-IP sliding window rate limits (host.public_routes)

CREATE TABLE IF NOT EXISTS installed_extensions (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL,
    manifest_schema_version TEXT NOT NULL DEFAULT 'fdbase.ext/v3',
    manifest_json JSONB NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('registry', 'package', 'local_dev', 'mcp')),
    package_sha256 TEXT,
    signature_key_id TEXT,
    install_path TEXT,
    installed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS plugin_kv_entries (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    entry_key TEXT NOT NULL,
    value_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, space_id, plugin_id, entry_key)
);

CREATE TABLE IF NOT EXISTS plugin_secret_bindings (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    secret_key TEXT NOT NULL,
    vault_secret_id UUID NOT NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_secret_bindings_org_scope
    ON plugin_secret_bindings (org_id, plugin_id, secret_key)
    WHERE space_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_secret_bindings_space_scope
    ON plugin_secret_bindings (org_id, space_id, plugin_id, secret_key)
    WHERE space_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS plugin_locks (
    lock_key TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    owner_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_plugin_locks_expires_at
    ON plugin_locks (expires_at);

CREATE TABLE IF NOT EXISTS plugin_public_route_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plugin_id TEXT NOT NULL,
    route_prefix TEXT NOT NULL,
    resource_slug TEXT NOT NULL,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rate_limit_profile TEXT NOT NULL DEFAULT 'public_form',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plugin_id, route_prefix, resource_slug)
);

CREATE TABLE IF NOT EXISTS plugin_public_rate_limits (
    bucket_key TEXT PRIMARY KEY,
    window_start TIMESTAMPTZ NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_public_rate_limits_expires
    ON plugin_public_rate_limits (expires_at);
