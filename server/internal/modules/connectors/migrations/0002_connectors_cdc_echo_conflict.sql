-- mod-connectors: L2-09 / L2-10 CDC Webhook, source_etag, Echo Suppression Cache,
-- Anti-Replay Deliveries, Concurrent Conflict Queue, and Auto-L1 Policy opt-in.
-- Zero cross-brick physical FKs; references only Layer 1 core tables (organizations, spaces)
-- and intra-module connector_sources.

-- 1) Extend connector_sources with webhook token, circuit-breaker pause state, and auto_approve_operations opt-in.
ALTER TABLE connector_sources
    ADD COLUMN IF NOT EXISTS webhook_token TEXT,
    ADD COLUMN IF NOT EXISTS sync_paused BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS sync_paused_reason TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS sync_paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auto_approve_operations JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_connector_sources_webhook_token
    ON connector_sources (webhook_token)
    WHERE webhook_token IS NOT NULL AND webhook_token <> '';

-- 2) Extend connector_projections with source_etag optimistic concurrency token and last_base_payload_jsonb for 3-way merge.
ALTER TABLE connector_projections
    ADD COLUMN IF NOT EXISTS source_etag TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS last_base_payload_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 3) Echo suppression cache (default 10-minute TTL) preventing writeback->webhook->writeback loops.
CREATE TABLE IF NOT EXISTS connector_writeback_echo_cache (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id          UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    connector_id      UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    source_table      TEXT NOT NULL,
    source_pk         TEXT NOT NULL,
    origin_tag        TEXT NOT NULL,
    expected_etag     TEXT NOT NULL DEFAULT '',
    expected_checksum TEXT NOT NULL DEFAULT '',
    outbox_id         UUID,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connector_echo_lookup
    ON connector_writeback_echo_cache (connector_id, source_table, source_pk, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_connector_echo_origin_tag
    ON connector_writeback_echo_cache (connector_id, origin_tag);
CREATE INDEX IF NOT EXISTS idx_connector_echo_expires
    ON connector_writeback_echo_cache (expires_at);

-- 4) Inbound webhook delivery_id anti-replay deduplication ledger.
CREATE TABLE IF NOT EXISTS connector_webhook_deliveries (
    connector_id UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    delivery_id  TEXT NOT NULL,
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at   TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (connector_id, delivery_id)
);

CREATE INDEX IF NOT EXISTS idx_connector_webhook_deliveries_expires
    ON connector_webhook_deliveries (expires_at);

-- 5) Human arbitration queue for Tier-3 same-field concurrent sync conflicts (3-column diff).
CREATE TABLE IF NOT EXISTS connector_sync_conflicts (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    connector_id       UUID NOT NULL REFERENCES connector_sources(id) ON DELETE CASCADE,
    source_table       TEXT NOT NULL,
    source_pk          TEXT NOT NULL,
    base_payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    local_payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
    remote_payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
    conflicting_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    local_etag         TEXT NOT NULL DEFAULT '',
    remote_etag        TEXT NOT NULL DEFAULT '',
    status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
                           'open', 'resolved_local', 'resolved_remote', 'resolved_merged', 'dismissed'
                       )),
    resolved_by        TEXT NOT NULL DEFAULT '',
    resolved_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_connector_sync_conflicts_lookup
    ON connector_sync_conflicts (space_id, connector_id, status, created_at DESC);
