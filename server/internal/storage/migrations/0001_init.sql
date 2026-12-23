-- FDBase Microkernel Baseline Schema (PostgreSQL 17 + pgvector)
-- Clean single-file squashed baseline covering:
--   1. Pure SQL IMMUTABLE JSONB helpers (fdbase_jsonb_*)
--   2. Auth & Organization (7 tables: organizations, departments, users, auth_sessions, api_tokens, user_identities, auth_challenges)
--   3. Spaces, Folders, Polymorphic Search & Share Links (7 tables: spaces, space_grants, space_folders, space_files, space_file_versions, document_chunks, share_links)
--   4. Model Gateway & Partitioned Usage Ledger (3 tables: model_providers, model_aliases, llm_usage_logs)
--   5. Channels, Unified Conversations & Agent Runs, Approvals & Audit (7 tables: im_channels, conversations, conversation_participants, agent_runs, conversation_messages, approval_requests, audit_logs)
--   6. Multi-Dimensional Tables & Durable Diff Staging (8 tables: tables, table_fields, table_views, table_records, table_record_revisions, table_record_links, table_sequences, table_staged_batches)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Install pgvector opportunistically when available on the PostgreSQL server;
-- pure standard PostgreSQL 17 deployments without pgvector proceed cleanly with PG FTS.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
    END IF;
END $$;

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
-- 2. Spaces, Folders, Polymorphic Search & Share Links (7 tables)
--    spaces, space_grants, space_folders, space_files, space_file_versions,
--    document_chunks, share_links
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

