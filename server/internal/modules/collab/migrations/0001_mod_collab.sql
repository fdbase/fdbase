-- mod-collab: Official Independent Optional Module Schema (3 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='collab').
-- All resource links and comment anchors rely on global fdb:// URIs with zero cross-module FKs.

CREATE TABLE IF NOT EXISTS space_file_links (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id   UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    from_uri   TEXT NOT NULL CHECK (from_uri LIKE 'fdb://%'),
    to_uri     TEXT NOT NULL CHECK (to_uri LIKE 'fdb://%'),
    relation   TEXT NOT NULL DEFAULT 'references',
    weight     REAL NOT NULL DEFAULT 1.0 CHECK (weight >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, from_uri, to_uri, relation)
);

CREATE INDEX IF NOT EXISTS idx_space_file_links_from
    ON space_file_links (space_id, from_uri);
CREATE INDEX IF NOT EXISTS idx_space_file_links_to
    ON space_file_links (space_id, to_uri);

CREATE TABLE IF NOT EXISTS comments (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id    UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    target_uri  TEXT NOT NULL CHECK (target_uri LIKE 'fdb://%'),
    anchor_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    author_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    body        TEXT NOT NULL,
    mentions    UUID[] NOT NULL DEFAULT '{}',
    resolved_at TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_comments_space_target
    ON comments (space_id, target_uri, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_comments_org_mentions
    ON comments USING gin (mentions);

CREATE TABLE IF NOT EXISTS dashboard_widgets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    layout_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    position    INT NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dashboard_widgets_user
    ON dashboard_widgets (org_id, user_id, position ASC, created_at ASC);
