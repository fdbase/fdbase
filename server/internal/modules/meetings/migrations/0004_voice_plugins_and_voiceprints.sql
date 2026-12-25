-- mod-meetings v4 migration: tenant-governed enterprise voiceprint library (1A),
-- ASR glossary & evolution flywheel tables, raw segment/centroid caches for 0.1s 0-GPU reprocess,
-- and PG17 GIN-indexed pre-tokenized CJK+English search_tokens TSVECTOR (< 512 KiB).
-- Zero cross-module L3 physical FKs: only unidirectional FKs to Layer 1 organizations/spaces/users
-- or intra-module meetings/speaker_voiceprints tables.

CREATE TABLE IF NOT EXISTS org_voiceprint_policies (
    org_id      UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    policy      TEXT NOT NULL DEFAULT 'disabled'
                CHECK (policy IN ('disabled', 'personal_only', 'org_opt_in')),
    updated_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS speaker_voiceprints (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    owner_user_id      UUID REFERENCES users(id) ON DELETE CASCADE,
    linked_user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    display_name       TEXT NOT NULL,
    role               TEXT NOT NULL DEFAULT 'contact'
                       CHECK (role IN ('me', 'contact')),
    aliases            JSONB NOT NULL DEFAULT '[]'::jsonb,
    embedding_model_id TEXT NOT NULL DEFAULT 'campp-192-v1',
    centroid_vec       BYTEA NOT NULL,
    auto_update        BOOLEAN NOT NULL DEFAULT true,
    consent_source     TEXT NOT NULL DEFAULT 'explicit_enroll'
                       CHECK (consent_source IN ('explicit_enroll', 'meeting_claim')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_speaker_voiceprints_org
    ON speaker_voiceprints (org_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_speaker_voiceprints_org_owner
    ON speaker_voiceprints (org_id, owner_user_id)
    WHERE owner_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS voiceprint_prototypes (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    voiceprint_id UUID NOT NULL REFERENCES speaker_voiceprints(id) ON DELETE CASCADE,
    org_id        UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source_tag    TEXT NOT NULL DEFAULT '',
    proto_vec     BYTEA NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_voiceprint_prototypes_vp
    ON voiceprint_prototypes (voiceprint_id, created_at ASC);

CREATE TABLE IF NOT EXISTS asr_glossary_terms (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id      UUID REFERENCES spaces(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL DEFAULT 'hotword'
                  CHECK (kind IN ('hotword', 'correction')),
    term          TEXT NOT NULL DEFAULT '',
    wrong_pattern TEXT NOT NULL DEFAULT '',
    right_text    TEXT NOT NULL DEFAULT '',
    match_mode    TEXT NOT NULL DEFAULT 'literal'
                  CHECK (match_mode IN ('literal', 'ignorecase', 'regex')),
    weight        DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    hits          INT NOT NULL DEFAULT 0 CHECK (hits >= 0),
    enabled       BOOLEAN NOT NULL DEFAULT true,
    created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_asr_glossary_org_space
    ON asr_glossary_terms (org_id, space_id, kind, enabled);

CREATE TABLE IF NOT EXISTS asr_evolution_candidates (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id     UUID REFERENCES spaces(id) ON DELETE CASCADE,
    meeting_id   UUID REFERENCES meetings(id) ON DELETE SET NULL,
    wrong_text   TEXT NOT NULL,
    right_text   TEXT NOT NULL,
    occurrences  INT NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    pinyin_match BOOLEAN NOT NULL DEFAULT false,
    pinyin_near  BOOLEAN NOT NULL DEFAULT false,
    status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'applied', 'rejected')),
    reviewed_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_asr_evolution_org_status
    ON asr_evolution_candidates (org_id, status, updated_at DESC);

ALTER TABLE meetings
    ADD COLUMN IF NOT EXISTS search_tokens          TSVECTOR,
    ADD COLUMN IF NOT EXISTS raw_segments_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS speaker_centroids_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS speaker_matches_json   JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_meetings_search_tokens_gin
    ON meetings USING GIN (search_tokens);
