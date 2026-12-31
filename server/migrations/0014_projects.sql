-- 0014_projects.sql
-- Projects, milestones, and strongly-typed tasks with monotonic per-project sequence numbers
-- and full-text search. Pure standard PostgreSQL 17, idempotent, expand-only.

CREATE TABLE IF NOT EXISTS project_projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'archived')),
    lead_name TEXT,
    color TEXT NOT NULL DEFAULT 'accent',
    next_task_seq INT NOT NULL DEFAULT 1,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_project_projects_org_space_updated
    ON project_projects (org_id, space_id, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_projects_space_key
    ON project_projects (space_id, key);

CREATE TABLE IF NOT EXISTS project_milestones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES project_projects(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'completed')),
    due_at TIMESTAMPTZ,
    position INT NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_project_milestones_project_pos_created
    ON project_milestones (project_id, position ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS project_tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES project_projects(id) ON DELETE CASCADE,
    milestone_id UUID REFERENCES project_milestones(id) ON DELETE SET NULL,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    sequence_no INT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'backlog'
        CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled')),
    priority TEXT NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
    assignee_name TEXT,
    due_at TIMESTAMPTZ,
    labels_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    linked_uris_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    position INT NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_project_tasks_project_status_pos_created
    ON project_tasks (project_id, status, position ASC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_project_tasks_org_space_status
    ON project_tasks (org_id, space_id, status);

CREATE INDEX IF NOT EXISTS idx_project_tasks_milestone
    ON project_tasks (milestone_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_tasks_project_seq
    ON project_tasks (project_id, sequence_no);

CREATE INDEX IF NOT EXISTS idx_project_tasks_fts
    ON project_tasks USING GIN (
        to_tsvector(
            'simple',
            coalesce(title, '') || ' ' || coalesce(description, '')
        )
    );

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 14),
    updated_at = now()
WHERE id = 1;
