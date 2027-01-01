-- 0031_memory_dream_and_evolution.sql
-- ADR-0006 P2 (M2 / M3 / E2 / E6 / E7):
-- Optional background dreamer runs & proposals, source staleness flags, multi-bot memory scopes,
-- cross-space personal preference opt-in, and memory telemetry events.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS memory_dream_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    trigger_reason TEXT NOT NULL DEFAULT 'scheduled',
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'pending_approval', 'circuit_broken', 'undone', 'failed')),
    model_id TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    proposed_count INTEGER NOT NULL DEFAULT 0,
    applied_count INTEGER NOT NULL DEFAULT 0,
    rejected_count INTEGER NOT NULL DEFAULT 0,
    circuit_break_reason TEXT,
    approval_id UUID,
    snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    undo_applied_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS memory_dream_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID NOT NULL REFERENCES memory_dream_runs(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('add', 'update', 'move_cold', 'retire')),
    target_entry_id UUID,
    kind TEXT NOT NULL DEFAULT 'fact',
    tier TEXT NOT NULL DEFAULT 'cold_note',
    topic_path TEXT NOT NULL DEFAULT '',
    summary_line TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    source_uri TEXT NOT NULL DEFAULT '',
    verbatim_quote TEXT NOT NULL DEFAULT '',
    approval_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (approval_status IN ('pending', 'approved', 'rejected', 'applied', 'undone')),
    reject_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE memory_entries
    ADD COLUMN IF NOT EXISTS stale BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS stale_reason TEXT,
    ADD COLUMN IF NOT EXISTS stale_marked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS memory_scope TEXT NOT NULL DEFAULT 'space_public'
        CHECK (memory_scope IN ('space_public', 'bot_role')),
    ADD COLUMN IF NOT EXISTS owner_bot_id UUID,
    ADD COLUMN IF NOT EXISTS preference_opt_in_eligible BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS user_memory_preferences (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cross_space_preference_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS memory_telemetry_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    session_id UUID,
    event_kind TEXT NOT NULL,
    metric_value DOUBLE PRECISION NOT NULL DEFAULT 0,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_dream_runs_org_space_created
    ON memory_dream_runs (org_id, space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_dream_runs_status
    ON memory_dream_runs (org_id, space_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_dream_proposals_run_status
    ON memory_dream_proposals (run_id, approval_status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_memory_dream_proposals_org_space_status
    ON memory_dream_proposals (org_id, space_id, approval_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_entries_stale
    ON memory_entries (org_id, space_id, stale, stale_marked_at DESC)
    WHERE forgotten_at IS NULL AND stale = TRUE;

CREATE INDEX IF NOT EXISTS idx_memory_entries_scope_bot
    ON memory_entries (org_id, space_id, memory_scope, owner_bot_id)
    WHERE forgotten_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_memory_entries_pref_opt_in
    ON memory_entries (org_id, created_by, preference_opt_in_eligible)
    WHERE forgotten_at IS NULL AND preference_opt_in_eligible = TRUE;

CREATE INDEX IF NOT EXISTS idx_memory_telemetry_events_org_space_kind
    ON memory_telemetry_events (org_id, space_id, event_kind, created_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 31),
    updated_at = now()
WHERE id = 1;
