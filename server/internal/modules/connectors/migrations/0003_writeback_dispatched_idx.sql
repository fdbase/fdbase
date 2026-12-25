-- 0002_writeback_dispatched_idx.sql
-- Additive partial index accelerating stale dispatched writeback recovery scans in claimDueWritebacks.
CREATE INDEX IF NOT EXISTS idx_connector_writeback_dispatched_stale
    ON connector_writeback_outbox (updated_at)
    WHERE status = 'dispatched';
