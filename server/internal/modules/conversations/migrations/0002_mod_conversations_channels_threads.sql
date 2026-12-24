-- 0002_mod_conversations_channels_threads.sql: Layer 3 Channels, Channel Groups, Thread Summary Columns & Per-User Thread Read Cursors.
-- Owned exclusively by internal/modules/conversations. Strictly idempotent Expand-and-Contract DDL with zero cross-brick FKs.
-- fdbase:risk=safe

-- 1. Space-scoped sidebar channel groups
CREATE TABLE IF NOT EXISTS conversation_groups (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id          UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    slug              TEXT NOT NULL,
    name              TEXT NOT NULL,
    sort_order        INT NOT NULL DEFAULT 0,
    collapsed_default BOOLEAN NOT NULL DEFAULT false,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_conversation_groups_space_sort
    ON conversation_groups (space_id, sort_order ASC, created_at ASC);

-- 2. Extend conversations idempotently (100% backward-compatible with existing DM rows)
ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS group_id       UUID REFERENCES conversation_groups(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS topic          TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS description_md TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS icon           TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS archived_at    TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS posting_policy TEXT NOT NULL DEFAULT 'everyone';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_conversations_posting_policy'
          AND conrelid = 'conversations'::regclass
    ) THEN
        ALTER TABLE conversations
            ADD CONSTRAINT chk_conversations_posting_policy
            CHECK (posting_policy IN ('everyone', 'moderators_only'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_space_channels
    ON conversations (space_id, kind, status, group_id, pinned DESC, last_message_at DESC NULLS LAST);

-- 3. Extend conversation_participants idempotently
ALTER TABLE conversation_participants
    ADD COLUMN IF NOT EXISTS notification_level TEXT NOT NULL DEFAULT 'all',
    ADD COLUMN IF NOT EXISTS last_read_at       TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_conv_participants_notification_level'
          AND conrelid = 'conversation_participants'::regclass
    ) THEN
        ALTER TABLE conversation_participants
            ADD CONSTRAINT chk_conv_participants_notification_level
            CHECK (notification_level IN ('all', 'mentions', 'muted'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conv_participants_user_active
    ON conversation_participants (subject_type, subject_id, conversation_id)
    WHERE status <> 'left';

-- 4. Extend conversation_messages idempotently (O(1) thread summary & broadcast markers for C2)
ALTER TABLE conversation_messages
    ADD COLUMN IF NOT EXISTS broadcast_to_channel   BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS reply_count            INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_reply_at          TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_reply_seq         BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS thread_participant_ids UUID[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS thread_status          TEXT NOT NULL DEFAULT 'open',
    ADD COLUMN IF NOT EXISTS thread_title           TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS thread_summary         TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_conv_messages_thread_status'
          AND conrelid = 'conversation_messages'::regclass
    ) THEN
        ALTER TABLE conversation_messages
            ADD CONSTRAINT chk_conv_messages_thread_status
            CHECK (thread_status IN ('open', 'resolved', 'archived'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conv_messages_timeline
    ON conversation_messages (conversation_id, seq DESC)
    WHERE deleted_at IS NULL AND (parent_message_id IS NULL OR broadcast_to_channel = true);

CREATE INDEX IF NOT EXISTS idx_conv_messages_thread
    ON conversation_messages (conversation_id, parent_message_id, seq ASC)
    WHERE parent_message_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_conv_messages_mentions_gin
    ON conversation_messages USING gin (mentions)
    WHERE deleted_at IS NULL AND cardinality(mentions) > 0;

-- 5. Extend agent_runs idempotently with thread linkage (for C3)
ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS thread_root_message_id BIGINT;

CREATE INDEX IF NOT EXISTS idx_agent_runs_thread
    ON agent_runs (conversation_id, thread_root_message_id, started_at DESC)
    WHERE thread_root_message_id IS NOT NULL;

-- 6. Per-user thread read cursors and follow/mute preferences
CREATE TABLE IF NOT EXISTS conversation_thread_reads (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    root_message_id BIGINT NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_seq   BIGINT NOT NULL DEFAULT 0,
    following       BOOLEAN NOT NULL DEFAULT true,
    muted           BOOLEAN NOT NULL DEFAULT false,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, root_message_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_conv_thread_reads_user
    ON conversation_thread_reads (user_id, conversation_id)
    WHERE following = true;
