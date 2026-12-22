-- 0002_mod_dev_studio_fabric.sql
-- Additive evolution for Unified Intelligence Fabric in mod-dev-studio (0 new tables, 100% idempotent).
-- Extends compute_nodes with personal owner binding, bidirectional transport mode, per-node token hash,
-- and discovered local BYOS CLI agents / local inference models.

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

CREATE INDEX IF NOT EXISTS idx_compute_nodes_owner_user
    ON compute_nodes (owner_user_id)
    WHERE owner_user_id IS NOT NULL;
