-- 0024_bots.sql
-- ADR-0001 Phase 2 & 3: Toggleable Core Plugin `core.bots` (`fdbase-mod-bots`)
-- Named Bots, Phase 3 Bot x Plugin RBAC Matrix, Persistent Threads & Messages (?since_rev),
-- and Built-in `team` MCP collaborative tasks.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS bots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    avatar_emoji TEXT,
    system_prompt TEXT NOT NULL DEFAULT '',
    harness_engine TEXT NOT NULL DEFAULT 'react',
    model TEXT,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (space_id, slug)
);

CREATE TABLE IF NOT EXISTS bot_plugin_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    bot_id UUID NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    plugin_driver TEXT NOT NULL,
    allowed_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
    required_role TEXT NOT NULL DEFAULT 'member',
    hitl_required BOOLEAN NOT NULL DEFAULT TRUE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (bot_id, plugin_id)
);

CREATE TABLE IF NOT EXISTS bot_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    participant_bot_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    summarizer_bot_id UUID REFERENCES bots(id) ON DELETE SET NULL,
    rev BIGINT NOT NULL DEFAULT 1,
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_thread_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    thread_id UUID NOT NULL REFERENCES bot_threads(id) ON DELETE CASCADE,
    sender_type TEXT NOT NULL,
    sender_user_id UUID,
    sender_bot_id UUID REFERENCES bots(id) ON DELETE SET NULL,
    content TEXT NOT NULL,
    mentioned_bot_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_summary BOOLEAN NOT NULL DEFAULT FALSE,
    rev BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_team_tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    thread_id UUID REFERENCES bot_threads(id) ON DELETE SET NULL,
    from_bot_id UUID REFERENCES bots(id) ON DELETE SET NULL,
    to_bot_id UUID NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending',
    result_text TEXT,
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bots_org_space
    ON bots (org_id, space_id);

CREATE INDEX IF NOT EXISTS idx_bot_plugin_bindings_bot
    ON bot_plugin_bindings (bot_id);

CREATE INDEX IF NOT EXISTS idx_bot_threads_org_space
    ON bot_threads (org_id, space_id);

CREATE INDEX IF NOT EXISTS idx_bot_thread_messages_thread_rev
    ON bot_thread_messages (thread_id, rev);

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_org_space
    ON bot_team_tasks (org_id, space_id);

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_to_bot
    ON bot_team_tasks (to_bot_id);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 24),
    updated_at = NOW()
WHERE id = 1;
