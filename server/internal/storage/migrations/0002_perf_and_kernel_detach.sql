-- fdbase:no-tx
-- fdbase:risk=safe
-- FDBase Kernel Performance & Index Hygiene Migration:
--   1. Drop redundant/duplicate indexes concurrently (fully covered by UNIQUE/prefix indexes)
--   2. Add composite active index on table_records(space_id, updated_at DESC) for cross-space search & recent reads
--   3. Add GIN FTS expression index on table_records JSONB values (data + computed) to eliminate full-table LZ4 ILIKE scans
--   4. Add composite index on table_record_revisions(table_id, id DESC) for table-level revision feeds

DROP INDEX CONCURRENTLY IF EXISTS idx_conv_messages_seq;
DROP INDEX CONCURRENTLY IF EXISTS idx_document_chunks_space;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tr_space_updated_active
    ON table_records (space_id, updated_at DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tr_search_tsv_gin
    ON table_records USING gin (
        (jsonb_to_tsvector('simple', data, '["string", "numeric", "boolean"]') ||
         jsonb_to_tsvector('simple', computed, '["string", "numeric", "boolean"]'))
    )
    WHERE deleted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_table_record_revisions_table
    ON table_record_revisions (table_id, id DESC);
