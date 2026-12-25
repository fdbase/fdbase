-- mod-meetings v5 migration: cross-device capture sessions, L1/L2/L3 audio segment deduplication,
-- and explicit personal-* meeting promotion provenance columns.
-- Zero cross-module L3 physical FKs: only unidirectional FKs to Layer 1 organizations/spaces/users
-- or intra-module meetings/capture_sessions/audio_segments tables.

CREATE TABLE IF NOT EXISTS capture_sessions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id            UUID REFERENCES users(id) ON DELETE SET NULL,
    device_id          TEXT NOT NULL DEFAULT '',
    source_type        TEXT NOT NULL DEFAULT 'webhook'
                       CHECK (source_type IN (
                           'desktop_dual_track',
                           'mobile_ios',
                           'mobile_android',
                           'usb_watch',
                           'omi_ble',
                           'webhook'
                       )),
    channel_layout     TEXT NOT NULL DEFAULT 'mono'
                       CHECK (channel_layout IN ('mono', 'stereo', 'dual_track', 'dual_track_lr')),
    started_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at           TIMESTAMPTZ,
    status             TEXT NOT NULL DEFAULT 'recording'
                       CHECK (status IN ('recording', 'finalized', 'merged', 'cancelled')),
    meeting_id         UUID REFERENCES meetings(id) ON DELETE SET NULL,
    dedup_group_id     UUID,
    primary_session_id UUID REFERENCES capture_sessions(id) ON DELETE SET NULL,
    quality_score      DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (quality_score >= 0),
    metadata_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_capture_sessions_org_space_time
    ON capture_sessions (org_id, space_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_capture_sessions_org_time
    ON capture_sessions (org_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_capture_sessions_dedup_group
    ON capture_sessions (dedup_group_id)
    WHERE dedup_group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_capture_sessions_meeting
    ON capture_sessions (meeting_id)
    WHERE meeting_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS audio_segments (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id              UUID NOT NULL REFERENCES capture_sessions(id) ON DELETE CASCADE,
    org_id                  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    seq_no                  INT NOT NULL CHECK (seq_no >= 0),
    start_ms                BIGINT NOT NULL DEFAULT 0 CHECK (start_ms >= 0),
    end_ms                  BIGINT NOT NULL DEFAULT 0 CHECK (end_ms >= start_ms),
    sha256                  TEXT NOT NULL,
    audio_fingerprint       TEXT NOT NULL DEFAULT '',
    vfs_file_id             UUID,
    duration_ms             BIGINT NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    size_bytes              BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    dedup_status            TEXT NOT NULL DEFAULT 'unique'
                            CHECK (dedup_status IN ('unique', 'dup_exact')),
    duplicate_of_segment_id UUID REFERENCES audio_segments(id) ON DELETE SET NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_audio_segments_session_seq
    ON audio_segments (session_id, seq_no);

CREATE INDEX IF NOT EXISTS idx_audio_segments_org_sha256
    ON audio_segments (org_id, sha256);

CREATE INDEX IF NOT EXISTS idx_audio_segments_session_seq
    ON audio_segments (session_id, seq_no ASC);

ALTER TABLE meetings
    ADD COLUMN IF NOT EXISTS promoted_from_meeting_id UUID REFERENCES meetings(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS promoted_by              UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS promoted_at              TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS capture_session_id       UUID REFERENCES capture_sessions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_meetings_promoted_from
    ON meetings (promoted_from_meeting_id)
    WHERE promoted_from_meeting_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_meetings_capture_session
    ON meetings (capture_session_id)
    WHERE capture_session_id IS NOT NULL;
