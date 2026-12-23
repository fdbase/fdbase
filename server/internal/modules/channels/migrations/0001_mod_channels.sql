-- 0001_mod_channels.sql: Layer 3 IM Channels table.
-- Owned exclusively by internal/modules/channels. Strictly idempotent Expand-and-Contract DDL.
-- fdbase:risk=safe

CREATE TABLE IF NOT EXISTS im_channels (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind                TEXT NOT NULL CHECK (kind IN ('official_builtin', 'official_plugin', 'external_plugin')),
    driver              TEXT NOT NULL CHECK (driver IN ('feishu_larkws', 'wecom_openws', 'wecom_app', 'email_imap_smtp', 'email_oauth2', 'plugin')),
    transport           TEXT NOT NULL CHECK (transport IN ('builtin', 'reverse_ws', 'webhook')),
    slug                TEXT NOT NULL,
    name                TEXT NOT NULL,
    plugin_endpoint_url TEXT NOT NULL DEFAULT '',
    manifest_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    credentials_enc     TEXT,
    webhook_secret_enc  TEXT,
    risk_level          TEXT NOT NULL DEFAULT 'official_api' CHECK (risk_level IN ('official_api', 'unofficial_bridge')),
    enabled             BOOLEAN NOT NULL DEFAULT false,
    risk_ack_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_im_channels_org_enabled
    ON im_channels (org_id, enabled);
