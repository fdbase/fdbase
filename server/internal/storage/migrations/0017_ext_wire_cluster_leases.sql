-- 0017_ext_wire_cluster_leases.sql
-- Multi-replica HA Wire v2 cluster routing leases & persistent plugin approval ownership
-- (stored in isolated Layer-2 system schema `fdbase_ext`).

CREATE SCHEMA IF NOT EXISTS fdbase_ext;

CREATE TABLE IF NOT EXISTS fdbase_ext.ext_wire_leases (
    plugin_slug    TEXT PRIMARY KEY,
    owner_node_id  TEXT NOT NULL,
    peer_url       TEXT NOT NULL DEFAULT '',
    reg_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    tools_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    healthy        BOOLEAN NOT NULL DEFAULT TRUE,
    lease_until    TIMESTAMPTZ NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ext_wire_leases_owner_until
    ON fdbase_ext.ext_wire_leases (owner_node_id, lease_until);

CREATE TABLE IF NOT EXISTS fdbase_ext.ext_wire_approval_owners (
    approval_id    TEXT PRIMARY KEY,
    plugin_slug    TEXT NOT NULL,
    org_id         TEXT NOT NULL DEFAULT '',
    kind           TEXT NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ext_wire_approval_owners_slug
    ON fdbase_ext.ext_wire_approval_owners (plugin_slug);
