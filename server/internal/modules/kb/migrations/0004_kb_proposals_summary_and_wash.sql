-- 0004_kb_proposals_summary_and_wash.sql:
-- Living KB P1 extensions:
--   1. kb_proposals: human-readable summary_points (1-3 bullets) and security_alerts JSONB.
--   2. space_files: source_role ('raw_archive' | 'living_handbook' | '') & wash_metadata JSONB.
--   3. kb_doc_governance: security_review_required & security_review_reason for S1 ACL-tightening alerts.
-- Owned exclusively by internal/modules/kb. Strictly idempotent Expand-and-Contract DDL
-- with ZERO new tables and ZERO cross-brick physical foreign keys.
-- fdbase:risk=safe

ALTER TABLE kb_proposals
    ADD COLUMN IF NOT EXISTS summary_points  JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS security_alerts JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE space_files
    ADD COLUMN IF NOT EXISTS source_role   TEXT  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS wash_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE kb_doc_governance
    ADD COLUMN IF NOT EXISTS security_review_required BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS security_review_reason   TEXT    NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_space_sec_review
    ON kb_doc_governance (space_id, security_review_required)
    WHERE security_review_required = true;
