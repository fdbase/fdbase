-- 0030_bot_trigger_sop_graph.sql
-- Adds optional SOP DAG blueprint binding (`sop_graph_json`) to `bot_triggers` (ADR-0007 Z-01).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE bot_triggers
    ADD COLUMN IF NOT EXISTS sop_graph_json JSONB;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 30),
    updated_at = NOW()
WHERE id = 1;
