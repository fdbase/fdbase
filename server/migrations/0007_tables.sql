-- 0007_tables.sql
-- Structured multi-dimensional tables: table definitions, typed field schemas, and JSONB records.
-- Pure standard PostgreSQL 17, idempotent.
-- Expand-and-Contract: keeps schema_meta.min_compatible_version = '0.1.0' intact.

CREATE TABLE IF NOT EXISTS data_tables (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT 'table',
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE TABLE IF NOT EXISTS table_fields (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id UUID NOT NULL REFERENCES data_tables(id) ON DELETE CASCADE,
    org_id UUID NOT NULL,
    space_id UUID NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    field_type TEXT NOT NULL CHECK (
        field_type IN (
            'text',
            'number',
            'boolean',
            'date',
            'select',
            'multi_select',
            'url',
            'email'
        )
    ),
    required BOOLEAN NOT NULL DEFAULT FALSE,
    options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    position INT NOT NULL DEFAULT 0,
    width_px INT NOT NULL DEFAULT 180,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (table_id, key)
);

CREATE TABLE IF NOT EXISTS table_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id UUID NOT NULL REFERENCES data_tables(id) ON DELETE CASCADE,
    org_id UUID NOT NULL,
    space_id UUID NOT NULL,
    data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_data_tables_space_updated
    ON data_tables (space_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_tables_org_space
    ON data_tables (org_id, space_id);
CREATE INDEX IF NOT EXISTS idx_table_fields_table_pos
    ON table_fields (table_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_table_records_table_created
    ON table_records (table_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_table_records_org_space
    ON table_records (org_id, space_id);
CREATE INDEX IF NOT EXISTS idx_table_records_data_gin
    ON table_records USING GIN (data_json);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 7),
    updated_at = now()
WHERE id = 1;
