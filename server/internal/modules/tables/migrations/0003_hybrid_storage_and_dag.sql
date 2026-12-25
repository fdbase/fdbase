-- 0003_hybrid_storage_and_dag.sql: Hybrid Tier-1/Tier-2 storage, sparse provenance sidecar,
-- persistent formula/link DAG, PG17 SKIP LOCKED async calc queue, public forms, and dedicated schemas.
-- Owned exclusively by internal/modules/tables. Strictly idempotent Expand-only DDL.
-- fdbase:risk=safe

-- 1. Expand `tables` with hybrid storage tier, backing mode, and opt-in readonly view toggle.
ALTER TABLE tables
    ADD COLUMN IF NOT EXISTS storage_tier TEXT NOT NULL DEFAULT 'jsonb',
    ADD COLUMN IF NOT EXISTS backing_mode TEXT NOT NULL DEFAULT 'native_table',
    ADD COLUMN IF NOT EXISTS readonly_view_enabled BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'tables'::regclass AND conname = 'tables_storage_tier_check'
    ) THEN
        ALTER TABLE tables
            ADD CONSTRAINT tables_storage_tier_check
            CHECK (storage_tier IN ('jsonb', 'physical'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'tables'::regclass AND conname = 'tables_backing_mode_check'
    ) THEN
        ALTER TABLE tables
            ADD CONSTRAINT tables_backing_mode_check
            CHECK (backing_mode IN ('native_table', 'external_projection'));
    END IF;
END $$;

-- 2. Expand `table_fields` with physical column pointer and compiled SQL pushdown expression.
ALTER TABLE table_fields
    ADD COLUMN IF NOT EXISTS physical_col TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS sql_expr TEXT NOT NULL DEFAULT '';

-- 3. Soften row-level physical FKs pointing to table_records(id) on table_record_revisions and
-- table_record_links while strictly preserving table-level ON DELETE CASCADE FKs to tables(id).
-- This allows Tier-2 physical tables to share revisions/links and guarantees Tier-1 -> Tier-2
-- hot promotion cleanup never cascades deletions of historical revisions or cross-table links.
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT rel.relname AS tbl_name, c.conname
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_class ref ON ref.oid = c.confrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = current_schema()
          AND rel.relname IN ('table_record_revisions', 'table_record_links')
          AND c.contype = 'f'
          AND ref.relname = 'table_records'
    LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', r.tbl_name, r.conname);
    END LOOP;
END $$;

-- 4. New static table: sparse cell-level provenance sidecar (eliminates main-row JSONB bloat).
CREATE TABLE IF NOT EXISTS table_cell_provenance (
    table_id   UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    record_id  UUID NOT NULL,
    field_key  TEXT NOT NULL,
    source_json JSONB NOT NULL,
    confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
    run_id     UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (table_id, record_id, field_key)
);

CREATE INDEX IF NOT EXISTS idx_table_cell_provenance_run
    ON table_cell_provenance (run_id)
    WHERE run_id IS NOT NULL;

-- 5. New static table: persistent field dependency DAG (same-row, cross-table links, rollups, AI).
CREATE TABLE IF NOT EXISTS table_field_deps (
    table_id            UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    field_key           TEXT NOT NULL,
    depends_on_table_id UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    depends_on_field_key TEXT NOT NULL,
    edge_type           TEXT NOT NULL CHECK (edge_type IN ('same_row', 'via_link', 'conditional_rollup', 'ai_input')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (table_id, field_key, depends_on_table_id, depends_on_field_key)
);

CREATE INDEX IF NOT EXISTS idx_table_field_deps_upstream
    ON table_field_deps (depends_on_table_id, depends_on_field_key);

-- 6. New static table: PG17 SKIP LOCKED async recalculation job queue with bounded write coalescing.
CREATE TABLE IF NOT EXISTS table_calc_jobs (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id         UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    field_key        TEXT NOT NULL,
    dirty_record_ids UUID[] NOT NULL DEFAULT '{}',
    full_table_scan  BOOLEAN NOT NULL DEFAULT false,
    hop_count        INT NOT NULL DEFAULT 0,
    status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
    available_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    attempts         INT NOT NULL DEFAULT 0,
    last_error       TEXT NOT NULL DEFAULT '',
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_table_calc_jobs_pending_unique
    ON table_calc_jobs (table_id, field_key)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_table_calc_jobs_schedule
    ON table_calc_jobs (status, available_at);

-- 7. New static table: anonymous public form definitions (strictly isolated from authenticated tables).
CREATE TABLE IF NOT EXISTS table_public_forms (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id           UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    view_id            UUID REFERENCES table_views(id) ON DELETE SET NULL,
    public_token       TEXT NOT NULL UNIQUE,
    enabled            BOOLEAN NOT NULL DEFAULT true,
    title              TEXT NOT NULL DEFAULT '',
    description        TEXT NOT NULL DEFAULT '',
    config             JSONB NOT NULL DEFAULT '{}'::jsonb,
    rate_limit_per_min INT NOT NULL DEFAULT 30,
    created_by         UUID,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_table_public_forms_table
    ON table_public_forms (table_id);

-- 8. Covering index on table_record_links for precise dirty-row pruning without heap fetches.
CREATE INDEX IF NOT EXISTS idx_table_record_links_to_cover
    ON table_record_links (to_table_id, to_record_id, field_id)
    INCLUDE (from_record_id);

-- 9. Drop ineffective global 'simple' FTS GIN index to eliminate dual-GIN write amplification.
DROP INDEX IF EXISTS idx_tr_search_tsv_gin;

-- 10. Dedicated schemas exclusively owned by internal/modules/tables for Tier-2 physical tables
-- and opt-in restricted readonly BI views.
CREATE SCHEMA IF NOT EXISTS mod_tables_data;
CREATE SCHEMA IF NOT EXISTS mod_tables_views;
