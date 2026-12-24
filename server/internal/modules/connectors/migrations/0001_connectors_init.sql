-- mod-connectors: Enterprise Data Connectors L3 Vertical Slice Schema (4 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='connectors').
-- Zero cross-brick physical FKs; references only Layer 1 core tables (organizations, spaces, users).

-- 1) Space-scoped external data connector sources.
-- Secrets are encrypted exclusively via L1 Vault (AES-256-GCM + TenantRowAAD) into `secrets_enc`.
CREATE TABLE IF NOT EXISTS connector_sources (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id             UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug                 TEXT NOT NULL,
    name                 TEXT NOT NULL,
    driver               TEXT NOT NULL CHECK (driver IN (
                             'postgres', 'mysql', 'sqlserver', 'rest_api',
                             's3', 'webdav', 'local_fs', 'mock_erp', 'wire_sidecar'
                         )),
    plugin_slug          TEXT NOT NULL DEFAULT '',
    source_table         TEXT NOT NULL,
    sync_mode            TEXT NOT NULL DEFAULT 'incremental_cursor' CHECK (sync_mode IN (
                             'full_refresh', 'incremental_cursor', 'webhook_cdc'
                         )),
    cursor_column        TEXT NOT NULL DEFAULT '',
    sync_interval_sec    INT NOT NULL DEFAULT 300 CHECK (sync_interval_sec >= 0),
    supports_writeback   BOOLEAN NOT NULL DEFAULT FALSE,
    writeback_operations JSONB NOT NULL DEFAULT '[]'::jsonb,
    egress_domains       JSONB NOT NULL DEFAULT '[]'::jsonb,
    config_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    secrets_enc          TEXT,
    secret_keys          JSONB NOT NULL DEFAULT '[]'::jsonb,
    cursor_state         JSONB NOT NULL DEFAULT '{}'::jsonb,
    status               TEXT NOT NULL DEFAULT 'ready' CHECK (status IN (
                             'pending', 'syncing', 'ready', 'error', 'paused'
                         )),
    last_synced_at       TIMESTAMPTZ,
    last_error           TEXT NOT NULL DEFAULT '',
    created_by           UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_connector_sources_space_status
    ON connector_sources (space_id, status);
CREATE INDEX IF NOT EXISTS idx_connector_sources_org
    ON connector_sources (org_id, updated_at DESC);

-- 2) Materialized external projections with mandatory immutable lineage provenance columns.
CREATE TABLE IF NOT EXISTS connector_projections (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    connector_id    UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    source_system   TEXT NOT NULL,
    source_table    TEXT NOT NULL,
    source_pk       TEXT NOT NULL,
    payload_jsonb   JSONB NOT NULL DEFAULT '{}'::jsonb,
    cursor_value    TEXT NOT NULL DEFAULT '',
    source_checksum TEXT NOT NULL DEFAULT '',
    sync_run_id     UUID,
    synced_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (connector_id, source_table, source_pk)
);

CREATE INDEX IF NOT EXISTS idx_connector_projections_space_lookup
    ON connector_projections (space_id, connector_id, source_table)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_connector_projections_payload_gin
    ON connector_projections USING GIN (payload_jsonb jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_connector_projections_synced
    ON connector_projections (connector_id, synced_at DESC);

-- 3) Sync telemetry, cursor watermarks, row counts, duration, and error diagnostics.
CREATE TABLE IF NOT EXISTS connector_sync_runs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL,
    space_id      UUID NOT NULL,
    connector_id  UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    trigger       TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled', 'job', 'webhook')),
    sync_mode     TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
    cursor_before JSONB,
    cursor_after  JSONB,
    rows_fetched  INT NOT NULL DEFAULT 0,
    rows_upserted INT NOT NULL DEFAULT 0,
    rows_deleted  INT NOT NULL DEFAULT 0,
    duration_ms   BIGINT NOT NULL DEFAULT 0,
    error         TEXT NOT NULL DEFAULT '',
    started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_connector_sync_runs_connector_time
    ON connector_sync_runs (connector_id, started_at DESC);

-- 4) Transactional outbox for HITL-approved external system writebacks.
CREATE TABLE IF NOT EXISTS connector_writeback_outbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    connector_id    UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    operation       TEXT NOT NULL,
    payload_jsonb   JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                        'pending', 'dispatched', 'succeeded', 'dead_letter', 'compensated'
                    )),
    attempt_count   INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
    next_retry_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error      TEXT NOT NULL DEFAULT '',
    external_ref    TEXT NOT NULL DEFAULT '',
    result_jsonb    JSONB NOT NULL DEFAULT '{}'::jsonb,
    approval_id     UUID NOT NULL,
    action_id       TEXT NOT NULL DEFAULT '',
    actor_id        TEXT NOT NULL DEFAULT '',
    audit_ref       TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    UNIQUE (connector_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_connector_writeback_due
    ON connector_writeback_outbox (status, next_retry_at)
    WHERE status IN ('pending', 'dispatched');
CREATE UNIQUE INDEX IF NOT EXISTS uq_connector_writeback_approval_op
    ON connector_writeback_outbox (approval_id, connector_id, operation);
CREATE INDEX IF NOT EXISTS idx_connector_writeback_space
    ON connector_writeback_outbox (space_id, created_at DESC);
