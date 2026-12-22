-- mod-agent-rooms (M5 official independent extension module)
-- Isolated migration namespace: module_schema_migrations(module_slug='agent-rooms')
-- Reuses microkernel conversations / conversation_participants / conversation_messages / agent_runs
-- with ZERO duplicate message tables; creates only the single extension table `agent_profiles`.

CREATE TABLE IF NOT EXISTS agent_profiles (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id       UUID REFERENCES spaces(id) ON DELETE CASCADE,
    slug           TEXT NOT NULL,
    name           TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('internal', 'external_acp', 'external_mcp', 'webhook_bot', 'service')),
    engine         TEXT NOT NULL CHECK (engine IN ('pi', 'acp:opencode', 'acp:codex', 'acp:omp', 'mcp', 'webhook')),
    model_alias    TEXT,
    persona_md     TEXT NOT NULL DEFAULT '',
    avatar_ref     TEXT,
    capabilities   JSONB NOT NULL DEFAULT '{}'::jsonb,
    tool_scope     JSONB NOT NULL DEFAULT '{}'::jsonb,
    default_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_agent_profiles_space ON agent_profiles (space_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_profiles_org ON agent_profiles (org_id, status);
