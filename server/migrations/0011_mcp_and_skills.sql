-- 0011_mcp_and_skills.sql
-- Bidirectional MCP servers (with 3-failure 1h circuit breaker) and Space SKILL.md capsules.
-- Pure PostgreSQL 17, expand-only and idempotent.

CREATE TABLE IF NOT EXISTS mcp_servers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
    endpoint_url TEXT,
    command TEXT,
    args_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    headers_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    allow_private BOOLEAN NOT NULL DEFAULT FALSE,
    consecutive_failures INT NOT NULL DEFAULT 0,
    circuit_open_until TIMESTAMPTZ,
    last_error TEXT,
    last_healthy_at TIMESTAMPTZ,
    discovered_tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_org_space
    ON mcp_servers (org_id, space_id, created_at DESC);

CREATE TABLE IF NOT EXISTS space_skills (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_md TEXT NOT NULL,
    triggers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    scan_status TEXT NOT NULL DEFAULT 'safe' CHECK (scan_status IN ('safe', 'blocked')),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_space_skills_org_space
    ON space_skills (org_id, space_id, enabled);
