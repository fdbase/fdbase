-- 0017_gitkb.sql
-- Git Knowledge Base (`core.gitkb`) repository bindings, sync run audit logs,
-- and deterministic file-to-document mappings.
-- Strictly owns only `gitkb_*` tables with zero cross-module foreign keys.
-- Idempotent, expand-only.

CREATE TABLE IF NOT EXISTS gitkb_repos (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    remote_url TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    path_prefix TEXT NOT NULL DEFAULT '',
    auth_kind TEXT NOT NULL DEFAULT 'none'
        CHECK (auth_kind IN ('none', 'pat', 'ssh_key')),
    credential_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    credential_fingerprint TEXT,
    allow_ssh BOOLEAN NOT NULL DEFAULT FALSE,
    require_push_approval BOOLEAN NOT NULL DEFAULT FALSE,
    auto_rag_sync BOOLEAN NOT NULL DEFAULT TRUE,
    last_synced_commit TEXT,
    last_sync_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (last_sync_status IN ('idle', 'succeeded', 'conflict', 'failed', 'pending_approval')),
    last_sync_error TEXT,
    last_synced_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, space_id)
);

CREATE INDEX IF NOT EXISTS idx_gitkb_repos_org_updated
    ON gitkb_repos (org_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gitkb_sync_runs (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    repo_id UUID NOT NULL REFERENCES gitkb_repos(id) ON DELETE CASCADE,
    direction TEXT NOT NULL
        CHECK (direction IN ('pull', 'push')),
    status TEXT NOT NULL
        CHECK (status IN ('idle', 'succeeded', 'conflict', 'failed', 'pending_approval')),
    commit_before TEXT,
    commit_after TEXT,
    files_added INTEGER NOT NULL DEFAULT 0,
    files_updated INTEGER NOT NULL DEFAULT 0,
    files_deleted INTEGER NOT NULL DEFAULT 0,
    conflict_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    message TEXT,
    approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
    triggered_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_gitkb_sync_runs_org_space_created
    ON gitkb_sync_runs (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gitkb_sync_runs_repo_created
    ON gitkb_sync_runs (repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS gitkb_file_mappings (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    repo_id UUID NOT NULL REFERENCES gitkb_repos(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    kb_doc_id UUID NOT NULL,
    content_sha256 TEXT NOT NULL,
    last_commit_sha TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (repo_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_gitkb_file_mappings_org_space
    ON gitkb_file_mappings (org_id, space_id);

CREATE INDEX IF NOT EXISTS idx_gitkb_file_mappings_repo_doc
    ON gitkb_file_mappings (repo_id, kb_doc_id);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 17),
    updated_at = now()
WHERE id = 1;
