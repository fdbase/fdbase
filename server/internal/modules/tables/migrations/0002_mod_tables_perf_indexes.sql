-- fdbase:no-tx
-- fdbase:risk=safe
-- mod-tables concurrent performance indexes (extracted from historical core 0002 migration).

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
