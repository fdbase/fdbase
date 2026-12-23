-- 0001_mod_conversations.sql: Layer 3 Unified Conversations, Participants, Agent Runs & Messages (4 tables).
-- Owned exclusively by internal/modules/conversations. Strictly idempotent Expand-and-Contract DDL.
-- fdbase:risk=safe

-- 1. conversations (soft nullable channel_id — zero cross-L3 FK to im_channels)
CREATE TABLE IF NOT EXISTS conversations (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id            UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    project_id          UUID,
    origin              TEXT NOT NULL DEFAULT 'native' CHECK (origin IN ('native', 'channel', 'import')),
    source_driver       TEXT NOT NULL DEFAULT 'fdbase',
    channel_id          UUID,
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

-- Drop legacy cross-L3 FK conversations.channel_id -> im_channels(id) if upgrading.
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_class ref ON ref.oid = c.confrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public'
          AND rel.relname = 'conversations'
          AND c.contype = 'f'
          AND ref.relname = 'im_channels'
    LOOP
        EXECUTE format('ALTER TABLE conversations DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_conversations_external_thread
    ON conversations (space_id, source_driver, external_thread_key)
    WHERE external_thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_inbox
    ON conversations (space_id, last_message_at DESC)
    WHERE status = 'active';

-- 2. conversation_participants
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

-- 3. agent_runs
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

-- 4. conversation_messages (append-only)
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

-- Drop redundant legacy index covered by UNIQUE (conversation_id, seq).
DROP INDEX IF EXISTS idx_conv_messages_seq;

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
