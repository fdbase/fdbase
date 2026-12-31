-- 0022_tables_row_page_and_views.sql
-- ADR-0002 Step 2: Row-as-Page markdown body on table_records and multi-view configs on data_tables.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE data_tables
    ADD COLUMN IF NOT EXISTS views_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE table_records
    ADD COLUMN IF NOT EXISTS body_markdown TEXT NOT NULL DEFAULT '';

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 22),
    updated_at = now()
WHERE id = 1;
