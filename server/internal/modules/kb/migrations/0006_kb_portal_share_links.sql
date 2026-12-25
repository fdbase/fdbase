-- 0006_kb_portal_share_links.sql:
-- ADR-0007 Phase P2 (S4 Zero-Leak Public Reading Portal):
-- Idempotently extend share_links with portal display metadata, normalized folder path cache,
-- password_version for instant unlock-cookie revocation on password rotation, and updated_at.
-- Owned exclusively by internal/modules/kb. ZERO new tables, ZERO cross-brick physical foreign keys,
-- and ZERO rel_path='' inserts into space_folders.
-- fdbase:risk=safe

ALTER TABLE share_links
    ADD COLUMN IF NOT EXISTS title            TEXT        NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS subtitle         TEXT        NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS target_path      TEXT        NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS password_version INT         NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_share_links_space_created
    ON share_links (space_id, created_at DESC);
