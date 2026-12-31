-- FDBase Diagnostics, Crash Reporting, Feedback & Telemetry D1 Schema (ADR-0009)
-- Zero plaintext IP storage; all payloads are redacted on client, server, and ingest edge.

CREATE TABLE IF NOT EXISTS crash_groups (
  fingerprint       TEXT PRIMARY KEY,
  client            TEXT NOT NULL,
  source            TEXT NOT NULL,
  error_type        TEXT NOT NULL,
  sample_message    TEXT NOT NULL,
  first_version     TEXT NOT NULL,
  last_version      TEXT NOT NULL,
  first_seen_at     TEXT NOT NULL,
  last_seen_at      TEXT NOT NULL,
  occurrence_count  INTEGER NOT NULL DEFAULT 1,
  affected_installs INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'open',
  linked_issue_url  TEXT
);

CREATE INDEX IF NOT EXISTS idx_crash_groups_status_last_seen
  ON crash_groups (status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS crash_events (
  crash_id     TEXT PRIMARY KEY,
  fingerprint  TEXT NOT NULL REFERENCES crash_groups(fingerprint),
  install_id   TEXT NOT NULL,
  client       TEXT NOT NULL,
  app_version  TEXT NOT NULL,
  os           TEXT NOT NULL,
  arch         TEXT NOT NULL,
  fatal        INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  user_note    TEXT,
  contact      TEXT,
  triggered_by TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crash_events_fingerprint
  ON crash_events (fingerprint, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_crash_events_install
  ON crash_events (install_id);

CREATE TABLE IF NOT EXISTS feedback_tickets (
  feedback_id      TEXT PRIMARY KEY,
  ticket_code      TEXT NOT NULL UNIQUE,
  install_id       TEXT NOT NULL,
  client           TEXT NOT NULL,
  category         TEXT NOT NULL,
  severity         TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL,
  contact          TEXT,
  app_version      TEXT NOT NULL,
  related_crash_id TEXT,
  env_json         TEXT NOT NULL,
  r2_artifact_keys TEXT NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL DEFAULT 'new',
  created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_tickets_status_created
  ON feedback_tickets (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_feedback_tickets_install
  ON feedback_tickets (install_id);

CREATE TABLE IF NOT EXISTS telemetry_daily (
  day          TEXT NOT NULL,
  install_id   TEXT NOT NULL,
  client       TEXT NOT NULL,
  app_version  TEXT NOT NULL,
  os           TEXT NOT NULL,
  arch         TEXT NOT NULL,
  deploy_mode  TEXT NOT NULL,
  profile      TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (day, install_id, client)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_daily_day_client
  ON telemetry_daily (day DESC, client);

CREATE INDEX IF NOT EXISTS idx_telemetry_daily_install
  ON telemetry_daily (install_id);
