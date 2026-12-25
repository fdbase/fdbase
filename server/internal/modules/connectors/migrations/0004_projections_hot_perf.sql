-- 0003_projections_hot_perf.sql
-- HOT-friendly storage tuning and scoped partial GIN indexing for connector_projections.
-- 1) Reserve 15% free space per heap page (fillfactor = 85) and tighten autovacuum scale factor
--    to maximize PostgreSQL 17 Heap-Only Tuple (HOT) updates and keep bloat bounded.
ALTER TABLE connector_projections
    SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);

-- 2) Ensure payload_jsonb uses EXTENDED TOAST storage and LZ4 compression where supported by PG17.
ALTER TABLE connector_projections
    ALTER COLUMN payload_jsonb SET STORAGE EXTENDED;

DO $$
BEGIN
    ALTER TABLE connector_projections
        ALTER COLUMN payload_jsonb SET COMPRESSION lz4;
EXCEPTION
    WHEN feature_not_supported THEN
        -- Gracefully retain server default TOAST compression if PG was built without --with-lz4.
        NULL;
END $$;

-- 3) Replace unscoped global GIN index with an active-only partial GIN index (WHERE deleted_at IS NULL)
--    with a bounded pending list (8 MB) to slash index bloat and write amplification on tombstones.
DROP INDEX IF EXISTS idx_connector_projections_payload_gin;
CREATE INDEX IF NOT EXISTS idx_connector_projections_payload_gin_active
    ON connector_projections USING GIN (payload_jsonb jsonb_path_ops)
    WITH (gin_pending_list_limit = 8192)
    WHERE deleted_at IS NULL;

-- 4) Drop HOT-blocking synced_at index (last_synced_at watermark lives on connector_sources /
--    connector_sync_runs; projection scans use idx_connector_projections_space_lookup and the
--    UNIQUE (connector_id, source_table, source_pk) keyset index).
DROP INDEX IF EXISTS idx_connector_projections_synced;
