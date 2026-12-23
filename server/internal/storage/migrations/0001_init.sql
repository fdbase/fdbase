-- FDBase Microkernel Baseline Schema (Standard PostgreSQL 17 — Layer 1 Solid Core Only)
-- Pure Layer 1 microkernel schema covering ONLY the 5 immutable core primitives + Spaces:
--   1. Pure SQL IMMUTABLE JSONB helpers (fdbase_jsonb_*)
--   2. Auth & Organization (7 tables: organizations, departments, users, auth_sessions, api_tokens, user_identities, auth_challenges)
--   3. Spaces & Grants (2 tables: spaces, space_grants)
--   4. Model Gateway & Partitioned Usage Ledger (3 tables: model_providers, model_aliases, llm_usage_logs)
--   5. Approvals & Partitioned Audit (2 tables: approval_requests, audit_logs)
--
-- All Layer 3 business tables (kb, tables, channels, conversations, rag-pgvector) and optional
-- pgvector extensions live exclusively in their owning module migrations under internal/modules/*.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 0. Pure SQL IMMUTABLE Safe Cast Helpers (for expression indexes)
-- ============================================================================

CREATE OR REPLACE FUNCTION fdbase_jsonb_num(v jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'number' AND length(v #>> '{}') <= 64
             AND (v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)([eE][+-]?[0-9]{1,3})?$'
            THEN (v #>> '{}')::numeric
        WHEN jsonb_typeof(v) = 'string' AND length(trim(v #>> '{}')) BETWEEN 1 AND 64
             AND trim(v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)$'
            THEN trim(v #>> '{}')::numeric
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION fdbase_jsonb_text(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN jsonb_typeof(v) IN ('string', 'number', 'boolean') THEN left(v #>> '{}', 512) ELSE NULL END;
$$;

CREATE OR REPLACE FUNCTION fdbase_jsonb_iso_utc(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'string'
             AND (v #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z)?$'
            THEN v #>> '{}'
        ELSE NULL
    END;
$$;

-- ============================================================================
-- 1. Auth & Organization (7 tables)
--    organizations, departments, users, auth_sessions, api_tokens,
--    user_identities, auth_challenges
-- ============================================================================

-- 1.1 organizations
CREATE TABLE IF NOT EXISTS organizations (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug             TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    mode             TEXT NOT NULL DEFAULT 'enterprise'
                     CONSTRAINT chk_organizations_mode CHECK (mode IN ('opc', 'enterprise')),
    base_currency    TEXT NOT NULL DEFAULT 'USD',
    default_locale   TEXT NOT NULL DEFAULT 'en',
    default_timezone TEXT NOT NULL DEFAULT 'UTC',
    settings         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1.2 departments
CREATE TABLE IF NOT EXISTS departments (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    parent_id        UUID REFERENCES departments(id) ON DELETE SET NULL,
    name             TEXT NOT NULL,
    external_dept_id TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_departments_org ON departments (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_external
    ON departments (org_id, external_dept_id)
    WHERE external_dept_id IS NOT NULL;

-- 1.3 users
CREATE TABLE IF NOT EXISTS users (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    department_id        UUID REFERENCES departments(id) ON DELETE SET NULL,
    username             TEXT NOT NULL,
    email                TEXT UNIQUE,
    display_name         TEXT NOT NULL,
    role                 TEXT NOT NULL DEFAULT 'member'
                         CONSTRAINT chk_users_role CHECK (role IN ('owner', 'admin', 'fde', 'member')),
    locale               TEXT NOT NULL DEFAULT 'en',
    timezone             TEXT NOT NULL DEFAULT 'UTC',
    password_hash        TEXT,
    status               TEXT NOT NULL DEFAULT 'active',
    auth_version         INT NOT NULL DEFAULT 1,
    must_change_password BOOLEAN NOT NULL DEFAULT false,
    preferences          TEXT NOT NULL DEFAULT ''
                         CONSTRAINT chk_users_preferences_len CHECK (octet_length(preferences) <= 1024),
    monthly_budget_cents BIGINT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username ON users (username);
CREATE INDEX IF NOT EXISTS idx_users_org_dept ON users (org_id, department_id);

-- 1.4 auth_sessions
CREATE TABLE IF NOT EXISTS auth_sessions (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   BYTEA NOT NULL UNIQUE,
    ip_addr      INET,
    user_agent   TEXT NOT NULL DEFAULT '',
    expires_at   TIMESTAMPTZ NOT NULL,
    revoked_at   TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
    ON auth_sessions (user_id, expires_at DESC)
    WHERE revoked_at IS NULL;

-- 1.5 api_tokens
CREATE TABLE IF NOT EXISTS api_tokens (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash   BYTEA NOT NULL UNIQUE,
    scopes       TEXT[] NOT NULL DEFAULT '{}',
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user
    ON api_tokens (user_id)
    WHERE revoked_at IS NULL;

-- 1.6 user_identities
CREATE TABLE IF NOT EXISTS user_identities (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider     TEXT NOT NULL,
    tenant_key   TEXT NOT NULL DEFAULT '',
    external_uid TEXT NOT NULL,
    profile      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, tenant_key, external_uid),
    CHECK (provider IN ('oidc', 'google', 'entra', 'feishu', 'wecom') OR provider LIKE 'plugin:%')
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (user_id);

-- 1.7 auth_challenges
CREATE TABLE IF NOT EXISTS auth_challenges (
    code_hash      BYTEA PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN (
                       'oidc_state',
                       'desktop_oidc_code',
                       'pair_code',
                       'cli_auth_code',
                       'cli_device_code',
                       'web_session_ticket'
                   )),
    org_id         UUID REFERENCES organizations(id) ON DELETE CASCADE,
    user_id        UUID REFERENCES users(id) ON DELETE CASCADE,
    origin         TEXT NOT NULL DEFAULT '',
    code_challenge TEXT NOT NULL DEFAULT '',
    user_code      TEXT,
    payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
    expires_at     TIMESTAMPTZ NOT NULL,
    consumed_at    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires
    ON auth_challenges (expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_challenges_user_code
    ON auth_challenges (user_code)
    WHERE user_code IS NOT NULL AND consumed_at IS NULL;

-- ============================================================================
-- 2. Spaces & Grants (2 tables)
--    spaces, space_grants
-- ============================================================================

-- 2.1 spaces
CREATE TABLE IF NOT EXISTS spaces (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    owner_id                    UUID REFERENCES users(id) ON DELETE SET NULL,
    kind                        TEXT NOT NULL, -- personal | department | enterprise | project
    slug                        TEXT NOT NULL,
    name                        TEXT NOT NULL,
    description                 TEXT NOT NULL DEFAULT '',
    mount_path                  TEXT NOT NULL, -- relative path under FDBASE_DATA_DIR/spaces
    storage_quota_bytes         BIGINT,
    external_mount_cfg          JSONB NOT NULL DEFAULT '{}'::jsonb,
    audio_ingest_cfg            JSONB NOT NULL DEFAULT '{}'::jsonb,
    pii_redaction_policy        JSONB NOT NULL DEFAULT '{"enabled":false}'::jsonb,
    allow_cross_ref             BOOLEAN NOT NULL DEFAULT false,
    model_policy                TEXT NOT NULL DEFAULT 'any'
                                CONSTRAINT chk_spaces_model_policy CHECK (model_policy IN ('any', 'local_only')),
    refinery_policy             JSONB NOT NULL DEFAULT '{}'::jsonb,
    daily_refinery_budget_cents BIGINT,
    monthly_budget_cents        BIGINT,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

-- 2.2 space_grants
CREATE TABLE IF NOT EXISTS space_grants (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id     UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('org', 'department', 'user')),
    subject_id   UUID NOT NULL,
    permission   TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write', 'admin')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_space_grants_subject
    ON space_grants (subject_type, subject_id);

-- ============================================================================
-- 3. Model Gateway & Partitioned Usage Ledger (3 tables)
--    model_providers, model_aliases, llm_usage_logs
-- ============================================================================

-- 3.1 model_providers
CREATE TABLE IF NOT EXISTS model_providers (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug                    TEXT NOT NULL,
    name                    TEXT NOT NULL DEFAULT '',
    provider_preset         TEXT NOT NULL DEFAULT 'custom',
    protocol                TEXT NOT NULL
                            CONSTRAINT chk_model_providers_protocol
                            CHECK (protocol IN ('openai', 'openai_responses', 'anthropic', 'gemini', 'bedrock', 'vertex')),
    auth_mode               TEXT NOT NULL DEFAULT 'api_key'
                            CONSTRAINT chk_model_providers_auth_mode
                            CHECK (auth_mode IN ('api_key', 'none', 'oauth2', 'aws_sigv4', 'vertex_sa')),
    pricing_currency        TEXT NOT NULL DEFAULT 'USD',
    base_url                TEXT NOT NULL,
    api_key_enc             TEXT,
    extra_headers_enc       TEXT,
    is_local                BOOLEAN NOT NULL DEFAULT false,
    gateway_rewrite_profile TEXT NOT NULL DEFAULT '',
    capabilities            JSONB NOT NULL DEFAULT '{}'::jsonb,
    compat_flags            JSONB NOT NULL DEFAULT '{}'::jsonb,
    request_options         JSONB NOT NULL DEFAULT '{}'::jsonb,
    health_status           TEXT NOT NULL DEFAULT 'unknown'
                            CONSTRAINT chk_model_providers_health_status
                            CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unhealthy')),
    last_probe_at           TIMESTAMPTZ,
    last_probe_latency_ms   INT,
    last_probe_error        TEXT NOT NULL DEFAULT '',
    discovered_models       JSONB NOT NULL DEFAULT '[]'::jsonb,
    revision                BIGINT NOT NULL DEFAULT 1,
    enabled                 BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_model_providers_org_enabled
    ON model_providers (org_id, enabled);

-- 3.2 model_aliases
CREATE TABLE IF NOT EXISTS model_aliases (
    id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    alias                           TEXT NOT NULL,
    provider_id                     UUID NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
    upstream_model                  TEXT NOT NULL,
    fallback_provider_id            UUID REFERENCES model_providers(id) ON DELETE SET NULL,
    fallback_model                  TEXT,
    fallback_chain                  JSONB NOT NULL DEFAULT '[]'::jsonb,
    routing_strategy                TEXT NOT NULL DEFAULT 'priority'
                                    CONSTRAINT chk_model_aliases_routing_strategy
                                    CHECK (routing_strategy IN ('priority', 'failover', 'latency', 'cost', 'round_robin')),
    rate_limit_rpm                  INT,
    rate_limit_tpm                  INT,
    daily_budget_micros             BIGINT,
    pricing_currency                TEXT NOT NULL DEFAULT 'USD'
                                    CONSTRAINT chk_model_aliases_pricing_currency
                                    CHECK (pricing_currency IN ('USD', 'CNY')),
    pricing_overrides               JSONB NOT NULL DEFAULT '{}'::jsonb,
    model_capabilities              JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding_dim                   INT,
    input_price_per_1m_cents        NUMERIC(12, 4) NOT NULL DEFAULT 0,
    output_price_per_1m_cents       NUMERIC(12, 4) NOT NULL DEFAULT 0,
    cached_input_price_per_1m_cents NUMERIC(12, 4) NOT NULL DEFAULT 0,
    created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, alias)
);

CREATE INDEX IF NOT EXISTS idx_model_aliases_provider
    ON model_aliases (provider_id);

-- 3.3 llm_usage_logs (monthly declarative range partitioning + DEFAULT fallback)
CREATE TABLE IF NOT EXISTS llm_usage_logs (
    id                    BIGSERIAL NOT NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    org_id                UUID NOT NULL,
    user_id               UUID,
    space_id              UUID,
    conversation_id       UUID,
    run_id                UUID,
    provider_id           UUID,
    model                 TEXT NOT NULL DEFAULT '',
    source                TEXT NOT NULL DEFAULT 'gateway',
    prompt_tokens         INT NOT NULL DEFAULT 0,
    completion_tokens     INT NOT NULL DEFAULT 0,
    cached_tokens         INT NOT NULL DEFAULT 0,
    reasoning_tokens      BIGINT NOT NULL DEFAULT 0,
    cache_write_5m_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_1h_tokens BIGINT NOT NULL DEFAULT 0,
    original_currency     TEXT NOT NULL DEFAULT 'USD'
                          CONSTRAINT chk_llm_usage_logs_original_currency
                          CHECK (original_currency IN ('USD', 'CNY')),
    fx_rate_snapshot      NUMERIC(18, 8) NOT NULL DEFAULT 1.0,
    estimated_cost_cents  BIGINT NOT NULL DEFAULT 0,
    cost_micros           BIGINT NOT NULL DEFAULT 0,
    is_estimated          BOOLEAN NOT NULL DEFAULT false,
    latency_ms            INT NOT NULL DEFAULT 0,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS llm_usage_logs_default PARTITION OF llm_usage_logs DEFAULT;
CREATE INDEX IF NOT EXISTS idx_llm_usage_logs_org_time
    ON llm_usage_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_logs_space_time
    ON llm_usage_logs (space_id, created_at DESC)
    WHERE space_id IS NOT NULL;

-- ============================================================================
-- 4. Approvals & Partitioned Audit (2 tables)
--    approval_requests, audit_logs
-- ============================================================================

-- 4.1 approval_requests (0-memory unified HITL; soft nullable UUID refs to optional L3 records)
CREATE TABLE IF NOT EXISTS approval_requests (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id UUID,
    run_id          UUID,
    kind            TEXT NOT NULL
                    CONSTRAINT chk_approval_requests_kind_slug
                    CHECK (kind ~ '^[a-z][a-z0-9_.:-]{1,63}$'),
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
    context_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    im_message_ref  JSONB NOT NULL DEFAULT '{}'::jsonb,
    requested_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    decided_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    decision_note   TEXT NOT NULL DEFAULT '',
    decided_at      TIMESTAMPTZ,
    expires_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_approval_requests_pending
    ON approval_requests (org_id, space_id, created_at DESC)
    WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_approval_requests_run
    ON approval_requests (run_id)
    WHERE run_id IS NOT NULL;

-- 4.2 audit_logs (monthly declarative range partitioning + DEFAULT fallback)
CREATE TABLE IF NOT EXISTS audit_logs (
    id             BIGSERIAL NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    org_id         UUID NOT NULL,
    space_id       UUID,
    actor_type     TEXT NOT NULL,
    actor_id       TEXT NOT NULL,
    action         TEXT NOT NULL,
    target_type    TEXT,
    target_id      TEXT,
    impact_metrics JSONB,
    detail         JSONB,
    ip_addr        INET,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS audit_logs_default PARTITION OF audit_logs DEFAULT;
CREATE INDEX IF NOT EXISTS idx_audit_logs_org_time
    ON audit_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_space_time
    ON audit_logs (space_id, created_at DESC)
    WHERE space_id IS NOT NULL;
