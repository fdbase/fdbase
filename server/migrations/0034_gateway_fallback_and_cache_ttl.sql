-- 0034_gateway_fallback_and_cache_ttl.sql
-- Organization-shared LLM provider cooldowns (1/5/25/60m ladder + 10m anti-flap doubling),
-- Space/Bot fallback chains, and Prompt Cache token bucket accounting.
-- Pure standard PostgreSQL 17, idempotent (Expand-and-Contract).

CREATE TABLE IF NOT EXISTS gateway_provider_cooldowns (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    provider_id UUID NOT NULL REFERENCES llm_providers(id) ON DELETE CASCADE,
    model TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL CHECK (
        reason IN (
            'usage_limit',
            'rate_limited',
            'overloaded',
            'out_of_credits',
            'signed_out',
            'not_starting'
        )
    ),
    escalation_step INT NOT NULL DEFAULT 0 CHECK (escalation_step >= 0),
    anti_flap_multiplier INT NOT NULL DEFAULT 1 CHECK (anti_flap_multiplier >= 1),
    cooldown_until TIMESTAMPTZ NOT NULL,
    last_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_recovered_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, provider_id, model)
);

CREATE INDEX IF NOT EXISTS idx_gateway_provider_cooldowns_org_until
    ON gateway_provider_cooldowns (org_id, cooldown_until DESC);

ALTER TABLE spaces
    ADD COLUMN IF NOT EXISTS fallback_chain_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE bots
    ADD COLUMN IF NOT EXISTS fallback_chain_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS cache_read_tokens INT NOT NULL DEFAULT 0;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS cache_write_5m_tokens INT NOT NULL DEFAULT 0;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS cache_write_1h_tokens INT NOT NULL DEFAULT 0;

ALTER TABLE llm_usage_ledger
    ADD COLUMN IF NOT EXISTS fallback_from_provider_id UUID;
