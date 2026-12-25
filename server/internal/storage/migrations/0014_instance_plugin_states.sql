-- 0014_instance_plugin_states.sql
-- Persists runtime enable/disable state for built-in Layer 3 modules and active preset/profile
-- metadata so instances support zero-restart hot toggling without ever dropping module tables.
-- fdbase:risk=safe

CREATE TABLE IF NOT EXISTS instance_plugin_states (
    slug        TEXT PRIMARY KEY,
    enabled     BOOLEAN NOT NULL,
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    source      TEXT NOT NULL DEFAULT 'profile',
    updated_by  TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS instance_runtime_settings (
    id               SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    active_preset_id TEXT NOT NULL DEFAULT '',
    active_profile   TEXT NOT NULL DEFAULT '',
    updated_by       TEXT,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
