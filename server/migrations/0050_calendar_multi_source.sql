-- 0050_calendar_multi_source.sql
-- Multi-source calendar aggregation: source metadata, visibility, sync tokens,
-- RFC 5545 RECURRENCE-ID overrides, soft tombstones, and PG17-native sync jobs.
-- Pure standard PostgreSQL 17, expand-only and idempotent.

ALTER TABLE calendar_calendars
    ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'native'
        CHECK (source_kind IN (
            'native', 'ics_subscription', 'caldav',
            'eventkit_local', 'mcp_external', 'table_projection'
        )),
    ADD COLUMN IF NOT EXISTS read_only BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_visible BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS sync_url TEXT,
    ADD COLUMN IF NOT EXISTS sync_fallback_urls_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS sync_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS external_calendar_id TEXT,
    ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (sync_status IN ('idle', 'syncing', 'ok', 'error', 'paused', 'reauth_required')),
    ADD COLUMN IF NOT EXISTS sync_token TEXT,
    ADD COLUMN IF NOT EXISTS sync_etag TEXT,
    ADD COLUMN IF NOT EXISTS sync_ctag TEXT,
    ADD COLUMN IF NOT EXISTS sync_interval_secs INTEGER NOT NULL DEFAULT 900
        CHECK (sync_interval_secs >= 60),
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_sync_error TEXT,
    ADD COLUMN IF NOT EXISTS consecutive_sync_failures INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_calendars_space_source_ext
    ON calendar_calendars (space_id, source_kind, external_calendar_id)
    WHERE external_calendar_id IS NOT NULL;

ALTER TABLE calendar_events
    ADD COLUMN IF NOT EXISTS recurrence_id TEXT,
    ADD COLUMN IF NOT EXISTS remote_etag TEXT,
    ADD COLUMN IF NOT EXISTS remote_href TEXT,
    ADD COLUMN IF NOT EXISTS sync_hash TEXT,
    ADD COLUMN IF NOT EXISTS sync_origin TEXT,
    ADD COLUMN IF NOT EXISTS source_deleted_at TIMESTAMPTZ;

-- Smoothly evolve (calendar_id, external_uid) to support RFC 5545 RECURRENCE-ID overrides
-- while keeping recurrence_id IS NULL idempotency 100% compatible with legacy ICS imports.
-- migrate-lint:allow-destructive reason: upgrade idx_calendar_events_cal_ext_uid expression to include COALESCE(recurrence_id, '') for RFC 5545 overrides; sqlx::raw_sql runs inside an implicit transaction where DROP INDEX CONCURRENTLY is rejected by PG17
DROP INDEX IF EXISTS idx_calendar_events_cal_ext_uid;
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_cal_ext_uid
    ON calendar_events (calendar_id, external_uid, COALESCE(recurrence_id, ''))
    WHERE external_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_calendar_events_cal_active_starts
    ON calendar_events (calendar_id, starts_at)
    WHERE source_deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_calendar_events_tombstone_gc
    ON calendar_events (source_deleted_at)
    WHERE source_deleted_at IS NOT NULL;

-- PG17-native sync queue + lease table (zero Redis; FOR UPDATE SKIP LOCKED + debounce).
CREATE TABLE IF NOT EXISTS calendar_sync_jobs (
    calendar_id UUID PRIMARY KEY REFERENCES calendar_calendars(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    trigger_kind TEXT NOT NULL DEFAULT 'poll'
        CHECK (trigger_kind IN ('poll', 'manual', 'webhook', 'eventkit', 'projection')),
    run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_owner TEXT,
    lease_expires_at TIMESTAMPTZ,
    attempt INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_calendar_sync_jobs_due
    ON calendar_sync_jobs (run_after ASC, lease_expires_at);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 50),
    updated_at = now()
WHERE id = 1;
