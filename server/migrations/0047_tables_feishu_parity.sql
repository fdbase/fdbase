-- 0047_tables_feishu_parity.sql
-- Adds atomic per-table auto_number sequence (`data_tables.next_row_seq`, `table_records.row_seq`)
-- and hierarchical sub-record links (`table_records.parent_record_id`) for Feishu Bitable 1:1 parity.
-- Pure standard PostgreSQL 17, idempotent Expand-only (never alters table_fields.field_type CHECK).

ALTER TABLE data_tables
    ADD COLUMN IF NOT EXISTS next_row_seq BIGINT NOT NULL DEFAULT 1;

ALTER TABLE table_records
    ADD COLUMN IF NOT EXISTS row_seq BIGINT;

ALTER TABLE table_records
    ADD COLUMN IF NOT EXISTS parent_record_id UUID REFERENCES table_records(id) ON DELETE SET NULL;

-- Backfill row_seq for existing records ordered by (created_at ASC, id ASC) per table_id.
WITH existing_max AS (
    SELECT table_id, COALESCE(MAX(row_seq), 0) AS base_seq
    FROM table_records
    GROUP BY table_id
),
numbered AS (
    SELECT r.id,
           COALESCE(m.base_seq, 0) + ROW_NUMBER() OVER (
               PARTITION BY r.table_id
               ORDER BY r.created_at ASC, r.id ASC
           ) AS seq
    FROM table_records r
    LEFT JOIN existing_max m ON m.table_id = r.table_id
    WHERE r.row_seq IS NULL
)
UPDATE table_records r
SET row_seq = n.seq
FROM numbered n
WHERE r.id = n.id;

-- Advance data_tables.next_row_seq past the highest assigned row_seq per table.
UPDATE data_tables t
SET next_row_seq = GREATEST(
    t.next_row_seq,
    COALESCE((SELECT MAX(r.row_seq) + 1 FROM table_records r WHERE r.table_id = t.id), 1)
);

CREATE INDEX IF NOT EXISTS idx_table_records_parent
    ON table_records (table_id, parent_record_id)
    WHERE parent_record_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_table_records_row_seq
    ON table_records (table_id, row_seq);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 47),
    updated_at = now()
WHERE id = 1;
