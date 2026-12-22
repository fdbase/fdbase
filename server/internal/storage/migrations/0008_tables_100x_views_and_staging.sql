-- FDBase Multi-Dimensional Tables 100x Enhancements
-- 1. Expands table_views.kind CHECK constraint to support 'gallery' views alongside
--    grid, kanban, calendar, and form (idempotent).
-- 2. Adds table_staged_batches for durable, HA-safe AI/bulk diff staging proposals
--    that survive server restarts and work seamlessly across multi-node deployments.

DO $$
DECLARE
    cname TEXT;
BEGIN
    FOR cname IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'table_views'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%kind%'
    LOOP
        EXECUTE format('ALTER TABLE table_views DROP CONSTRAINT %I', cname);
    END LOOP;
END $$;

ALTER TABLE table_views
    ADD CONSTRAINT table_views_kind_check
    CHECK (kind IN ('grid', 'kanban', 'calendar', 'gallery', 'form'));

CREATE TABLE IF NOT EXISTS table_staged_batches (
    id            UUID PRIMARY KEY,
    table_id      UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    space_id      UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    summary_text  TEXT NOT NULL DEFAULT '',
    extract_mode  TEXT NOT NULL DEFAULT '',
    rows_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    proposal_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
);

CREATE INDEX IF NOT EXISTS idx_table_staged_batches_table_created
    ON table_staged_batches (table_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_table_staged_batches_expires
    ON table_staged_batches (expires_at);
