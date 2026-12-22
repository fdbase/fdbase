-- 0003_mod_dev_studio_portal.sql
-- Additive evolution for Dev Studio Developer Portal (2 lightweight webhook tables, 100% idempotent).

CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID REFERENCES spaces(id) ON DELETE SET NULL,
    name               TEXT NOT NULL DEFAULT '',
    url                TEXT NOT NULL,
    events             TEXT[] NOT NULL DEFAULT '{}',
    signing_secret_enc TEXT NOT NULL DEFAULT '',
    description        TEXT NOT NULL DEFAULT '',
    enabled            BOOLEAN NOT NULL DEFAULT true,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_org_enabled
    ON webhook_endpoints (org_id, enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    endpoint_id           UUID REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
    direction             TEXT NOT NULL DEFAULT 'outbound'
                          CHECK (direction IN ('outbound', 'inbound')),
    source_kind           TEXT NOT NULL DEFAULT 'event_subscription',
    source_id             TEXT NOT NULL DEFAULT '',
    event_type            TEXT NOT NULL DEFAULT '',
    target_url            TEXT NOT NULL DEFAULT '',
    request_headers_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    request_body_preview  TEXT NOT NULL DEFAULT '',
    response_status       INT NOT NULL DEFAULT 0,
    response_body_preview TEXT NOT NULL DEFAULT '',
    duration_ms           INT NOT NULL DEFAULT 0,
    attempt               INT NOT NULL DEFAULT 1,
    status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'succeeded', 'failed')),
    error                 TEXT NOT NULL DEFAULT '',
    replayed_from_id      UUID REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_org_created
    ON webhook_deliveries (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint_created
    ON webhook_deliveries (endpoint_id, created_at DESC)
    WHERE endpoint_id IS NOT NULL;
