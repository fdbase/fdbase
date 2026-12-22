-- mod-meetings v2 migration: transcription state machine, millisecond structured segments,
-- intelligent chapters & keywords, scene templates, audio metadata, and meeting attachments.
-- Compliance guardrail: NO cross-meeting biometric voiceprint table exists by design (BIPA/GDPR/PIPL).

ALTER TABLE meetings
    ADD COLUMN IF NOT EXISTS status           TEXT NOT NULL DEFAULT 'ready'
        CHECK (status IN ('uploaded', 'transcribing', 'analyzing', 'ready', 'audio_only', 'failed')),
    ADD COLUMN IF NOT EXISTS progress_pct     INT NOT NULL DEFAULT 100
        CHECK (progress_pct >= 0 AND progress_pct <= 100),
    ADD COLUMN IF NOT EXISTS stage_message    TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS error_message    TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS asr_model        TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS audio_filename   TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS audio_mime_type  TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS audio_size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (audio_size_bytes >= 0),
    ADD COLUMN IF NOT EXISTS segments_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS chapters_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS keywords_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS template_key     TEXT NOT NULL DEFAULT 'general',
    ADD COLUMN IF NOT EXISTS project_id       UUID;

CREATE INDEX IF NOT EXISTS idx_meetings_space_status
    ON meetings (space_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meetings_project
    ON meetings (project_id)
    WHERE project_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS meeting_attachments (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    meeting_id     UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    file_id        UUID REFERENCES space_files(id) ON DELETE SET NULL,
    filename       TEXT NOT NULL,
    mime_type      TEXT NOT NULL DEFAULT '',
    size_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    kind           TEXT NOT NULL DEFAULT 'document'
        CHECK (kind IN ('document', 'transcript', 'slides', 'notes')),
    parse_status   TEXT NOT NULL DEFAULT 'ready'
        CHECK (parse_status IN ('pending', 'ready', 'fallback', 'failed')),
    parse_error    TEXT NOT NULL DEFAULT '',
    extracted_text TEXT NOT NULL DEFAULT '',
    char_count     INT NOT NULL DEFAULT 0 CHECK (char_count >= 0),
    created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_attachments_meeting_created
    ON meeting_attachments (meeting_id, created_at DESC);
