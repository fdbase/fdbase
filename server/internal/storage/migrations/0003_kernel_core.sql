-- FDBox Microkernel Core Schema (22 non-table kernel tables)
-- Idempotently upgrades prototype 0001/0002 tables and creates the full microkernel
-- foundation across Auth/Org (6), Spaces/Search/Share (6), Gateway/Usage (3),
-- Unified Conversations/Runs (4), and Approvals/Channels/Audit (3).
-- Note: legacy prototype table `agent_sessions` is intentionally retained for
-- backward compatibility with existing prototype handlers/tests until cutover.

-- ============================================================================
-- 1. Auth & Organization (6 tables)
--    organizations, departments, users, auth_sessions, api_tokens, user_identities
-- ============================================================================

-- 1.1 organizations
ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS mode             TEXT NOT NULL DEFAULT 'enterprise',
    ADD COLUMN IF NOT EXISTS base_currency    TEXT NOT NULL DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS default_locale   TEXT NOT NULL DEFAULT 'en',
    ADD COLUMN IF NOT EXISTS default_timezone TEXT NOT NULL DEFAULT 'UTC',
    ADD COLUMN IF NOT EXISTS settings         JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_organizations_mode'
    ) THEN
        ALTER TABLE organizations
            ADD CONSTRAINT chk_organizations_mode CHECK (mode IN ('opc', 'enterprise'));
    END IF;
END $$;

