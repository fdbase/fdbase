-- 0025_bot_triggers.sql
-- Autonomous Duty Triggers (Cron + Event + Manual Run-Now) for `core.bots` (`fdbase-mod-bots`).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS bot_triggers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    bot_id UUID NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    thread_id UUID REFERENCES bot_threads(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron', 'event', 'manual')),
    cron_expr TEXT,
    event_type TEXT,
    prompt_template TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    require_hitl BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at TIMESTAMPTZ,
    next_run_at TIMESTAMPTZ,
    last_status TEXT NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'running', 'succeeded', 'failed')),
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_trigger_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    trigger_id UUID NOT NULL REFERENCES bot_triggers(id) ON DELETE CASCADE,
    bot_id UUID NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    thread_id UUID REFERENCES bot_threads(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    trigger_source TEXT NOT NULL CHECK (trigger_source IN ('manual', 'cron', 'event')),
    summary TEXT NOT NULL DEFAULT '',
    output_message_id UUID,
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_bot_triggers_org_space
    ON bot_triggers (org_id, space_id);

CREATE INDEX IF NOT EXISTS idx_bot_triggers_bot
    ON bot_triggers (bot_id);

CREATE INDEX IF NOT EXISTS idx_bot_triggers_due_cron
    ON bot_triggers (enabled, kind, next_run_at)
    WHERE enabled = TRUE AND kind = 'cron';

CREATE INDEX IF NOT EXISTS idx_bot_triggers_event
    ON bot_triggers (org_id, space_id, event_type)
    WHERE enabled = TRUE AND kind = 'event';

CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_trigger_started
    ON bot_trigger_runs (trigger_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_org_space
    ON bot_trigger_runs (org_id, space_id);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 25),
    updated_at = NOW()
WHERE id = 1;
