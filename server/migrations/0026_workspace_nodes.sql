-- 0026_workspace_nodes.sql
-- ADR-0005 Phase 1: Unified Knowledge Workspace (`core.workspace`) thin tree skeleton.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract, zero cross-module foreign keys.

CREATE TABLE IF NOT EXISTS workspace_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id UUID NULL REFERENCES workspace_nodes(id) ON DELETE SET NULL,
    position DOUBLE PRECISION NOT NULL DEFAULT 0,
    provider_plugin TEXT NOT NULL,
    node_kind TEXT NOT NULL,
    target_uri TEXT NOT NULL,
    title_cache TEXT NOT NULL DEFAULT '',
    icon TEXT,
    is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
    archived_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_nodes_space_target_uri_active
    ON workspace_nodes (space_id, target_uri)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_nodes_org_space_tree
    ON workspace_nodes (org_id, space_id, parent_id, position)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_nodes_parent_active
    ON workspace_nodes (parent_id)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workspace_nodes_space_provider_kind
    ON workspace_nodes (space_id, provider_plugin, node_kind)
    WHERE archived_at IS NULL;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 26),
    updated_at = now()
WHERE id = 1;
