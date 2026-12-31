-- 0019_ontology.sql
-- Ontology (`core.ontology`) Object Types, Link Types, Kinetic Action Types,
-- Object/Link instances, and Kinetic Action execution audit runs.
-- Strictly owns only `ontology_*` tables with zero cross-module foreign keys.
-- Idempotent, expand-only.

CREATE TABLE IF NOT EXISTS ontology_object_types (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    api_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    primary_key_field TEXT NOT NULL DEFAULT 'id',
    properties_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    osp_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, api_name)
);

CREATE INDEX IF NOT EXISTS idx_ontology_object_types_org_space
    ON ontology_object_types (org_id, space_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ontology_link_types (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    api_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    source_type_id UUID NOT NULL REFERENCES ontology_object_types(id) ON DELETE CASCADE,
    target_type_id UUID NOT NULL REFERENCES ontology_object_types(id) ON DELETE CASCADE,
    cardinality TEXT NOT NULL DEFAULT 'many_to_many'
        CHECK (cardinality IN ('one_to_one', 'one_to_many', 'many_to_one', 'many_to_many')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, api_name)
);

CREATE INDEX IF NOT EXISTS idx_ontology_link_types_org_space
    ON ontology_link_types (org_id, space_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ontology_action_types (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    api_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    target_type_id UUID NOT NULL REFERENCES ontology_object_types(id) ON DELETE CASCADE,
    requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
    risk_level TEXT NOT NULL DEFAULT 'high'
        CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    allowed_roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    allowed_patch_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, api_name)
);

CREATE INDEX IF NOT EXISTS idx_ontology_action_types_org_space
    ON ontology_action_types (org_id, space_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ontology_objects (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    object_type_id UUID NOT NULL REFERENCES ontology_object_types(id) ON DELETE CASCADE,
    external_key TEXT NOT NULL,
    title TEXT NOT NULL,
    owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    properties_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (object_type_id, external_key)
);

CREATE INDEX IF NOT EXISTS idx_ontology_objects_org_space_type
    ON ontology_objects (org_id, space_id, object_type_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_ontology_objects_owner
    ON ontology_objects (org_id, owner_user_id);

CREATE TABLE IF NOT EXISTS ontology_links (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    link_type_id UUID NOT NULL REFERENCES ontology_link_types(id) ON DELETE CASCADE,
    source_object_id UUID NOT NULL REFERENCES ontology_objects(id) ON DELETE CASCADE,
    target_object_id UUID NOT NULL REFERENCES ontology_objects(id) ON DELETE CASCADE,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ontology_links_org_space
    ON ontology_links (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ontology_links_source_target
    ON ontology_links (source_object_id, target_object_id);

CREATE TABLE IF NOT EXISTS ontology_action_runs (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    action_type_id UUID NOT NULL REFERENCES ontology_action_types(id) ON DELETE CASCADE,
    target_object_id UUID NOT NULL REFERENCES ontology_objects(id) ON DELETE CASCADE,
    status TEXT NOT NULL
        CHECK (status IN ('pending_approval', 'executed', 'rejected', 'failed')),
    params_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    approval_id UUID REFERENCES approvals(id) ON DELETE SET NULL,
    requested_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    executed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ontology_action_runs_org_space_created
    ON ontology_action_runs (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ontology_action_runs_approval
    ON ontology_action_runs (approval_id);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 19),
    updated_at = now()
WHERE id = 1;
