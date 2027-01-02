-- ADR-0009 Phase 1A/1B: Remote Connect devices, host identity binding & driver states.
CREATE TABLE IF NOT EXISTS authorized_devices (
    device_id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'unknown',
    device_pubkey TEXT NOT NULL, device_key_fingerprint TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('qr', 'sas')), grant_id UUID,
    scopes TEXT[] NOT NULL DEFAULT ARRAY['read', 'chat', 'approve']::TEXT[]
        CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['read', 'chat', 'approve', 'admin.pairing']::TEXT[]),
    lease_until TIMESTAMPTZ, session_active BOOLEAN NOT NULL DEFAULT TRUE,
    device_key_retained BOOLEAN NOT NULL DEFAULT TRUE, revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_authorized_devices_org_owner ON authorized_devices (org_id, owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_authorized_devices_pubkey ON authorized_devices (org_id, device_pubkey);
CREATE TABLE IF NOT EXISTS host_identity_binding (
    host_id TEXT PRIMARY KEY, host_pub_sha256 TEXT NOT NULL,
    epoch BIGINT NOT NULL DEFAULT 1 CHECK (epoch >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS connect_driver_states (
    driver_id TEXT PRIMARY KEY, parent_id TEXT,
    installed BOOLEAN NOT NULL DEFAULT TRUE, enabled BOOLEAN NOT NULL DEFAULT TRUE,
    config_json JSONB NOT NULL DEFAULT '{}'::JSONB,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_connect_driver_states_parent ON connect_driver_states (parent_id);