-- 1.2 departments
ALTER TABLE departments
    ADD COLUMN IF NOT EXISTS external_dept_id TEXT,
    ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_departments_org ON departments (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_external
    ON departments (org_id, external_dept_id)
    WHERE external_dept_id IS NOT NULL;

-- 1.3 users
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS department_id        UUID REFERENCES departments(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS username             TEXT,
    ADD COLUMN IF NOT EXISTS locale               TEXT NOT NULL DEFAULT 'en',
    ADD COLUMN IF NOT EXISTS timezone             TEXT NOT NULL DEFAULT 'UTC',
    ADD COLUMN IF NOT EXISTS password_hash        TEXT,
    ADD COLUMN IF NOT EXISTS status               TEXT NOT NULL DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS auth_version         INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS preferences          TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS monthly_budget_cents BIGINT,
    ADD COLUMN IF NOT EXISTS updated_at           TIMESTAMPTZ NOT NULL DEFAULT now();

-- Backfill username for any pre-existing rows created under 0001/0002.
UPDATE users
SET username = COALESCE(
    NULLIF(regexp_replace(lower(split_part(COALESCE(email, ''), '@', 1)), '[^a-z0-9._-]', '', 'g'), ''),
    'user_' || substr(replace(id::text, '-', ''), 1, 12)
)
WHERE username IS NULL OR username = '';

ALTER TABLE users
    ALTER COLUMN username SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username ON users (username);
CREATE INDEX IF NOT EXISTS idx_users_org_dept ON users (org_id, department_id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_role'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT chk_users_role CHECK (role IN ('owner', 'admin', 'fde', 'member'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_preferences_len'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT chk_users_preferences_len CHECK (octet_length(preferences) <= 1024);
    END IF;
END $$;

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

-- ============================================================================
-- 2. Spaces, Polymorphic Search & Share Links (6 tables)
--    spaces, space_grants, space_files, space_file_versions, document_chunks, share_links
-- ============================================================================

-- 2.1 spaces
ALTER TABLE spaces
    ADD COLUMN IF NOT EXISTS storage_quota_bytes         BIGINT,
    ADD COLUMN IF NOT EXISTS external_mount_cfg          JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS audio_ingest_cfg            JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS pii_redaction_policy        JSONB NOT NULL DEFAULT '{"enabled":false}'::jsonb,
    ADD COLUMN IF NOT EXISTS allow_cross_ref             BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS model_policy                TEXT NOT NULL DEFAULT 'any',
    ADD COLUMN IF NOT EXISTS daily_refinery_budget_cents BIGINT,
    ADD COLUMN IF NOT EXISTS monthly_budget_cents        BIGINT,
    ADD COLUMN IF NOT EXISTS updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_spaces_model_policy'
    ) THEN
        ALTER TABLE spaces
            ADD CONSTRAINT chk_spaces_model_policy CHECK (model_policy IN ('any', 'local_only'));
    END IF;
END $$;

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

-- 2.3 space_files (soft-delete partial unique index replaces unconditional UNIQUE)
ALTER TABLE space_files
    ALTER COLUMN sha256 DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS refinery_tier         TEXT NOT NULL DEFAULT 'meta_only',
    ADD COLUMN IF NOT EXISTS refinery_status       TEXT NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS refinery_cache_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS refined_at            TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS deleted_at            TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_at            TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
DECLARE
    con_name TEXT;
BEGIN
    FOR con_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'space_files'
          AND c.contype = 'u'
    LOOP
        EXECUTE format('ALTER TABLE public.space_files DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_space_files_refinery_tier'
    ) THEN
        ALTER TABLE space_files
            ADD CONSTRAINT chk_space_files_refinery_tier CHECK (refinery_tier IN ('meta_only', 'full'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_files_path
    ON space_files (space_id, rel_path)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_space_files_space_active
    ON space_files (space_id, updated_at DESC)
    WHERE deleted_at IS NULL;

-- 2.4 space_file_versions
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

-- 2.5 document_chunks (pure polymorphic fdb:// URI schema)
-- Safely rebuild legacy prototype document_chunks (which had file_id & vector(1536))
-- while preserving any existing rows into the new polymorphic structure.
DO $$
DECLARE
    has_legacy_file_id BOOLEAN;
    has_rows           BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'document_chunks'
          AND column_name = 'file_id'
    ) INTO has_legacy_file_id;

    IF has_legacy_file_id THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.document_chunks LIMIT 1)' INTO has_rows;
        IF has_rows THEN
            CREATE TEMP TABLE _tmp_legacy_document_chunks ON COMMIT DROP AS
            SELECT dc.id, dc.space_id, dc.file_id, dc.chunk_index, dc.content, dc.embedding, dc.created_at, sp.slug AS space_slug
            FROM public.document_chunks dc
            JOIN public.spaces sp ON sp.id = dc.space_id;
        END IF;
        DROP TABLE public.document_chunks;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_chunks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    source_provider TEXT NOT NULL DEFAULT 'vfs',
    source_kind     TEXT NOT NULL DEFAULT 'file',
    source_uri      TEXT NOT NULL,
    source_rev      TEXT NOT NULL DEFAULT '',
    chunk_index     INT NOT NULL,
    heading_path    TEXT NOT NULL DEFAULT '',
    content         TEXT NOT NULL,
    anchor_meta     JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding       vector,
    embedding_dim   INT,
    embedding_model TEXT NOT NULL DEFAULT '',
    search_tokens   TSVECTOR NOT NULL DEFAULT ''::tsvector,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, source_provider, source_uri, chunk_index)
) WITH (autovacuum_vacuum_scale_factor = 0.05);

DO $$
BEGIN
    IF to_regclass('pg_temp._tmp_legacy_document_chunks') IS NOT NULL THEN
        INSERT INTO document_chunks (
            id, space_id, source_provider, source_kind, source_uri, chunk_index, content, embedding, embedding_dim, created_at
        )
        SELECT
            id,
            space_id,
            'vfs',
            'file',
            'fdb://' || space_slug || '/vfs/file/' || file_id::text,
            chunk_index,
            content,
            embedding::vector,
            CASE WHEN embedding IS NOT NULL THEN 1536 ELSE NULL END,
            created_at
        FROM _tmp_legacy_document_chunks
        ON CONFLICT (space_id, source_provider, source_uri, chunk_index) DO NOTHING;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_document_chunks_space
    ON document_chunks (space_id);
CREATE INDEX IF NOT EXISTS idx_document_chunks_space_provider
    ON document_chunks (space_id, source_provider, source_kind);
CREATE INDEX IF NOT EXISTS idx_document_chunks_fts
    ON document_chunks USING gin (search_tokens);

-- 2.6 share_links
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
    protocol                TEXT NOT NULL CHECK (protocol IN ('openai', 'anthropic')),
    pricing_currency        TEXT NOT NULL DEFAULT 'USD',
    base_url                TEXT NOT NULL,
    api_key_enc             TEXT,
    is_local                BOOLEAN NOT NULL DEFAULT false,
    gateway_rewrite_profile TEXT NOT NULL DEFAULT '',
    capabilities            JSONB NOT NULL DEFAULT '{}'::jsonb,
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
    id                   BIGSERIAL NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    org_id               UUID NOT NULL,
    user_id              UUID,
    space_id             UUID,
    conversation_id      UUID,
    run_id               UUID,
    provider_id          UUID,
    model                TEXT NOT NULL DEFAULT '',
    source               TEXT NOT NULL DEFAULT 'gateway',
    prompt_tokens        INT NOT NULL DEFAULT 0,
    completion_tokens    INT NOT NULL DEFAULT 0,
    cached_tokens        INT NOT NULL DEFAULT 0,
    original_currency    TEXT NOT NULL DEFAULT 'USD',
    fx_rate_snapshot     NUMERIC(18, 8) NOT NULL DEFAULT 1.0,
    estimated_cost_cents BIGINT NOT NULL DEFAULT 0,
    is_estimated         BOOLEAN NOT NULL DEFAULT false,
    latency_ms           INT NOT NULL DEFAULT 0,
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

-- 4.1 im_channels (created before conversations because conversations.channel_id references it)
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
    source_driver       TEXT NOT NULL DEFAULT 'fdbox',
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
    CHECK (
        source_driver IN (
            'fdbox', 'feishu', 'wecom', 'wechat_clawbot', 'dingtalk', 'slack',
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

-- 4.7 audit_logs (safely replace non-partitioned 0001 table with monthly partitioned table + DEFAULT)
DO $$
DECLARE
    tbl_relkind CHAR;
    has_rows    BOOLEAN;
BEGIN
    SELECT c.relkind
    INTO tbl_relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'audit_logs';

    IF tbl_relkind = 'r' THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.audit_logs LIMIT 1)' INTO has_rows;
        IF has_rows THEN
            CREATE TEMP TABLE _tmp_legacy_audit_logs ON COMMIT DROP AS
            SELECT * FROM public.audit_logs;
        END IF;
        DROP TABLE public.audit_logs;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS audit_logs (
    id          BIGSERIAL NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    org_id      UUID NOT NULL,
    space_id    UUID,
    actor_type  TEXT NOT NULL,
    actor_id    TEXT NOT NULL,
    action      TEXT NOT NULL,
    target_type TEXT,
    target_id   TEXT,
    impact_metrics JSONB,
    detail      JSONB,
    ip_addr     INET,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS audit_logs_default PARTITION OF audit_logs DEFAULT;
CREATE INDEX IF NOT EXISTS idx_audit_logs_org_time
    ON audit_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_space_time
    ON audit_logs (space_id, created_at DESC)
    WHERE space_id IS NOT NULL;

DO $$
BEGIN
    IF to_regclass('pg_temp._tmp_legacy_audit_logs') IS NOT NULL THEN
        INSERT INTO audit_logs (
            created_at, org_id, space_id, actor_type, actor_id, action, target_type, target_id, detail
        )
        SELECT
            created_at,
            org_id,
            space_id,
            CASE WHEN user_id IS NOT NULL THEN 'user' ELSE 'system' END,
            COALESCE(user_id::text, 'system'),
            action,
            'resource',
            resource,
            metadata
        FROM _tmp_legacy_audit_logs
        WHERE org_id IS NOT NULL;
    END IF;
END $$;
