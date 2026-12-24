-- FDBase Layer 3 Core Engine: Open Enterprise Ontology (`modules/ontology`)
-- Owned exclusively by `server/internal/modules/ontology`.
-- Zero cross-brick physical foreign keys (references ONLY Layer 1 `spaces`).

CREATE TABLE IF NOT EXISTS ontology_schemas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    version INT NOT NULL DEFAULT 1,
    schema_version TEXT NOT NULL DEFAULT 'fdbase.ontology/v1',
    base_schema_json JSONB NOT NULL,
    tenant_overlay_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    effective_schema_json JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'archived', 'draft')),
    checksum TEXT NOT NULL DEFAULT '',
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, namespace)
);

CREATE INDEX IF NOT EXISTS idx_ontology_schemas_space_status
    ON ontology_schemas (space_id, status, namespace);

CREATE TABLE IF NOT EXISTS ontology_deployments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    schema_id UUID NOT NULL REFERENCES ontology_schemas(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    version INT NOT NULL,
    base_schema_json JSONB NOT NULL,
    tenant_overlay_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    effective_schema_json JSONB NOT NULL,
    diff_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    deployed_by UUID,
    deployed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (schema_id, version)
);

CREATE INDEX IF NOT EXISTS idx_ontology_deployments_space_ns
    ON ontology_deployments (space_id, namespace, version DESC);

CREATE TABLE IF NOT EXISTS ontology_action_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    action_type TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('staged', 'pending_approval', 'executing', 'succeeded', 'rejected', 'failed', 'rolled_back')),
    actor_id TEXT NOT NULL DEFAULT '',
    actor_role TEXT NOT NULL DEFAULT '',
    principal_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    staging_diff_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    snapshot_before_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    effects_result_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    approval_id TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ontology_action_exec_space
    ON ontology_action_executions (space_id, namespace, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ontology_action_exec_approval
    ON ontology_action_executions (approval_id)
    WHERE approval_id <> '';

CREATE TABLE IF NOT EXISTS ontology_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    link_type TEXT NOT NULL,
    from_object_type TEXT NOT NULL,
    from_object_id TEXT NOT NULL,
    to_object_type TEXT NOT NULL,
    to_object_id TEXT NOT NULL,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, namespace, link_type, from_object_id, to_object_id)
);

CREATE INDEX IF NOT EXISTS idx_ontology_links_from
    ON ontology_links (space_id, namespace, link_type, from_object_id);

CREATE INDEX IF NOT EXISTS idx_ontology_links_to
    ON ontology_links (space_id, namespace, link_type, to_object_id);
