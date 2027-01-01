-- 0042_calendar_hardening.sql
-- Hardens calendar_events with RFC 5545 transparency and exdates_json,
-- deduplicates per-space default calendars, and enforces a single default calendar per space.
-- Pure PostgreSQL 17, expand-only and idempotent.

ALTER TABLE calendar_events
    ADD COLUMN IF NOT EXISTS transparency TEXT NOT NULL DEFAULT 'opaque'
        CHECK (transparency IN ('opaque', 'transparent')),
    ADD COLUMN IF NOT EXISTS exdates_json JSONB NOT NULL DEFAULT '[]'::jsonb;

WITH ranked_defaults AS (
    SELECT id,
           ROW_NUMBER() OVER (PARTITION BY space_id ORDER BY created_at ASC, id ASC) AS rn
    FROM calendar_calendars
    WHERE is_default = TRUE
)
UPDATE calendar_calendars
SET is_default = FALSE,
    updated_at = now()
WHERE id IN (SELECT id FROM ranked_defaults WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_calendars_space_default
    ON calendar_calendars (space_id)
    WHERE is_default = TRUE;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 42),
    updated_at = now()
WHERE id = 1;
