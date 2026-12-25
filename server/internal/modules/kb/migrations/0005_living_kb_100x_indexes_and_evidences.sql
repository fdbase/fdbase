-- 0005_living_kb_100x_indexes_and_evidences.sql:
-- Living KB 100x PG17 performance & consistency upgrade:
--   1. Normalized kb_proposal_evidences join table for O(log N) S1 reverse-invalidation on ACL tighten.
--   2. Partial & prefix covering indexes on kb_doc_governance and kb_proposals.
-- Owned exclusively by internal/modules/kb. Strictly idempotent Expand-and-Contract DDL
-- with ZERO cross-brick physical foreign keys and ZERO rel_path='' root inserts.
-- fdbase:risk=safe

-- 1. Normalized proposal-to-source-evidence join table.
CREATE TABLE IF NOT EXISTS kb_proposal_evidences (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    proposal_id     UUID NOT NULL REFERENCES kb_proposals(id) ON DELETE CASCADE,
    source_file_id  UUID REFERENCES space_files(id) ON DELETE SET NULL,
    source_rel_path TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kb_proposal_evidences_space_path
    ON kb_proposal_evidences (space_id, source_rel_path text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_kb_proposal_evidences_space_file
    ON kb_proposal_evidences (space_id, source_file_id)
    WHERE source_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kb_proposal_evidences_proposal
    ON kb_proposal_evidences (proposal_id);

-- 2. Partial covering index for pending L1 HITL governance approvals.
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_pending_approval
    ON kb_doc_governance (pending_approval_id)
    WHERE pending_approval_id IS NOT NULL;

-- 3. Partial covering index for active review SLA sweeps (next_review_at).
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_active_next_review
    ON kb_doc_governance (next_review_at, review_state)
    WHERE next_review_at IS NOT NULL
      AND lifecycle_status NOT IN ('deprecated', 'archived');

-- 4. Partial covering index for S1 security desensitization alerts ordered by updated_at DESC.
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_space_sec_review_updated
    ON kb_doc_governance (space_id, updated_at DESC)
    WHERE security_review_required = true;

-- 5. Prefix-match index for kb_proposals target_rel_path queries & move/delete cascades.
CREATE INDEX IF NOT EXISTS idx_kb_proposals_space_target_prefix
    ON kb_proposals (space_id, target_rel_path text_pattern_ops);

-- 6. Partial index for stuck approved proposal compensation reaper.
CREATE INDEX IF NOT EXISTS idx_kb_proposals_approved_reaper
    ON kb_proposals (updated_at ASC)
    WHERE status = 'approved';
