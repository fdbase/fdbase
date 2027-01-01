-- 0031_bot_triggers_reliability.sql
-- Adds IANA timezone scheduling, quiet (pass) folding, progress_note, setup_wait,
-- and side-effect-aware tiered retry columns to `bot_triggers` and `bot_trigger_runs` (C7).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE bot_triggers
    ADD COLUMN IF NOT EXISTS time_zone TEXT NOT NULL DEFAULT 'UTC',
    ADD COLUMN IF NOT EXISTS quiet_pass_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS progress_note TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS setup_wait_reason TEXT,
    ADD COLUMN IF NOT EXISTS retry_attempt SMALLINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS retry_not_before TIMESTAMPTZ;

ALTER TABLE bot_triggers
    DROP CONSTRAINT IF EXISTS bot_triggers_last_status_check;

ALTER TABLE bot_triggers
    ADD CONSTRAINT bot_triggers_last_status_check
    CHECK (last_status IN ('idle', 'running', 'succeeded', 'failed', 'passed', 'setup_wait'));

ALTER TABLE bot_trigger_runs
    ADD COLUMN IF NOT EXISTS acted BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE bot_trigger_runs
    DROP CONSTRAINT IF EXISTS bot_trigger_runs_status_check;

ALTER TABLE bot_trigger_runs
    ADD CONSTRAINT bot_trigger_runs_status_check
    CHECK (status IN ('running', 'succeeded', 'failed', 'passed', 'setup_wait'));

CREATE INDEX IF NOT EXISTS idx_bot_triggers_retry_due
    ON bot_triggers (enabled, retry_not_before)
    WHERE enabled = TRUE AND retry_not_before IS NOT NULL;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 31),
    updated_at = NOW()
WHERE id = 1;
