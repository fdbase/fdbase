-- 0051_unified_communication_hub.sql
-- Unified Communication Hub (ADR-0012): PG17 Expand-only, idempotent, zero cross-module FKs.

CREATE TABLE IF NOT EXISTS comm_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('internal', 'external', 'agent')),
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    bio TEXT NOT NULL DEFAULT '',
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    bot_id UUID,
    plugin_id TEXT,
    ai_profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_comm_identities_space_kind ON comm_identities (org_id, space_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_comm_identities_space_user ON comm_identities (space_id, user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS comm_channel_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    identity_id UUID NOT NULL REFERENCES comm_identities(id) ON DELETE CASCADE,
    protocol TEXT NOT NULL CHECK (protocol IN ('native', 'email', 'plugin_channel')),
    adapter_id TEXT NOT NULL DEFAULT 'native',
    external_handle TEXT NOT NULL,
    display_label TEXT NOT NULL DEFAULT '',
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_comm_channel_bindings_unique_handle ON comm_channel_bindings (space_id, adapter_id, external_handle);
CREATE INDEX IF NOT EXISTS idx_comm_channel_bindings_identity ON comm_channel_bindings (identity_id);

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS space_kind TEXT NOT NULL DEFAULT 'direct' CHECK (space_kind IN ('direct', 'group', 'topic')),
    ADD COLUMN IF NOT EXISTS topic_slug TEXT,
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS muted_folded BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_space_topic_slug ON conversations (space_id, topic_slug) WHERE space_kind = 'topic' AND topic_slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation_participants (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    identity_id UUID NOT NULL REFERENCES comm_identities(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    member_role TEXT NOT NULL DEFAULT 'member' CHECK (member_role IN ('owner', 'admin', 'member', 'agent')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_read_at TIMESTAMPTZ,
    PRIMARY KEY (conversation_id, identity_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_participants_identity ON conversation_participants (space_id, identity_id);

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS sender_identity_id UUID REFERENCES comm_identities(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS thread_root_id UUID REFERENCES messages(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS protocol TEXT NOT NULL DEFAULT 'native',
    ADD COLUMN IF NOT EXISTS adapter_id TEXT NOT NULL DEFAULT 'native',
    ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'internal_only')),
    ADD COLUMN IF NOT EXISTS external_message_id TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_thread_root ON messages (conversation_id, thread_root_id, created_at ASC) WHERE thread_root_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_external_dedup ON messages (space_id, adapter_id, external_message_id) WHERE external_message_id IS NOT NULL;

UPDATE schema_meta SET current_schema_version = GREATEST(current_schema_version, 51), updated_at = now() WHERE id = 1;
