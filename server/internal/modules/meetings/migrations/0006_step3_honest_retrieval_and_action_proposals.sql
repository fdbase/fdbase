-- mod-meetings v6 migration (ADR-0011 Step 3):
--   1. Add capture_sessions.coverage_gaps JSONB for deterministic 7-state honest retrieval (`no_coverage`).
--   2. Create meeting_action_proposals table binding millisecond evidence anchors (`#t=start_ms-end_ms`)
--      to Open Enterprise Ontology actions and Layer 1 core/approvals HITL workflows.
-- Zero cross-module L3 physical FKs: only unidirectional FKs to Layer 1 organizations/spaces/users
-- or intra-module meetings tables.

ALTER TABLE capture_sessions
    ADD COLUMN IF NOT EXISTS coverage_gaps JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS meeting_action_proposals (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id              UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    meeting_id            UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    decided_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    title                 TEXT NOT NULL DEFAULT '',
    summary               TEXT NOT NULL DEFAULT '',
    evidence_uri          TEXT NOT NULL,
    evidence_start_ms     BIGINT NOT NULL DEFAULT 0 CHECK (evidence_start_ms >= 0),
    evidence_end_ms       BIGINT NOT NULL DEFAULT 0 CHECK (evidence_end_ms >= evidence_start_ms),
    playback_start_ms     BIGINT NOT NULL DEFAULT 0 CHECK (playback_start_ms >= 0),
    playback_end_ms       BIGINT NOT NULL DEFAULT 0 CHECK (playback_end_ms >= playback_start_ms),
    action_uri            TEXT NOT NULL,
    risk_level            TEXT NOT NULL DEFAULT 'high'
                          CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    payload_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
    tone_card_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    approval_id           UUID,
    status                TEXT NOT NULL DEFAULT 'draft'
                          CHECK (status IN ('draft', 'pending_approval', 'approved', 'executed', 'rejected', 'failed')),
    execution_result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message         TEXT NOT NULL DEFAULT '',
    decided_at            TIMESTAMPTZ,
    executed_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_meeting_action_proposals_meeting
    ON meeting_action_proposals (meeting_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_meeting_action_proposals_org_space_status
    ON meeting_action_proposals (org_id, space_id, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_meeting_action_proposals_approval
    ON meeting_action_proposals (approval_id)
    WHERE approval_id IS NOT NULL;
