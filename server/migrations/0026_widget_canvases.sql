-- 0026_widget_canvases.sql
-- ADR-0004 Phase 1: Composable Widget Canvas persistence (Home Desktop & Table Dashboard views).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS widget_canvases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('home', 'table_view')),
    owner_user_id UUID NULL REFERENCES users(id) ON DELETE CASCADE,
    table_id UUID NULL REFERENCES data_tables(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    layout_json JSONB NOT NULL,
    previous_layout_json JSONB NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_widget_canvases_scope_owner_table_slug
    ON widget_canvases (
        org_id,
        space_id,
        scope_type,
        COALESCE(owner_user_id, '00000000-0000-0000-0000-000000000000'::uuid),
        COALESCE(table_id, '00000000-0000-0000-0000-000000000000'::uuid),
        slug
    );

CREATE INDEX IF NOT EXISTS idx_widget_canvases_org_space_scope
    ON widget_canvases (org_id, space_id, scope_type);

CREATE INDEX IF NOT EXISTS idx_widget_canvases_owner
    ON widget_canvases (org_id, space_id, owner_user_id);

CREATE INDEX IF NOT EXISTS idx_widget_canvases_table
    ON widget_canvases (table_id)
    WHERE table_id IS NOT NULL;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 26),
    updated_at = NOW()
WHERE id = 1;
