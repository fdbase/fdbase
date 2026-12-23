-- 0004_compute_nodes.sql: Promote compute_nodes into core Layer 1/2 storage so heterogeneous
-- compute node enrollment, pairing, heartbeat leases, and Reverse WS tunnels work in `minimal`
-- profile without `mod-dev-studio` enabled.
-- Strictly idempotent Expand-and-Contract DDL: upgrades both fresh databases and existing
-- databases that previously applied mod-dev-studio migrations with zero conflict.

CREATE TABLE IF NOT EXISTS compute_nodes (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    owner_user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    slug              TEXT NOT NULL UNIQUE,
    name              TEXT NOT NULL DEFAULT '',
    kind              TEXT NOT NULL
                      CHECK (kind IN ('embedded', 'server', 'desktop_local', 'remote_gpu', 'k8s')),
    runtime_driver    TEXT NOT NULL DEFAULT 'process'
                      CHECK (runtime_driver IN ('process', 'docker', 'podman', 'runsc', 'k8s')),
    transport         TEXT NOT NULL DEFAULT 'heartbeat_only',
    node_token_hash   BYTEA,
    labels            JSONB NOT NULL DEFAULT '{}'::jsonb,
    capabilities      JSONB NOT NULL DEFAULT '{}'::jsonb,
    installed_agents  JSONB NOT NULL DEFAULT '[]'::jsonb,
    local_models      JSONB NOT NULL DEFAULT '[]'::jsonb,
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

-- Ensure legacy deployments that only applied 0001_mod_dev_studio.sql receive all fabric columns.
ALTER TABLE compute_nodes
    ADD COLUMN IF NOT EXISTS owner_user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS transport        TEXT NOT NULL DEFAULT 'heartbeat_only',
    ADD COLUMN IF NOT EXISTS node_token_hash  BYTEA,
    ADD COLUMN IF NOT EXISTS installed_agents JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS local_models     JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_compute_nodes_transport'
          AND conrelid = 'compute_nodes'::regclass
    ) THEN
        ALTER TABLE compute_nodes
            ADD CONSTRAINT chk_compute_nodes_transport
            CHECK (transport IN ('heartbeat_only', 'reverse_ws', 'netmesh_http'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_compute_nodes_node_token_hash'
          AND conrelid = 'compute_nodes'::regclass
    ) THEN
        ALTER TABLE compute_nodes
            ADD CONSTRAINT uq_compute_nodes_node_token_hash
            UNIQUE (node_token_hash);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_compute_nodes_org_status
    ON compute_nodes (org_id, status, lease_expires_at ASC);
CREATE INDEX IF NOT EXISTS idx_compute_nodes_lease
    ON compute_nodes (lease_expires_at ASC) WHERE status <> 'offline';
CREATE INDEX IF NOT EXISTS idx_compute_nodes_owner_user
    ON compute_nodes (owner_user_id)
    WHERE owner_user_id IS NOT NULL;
