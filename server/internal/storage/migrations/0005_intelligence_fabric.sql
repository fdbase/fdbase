-- 0005_intelligence_fabric.sql
-- Additive evolution for Unified Intelligence Fabric (BYOK Gateway + BYOS Agents + 6-dim Multi-Currency Ledger)
-- Preserves the strict 29-table microkernel budget (0 new tables) and is 100% idempotent.

-- 1. model_providers: multi-protocol, encrypted custom headers, compat flags, probe health & discovered catalog
ALTER TABLE model_providers
    ADD COLUMN IF NOT EXISTS auth_mode             TEXT NOT NULL DEFAULT 'api_key',
    ADD COLUMN IF NOT EXISTS extra_headers_enc     TEXT,
    ADD COLUMN IF NOT EXISTS compat_flags          JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS request_options       JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS health_status         TEXT NOT NULL DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS last_probe_at         TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_probe_latency_ms INT,
    ADD COLUMN IF NOT EXISTS last_probe_error      TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS discovered_models     JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS revision              BIGINT NOT NULL DEFAULT 1;

DO $$
DECLARE
    con_name TEXT;
BEGIN
    FOR con_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'model_providers'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%protocol%'
    LOOP
        EXECUTE format('ALTER TABLE model_providers DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    ALTER TABLE model_providers
        ADD CONSTRAINT chk_model_providers_protocol
        CHECK (protocol IN ('openai', 'openai_responses', 'anthropic', 'gemini', 'bedrock', 'vertex'));

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_model_providers_auth_mode'
          AND conrelid = 'model_providers'::regclass
    ) THEN
        ALTER TABLE model_providers
            ADD CONSTRAINT chk_model_providers_auth_mode
            CHECK (auth_mode IN ('api_key', 'none', 'oauth2', 'aws_sigv4', 'vertex_sa'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_model_providers_health_status'
          AND conrelid = 'model_providers'::regclass
    ) THEN
        ALTER TABLE model_providers
            ADD CONSTRAINT chk_model_providers_health_status
            CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unhealthy'));
    END IF;
END $$;

-- 2. model_aliases: multi-hop failover chain, routing strategy, rate/budget limits, currency & capabilities
ALTER TABLE model_aliases
    ADD COLUMN IF NOT EXISTS fallback_chain       JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS routing_strategy     TEXT NOT NULL DEFAULT 'priority',
    ADD COLUMN IF NOT EXISTS rate_limit_rpm       INT,
    ADD COLUMN IF NOT EXISTS rate_limit_tpm       INT,
    ADD COLUMN IF NOT EXISTS daily_budget_micros  BIGINT,
    ADD COLUMN IF NOT EXISTS pricing_currency     TEXT NOT NULL DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS pricing_overrides    JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS model_capabilities   JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_model_aliases_routing_strategy'
          AND conrelid = 'model_aliases'::regclass
    ) THEN
        ALTER TABLE model_aliases
            ADD CONSTRAINT chk_model_aliases_routing_strategy
            CHECK (routing_strategy IN ('priority', 'failover', 'latency', 'cost', 'round_robin'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_model_aliases_pricing_currency'
          AND conrelid = 'model_aliases'::regclass
    ) THEN
        ALTER TABLE model_aliases
            ADD CONSTRAINT chk_model_aliases_pricing_currency
            CHECK (pricing_currency IN ('USD', 'CNY'));
    END IF;
END $$;

-- 3. llm_usage_logs: 6-dim raw token counters + micro-unit multi-currency integer ledger (0 new tables)
-- Reuses existing columns from 0003_kernel_core.sql: prompt_tokens, completion_tokens, cached_tokens,
-- original_currency, fx_rate_snapshot NUMERIC(18,8), and estimated_cost_cents (kept for backward compatibility).
-- Adds only the 4 missing columns; BYOS runs record source='byos_acp'/'byos_local', cost_micros=0 & estimated_cost_cents=0.
ALTER TABLE llm_usage_logs
    ADD COLUMN IF NOT EXISTS reasoning_tokens       BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cache_write_5m_tokens  BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cache_write_1h_tokens  BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cost_micros            BIGINT NOT NULL DEFAULT 0;

-- Normalize any pre-existing legacy currency values before attaching CHECK constraint.
UPDATE llm_usage_logs
SET original_currency = CASE
    WHEN upper(trim(original_currency)) = 'CNY' THEN 'CNY'
    ELSE 'USD'
END
WHERE original_currency NOT IN ('USD', 'CNY');

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_llm_usage_logs_original_currency'
          AND conrelid = 'llm_usage_logs'::regclass
    ) THEN
        ALTER TABLE llm_usage_logs
            ADD CONSTRAINT chk_llm_usage_logs_original_currency
            CHECK (original_currency IN ('USD', 'CNY'));
    END IF;
END $$;

-- 4. agent_runs: execution locality, billing mode (BYOK vs BYOS), external ACP/CLI session handle
ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS execution_locality  TEXT NOT NULL DEFAULT 'server_process',
    ADD COLUMN IF NOT EXISTS billing_mode        TEXT NOT NULL DEFAULT 'byok_api',
    ADD COLUMN IF NOT EXISTS external_session_id TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS runner_meta         JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_agent_runs_locality'
          AND conrelid = 'agent_runs'::regclass
    ) THEN
        ALTER TABLE agent_runs
            ADD CONSTRAINT chk_agent_runs_locality
            CHECK (execution_locality IN ('server_process', 'server_container', 'electron_local', 'remote_node'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_agent_runs_billing_mode'
          AND conrelid = 'agent_runs'::regclass
    ) THEN
        ALTER TABLE agent_runs
            ADD CONSTRAINT chk_agent_runs_billing_mode
            CHECK (billing_mode IN ('byok_api', 'byos_subscription', 'local_free'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_agent_runs_compute_node
    ON agent_runs (compute_node_id, started_at DESC)
    WHERE compute_node_id IS NOT NULL;
