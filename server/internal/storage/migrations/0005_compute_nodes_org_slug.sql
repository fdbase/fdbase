-- 0005_compute_nodes_org_slug.sql: Add tenant-scoped UNIQUE (org_id, slug) constraint and
-- per-org owner index on compute_nodes as strictly idempotent Expand-and-Contract hardening.
-- Preserves existing global UNIQUE (slug) during the expand phase so existing global-slug
-- Reverse WS routing and older binaries remain backward compatible.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_compute_nodes_org_slug'
          AND conrelid = 'compute_nodes'::regclass
    ) THEN
        ALTER TABLE compute_nodes
            ADD CONSTRAINT uq_compute_nodes_org_slug
            UNIQUE (org_id, slug);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_compute_nodes_org_owner
    ON compute_nodes (org_id, owner_user_id)
    WHERE owner_user_id IS NOT NULL;
