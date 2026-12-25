-- 0003_mod_workflows_dag_v2.sql
-- Additive, zero-downtime PG17 migration for Workflow v2 DAG Engine, multi-wait 0-RAM suspension,
-- Vault-backed workflow credentials, and plugin/node persistent KV state.
-- Strict UUID PK/FK alignment with 0001_mod_workflows.sql; zero cross-brick foreign keys.

-- 1. workflows: additive v2 DAG schema columns (preserving v1 steps[] 100% intact)
ALTER TABLE workflows
    ADD COLUMN IF NOT EXISTS schema_version    INT     NOT NULL DEFAULT 1 CHECK (schema_version IN (1, 2)),
    ADD COLUMN IF NOT EXISTS graph_json        JSONB   NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS published_as_tool BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS tool_schema_json  JSONB   NOT NULL DEFAULT '{}'::jsonb;

-- 2. workflow_runs: DAG frontier, pin_data, HA single-flight lease, and partial-run lineage
ALTER TABLE workflow_runs
    ADD COLUMN IF NOT EXISTS engine_version      INT         NOT NULL DEFAULT 1 CHECK (engine_version IN (1, 2)),
    ADD COLUMN IF NOT EXISTS graph_snapshot_json JSONB       NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS frontier_json       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS pin_data_json       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS lease_owner         TEXT        NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS lease_expires_at    TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS is_partial_run      BOOLEAN     NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS target_node_id      TEXT        NOT NULL DEFAULT '';

ALTER TABLE workflow_runs
    DROP CONSTRAINT IF EXISTS workflow_runs_status_check;

ALTER TABLE workflow_runs
    ADD CONSTRAINT workflow_runs_status_check
    CHECK (status IN ('queued', 'running', 'waiting_approval', 'waiting', 'succeeded', 'partial_succeeded', 'failed', 'deduped'));

CREATE INDEX IF NOT EXISTS idx_workflow_runs_lease_waiting
    ON workflow_runs (status, lease_expires_at)
    WHERE status IN ('running', 'waiting', 'waiting_approval');

-- 3. workflow_node_runs: DAG node_id, branch_handle, iteration frame lineage, and large blob URI
ALTER TABLE workflow_node_runs
    ADD COLUMN IF NOT EXISTS node_id            TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS branch_handle      TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS iteration_index    INT  NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS parent_node_run_id UUID REFERENCES workflow_node_runs(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS output_blob_uri    TEXT NOT NULL DEFAULT '';

ALTER TABLE workflow_node_runs
    DROP CONSTRAINT IF EXISTS workflow_node_runs_status_check;

ALTER TABLE workflow_node_runs
    ADD CONSTRAINT workflow_node_runs_status_check
    CHECK (status IN ('queued', 'running', 'waiting_approval', 'waiting', 'succeeded', 'failed', 'skipped'));

CREATE INDEX IF NOT EXISTS idx_workflow_node_runs_dag_lookup
    ON workflow_node_runs (run_id, node_id, iteration_index, attempt);

-- 4. workflow_run_waits: multi-branch 0-RAM suspension & two-phase HA wakeup ledger
CREATE TABLE IF NOT EXISTS workflow_run_waits (
    id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    run_id             UUID        NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    node_id            TEXT        NOT NULL,
    iteration_index    INT         NOT NULL DEFAULT 0,
    wait_kind          TEXT        NOT NULL CHECK (wait_kind IN ('approval', 'timer', 'webhook', 'subworkflow')),
    external_key       TEXT        NOT NULL DEFAULT '',
    resume_at          TIMESTAMPTZ,
    payload_json       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    resume_result_json JSONB       NOT NULL DEFAULT '{}'::jsonb,
    status             TEXT        NOT NULL DEFAULT 'waiting'
                                   CHECK (status IN ('waiting', 'resumed', 'expired', 'cancelled')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    resumed_at         TIMESTAMPTZ,
    consumed_at        TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workflow_run_waits_active_key
    ON workflow_run_waits (wait_kind, external_key)
    WHERE status = 'waiting' AND external_key <> '';

CREATE INDEX IF NOT EXISTS idx_workflow_run_waits_due_timer
    ON workflow_run_waits (resume_at ASC)
    WHERE status = 'waiting' AND wait_kind = 'timer' AND resume_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_run_waits_unconsumed
    ON workflow_run_waits (run_id, resumed_at ASC)
    WHERE status = 'resumed' AND consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_run_waits_run_status
    ON workflow_run_waits (run_id, status);

-- 5. workflow_credentials: Space/Org-scoped Vault-encrypted credentials with domain allowlist
CREATE TABLE IF NOT EXISTS workflow_credentials (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID        REFERENCES spaces(id) ON DELETE CASCADE,
    slug            TEXT        NOT NULL,
    name            TEXT        NOT NULL,
    kind            TEXT        NOT NULL CHECK (kind IN (
                                    'http_bearer', 'api_key', 'basic', 'oauth2',
                                    'dify_plugin', 'ap_piece', 'n8n_community', 'custom'
                                )),
    secret_enc      TEXT        NOT NULL,
    allowed_domains TEXT[]      NOT NULL DEFAULT ARRAY[]::TEXT[],
    oauth_meta_json JSONB       NOT NULL DEFAULT '{}'::jsonb,
    created_by      TEXT        NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workflow_credentials_scope_slug
    ON workflow_credentials (org_id, COALESCE(space_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);

CREATE INDEX IF NOT EXISTS idx_workflow_credentials_org_space
    ON workflow_credentials (org_id, space_id, created_at DESC);

-- 6. workflow_plugin_kv: persistent KV state for Dify session.storage & trigger polling cursors
CREATE TABLE IF NOT EXISTS workflow_plugin_kv (
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id    UUID        REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_slug TEXT        NOT NULL,
    kv_key      TEXT        NOT NULL,
    value_bytes BYTEA       NOT NULL,
    expires_at  TIMESTAMPTZ,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workflow_plugin_kv_scope_key
    ON workflow_plugin_kv (org_id, COALESCE(space_id, '00000000-0000-0000-0000-000000000000'::uuid), plugin_slug, kv_key);

CREATE INDEX IF NOT EXISTS idx_workflow_plugin_kv_expires
    ON workflow_plugin_kv (expires_at)
    WHERE expires_at IS NOT NULL;
