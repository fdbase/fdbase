-- 0015_collab.sql
-- Anchored collaboration annotation threads, comments, @mentions, and space-scoped presence
-- over `fdb://` resources. Pure standard PostgreSQL 17, idempotent, expand-only.

CREATE TABLE IF NOT EXISTS collab_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    target_uri TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'resolved')),
    anchor_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by_name TEXT NOT NULL DEFAULT '',
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_collab_threads_org_space_target_updated
    ON collab_threads (org_id, space_id, target_uri, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_collab_threads_org_space_status
    ON collab_threads (org_id, space_id, status);

CREATE TABLE IF NOT EXISTS collab_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID NOT NULL REFERENCES collab_threads(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    author_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    author_name TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    mentions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_collab_comments_thread_created
    ON collab_comments (thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_collab_comments_org_space
    ON collab_comments (org_id, space_id);

CREATE TABLE IF NOT EXISTS collab_presence (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL DEFAULT '',
    target_uri TEXT NOT NULL,
    cursor_label TEXT,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (space_id, user_id, target_uri)
);

CREATE INDEX IF NOT EXISTS idx_collab_presence_org_space_seen
    ON collab_presence (org_id, space_id, last_seen_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 15),
    updated_at = now()
WHERE id = 1;
