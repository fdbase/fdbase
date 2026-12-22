-- mod-meetings: Official Independent Optional Module Schema (2 tables)
-- Namespace isolation: tracked via module_schema_migrations(module_slug='meetings').
-- Microkernel tables (organizations, spaces, space_files, tables, users) are only referenced unidirectionally.
-- Compliance guardrail: NO cross-meeting public voiceprint / biometric speaker table exists by design (BIPA/GDPR/PIPL).

CREATE TABLE IF NOT EXISTS meetings (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title              TEXT NOT NULL,
    source             TEXT NOT NULL DEFAULT 'upload'
                       CHECK (source IN ('desktop_dual_track', 'upload', 'im_import', 'audio_ingest')),
    audio_file_id      UUID REFERENCES space_files(id) ON DELETE SET NULL,
    transcript_md_path TEXT NOT NULL DEFAULT '',
    transcript_md      TEXT NOT NULL DEFAULT '',
    user_notes_md      TEXT NOT NULL DEFAULT '',
    enhanced_md        TEXT NOT NULL DEFAULT '',
    summary_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    action_items       JSONB NOT NULL DEFAULT '[]'::jsonb,
    consent_mode       TEXT NOT NULL DEFAULT 'explicit_banner'
                       CHECK (consent_mode IN ('explicit_banner', 'announced_notice', 'local_private', 'none')),
    consent_ack_at     TIMESTAMPTZ,
    retention_policy   TEXT NOT NULL DEFAULT 'keep'
                       CHECK (retention_policy IN ('keep', 'burn_24h', 'burn_7d')),
    purge_raw_at       TIMESTAMPTZ,
    raw_purged_at      TIMESTAMPTZ,
    duration_sec       INT NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
    created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meetings_space_created
    ON meetings (space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meetings_org_created
    ON meetings (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meetings_purge_due
    ON meetings (purge_raw_at ASC)
    WHERE purge_raw_at IS NOT NULL AND raw_purged_at IS NULL;

CREATE TABLE IF NOT EXISTS meeting_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('template', 'recipe')),
    name            TEXT NOT NULL,
    prompt_template TEXT NOT NULL DEFAULT '',
    target_table_id UUID REFERENCES tables(id) ON DELETE SET NULL,
    auto_extract    BOOLEAN NOT NULL DEFAULT false,
    enabled         BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_rules_space_kind
    ON meeting_rules (space_id, kind, enabled, created_at DESC);
