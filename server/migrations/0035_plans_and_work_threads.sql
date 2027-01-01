-- 0035_plans_and_work_threads.sql
-- Adds read-only Plan threads (`chat_plans`), asynchronous Event Box / Work Capsule
-- lifecycle columns on `bot_team_tasks`, and local Harness binding fields on `bots` (C9).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

CREATE TABLE IF NOT EXISTS chat_plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    parent_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    topic TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    content TEXT NOT NULL CHECK (octet_length(content) <= 65536),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'proposed', 'approved', 'superseded', 'archived')),
    plan_open BOOLEAN NOT NULL DEFAULT TRUE,
    proposal_id UUID,
    proposal_status TEXT NOT NULL DEFAULT 'none'
        CHECK (proposal_status IN ('none', 'pending', 'approved', 'invalidated', 'rejected')),
    proposed_tasks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    invalidated_reason TEXT,
    spawned_task_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (conversation_id, version)
);

CREATE INDEX IF NOT EXISTS idx_chat_plans_org_space_open
    ON chat_plans (org_id, space_id, plan_open, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_plans_conversation_version
    ON chat_plans (conversation_id, version DESC);

CREATE INDEX IF NOT EXISTS idx_chat_plans_proposal_id
    ON chat_plans (proposal_id)
    WHERE proposal_id IS NOT NULL;

ALTER TABLE bot_team_tasks
    ADD COLUMN IF NOT EXISTS phase TEXT NOT NULL DEFAULT 'turn'
        CHECK (phase IN ('turn', 'background', 'awaiting_user', 'awaiting_external', 'settling')),
    ADD COLUMN IF NOT EXISTS after_task_id UUID REFERENCES bot_team_tasks(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS worktree_branch TEXT,
    ADD COLUMN IF NOT EXISTS stopped_by TEXT
        CHECK (stopped_by IS NULL OR stopped_by IN ('user', 'bot', 'system', 'watchdog')),
    ADD COLUMN IF NOT EXISTS title_by TEXT NOT NULL DEFAULT 'bot'
        CHECK (title_by IN ('user', 'bot')),
    ADD COLUMN IF NOT EXISTS source_plan_id UUID REFERENCES chat_plans(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS report_delivered_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_undelivered_reports
    ON bot_team_tasks (space_id, updated_at ASC)
    WHERE report_delivered_at IS NULL AND status IN ('completed', 'failed');

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_after_task
    ON bot_team_tasks (after_task_id)
    WHERE after_task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_phase_active
    ON bot_team_tasks (space_id, phase, updated_at DESC)
    WHERE archived_at IS NULL;

ALTER TABLE bots
    ADD COLUMN IF NOT EXISTS bound_node_slug TEXT,
    ADD COLUMN IF NOT EXISTS local_projects_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS worktree_mode TEXT NOT NULL DEFAULT 'side_by_side'
        CHECK (worktree_mode IN ('side_by_side', 'always', 'off')),
    ADD COLUMN IF NOT EXISTS max_concurrent_tasks SMALLINT NOT NULL DEFAULT 3
        CHECK (max_concurrent_tasks BETWEEN 1 AND 16);

CREATE INDEX IF NOT EXISTS idx_bots_bound_node_slug
    ON bots (org_id, bound_node_slug)
    WHERE bound_node_slug IS NOT NULL;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 35),
    updated_at = NOW()
WHERE id = 1;
