-- 0041_meetings_v2.sql
-- Meetings v2: audio duration, consent mode, transcription/summary pipeline status,
-- soft calendar_event_id link, and structured meeting_transcript_segments table.
-- Pure standard PostgreSQL 17, idempotent, expand-only.

ALTER TABLE meeting_records
    ADD COLUMN IF NOT EXISTS audio_duration_ms BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS consent_mode TEXT NOT NULL DEFAULT 'explicit_banner'
        CHECK (consent_mode IN ('explicit_banner', 'announced_notice', 'local_private')),
    ADD COLUMN IF NOT EXISTS transcription_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (transcription_status IN ('idle', 'processing', 'completed', 'failed')),
    ADD COLUMN IF NOT EXISTS summary_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (summary_status IN ('idle', 'processing', 'completed', 'failed')),
    ADD COLUMN IF NOT EXISTS calendar_event_id UUID;

CREATE INDEX IF NOT EXISTS idx_meeting_records_calendar_event
    ON meeting_records (org_id, calendar_event_id)
    WHERE calendar_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS meeting_transcript_segments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id UUID NOT NULL REFERENCES meeting_records(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    start_ms BIGINT NOT NULL DEFAULT 0,
    end_ms BIGINT NOT NULL DEFAULT 0,
    channel TEXT NOT NULL DEFAULT 'mixed'
        CHECK (channel IN ('mic', 'system', 'dual_lr', 'mixed')),
    speaker_label TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    confidence REAL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (meeting_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_meeting_transcript_segments_meeting_order
    ON meeting_transcript_segments (meeting_id, start_ms, seq);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 41),
    updated_at = now()
WHERE id = 1;
