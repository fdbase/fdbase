-- FDBox Microkernel Multi-Dimensional Tables Schema (7 kernel tables + 3 IMMUTABLE SQL functions)
-- Provides LZ4-compressed dual JSONB storage, revision-based batch undo,
-- bidirectional record links, concurrent atomic auto_number sequences, and
-- pure SQL IMMUTABLE cast helpers safe for CONCURRENTLY partial B-Tree expression indexes.

-- ============================================================================
-- 1. Pure SQL IMMUTABLE Safe Cast Helpers (for expression indexes)
-- ============================================================================

CREATE OR REPLACE FUNCTION fdbox_jsonb_num(v jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'number' AND length(v #>> '{}') <= 64
             AND (v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)([eE][+-]?[0-9]{1,3})?$'
            THEN (v #>> '{}')::numeric
        WHEN jsonb_typeof(v) = 'string' AND length(trim(v #>> '{}')) BETWEEN 1 AND 64
             AND trim(v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)$'
            THEN trim(v #>> '{}')::numeric
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION fdbox_jsonb_text(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN jsonb_typeof(v) IN ('string', 'number', 'boolean') THEN left(v #>> '{}', 512) ELSE NULL END;
$$;

CREATE OR REPLACE FUNCTION fdbox_jsonb_iso_utc(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'string'
             AND (v #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z)?$'
            THEN v #>> '{}'
        ELSE NULL
    END;
$$;

-- ============================================================================
-- 2. Multi-Dimensional Table Kernel Tables (7 tables)
--    tables, table_fields, table_views, table_records,
--    table_record_revisions, table_record_links, table_sequences
-- ============================================================================

-- 2.1 tables
CREATE TABLE IF NOT EXISTS tables (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id             UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug                 TEXT NOT NULL,
    name                 TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    primary_field_id     UUID,
    approval_lock_fields TEXT[] NOT NULL DEFAULT '{}',
    created_by           UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_tables_space ON tables (space_id);

-- 2.2 table_fields
CREATE TABLE IF NOT EXISTS table_fields (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id        UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    field_key       TEXT NOT NULL,
    name            TEXT NOT NULL,
    type            TEXT NOT NULL CHECK (length(trim(type)) > 0),
    ai_block_preset TEXT,
    options         JSONB NOT NULL DEFAULT '{}'::jsonb,
    position        INT NOT NULL DEFAULT 0,
    indexed         BOOLEAN NOT NULL DEFAULT false,
    sensitive       BOOLEAN NOT NULL DEFAULT false,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (table_id, field_key)
);
CREATE INDEX IF NOT EXISTS idx_table_fields_table_pos
    ON table_fields (table_id, position);

-- 2.3 table_views
CREATE TABLE IF NOT EXISTS table_views (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id   UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('grid', 'kanban', 'calendar', 'form')),
    config     JSONB NOT NULL DEFAULT '{}'::jsonb,
    position   INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_table_views_table_pos
    ON table_views (table_id, position);

-- 2.4 table_records (LZ4 dual JSONB + cell_sources + autovacuum tuning)
CREATE TABLE IF NOT EXISTS table_records (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id        UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    auto_number     BIGINT NOT NULL,
    data            JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    computed        JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    cell_sources    JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    recalc_status   TEXT NOT NULL DEFAULT 'idle' CHECK (recalc_status IN ('idle', 'calculating')),
    data_version    INT NOT NULL DEFAULT 1,
    locked          BOOLEAN NOT NULL DEFAULT false,
    created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by_type TEXT NOT NULL DEFAULT 'user' CHECK (updated_by_type IN ('user', 'agent', 'workflow', 'import', 'system')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at      TIMESTAMPTZ,
    UNIQUE (table_id, auto_number)
) WITH (autovacuum_vacuum_scale_factor = 0.05);

CREATE INDEX IF NOT EXISTS idx_tr_data_gin
    ON table_records USING gin (data jsonb_path_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tr_table_active
    ON table_records (table_id, auto_number DESC)
    WHERE deleted_at IS NULL;

-- 2.5 table_record_revisions (supports batch_id / run_id one-click Undo)
CREATE TABLE IF NOT EXISTS table_record_revisions (
    id           BIGSERIAL PRIMARY KEY,
    table_id     UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    record_id    UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    batch_id     UUID,
    run_id       UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    data_version INT NOT NULL,
    before_diff  JSONB NOT NULL DEFAULT '{}'::jsonb,
    after_diff   JSONB NOT NULL DEFAULT '{}'::jsonb,
    actor_type   TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'workflow', 'import')),
    actor_id     TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_table_record_revisions_record
    ON table_record_revisions (record_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_table_record_revisions_batch
    ON table_record_revisions (batch_id)
    WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_table_record_revisions_run
    ON table_record_revisions (run_id)
    WHERE run_id IS NOT NULL;

-- 2.6 table_record_links (bidirectional relation source of truth)
CREATE TABLE IF NOT EXISTS table_record_links (
    field_id       UUID NOT NULL REFERENCES table_fields(id) ON DELETE CASCADE,
    from_record_id UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    to_record_id   UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    from_table_id  UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    to_table_id    UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    position       INT NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (field_id, from_record_id, to_record_id)
);
CREATE INDEX IF NOT EXISTS idx_table_record_links_to
    ON table_record_links (to_table_id, to_record_id);
CREATE INDEX IF NOT EXISTS idx_table_record_links_from
    ON table_record_links (from_table_id, from_record_id, field_id, position);

-- 2.7 table_sequences (concurrent atomic auto_number allocator)
CREATE TABLE IF NOT EXISTS table_sequences (
    table_id   UUID PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
    last_value BIGINT NOT NULL DEFAULT 0
);
