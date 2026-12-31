-- 0023_memory_hub.sql
-- ADR-0002 Step 3: MemoryHub narrow-waist contract for pluggable memory.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS memory_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL DEFAULT 'builtin.space',
    strategy_skill_slug TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'fact' CHECK (kind IN ('fact', 'preference', 'decision', 'procedure', 'episode')),
    content TEXT NOT NULL,
    source_uri TEXT NOT NULL,
    source_label TEXT NOT NULL DEFAULT '',
    tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    forgotten_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS memory_provider_bindings (
    space_id UUID PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    active_driver TEXT NOT NULL DEFAULT 'builtin.space' CHECK (active_driver IN ('builtin.space', 'mcp')),
    mcp_server_id UUID,
    strategy_skill_slug TEXT NOT NULL DEFAULT '',
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_org_space_created
    ON memory_entries (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_entries_tags_gin
    ON memory_entries USING GIN (tags_json);

CREATE INDEX IF NOT EXISTS idx_memory_entries_content_fts
    ON memory_entries USING GIN (to_tsvector('simple', content));

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 23),
    updated_at = now()
WHERE id = 1;
