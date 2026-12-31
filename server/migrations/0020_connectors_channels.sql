-- 0020_connectors_channels.sql
-- Connectors (`core.connectors`), Channels (`core.channels`), and DevStudio (`core.devstudio`)
-- persistence tables. Strictly zero cross-module foreign keys (only kernel tables and
-- intra-module references).
-- Idempotent, expand-only.

-- ============================================================================
-- Connectors (`connector_*`)
-- ============================================================================

CREATE TABLE IF NOT EXISTS connector_instances (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    connector_kind TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'paused', 'error')),
    rate_limit_rpm INTEGER NOT NULL DEFAULT 60
        CHECK (rate_limit_rpm >= 1 AND rate_limit_rpm <= 6000),
    require_writeback_approval BOOLEAN NOT NULL DEFAULT TRUE,
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    cursor_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_sync_status TEXT
        CHECK (last_sync_status IS NULL OR last_sync_status IN (
            'succeeded', 'blocked_antiloop', 'rate_limited', 'pending_approval', 'failed'
        )),
    last_synced_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_connector_instances_org_space_updated
    ON connector_instances (org_id, space_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS connector_sync_runs (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    connector_id UUID NOT NULL REFERENCES connector_instances(id) ON DELETE CASCADE,
    direction TEXT NOT NULL
        CHECK (direction IN ('inbound', 'outbound')),
    status TEXT NOT NULL
        CHECK (status IN (
            'succeeded', 'blocked_antiloop', 'rate_limited', 'pending_approval', 'failed'
        )),
    idempotency_key TEXT NOT NULL,
    origin_echo TEXT,
    records_processed INTEGER NOT NULL DEFAULT 0,
    cursor_after_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
    message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_connector_sync_runs_connector_created
    ON connector_sync_runs (connector_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_connector_sync_runs_org_space_created
    ON connector_sync_runs (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_connector_sync_runs_approval
    ON connector_sync_runs (approval_id)
    WHERE approval_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS connector_antiloop_seen (
    connector_id UUID NOT NULL REFERENCES connector_instances(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    echo_token TEXT NOT NULL,
    seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (connector_id, echo_token)
);

CREATE INDEX IF NOT EXISTS idx_connector_antiloop_seen_org_space
    ON connector_antiloop_seen (org_id, space_id, seen_at DESC);

-- ============================================================================
-- Channels (`channel_*`)
-- ============================================================================

CREATE TABLE IF NOT EXISTS channel_bindings (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    provider_kind TEXT NOT NULL
        CHECK (provider_kind IN ('feishu', 'wecom', 'email', 'webhook', 'custom')),
    display_name TEXT NOT NULL,
    external_chat_id TEXT NOT NULL,
    conversation_id UUID,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    signing_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_channel_bindings_org_space_updated
    ON channel_bindings (org_id, space_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS channel_im_cards (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    binding_id UUID NOT NULL REFERENCES channel_bindings(id) ON DELETE CASCADE,
    approval_id UUID NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
    callback_token TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent'
        CHECK (status IN ('sent', 'approved', 'rejected', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_channel_im_cards_org_space_created
    ON channel_im_cards (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_channel_im_cards_binding_created
    ON channel_im_cards (binding_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_channel_im_cards_approval
    ON channel_im_cards (approval_id);

CREATE TABLE IF NOT EXISTS channel_callback_nonces (
    binding_id UUID NOT NULL REFERENCES channel_bindings(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    nonce TEXT NOT NULL,
    seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (binding_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_channel_callback_nonces_org_space
    ON channel_callback_nonces (org_id, space_id, seen_at DESC);

-- ============================================================================
-- DevStudio (`devstudio_*`)
-- ============================================================================

CREATE TABLE IF NOT EXISTS devstudio_probes (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    probe_kind TEXT NOT NULL,
    ok BOOLEAN NOT NULL,
    summary TEXT NOT NULL,
    diagnostics_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_devstudio_probes_org_space_created
    ON devstudio_probes (org_id, space_id, created_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 20),
    updated_at = now()
WHERE id = 1;
