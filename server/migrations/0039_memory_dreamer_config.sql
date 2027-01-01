-- 0039_memory_dreamer_config.sql
-- Integrates background memory dreamer toggle into Space MemoryHub provider bindings
-- instead of exposing core.memory_dreamer as a standalone Core Plugin.
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE memory_provider_bindings
    ADD COLUMN IF NOT EXISTS dreamer_enabled BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 39),
    updated_at = now()
WHERE id = 1;
