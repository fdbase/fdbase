-- 0013_core_agent_runs.sql: Relocate Agent Execution Kernel `agent_runs` table into Layer 1 core storage.
-- Strictly idempotent Expand-and-Contract DDL:
--   1. Creates `agent_runs` in core without cross-table physical FKs to optional L3 `conversations`
--      or `conversation_participants`, allowing headless agent runs (`conversation_id IS NULL`)
--      under `FDBASE_PROFILE=base|fde|minimal` when `ext-conversations` is disabled.
--   2. Safely upgrades existing databases that already have `agent_runs` from pre-extraction
--      `0001_mod_conversations.sql` / `0002_mod_conversations_channels_threads.sql`:
--      drops physical FKs to non-core tables, relaxes `conversation_id` / `space_id` NOT NULL,
--      adds any missing columns/constraints/indexes idempotently.
-- fdbase:risk=safe

CREATE TABLE IF NOT EXISTS agent_runs (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                 UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id               UUID REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id        UUID,
    participant_id         UUID,
    triggered_by_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    owner_node             TEXT NOT NULL DEFAULT '',
    compute_node_id        UUID,
    engine                 TEXT NOT NULL DEFAULT 'pi',
    model_alias            TEXT NOT NULL DEFAULT 'default',
    mode                   TEXT NOT NULL DEFAULT 'execute'
                           CONSTRAINT chk_agent_runs_mode
                           CHECK (mode IN ('execute', 'plan', 'deep_plan')),
    status                 TEXT NOT NULL DEFAULT 'queued'
                           CONSTRAINT chk_agent_runs_status
                           CHECK (status IN ('queued', 'running', 'waiting_approval', 'completed', 'aborted', 'failed')),
    execution_locality     TEXT NOT NULL DEFAULT 'server_process'
                           CONSTRAINT chk_agent_runs_locality
                           CHECK (execution_locality IN ('server_process', 'server_container', 'desktop_local', 'remote_node')),
    billing_mode           TEXT NOT NULL DEFAULT 'byok_api'
                           CONSTRAINT chk_agent_runs_billing_mode
                           CHECK (billing_mode IN ('byok_api', 'byos_subscription', 'local_free')),
    external_session_id    TEXT NOT NULL DEFAULT '',
    runner_meta            JSONB NOT NULL DEFAULT '{}'::jsonb,
    session_dir            TEXT NOT NULL DEFAULT '',
    parent_run_id          UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    thread_root_message_id BIGINT,
    context_manifest       JSONB,
    started_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at            TIMESTAMPTZ,
    error                  TEXT
);

-- Idempotent column upgrades & soft-FK relaxation for existing databases that already had `agent_runs`.
ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS space_id               UUID REFERENCES spaces(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS conversation_id        UUID,
    ADD COLUMN IF NOT EXISTS participant_id         UUID,
    ADD COLUMN IF NOT EXISTS triggered_by_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS owner_node             TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS compute_node_id        UUID,
    ADD COLUMN IF NOT EXISTS engine                 TEXT NOT NULL DEFAULT 'pi',
    ADD COLUMN IF NOT EXISTS model_alias            TEXT NOT NULL DEFAULT 'default',
    ADD COLUMN IF NOT EXISTS mode                   TEXT NOT NULL DEFAULT 'execute',
    ADD COLUMN IF NOT EXISTS execution_locality     TEXT NOT NULL DEFAULT 'server_process',
    ADD COLUMN IF NOT EXISTS billing_mode           TEXT NOT NULL DEFAULT 'byok_api',
    ADD COLUMN IF NOT EXISTS external_session_id    TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS runner_meta            JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS session_dir            TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS parent_run_id          UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS thread_root_message_id BIGINT,
    ADD COLUMN IF NOT EXISTS context_manifest       JSONB,
    ADD COLUMN IF NOT EXISTS started_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS finished_at            TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS error                  TEXT;

ALTER TABLE agent_runs
    ALTER COLUMN id SET DEFAULT gen_random_uuid(),
    ALTER COLUMN conversation_id DROP NOT NULL,
    ALTER COLUMN space_id DROP NOT NULL;

-- Drop any legacy physical FKs from `agent_runs` to optional Layer 3 tables (e.g. `conversations`,
-- `conversation_participants`) while keeping core FKs (`organizations`, `spaces`, `users`, `agent_runs`).
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_class ref ON ref.oid = c.confrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = current_schema()
          AND rel.relname = 'agent_runs'
          AND c.contype = 'f'
          AND ref.relname NOT IN ('organizations', 'spaces', 'users', 'agent_runs')
    LOOP
        EXECUTE format('ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'agent_runs'::regclass
          AND conname = 'chk_agent_runs_locality'
    ) THEN
        ALTER TABLE agent_runs
            ADD CONSTRAINT chk_agent_runs_locality
            CHECK (execution_locality IN ('server_process', 'server_container', 'desktop_local', 'remote_node'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'agent_runs'::regclass
          AND conname = 'chk_agent_runs_billing_mode'
    ) THEN
        ALTER TABLE agent_runs
            ADD CONSTRAINT chk_agent_runs_billing_mode
            CHECK (billing_mode IN ('byok_api', 'byos_subscription', 'local_free'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_agent_runs_org_started
    ON agent_runs (org_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_conv
    ON agent_runs (conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_active
    ON agent_runs (status, started_at DESC)
    WHERE status IN ('queued', 'running', 'waiting_approval');
CREATE INDEX IF NOT EXISTS idx_agent_runs_compute_node
    ON agent_runs (compute_node_id, started_at DESC)
    WHERE compute_node_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_runs_thread
    ON agent_runs (conversation_id, thread_root_message_id, started_at DESC)
    WHERE thread_root_message_id IS NOT NULL;