-- 2.3 space_folders
CREATE TABLE IF NOT EXISTS space_folders (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    parent_path    TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    pinned         BOOLEAN NOT NULL DEFAULT FALSE,
    trash_batch_id UUID,
    deleted_at     TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_folders_path
    ON space_folders (space_id, rel_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_parent
    ON space_folders (space_id, parent_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_rel_prefix
    ON space_folders (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_folders_trash_batch
    ON space_folders (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;

-- 2.4 space_files
CREATE TABLE IF NOT EXISTS space_files (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id              UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path              TEXT NOT NULL,
    parent_path           TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    size_bytes            BIGINT NOT NULL DEFAULT 0,
    mime_type             TEXT NOT NULL DEFAULT 'application/octet-stream',
    sha256                TEXT,
    pinned                BOOLEAN NOT NULL DEFAULT FALSE,
    trash_batch_id        UUID,
    refinery_tier         TEXT NOT NULL DEFAULT 'meta_only'
                          CONSTRAINT chk_space_files_refinery_tier
                          CHECK (refinery_tier IN ('meta_only', 'tier0_builtin', 'tier1_sidecar', 'tier2_vlm', 'full')),
    refinery_status       TEXT NOT NULL DEFAULT 'pending',
    refinery_cache_sha256 TEXT,
    refinery_engine       TEXT NOT NULL DEFAULT '',
    refinery_profile_hash TEXT NOT NULL DEFAULT '',
    refinery_error        TEXT NOT NULL DEFAULT '',
    refinery_warnings     JSONB NOT NULL DEFAULT '[]'::jsonb,
    refinery_meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
    chunks_count          INT NOT NULL DEFAULT 0,
    last_job_id           TEXT NOT NULL DEFAULT '',
    refined_at            TIMESTAMPTZ,
    deleted_at            TIMESTAMPTZ,
    updated_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_files_path
    ON space_files (space_id, rel_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_space_active
    ON space_files (space_id, updated_at DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_parent
    ON space_files (space_id, parent_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_rel_prefix
    ON space_files (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_trash_batch
    ON space_files (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_refinery_status
    ON space_files (space_id, refinery_status)
    WHERE deleted_at IS NULL;

-- 2.5 space_file_versions
CREATE TABLE IF NOT EXISTS space_file_versions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_id       UUID NOT NULL REFERENCES space_files(id) ON DELETE CASCADE,
    version_no    INT NOT NULL,
    sha256        TEXT,
    external_rev  TEXT,
    size_bytes    BIGINT NOT NULL DEFAULT 0,
    note          TEXT NOT NULL DEFAULT '',
    snapshot_path TEXT NOT NULL DEFAULT '',
    created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (file_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_space_file_versions_file
    ON space_file_versions (file_id, version_no DESC);

-- 2.6 document_chunks (pure polymorphic fdb:// URI schema)
CREATE TABLE IF NOT EXISTS document_chunks (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_provider    TEXT NOT NULL DEFAULT 'vfs',
    source_kind        TEXT NOT NULL DEFAULT 'file',
    source_uri         TEXT NOT NULL,
    source_rev         TEXT NOT NULL DEFAULT '',
    chunk_index        INT NOT NULL,
    parent_chunk_index INT NOT NULL DEFAULT -1,
    block_type         TEXT NOT NULL DEFAULT 'paragraph',
    heading_path       TEXT NOT NULL DEFAULT '',
    content            TEXT NOT NULL,
    anchor_meta        JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding_dim      INT,
    embedding_model    TEXT NOT NULL DEFAULT '',
    search_tokens      TSVECTOR NOT NULL DEFAULT ''::tsvector,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, source_provider, source_uri, chunk_index)
) WITH (autovacuum_vacuum_scale_factor = 0.05);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS embedding vector;
    ELSE
        ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS embedding TEXT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_document_chunks_space
    ON document_chunks (space_id);
CREATE INDEX IF NOT EXISTS idx_document_chunks_space_provider
    ON document_chunks (space_id, source_provider, source_kind);
CREATE INDEX IF NOT EXISTS idx_document_chunks_fts
    ON document_chunks USING gin (search_tokens);
CREATE INDEX IF NOT EXISTS idx_document_chunks_parent_idx
    ON document_chunks (space_id, source_provider, source_uri, parent_chunk_index)
    WHERE parent_chunk_index >= 0;

-- 2.7 share_links
CREATE TABLE IF NOT EXISTS share_links (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    token_hash     BYTEA NOT NULL UNIQUE,
    target_type    TEXT NOT NULL CHECK (target_type IN ('file', 'table_view', 'table_form')),
    target_id      UUID NOT NULL,
    display_locale TEXT,
    password_hash  TEXT,
    watermark_text TEXT NOT NULL DEFAULT '',
    allow_download BOOLEAN NOT NULL DEFAULT true,
    max_views      INT,
    view_count     INT NOT NULL DEFAULT 0,
    expires_at     TIMESTAMPTZ,
    revoked_at     TIMESTAMPTZ,
    created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_share_links_space
    ON share_links (space_id, target_type, target_id)
    WHERE revoked_at IS NULL;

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
-- 4. Channels, Unified Conversations & Agent Runs, Approvals & Audit (7 tables)
--    im_channels, conversations, conversation_participants, agent_runs,
--    conversation_messages, approval_requests, audit_logs
-- ============================================================================

-- 4.1 im_channels
CREATE TABLE IF NOT EXISTS im_channels (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind                TEXT NOT NULL CHECK (kind IN ('official_builtin', 'official_plugin', 'external_plugin')),
    driver              TEXT NOT NULL CHECK (driver IN ('feishu_larkws', 'wecom_openws', 'wecom_app', 'email_imap_smtp', 'email_oauth2', 'plugin')),
    transport           TEXT NOT NULL CHECK (transport IN ('builtin', 'reverse_ws', 'webhook')),
    slug                TEXT NOT NULL,
    name                TEXT NOT NULL,
    plugin_endpoint_url TEXT NOT NULL DEFAULT '',
    manifest_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    credentials_enc     TEXT,
    webhook_secret_enc  TEXT,
    risk_level          TEXT NOT NULL DEFAULT 'official_api' CHECK (risk_level IN ('official_api', 'unofficial_bridge')),
    enabled             BOOLEAN NOT NULL DEFAULT false,
    risk_ack_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_im_channels_org_enabled
    ON im_channels (org_id, enabled);

-- 4.2 conversations
CREATE TABLE IF NOT EXISTS conversations (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id            UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    project_id          UUID,
    origin              TEXT NOT NULL DEFAULT 'native' CHECK (origin IN ('native', 'channel', 'import')),
    source_driver       TEXT NOT NULL DEFAULT 'fdbase',
    channel_id          UUID REFERENCES im_channels(id) ON DELETE SET NULL,
    external_thread_key TEXT,
    contact_key         TEXT,
    slug                TEXT NOT NULL,
    title               TEXT NOT NULL DEFAULT 'New Conversation',
    kind                TEXT NOT NULL DEFAULT 'dm' CHECK (kind IN ('dm', 'group', 'panel', 'war_room', 'channel')),
    mode                TEXT NOT NULL DEFAULT 'direct' CHECK (mode IN ('direct', 'mention', 'round_robin', 'moderator', 'parallel_synthesis', 'debate', 'relay')),
    visibility          TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'space')),
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
    owner_id            UUID REFERENCES users(id) ON DELETE SET NULL,
    pinned              BOOLEAN NOT NULL DEFAULT false,
    policy              JSONB NOT NULL DEFAULT '{"max_agents_per_turn":4,"max_rounds":3,"context_budget_tokens":24000,"daily_budget_cents":500,"allow_external_agents":false,"auto_summary":true,"retention_days":180}'::jsonb,
    memory_md           TEXT NOT NULL DEFAULT '',
    memory_version      INT NOT NULL DEFAULT 0,
    summary_text        TEXT,
    pinned_message_ids  BIGINT[] NOT NULL DEFAULT '{}',
    ingest_state        JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_message_at     TIMESTAMPTZ,
    last_seq            BIGINT NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug),
    CONSTRAINT conversations_source_driver_check CHECK (
        source_driver IN (
            'fdbase', 'feishu', 'wecom', 'wechat_clawbot', 'dingtalk', 'slack',
            'telegram', 'discord', 'whatsapp_cloud', 'ms_teams',
            'email_imap', 'email_oauth2', 'file_import'
        ) OR source_driver LIKE 'plugin:%'
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_conversations_external_thread
    ON conversations (space_id, source_driver, external_thread_key)
    WHERE external_thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_inbox
    ON conversations (space_id, last_message_at DESC)
    WHERE status = 'active';

-- 4.3 conversation_participants
CREATE TABLE IF NOT EXISTS conversation_participants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    subject_type    TEXT NOT NULL CHECK (subject_type IN ('user', 'agent', 'contact')),
    subject_id      UUID NOT NULL,
    role            TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'moderator', 'member', 'observer')),
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'left')),
    external_handle TEXT,
    display_name    TEXT,
    avatar_ref      TEXT,
    last_read_seq   BIGINT NOT NULL DEFAULT 0,
    meta            JSONB NOT NULL DEFAULT '{}'::jsonb,
    joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at         TIMESTAMPTZ,
    UNIQUE (conversation_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_conv_participants_subject
    ON conversation_participants (subject_type, subject_id);
CREATE INDEX IF NOT EXISTS idx_conv_participants_handle
    ON conversation_participants (external_handle)
    WHERE external_handle IS NOT NULL;

-- 4.4 agent_runs
CREATE TABLE IF NOT EXISTS agent_runs (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id             UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id      UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    participant_id       UUID REFERENCES conversation_participants(id) ON DELETE SET NULL,
    triggered_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    owner_node           TEXT NOT NULL DEFAULT '',
    compute_node_id      UUID,
    engine               TEXT NOT NULL DEFAULT 'pi',
    model_alias          TEXT NOT NULL DEFAULT 'default',
    mode                 TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('execute', 'plan', 'deep_plan')),
    status               TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'waiting_approval', 'completed', 'aborted', 'failed')),
    execution_locality   TEXT NOT NULL DEFAULT 'server_process'
                         CONSTRAINT chk_agent_runs_locality
                         CHECK (execution_locality IN ('server_process', 'server_container', 'desktop_local', 'remote_node')),
    billing_mode         TEXT NOT NULL DEFAULT 'byok_api'
                         CONSTRAINT chk_agent_runs_billing_mode
                         CHECK (billing_mode IN ('byok_api', 'byos_subscription', 'local_free')),
    external_session_id  TEXT NOT NULL DEFAULT '',
    runner_meta          JSONB NOT NULL DEFAULT '{}'::jsonb,
    session_dir          TEXT NOT NULL DEFAULT '',
    parent_run_id        UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    context_manifest     JSONB,
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at          TIMESTAMPTZ,
    error                TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_conv
    ON agent_runs (conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_active
    ON agent_runs (status, started_at DESC)
    WHERE status IN ('queued', 'running', 'waiting_approval');
CREATE INDEX IF NOT EXISTS idx_agent_runs_compute_node
    ON agent_runs (compute_node_id, started_at DESC)
    WHERE compute_node_id IS NOT NULL;

-- 4.5 conversation_messages (append-only)
CREATE TABLE IF NOT EXISTS conversation_messages (
    id                    BIGSERIAL PRIMARY KEY,
    conversation_id       UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq                   BIGINT NOT NULL,
    external_message_id   TEXT,
    external_parent_id    TEXT,
    direction             TEXT NOT NULL DEFAULT 'internal' CHECK (direction IN ('inbound', 'outbound', 'internal')),
    sent_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    edited_at             TIMESTAMPTZ,
    deleted_at            TIMESTAMPTZ,
    sender_participant_id UUID REFERENCES conversation_participants(id) ON DELETE SET NULL,
    sender_type           TEXT NOT NULL CHECK (sender_type IN ('user', 'agent', 'contact', 'system')),
    message_kind          TEXT NOT NULL DEFAULT 'text' CHECK (message_kind IN ('text', 'media', 'plan', 'tool_call', 'tool_result', 'artifact', 'approval', 'summary', 'handoff', 'system')),
    content_md            TEXT NOT NULL DEFAULT '',
    content_json          JSONB,
    mentions              UUID[] NOT NULL DEFAULT '{}',
    refs                  JSONB NOT NULL DEFAULT '[]'::jsonb,
    citations             JSONB NOT NULL DEFAULT '[]'::jsonb,
    reactions             JSONB NOT NULL DEFAULT '{}'::jsonb,
    tool_meta             JSONB NOT NULL DEFAULT '{}'::jsonb,
    run_id                UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    status                TEXT NOT NULL DEFAULT 'streaming' CHECK (status IN ('streaming', 'complete', 'failed', 'redacted')),
    token_usage           JSONB NOT NULL DEFAULT '{}'::jsonb,
    error                 TEXT,
    pinned                BOOLEAN NOT NULL DEFAULT false,
    parent_message_id     BIGINT REFERENCES conversation_messages(id) ON DELETE SET NULL,
    search_tokens         TSVECTOR NOT NULL DEFAULT ''::tsvector,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at          TIMESTAMPTZ,
    redacted_at           TIMESTAMPTZ,
    UNIQUE (conversation_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_conv_messages_seq
    ON conversation_messages (conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_conv_messages_sent
    ON conversation_messages (conversation_id, sent_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conv_messages_external
    ON conversation_messages (conversation_id, external_message_id)
    WHERE external_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conv_messages_gin
    ON conversation_messages USING gin (search_tokens);
CREATE INDEX IF NOT EXISTS idx_conv_messages_refs
    ON conversation_messages USING gin (refs jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_conv_messages_pinned
    ON conversation_messages (conversation_id, created_at DESC)
    WHERE pinned = true;

-- 4.6 approval_requests (0-memory unified HITL)
CREATE TABLE IF NOT EXISTS approval_requests (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    run_id          UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('tool_l3', 'workflow_gate', 'extract_import', 'dev_work_publish', 'git_write')),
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

-- 4.7 audit_logs (monthly declarative range partitioning + DEFAULT fallback)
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

-- ============================================================================
-- 5. Multi-Dimensional Tables & Durable Diff Staging (8 tables)
--    tables, table_fields, table_views, table_records,
--    table_record_revisions, table_record_links, table_sequences,
--    table_staged_batches
-- ============================================================================

-- 5.1 tables
CREATE TABLE IF NOT EXISTS tables (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id             UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug                 TEXT NOT NULL,
    name                 TEXT NOT NULL,
    description          TEXT NOT NULL DEFAULT '',
    primary_field_id     UUID,
    approval_lock_fields TEXT[] NOT NULL DEFAULT '{}',
    created_by           UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_tables_space ON tables (space_id);

-- 5.2 table_fields
CREATE TABLE IF NOT EXISTS table_fields (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id        UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    field_key       TEXT NOT NULL,
    name            TEXT NOT NULL,
    type            TEXT NOT NULL CHECK (length(trim(type)) > 0),
    ai_block_preset TEXT,
    options         JSONB NOT NULL DEFAULT '{}'::jsonb,
    position        INT NOT NULL DEFAULT 0,
    indexed         BOOLEAN NOT NULL DEFAULT false,
    sensitive       BOOLEAN NOT NULL DEFAULT false,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (table_id, field_key)
);

CREATE INDEX IF NOT EXISTS idx_table_fields_table_pos
    ON table_fields (table_id, position);

-- 5.3 table_views
CREATE TABLE IF NOT EXISTS table_views (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id   UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL
               CONSTRAINT table_views_kind_check
               CHECK (kind IN ('grid', 'kanban', 'calendar', 'gallery', 'form')),
    config     JSONB NOT NULL DEFAULT '{}'::jsonb,
    position   INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_table_views_table_pos
    ON table_views (table_id, position);

-- 5.4 table_records (LZ4 dual JSONB + cell_sources + autovacuum tuning)
CREATE TABLE IF NOT EXISTS table_records (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    table_id        UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    auto_number     BIGINT NOT NULL,
    data            JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    computed        JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    cell_sources    JSONB COMPRESSION lz4 NOT NULL DEFAULT '{}'::jsonb,
    recalc_status   TEXT NOT NULL DEFAULT 'idle' CHECK (recalc_status IN ('idle', 'calculating')),
    data_version    INT NOT NULL DEFAULT 1,
    locked          BOOLEAN NOT NULL DEFAULT false,
    created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by_type TEXT NOT NULL DEFAULT 'user' CHECK (updated_by_type IN ('user', 'agent', 'workflow', 'import', 'system')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at      TIMESTAMPTZ,
    UNIQUE (table_id, auto_number)
) WITH (autovacuum_vacuum_scale_factor = 0.05);

CREATE INDEX IF NOT EXISTS idx_tr_data_gin
    ON table_records USING gin (data jsonb_path_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tr_table_active
    ON table_records (table_id, auto_number DESC)
    WHERE deleted_at IS NULL;

-- 5.5 table_record_revisions (supports batch_id / run_id one-click Undo)
CREATE TABLE IF NOT EXISTS table_record_revisions (
    id           BIGSERIAL PRIMARY KEY,
    table_id     UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    record_id    UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    batch_id     UUID,
    run_id       UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
    data_version INT NOT NULL,
    before_diff  JSONB NOT NULL DEFAULT '{}'::jsonb,
    after_diff   JSONB NOT NULL DEFAULT '{}'::jsonb,
    actor_type   TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'workflow', 'import')),
    actor_id     TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_table_record_revisions_record
    ON table_record_revisions (record_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_table_record_revisions_batch
    ON table_record_revisions (batch_id)
    WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_table_record_revisions_run
    ON table_record_revisions (run_id)
    WHERE run_id IS NOT NULL;

-- 5.6 table_record_links (bidirectional relation source of truth)
CREATE TABLE IF NOT EXISTS table_record_links (
    field_id       UUID NOT NULL REFERENCES table_fields(id) ON DELETE CASCADE,
    from_record_id UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    to_record_id   UUID NOT NULL REFERENCES table_records(id) ON DELETE CASCADE,
    from_table_id  UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    to_table_id    UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    position       INT NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (field_id, from_record_id, to_record_id)
);

CREATE INDEX IF NOT EXISTS idx_table_record_links_to
    ON table_record_links (to_table_id, to_record_id);
CREATE INDEX IF NOT EXISTS idx_table_record_links_from
    ON table_record_links (from_table_id, from_record_id, field_id, position);

-- 5.7 table_sequences (concurrent atomic auto_number allocator)
CREATE TABLE IF NOT EXISTS table_sequences (
    table_id   UUID PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
    last_value BIGINT NOT NULL DEFAULT 0
);

-- 5.8 table_staged_batches (durable, HA-safe AI/bulk diff staging proposals)
CREATE TABLE IF NOT EXISTS table_staged_batches (
    id            UUID PRIMARY KEY,
    table_id      UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    space_id      UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    summary_text  TEXT NOT NULL DEFAULT '',
    extract_mode  TEXT NOT NULL DEFAULT '',
    rows_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    proposal_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
);

CREATE INDEX IF NOT EXISTS idx_table_staged_batches_table_created
    ON table_staged_batches (table_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_table_staged_batches_expires
    ON table_staged_batches (expires_at);
