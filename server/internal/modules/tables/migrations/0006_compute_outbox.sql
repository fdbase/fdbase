-- 0006_compute_outbox.sql: Transactional writeback outbox table (FOR UPDATE SKIP LOCKED + lease + idempotency_key)
-- and PG17 transactional LISTEN/NOTIFY wakeup triggers for table_calc_jobs and table_writeback_outbox.
-- Owned exclusively by internal/modules/tables. Strictly idempotent Expand-only DDL.
-- fdbase:risk=safe

-- 1. Transactional Outbox for external_projection writebacks (atomically written in the same PG tx
-- as approved local mutations + staged batch consumption, eliminating lost writebacks and duplicate inserts).
CREATE TABLE IF NOT EXISTS table_writeback_outbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id        UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    batch_id        UUID NOT NULL,
    connector_slug  TEXT NOT NULL,
    payload_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts        INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5,
    locked_until    TIMESTAMPTZ,
    available_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    idempotency_key TEXT NOT NULL UNIQUE,
    last_error      TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_table_writeback_outbox_pending
    ON table_writeback_outbox (available_at ASC, created_at ASC)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_table_writeback_outbox_lease
    ON table_writeback_outbox (locked_until)
    WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_table_writeback_outbox_table_batch
    ON table_writeback_outbox (table_id, batch_id);

-- 2. PG17 zero-latency event wakeup trigger on table_calc_jobs:
-- Any EnqueueCalcJob (or requeue) committing a pending job atomically emits pg_notify('fdbase_calc_wakeup', table_id).
CREATE OR REPLACE FUNCTION fdbase_notify_calc_job_wakeup() RETURNS trigger AS $$
BEGIN
    IF NEW.status = 'pending' THEN
        PERFORM pg_notify('fdbase_calc_wakeup', NEW.table_id::text);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_table_calc_jobs_wakeup ON table_calc_jobs;
CREATE TRIGGER trg_table_calc_jobs_wakeup
    AFTER INSERT OR UPDATE ON table_calc_jobs
    FOR EACH ROW
    WHEN (NEW.status = 'pending')
    EXECUTE FUNCTION fdbase_notify_calc_job_wakeup();

-- 3. PG17 zero-latency event wakeup trigger on table_writeback_outbox for WritebackOutboxDispatcher.
CREATE OR REPLACE FUNCTION fdbase_notify_writeback_wakeup() RETURNS trigger AS $$
BEGIN
    IF NEW.status = 'pending' THEN
        PERFORM pg_notify('fdbase_writeback_wakeup', NEW.id::text);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_table_writeback_outbox_wakeup ON table_writeback_outbox;
CREATE TRIGGER trg_table_writeback_outbox_wakeup
    AFTER INSERT OR UPDATE ON table_writeback_outbox
    FOR EACH ROW
    WHEN (NEW.status = 'pending')
    EXECUTE FUNCTION fdbase_notify_writeback_wakeup();
