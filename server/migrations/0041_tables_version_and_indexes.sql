-- 0041_tables_version_and_indexes.sql
-- Optimistic concurrency version column on table_records and composite query indexes.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE table_records
    ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_table_records_table_updated
    ON table_records (table_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_table_records_table_org_space
    ON table_records (table_id, org_id, space_id);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 41),
    updated_at = now()
WHERE id = 1;
