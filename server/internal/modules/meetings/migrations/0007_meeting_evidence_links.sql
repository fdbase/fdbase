-- mod-meetings v7 migration: millisecond quote evidence anchors linking meetings to Ontology & L1 HITL approvals (ADR-0011 Step 3).
-- Zero cross-module L3 physical FKs: only unidirectional FKs to Layer 1 organizations/spaces/users or intra-module meetings.

CREATE TABLE IF NOT EXISTS meeting_evidence_links (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id     UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    meeting_id   UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    segment_idx  INT NOT NULL DEFAULT 0 CHECK (segment_idx >= 0),
    start_ms     BIGINT NOT NULL DEFAULT 0 CHECK (start_ms >= 0),
    end_ms       BIGINT NOT NULL DEFAULT 0 CHECK (end_ms >= start_ms),
    speaker      TEXT NOT NULL DEFAULT '',
    quote        TEXT NOT NULL,
    deep_link    TEXT NOT NULL,
    target_kind  TEXT NOT NULL
                 CHECK (target_kind IN ('ontology_object', 'ontology_action', 'approval_card')),
    target_type  TEXT NOT NULL,
    target_id    TEXT NOT NULL DEFAULT '',
    approval_id  TEXT NOT NULL DEFAULT '',
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status       TEXT NOT NULL DEFAULT 'pending_approval'
                 CHECK (status IN ('pending_approval', 'committed', 'rejected')),
    created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_evidence_links_meeting
    ON meeting_evidence_links (meeting_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meeting_evidence_links_approval
    ON meeting_evidence_links (approval_id)
    WHERE approval_id <> '';

CREATE INDEX IF NOT EXISTS idx_meeting_evidence_links_space_status
    ON meeting_evidence_links (space_id, status, created_at DESC);
