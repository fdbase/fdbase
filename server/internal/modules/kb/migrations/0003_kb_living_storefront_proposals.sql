-- 0003_kb_living_storefront_proposals.sql:
-- Living KB Storefront metadata, AI Knowledge Gardener Proposals,
-- k-anonymity Knowledge Gaps extensions, Share Links 'space' target, and Health Indexes.
-- Owned exclusively by internal/modules/kb. Strictly idempotent Expand-and-Contract DDL
-- with ZERO cross-brick physical foreign keys.
-- fdbase:risk=safe

-- 1. Extend space_folders with directory storefront metadata.
--    IMPORTANT: NEVER insert a rel_path='' root row into space_folders (parent_path generated column
--    would self-reference ''); space root reuses spaces.name / spaces.description + root README.md.
ALTER TABLE space_folders
    ADD COLUMN IF NOT EXISTS display_title        TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS summary              TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS storefront_file_path TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS portal_visible       BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS portal_sort_order    INT NOT NULL DEFAULT 0;

-- 2. Create kb_proposals: structured Living KB update proposals (AI Gardener / human collaborator).
--    Only references same-module tables (space_files, kb_knowledge_gaps) and L1 core tables
--    (organizations, spaces, users). Default risk_level is Fail-Closed ('high').
CREATE TABLE IF NOT EXISTS kb_proposals (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id            UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    proposal_type       TEXT NOT NULL CHECK (proposal_type IN (
                            'update_doc', 'create_doc', 'update_storefront',
                            'deprecate_doc', 'fill_gap', 'verify_renew'
                        )),
    target_rel_path     TEXT NOT NULL,
    target_file_id      UUID REFERENCES space_files(id) ON DELETE SET NULL,
    base_sha256         TEXT NOT NULL DEFAULT '',
    base_version_no     INT,
    title               TEXT NOT NULL,
    rationale           TEXT NOT NULL DEFAULT '',
    proposed_content    TEXT NOT NULL DEFAULT '',
    unified_diff        TEXT NOT NULL DEFAULT '',
    evidence_uris       JSONB NOT NULL DEFAULT '[]'::jsonb,
    confidence_score    DOUBLE PRECISION NOT NULL DEFAULT 0.0
                        CHECK (confidence_score >= 0.0 AND confidence_score <= 1.0),
    risk_level          TEXT NOT NULL DEFAULT 'high'
                        CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    trigger_source      TEXT NOT NULL DEFAULT 'manual'
                        CHECK (trigger_source IN (
                            'manual', 'source_upsert', 'connector_sync',
                            'gap_cluster', 'sla_review', 'meeting_feedback', 'scheduled_digest'
                        )),
    trigger_event_id    TEXT NOT NULL DEFAULT '',
    gap_id              UUID REFERENCES kb_knowledge_gaps(id) ON DELETE SET NULL,
    digest_batch_key    TEXT NOT NULL DEFAULT '',
    dedupe_fingerprint  TEXT NOT NULL DEFAULT '',
    auto_publish        BOOLEAN NOT NULL DEFAULT false,
    approval_id         UUID,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN (
                            'pending', 'approved', 'applied', 'rejected',
                            'superseded', 'conflict', 'expired', 'quarantined'
                        )),
    conflict_reason     TEXT NOT NULL DEFAULT '',
    origin_actor_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by_agent    TEXT NOT NULL DEFAULT '',
    applied_version_no  INT,
    applied_at          TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keep at most one active pending proposal per (space_id, target_rel_path, dedupe_fingerprint).
CREATE UNIQUE INDEX IF NOT EXISTS uq_kb_proposals_active_dedupe
    ON kb_proposals (space_id, target_rel_path, dedupe_fingerprint)
    WHERE status = 'pending' AND dedupe_fingerprint <> '';

CREATE INDEX IF NOT EXISTS idx_kb_proposals_space_status
    ON kb_proposals (space_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kb_proposals_approval
    ON kb_proposals (approval_id)
    WHERE approval_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kb_proposals_digest
    ON kb_proposals (space_id, digest_batch_key, status)
    WHERE digest_batch_key <> '';

-- 3. Idempotently extend share_links target_type check constraint to allow 'space' (whole-space portal).
DO $$
DECLARE
    con RECORD;
BEGIN
    FOR con IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'share_links'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%target_type%'
    LOOP
        EXECUTE format('ALTER TABLE share_links DROP CONSTRAINT IF EXISTS %I', con.conname);
    END LOOP;

    ALTER TABLE share_links
        ADD CONSTRAINT chk_share_links_target_type
        CHECK (target_type IN ('space', 'file', 'folder', 'doc_published', 'table_view', 'table_form'));
END $$;

-- 4. Idempotently extend kb_knowledge_gaps for S3 k-anonymity (distinct asker hashes & count)
--    and support 'dismissed' status alongside legacy statuses.
ALTER TABLE kb_knowledge_gaps
    ADD COLUMN IF NOT EXISTS asker_hashes  JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS unique_askers INT NOT NULL DEFAULT 0;

DO $$
DECLARE
    con RECORD;
BEGIN
    FOR con IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'kb_knowledge_gaps'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE kb_knowledge_gaps DROP CONSTRAINT IF EXISTS %I', con.conname);
    END LOOP;

    ALTER TABLE kb_knowledge_gaps
        ADD CONSTRAINT chk_kb_knowledge_gaps_status
        CHECK (status IN ('open', 'in_progress', 'resolved', 'ignored', 'dismissed'));
END $$;

CREATE INDEX IF NOT EXISTS idx_kb_knowledge_gaps_space_kanon
    ON kb_knowledge_gaps (space_id, status, unique_askers DESC, hit_count DESC);

-- 5. Add health aggregation index on kb_doc_governance.
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_space_review
    ON kb_doc_governance (space_id, review_state, lifecycle_status);
