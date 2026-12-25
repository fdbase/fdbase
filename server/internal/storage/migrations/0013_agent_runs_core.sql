-- 0013_agent_runs_core.sql
-- Relocate the Agent Execution Kernel `agent_runs` table into Layer 1/2 core storage migrations
-- with zero physical foreign keys to optional Layer 3 `conversations` / `conversation_participants`
-- tables so `internal/runtime/agent` operates independently under minimal/fde profiles.
-- fdbase:risk=safe

CREATE TABLE IF NOT EXISTS agent_runs (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                 UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id               UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id        UUID,
    participant_id         UUID,
    triggered_by_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    owner_node             TEXT NOT NULL DEFAULT '',
    compute_node_id        UUID,
    engine                 TEXT NOT NULL DEFAULT 'pi',
    model_alias            TEXT NOT NULL DEFAULT 'default',
    mode                   TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('execute', 'plan', 'deep_plan')),
    status                 TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'waiting_approval', 'completed', 'aborted', 'failed')),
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

-- Upgrade path for existing databases where agent_runs was originally created by mod-conversations:
-- 1. Allow NULL conversation_id for headless agent runs (workflows, /api/v1/agent/runs).
ALTER TABLE agent_runs
    ALTER COLUMN conversation_id DROP NOT NULL;

-- 2. Ensure thread_root_message_id column exists even if mod-conversations 0002 never ran.
ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS thread_root_message_id BIGINT;

-- 3. Drop legacy physical foreign keys pointing from core agent_runs to Layer 3 conversations tables.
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
        WHERE n.nspname = 'public'
          AND rel.relname = 'agent_runs'
          AND c.contype = 'f'
          AND ref.relname IN ('conversations', 'conversation_participants')
    LOOP
        EXECUTE format('ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_agent_runs_conv
    ON agent_runs (conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_org_space
    ON agent_runs (org_id, space_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_active
    ON agent_runs (status, started_at DESC)
    WHERE status IN ('queued', 'running', 'waiting_approval');
CREATE INDEX IF NOT EXISTS idx_agent_runs_compute_node
    ON agent_runs (compute_node_id, started_at DESC)
    WHERE compute_node_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_runs_thread
    ON agent_runs (conversation_id, thread_root_message_id, started_at DESC)
    WHERE thread_root_message_id IS NOT NULL;
