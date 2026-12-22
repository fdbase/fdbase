-- mod-git-kb isolated module migration (0001)
-- Creates 3 extension-owned tables in the module_schema_migrations(module_slug='git-kb') namespace.
-- ZERO ALTER TABLE on microkernel document_chunks (pure polymorphic fdb:// URI storage).

-- 1) Repository bindings: credentials and webhook secrets are encrypted with row-level AAD
--    and never exposed to Agent sandboxes or API responses.
CREATE TABLE IF NOT EXISTS git_repositories (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug               TEXT NOT NULL,
    name               TEXT NOT NULL,
    provider           TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitee', 'generic')),
    remote_url         TEXT NOT NULL,
    auth_mode          TEXT NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('pat', 'oauth_app', 'deploy_key', 'none')),
    auth_enc           TEXT,
    webhook_secret_enc TEXT,
    tracked_refs       JSONB NOT NULL DEFAULT '["main"]'::jsonb,
    path_filters       JSONB NOT NULL DEFAULT '{"include":["**"],"exclude":[]}'::jsonb,
    index_policy       JSONB NOT NULL DEFAULT '{"depth":1,"docs":true,"code":true,"issues":true,"comments":false,"max_file_bytes":1048576,"embedding_alias":"embedding"}'::jsonb,
    sync_mode          TEXT NOT NULL DEFAULT 'webhook_poll' CHECK (sync_mode IN ('webhook_poll', 'manual')),
    status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'ready', 'error', 'paused')),
    last_synced_commit TEXT,
    last_synced_at     TIMESTAMPTZ,
    last_error         TEXT,
    storage_bytes      BIGINT NOT NULL DEFAULT 0,
    quota_bytes        BIGINT NOT NULL DEFAULT 536870912,
    created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug),
    CHECK (auth_mode = 'none' OR auth_enc IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_git_repositories_space
    ON git_repositories (space_id, status);

-- 2) Sync run audit trail: shared by initial/webhook/poll/manual triggers.
CREATE TABLE IF NOT EXISTS git_sync_runs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL,
    repo_id     UUID NOT NULL REFERENCES git_repositories(id) ON DELETE CASCADE,
    trigger     TEXT NOT NULL CHECK (trigger IN ('initial', 'webhook', 'poll', 'manual')),
    ref         TEXT NOT NULL,
    before_sha  TEXT,
    after_sha   TEXT,
    status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
    stats       JSONB NOT NULL DEFAULT '{}'::jsonb,
    error       TEXT,
    started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_git_sync_runs_repo_time
    ON git_sync_runs (repo_id, started_at DESC);

-- 3) Issue read-only mirror: body indexed into polymorphic document_chunks; meta stores mentions/commits/PR links.
CREATE TABLE IF NOT EXISTS git_issues (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL,
    repo_id           UUID NOT NULL REFERENCES git_repositories(id) ON DELETE CASCADE,
    number            INT NOT NULL,
    external_id       TEXT,
    title             TEXT NOT NULL,
    body_md           TEXT NOT NULL DEFAULT '',
    state             TEXT NOT NULL CHECK (state IN ('open', 'closed')),
    labels            TEXT[] NOT NULL DEFAULT '{}',
    assignee_external TEXT,
    author_external   TEXT,
    url               TEXT,
    meta              JSONB NOT NULL DEFAULT '{}'::jsonb,
    opened_at         TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    synced_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (repo_id, number)
);

CREATE INDEX IF NOT EXISTS idx_git_issues_meta_gin
    ON git_issues USING gin (meta jsonb_path_ops);

CREATE INDEX IF NOT EXISTS idx_git_issues_repo_state
    ON git_issues (repo_id, state, updated_at DESC);
