-- 0032_gateway_provider_extensions.sql
-- Extends llm_providers with openai_responses protocol, extra headers, sparse model config overlays,
-- sort order, and enriches llm_usage_ledger with retry/error diagnostics.
-- Pure standard PostgreSQL 17, idempotent.

ALTER TABLE llm_providers
    DROP CONSTRAINT IF EXISTS llm_providers_kind_check;

ALTER TABLE llm_providers
    ADD CONSTRAINT llm_providers_kind_check
    CHECK (kind IN ('openai_compatible', 'openai_responses', 'anthropic', 'ollama', 'gemini'));

ALTER TABLE llm_providers
    ADD COLUMN IF NOT EXISTS extra_headers_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE llm_providers
    ADD COLUMN IF NOT EXISTS model_configs_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE llm_providers
    ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_llm_providers_org_sort
    ON llm_providers (org_id, sort_order ASC, created_at ASC);

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS error_code TEXT;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_llm_usage_ledger_org_provider_created
    ON llm_usage_ledger (org_id, provider_id, created_at DESC);
