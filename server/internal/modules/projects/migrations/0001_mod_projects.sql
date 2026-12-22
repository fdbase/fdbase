-- mod-projects: Official Independent Optional Module Schema (4 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='projects').
-- Microkernel tables (organizations, spaces, users) are only referenced unidirectionally.

CREATE TABLE IF NOT EXISTS projects (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug           TEXT NOT NULL,
    name           TEXT NOT NULL,
    brief_md       TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'paused', 'archived')),
    visibility     TEXT NOT NULL DEFAULT 'space'
                   CHECK (visibility IN ('space', 'private')),
    owner_id       UUID REFERENCES users(id) ON DELETE SET NULL,
    context_policy JSONB NOT NULL DEFAULT '{"budget_tokens":32000,"recency_days":90,"sections":{"brief":0.08,"decisions":0.18,"constraints":0.10,"glossary":0.05,"sources":0.34,"sessions":0.15,"tasks":0.10}}'::jsonb,
    memory_version INT NOT NULL DEFAULT 0 CHECK (memory_version >= 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_projects_space_status
    ON projects (space_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_org_space
    ON projects (org_id, space_id);

-- Private project members; effective permission = space_grants ∩ project_members.
CREATE TABLE IF NOT EXISTS project_members (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL DEFAULT 'viewer'
               CHECK (role IN ('owner', 'editor', 'viewer')),
    added_by   UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user
    ON project_members (user_id, project_id);

-- Loosely-coupled polymorphic resource links via global fdb:// or https:// URIs.
CREATE TABLE IF NOT EXISTS project_links (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id   UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    target_uri TEXT NOT NULL
               CHECK (target_uri LIKE 'fdb://%' OR target_uri LIKE 'https://%'),
    relation   TEXT NOT NULL DEFAULT 'source'
               CHECK (relation IN ('source', 'deliverable', 'decision', 'reference', 'task', 'stakeholder')),
    pinned     BOOLEAN NOT NULL DEFAULT false,
    weight     REAL NOT NULL DEFAULT 1.0 CHECK (weight >= 0),
    note       TEXT NOT NULL DEFAULT '',
    added_by   UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, target_uri)
);

CREATE INDEX IF NOT EXISTS idx_project_links_project
    ON project_links (project_id, pinned DESC, weight DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_links_target_uri
    ON project_links (target_uri);

-- Structured project memory with propose -> Diff -> approve -> supersede governance
-- and automatic stale marking when referenced source URIs change.
CREATE TABLE IF NOT EXISTS project_memory (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL
                  CHECK (kind IN ('decision', 'constraint', 'fact', 'glossary', 'stakeholder', 'lesson', 'open_question')),
    title         TEXT NOT NULL,
    content_md    TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'proposed'
                  CHECK (status IN ('proposed', 'active', 'superseded', 'rejected', 'archived')),
    authority     TEXT NOT NULL DEFAULT 'agent'
                  CHECK (authority IN ('human', 'agent', 'inferred')),
    confidence    REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
    source_links  JSONB NOT NULL DEFAULT '[]'::jsonb,
    supersedes_id UUID REFERENCES project_memory(id) ON DELETE SET NULL,
    version       INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    stale         BOOLEAN NOT NULL DEFAULT false,
    stale_reason  TEXT NOT NULL DEFAULT '',
    search_tokens TSVECTOR NOT NULL DEFAULT ''::tsvector,
    proposed_by   UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_by   UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_at   TIMESTAMPTZ,
    expires_at    TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_project_memory_gin
    ON project_memory USING gin (search_tokens);
CREATE INDEX IF NOT EXISTS idx_project_memory_sources
    ON project_memory USING gin (source_links jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_project_memory_active
    ON project_memory (project_id, status, kind) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_project_memory_expiry
    ON project_memory (expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_project_memory_project_status
    ON project_memory (project_id, status, updated_at DESC);
