-- 0043_workflows_v2.sql
-- Workflows (`core.workflows`) v2 engine expansion:
-- - Extended step kinds (tool_call, ai_prompt, http_request, delay)
-- - Deterministic step ordering (step_order)
-- - Run snapshots (workflow_version, steps_snapshot_json) & idempotency keys
-- - Schedule polling columns (next_run_at, last_run_at) & indexes
-- - Orphan run recovery index
-- Pure PostgreSQL 17, idempotent, expand-only.

DO $$
DECLARE
    con_name TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'workflow_step_runs'
          AND c.conname = 'workflow_step_runs_kind_v2_check'
    ) THEN
        FOR con_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            WHERE t.relname = 'workflow_step_runs'
              AND c.contype = 'c'
              AND pg_get_constraintdef(c.oid) ILIKE '%kind%'
        LOOP
            -- migrate-lint:allow-destructive reason: expand workflow_step_runs.kind CHECK constraint to support v2 step kinds
            EXECUTE format('ALTER TABLE workflow_step_runs DROP CONSTRAINT %I', con_name);
        END LOOP;

        ALTER TABLE workflow_step_runs
            ADD CONSTRAINT workflow_step_runs_kind_v2_check
            CHECK (kind IN (
                'compute',
                'condition',
                'write_action',
                'notify',
                'tool_call',
                'ai_prompt',
                'http_request',
                'delay'
            )) NOT VALID;

        ALTER TABLE workflow_step_runs
            VALIDATE CONSTRAINT workflow_step_runs_kind_v2_check;
    END IF;
END $$;

ALTER TABLE workflow_step_runs
    ADD COLUMN IF NOT EXISTS step_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_workflow_step_runs_run_order
    ON workflow_step_runs (run_id, step_order ASC, step_key ASC);

ALTER TABLE workflow_runs
    ADD COLUMN IF NOT EXISTS workflow_version INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS steps_snapshot_json JSONB,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_workflow_runs_idempotency
    ON workflow_runs (org_id, workflow_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_started
    ON workflow_runs (status, started_at);

ALTER TABLE workflow_definitions
    ADD COLUMN IF NOT EXISTS next_run_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_run_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_workflow_definitions_due_schedule
    ON workflow_definitions (next_run_at)
    WHERE enabled = TRUE AND trigger_kind = 'schedule' AND next_run_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_definitions_event_enabled
    ON workflow_definitions (org_id, space_id)
    WHERE enabled = TRUE AND trigger_kind = 'event';

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 43),
    updated_at = now()
WHERE id = 1;
