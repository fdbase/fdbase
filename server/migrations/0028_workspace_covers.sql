-- 0028_workspace_covers.sql
-- Notion 1:1 workspace cover image & vertical focal position on workspace_nodes.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract, zero cross-module foreign keys.

ALTER TABLE workspace_nodes
    ADD COLUMN IF NOT EXISTS cover_url TEXT;

ALTER TABLE workspace_nodes
    ADD COLUMN IF NOT EXISTS cover_position DOUBLE PRECISION NOT NULL DEFAULT 0.5;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 28),
    updated_at = now()
WHERE id = 1;
