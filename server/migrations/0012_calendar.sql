-- 0012_calendar.sql
-- Team calendars, recurring events, soft fdb:// cross-module links, and ICS import/export support.
-- Pure standard PostgreSQL 17, expand-only and idempotent, zero cross-module foreign keys.

CREATE TABLE IF NOT EXISTS calendar_calendars (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'accent',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_calendar_calendars_org_space
    ON calendar_calendars (org_id, space_id);
CREATE INDEX IF NOT EXISTS idx_calendar_calendars_space_created
    ON calendar_calendars (space_id, created_at DESC);

CREATE TABLE IF NOT EXISTS calendar_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id UUID NOT NULL REFERENCES calendar_calendars(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    all_day BOOLEAN NOT NULL DEFAULT FALSE,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    rrule TEXT,
    status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'tentative', 'cancelled')),
    attendees_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    linked_uris_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    external_uid TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_calendar_events_org_space_starts
    ON calendar_events (org_id, space_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_calendar_events_calendar_starts
    ON calendar_events (calendar_id, starts_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_cal_ext_uid
    ON calendar_events (calendar_id, external_uid)
    WHERE external_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calendar_events_search_tsv
    ON calendar_events USING GIN (
        to_tsvector(
            'simple',
            coalesce(title, '') || ' ' || coalesce(description, '') || ' ' || coalesce(location, '')
        )
    );

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 12),
    updated_at = now()
WHERE id = 1;
