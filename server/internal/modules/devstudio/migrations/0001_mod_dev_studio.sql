-- mod-dev-studio: Official Independent Optional Module Schema (6 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='dev-studio').
-- Microkernel tables (organizations, spaces, users) are only referenced unidirectionally.
-- Idempotently upgrades legacy prototype `apps` and `skills` tables if created by 0001_init.sql.

-- 1) L1/L2/L3 Hosted Applications with isolated PG Role & immutable release history.
CREATE TABLE IF NOT EXISTS apps (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                 UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id               UUID REFERENCES spaces(id) ON DELETE SET NULL,
    slug                   TEXT NOT NULL UNIQUE,
    name                   TEXT NOT NULL DEFAULT '',
    kind                   TEXT NOT NULL DEFAULT 'view_app'
                           CHECK (kind IN ('first_party', 'container', 'static_microapp', 'view_app')),
    isolation_mode         TEXT NOT NULL DEFAULT 'isolated_schema'
                           CHECK (isolation_mode IN ('none', 'isolated_schema', 'separate_db')),
    pg_role_name           TEXT NOT NULL DEFAULT '',
    pg_schema_name         TEXT NOT NULL DEFAULT '',
    active_release_version TEXT NOT NULL DEFAULT '',
    releases_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
    manifest_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    hmac_secret_enc        TEXT NOT NULL DEFAULT '',
    upstream_url           TEXT NOT NULL DEFAULT '',
    enabled                BOOLEAN NOT NULL DEFAULT true,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE apps
    ADD COLUMN IF NOT EXISTS space_id               UUID REFERENCES spaces(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS isolation_mode         TEXT NOT NULL DEFAULT 'isolated_schema',
    ADD COLUMN IF NOT EXISTS pg_role_name           TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS pg_schema_name         TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS active_release_version TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS releases_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS manifest_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS hmac_secret_enc        TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS updated_at             TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS uq_apps_slug
    ON apps (slug);
CREATE INDEX IF NOT EXISTS idx_apps_org_enabled
    ON apps (org_id, enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_apps_space
    ON apps (space_id) WHERE space_id IS NOT NULL;

-- 2) Dev Studio works (L1 view apps, L2 static microapps, L3 container apps, widgets, SQPKGs).
CREATE TABLE IF NOT EXISTS dev_works (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id      UUID REFERENCES spaces(id) ON DELETE SET NULL,
    owner_id      UUID REFERENCES users(id) ON DELETE SET NULL,
    slug          TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    kind          TEXT NOT NULL
                  CHECK (kind IN ('view_app', 'static_microapp', 'container_app', 'widget', 'sqpkg')),
    status        TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'testing', 'pending_review', 'published', 'archived')),
    manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    version       TEXT NOT NULL DEFAULT '0.1.0',
    artifact_path TEXT NOT NULL DEFAULT '',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_dev_works_org_status
    ON dev_works (org_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_dev_works_space
    ON dev_works (space_id) WHERE space_id IS NOT NULL;

-- 3) AI Skills (SKILL.md documents vetted by static security scanner).
CREATE TABLE IF NOT EXISTS skills (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id         UUID REFERENCES spaces(id) ON DELETE SET NULL,
    slug             TEXT NOT NULL,
    name             TEXT NOT NULL DEFAULT '',
    description      TEXT NOT NULL DEFAULT '',
    version          TEXT NOT NULL DEFAULT '1.0.0',
    source_path      TEXT NOT NULL DEFAULT '',
    content_md       TEXT NOT NULL DEFAULT '',
    scan_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled          BOOLEAN NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT (org_id, space_id, slug)
);

ALTER TABLE skills
    ADD COLUMN IF NOT EXISTS space_id         UUID REFERENCES spaces(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS version          TEXT NOT NULL DEFAULT '1.0.0',
    ADD COLUMN IF NOT EXISTS source_path      TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS content_md       TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS scan_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT now();

DO $devstudio_skills$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'skills' AND column_name = 'package_dir'
    ) THEN
        ALTER TABLE skills ALTER COLUMN package_dir SET DEFAULT '';
        ALTER TABLE skills ALTER COLUMN package_dir DROP NOT NULL;
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'skills_org_id_scope_slug_key' AND conrelid = 'skills'::regclass
    ) THEN
        ALTER TABLE skills DROP CONSTRAINT skills_org_id_scope_slug_key;
    END IF;
END
$devstudio_skills$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_skills_org_space_slug
    ON skills (org_id, space_id, slug) NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS idx_skills_org_enabled
    ON skills (org_id, enabled, updated_at DESC);

-- 4) External MCP servers with encrypted auth config and deferred/eager exposure policy.
CREATE TABLE IF NOT EXISTS mcp_servers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID REFERENCES spaces(id) ON DELETE SET NULL,
    slug            TEXT NOT NULL,
    name            TEXT NOT NULL DEFAULT '',
    transport       TEXT NOT NULL DEFAULT 'streamable_http'
                    CHECK (transport IN ('streamable_http', 'stdio')),
    endpoint_url    TEXT NOT NULL DEFAULT '',
    auth_config_enc TEXT NOT NULL DEFAULT '',
    exposure        TEXT NOT NULL DEFAULT 'deferred'
                    CHECK (exposure IN ('deferred', 'eager')),
    enabled         BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT (org_id, space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_org_exposure
    ON mcp_servers (org_id, exposure, enabled);

-- 5) Read-only external ERP / SQL database connectors with strict table whitelist & row limit.
CREATE TABLE IF NOT EXISTS external_db_connectors (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug           TEXT NOT NULL UNIQUE,
    name           TEXT NOT NULL DEFAULT '',
    driver         TEXT NOT NULL DEFAULT 'postgres'
                   CHECK (driver IN ('mysql', 'postgres')),
    dsn_enc        TEXT NOT NULL,
    allowed_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
    row_limit      INT NOT NULL DEFAULT 200 CHECK (row_limit >= 1 AND row_limit <= 200),
    timeout_ms     INT NOT NULL DEFAULT 5000 CHECK (timeout_ms >= 100 AND timeout_ms <= 60000),
    enabled        BOOLEAN NOT NULL DEFAULT true,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_external_db_connectors_org
    ON external_db_connectors (org_id, enabled);

-- 6) Heterogeneous compute nodes with heartbeat leases for hybrid compute scheduling.
CREATE TABLE IF NOT EXISTS compute_nodes (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug              TEXT NOT NULL UNIQUE,
    name              TEXT NOT NULL DEFAULT '',
    kind              TEXT NOT NULL
                      CHECK (kind IN ('embedded', 'server', 'electron_local', 'remote_gpu', 'k8s')),
    runtime_driver    TEXT NOT NULL DEFAULT 'process'
                      CHECK (runtime_driver IN ('process', 'docker', 'podman', 'runsc', 'k8s')),
    labels            JSONB NOT NULL DEFAULT '{}'::jsonb,
    capabilities      JSONB NOT NULL DEFAULT '{}'::jsonb,
    max_slots         INT NOT NULL DEFAULT 4 CHECK (max_slots >= 0),
    active_slots      INT NOT NULL DEFAULT 0 CHECK (active_slots >= 0),
    endpoint_url      TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'online'
                      CHECK (status IN ('online', 'draining', 'offline')),
    lease_expires_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_compute_nodes_org_status
    ON compute_nodes (org_id, status, lease_expires_at ASC);
CREATE INDEX IF NOT EXISTS idx_compute_nodes_lease
    ON compute_nodes (lease_expires_at ASC) WHERE status <> 'offline';
