-- mod-workflows: Official Independent Optional Module Schema (5 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='workflows').
-- Microkernel tables (organizations, spaces) are only referenced unidirectionally.

CREATE TABLE IF NOT EXISTS workflows (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id                 UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    name                     TEXT NOT NULL,
    description              TEXT NOT NULL DEFAULT '',
    run_as_service_principal BOOLEAN NOT NULL DEFAULT true,
    trigger_type             TEXT NOT NULL DEFAULT 'manual'
                             CHECK (trigger_type IN ('manual', 'schedule', 'event', 'webhook')),
    trigger_config           JSONB NOT NULL DEFAULT '{}'::jsonb,
    steps                    JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled                  BOOLEAN NOT NULL DEFAULT true,
    version                  INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflows_space_enabled
    ON workflows (space_id, enabled, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflows_org_trigger
    ON workflows (org_id, trigger_type) WHERE enabled = true;

CREATE TABLE IF NOT EXISTS workflow_schedules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    cron_expr       TEXT NOT NULL,
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    holiday_country TEXT,
    workdays_only   BOOLEAN NOT NULL DEFAULT false,
    misfire_policy  TEXT NOT NULL DEFAULT 'skip'
                    CHECK (misfire_policy IN ('skip', 'fire_once')),
    next_run_at     TIMESTAMPTZ,
    last_run_at     TIMESTAMPTZ,
    enabled         BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workflow_id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_schedules_next_run
    ON workflow_schedules (next_run_at ASC)
    WHERE enabled = true AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_runs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow_id         UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id            UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'deduped')),
    depth               INT NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 3),
    dedupe_key          TEXT NOT NULL DEFAULT '',
    current_step_index  INT NOT NULL DEFAULT 0 CHECK (current_step_index >= 0),
    waiting_approval_id TEXT NOT NULL DEFAULT '',
    trigger_event       JSONB NOT NULL DEFAULT '{}'::jsonb,
    context_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    error               TEXT NOT NULL DEFAULT '',
    started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at         TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf_started
    ON workflow_runs (workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_dedupe
    ON workflow_runs (workflow_id, dedupe_key, started_at DESC)
    WHERE dedupe_key <> '';
CREATE INDEX IF NOT EXISTS idx_workflow_runs_waiting_approval
    ON workflow_runs (waiting_approval_id)
    WHERE status = 'waiting_approval' AND waiting_approval_id <> '';

CREATE TABLE IF NOT EXISTS workflow_node_runs (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id      UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    step_index  INT NOT NULL CHECK (step_index >= 0),
    step_type   TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'skipped')),
    input_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    output_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    attempt     INT NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    error       TEXT NOT NULL DEFAULT '',
    started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_workflow_node_runs_run_step
    ON workflow_node_runs (run_id, step_index ASC, attempt ASC);

-- Global multi-country holidays table (with CN makeup workdays & per-org overrides).
-- Surrogate BIGSERIAL PK + UNIQUE NULLS NOT DISTINCT allows NULL org_id global defaults
-- alongside org-specific overrides without violating uniqueness.
CREATE TABLE IF NOT EXISTS calendar_holidays (
    id           BIGSERIAL PRIMARY KEY,
    org_id       UUID REFERENCES organizations(id) ON DELETE CASCADE,
    country_code TEXT NOT NULL,
    date         DATE NOT NULL,
    year         INT NOT NULL,
    is_off_day   BOOLEAN NOT NULL DEFAULT true,
    name         TEXT NOT NULL DEFAULT '',
    source       TEXT NOT NULL DEFAULT 'builtin',
    UNIQUE NULLS NOT DISTINCT (org_id, country_code, date)
);

CREATE INDEX IF NOT EXISTS idx_calendar_holidays_lookup
    ON calendar_holidays (country_code, date, org_id);
