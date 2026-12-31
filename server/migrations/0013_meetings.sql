-- 0013_meetings.sql
-- Meeting records, audio/transcript blob metadata, full-text search, and action items.
-- Pure standard PostgreSQL 17, idempotent, expand-only.

CREATE TABLE IF NOT EXISTS meeting_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'in_progress', 'completed', 'cancelled')),
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    location TEXT NOT NULL DEFAULT '',
    participants_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    summary_md TEXT NOT NULL DEFAULT '',
    transcript_md TEXT NOT NULL DEFAULT '',
    notes_md TEXT NOT NULL DEFAULT '',
    audio_blob_key TEXT,
    audio_filename TEXT,
    audio_mime_type TEXT,
    audio_size_bytes BIGINT NOT NULL DEFAULT 0,
    linked_uris_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_records_org_space_updated
    ON meeting_records (org_id, space_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_meeting_records_org_status
    ON meeting_records (org_id, status);

CREATE INDEX IF NOT EXISTS idx_meeting_records_fts
    ON meeting_records USING GIN (
        to_tsvector(
            'simple',
            coalesce(title, '') || ' ' ||
            coalesce(summary_md, '') || ' ' ||
            coalesce(notes_md, '') || ' ' ||
            coalesce(transcript_md, '')
        )
    );

CREATE TABLE IF NOT EXISTS meeting_action_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL REFERENCES meeting_records(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    assignee_name TEXT,
    due_at TIMESTAMPTZ,
    priority TEXT NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('low', 'medium', 'high')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
    linked_uri TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_action_items_meeting_created
    ON meeting_action_items (meeting_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_meeting_action_items_org_space_status
    ON meeting_action_items (org_id, space_id, status);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 13),
    updated_at = now()
WHERE id = 1;
