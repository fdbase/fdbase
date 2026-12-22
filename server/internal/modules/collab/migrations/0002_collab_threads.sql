-- mod-collab v2: threaded comment replies (parent_id) and updated_at tracking.
-- Purely additive and idempotent for zero-downtime upgrades.

ALTER TABLE comments
    ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES comments(id) ON DELETE CASCADE;

ALTER TABLE comments
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_comments_parent
    ON comments (parent_id, created_at ASC)
    WHERE parent_id IS NOT NULL;
