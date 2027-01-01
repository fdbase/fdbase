-- 0032_gateway_provider_extensions.sql
-- Expand llm_providers for openai_responses protocol, custom headers/extra_body,
-- per-model sparse capability overrides, and sort_order; expand llm_usage_ledger
-- with retry attempts and structured error_code telemetry.
-- Pure PostgreSQL 17, expand-only and idempotent.

DO $$
DECLARE
    constraint_name TEXT;
BEGIN
    SELECT con.conname
    INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'llm_providers'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%kind%';

    IF constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE llm_providers DROP CONSTRAINT %I', constraint_name);
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = 'llm_providers'
          AND con.conname = 'llm_providers_kind_check'
    ) THEN
        ALTER TABLE llm_providers
            ADD CONSTRAINT llm_providers_kind_check
            CHECK (kind IN (
                'openai_compatible',
                'openai_responses',
                'anthropic',
                'ollama',
                'gemini'
            ));
    END IF;
END
$$;

ALTER TABLE llm_providers
    ADD COLUMN IF NOT EXISTS extra_headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS extra_body_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS model_overrides_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS error_code TEXT,
    ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_llm_usage_ledger_org_provider_created
    ON llm_usage_ledger (org_id, provider_id, created_at DESC)
    WHERE provider_id IS NOT NULL;
