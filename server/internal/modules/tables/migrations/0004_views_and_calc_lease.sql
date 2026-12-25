-- 0004_views_and_calc_lease.sql: Expand table_views_kind_check with gantt & dashboard,
-- and add locked_until lease column on table_calc_jobs for zombie CalcWorker job recovery.
-- Owned exclusively by internal/modules/tables. Strictly idempotent Expand-only DDL.
-- fdbase:risk=safe

-- 1. Expand table_views_kind_check to support all 7 canonical view kinds.
DO $$
BEGIN
    ALTER TABLE table_views DROP CONSTRAINT IF EXISTS table_views_kind_check;
    ALTER TABLE table_views
        ADD CONSTRAINT table_views_kind_check
        CHECK (kind IN ('grid', 'kanban', 'calendar', 'gallery', 'form', 'gantt', 'dashboard'));
END $$;

-- 2. Add lease deadline column on table_calc_jobs for CalcWorker crash/timeout recovery.
ALTER TABLE table_calc_jobs
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_table_calc_jobs_running_lease
    ON table_calc_jobs (locked_until)
    WHERE status = 'running';
