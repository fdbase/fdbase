-- 0048_agent_hub_conversations.sql
-- Adds unified core.agent Super Agent & isomorphic worker conversation fields
-- (`conversation_kind`, `parent_conversation_id`, `metadata_json`) onto `conversations`.
-- Pure standard PostgreSQL 17, strictly Expand-only and idempotent.

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS conversation_kind TEXT NOT NULL DEFAULT 'standard'
        CHECK (conversation_kind IN ('standard', 'supervisor', 'worker', 'automation'));

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS parent_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_single_supervisor_per_space
    ON conversations (org_id, space_id)
    WHERE conversation_kind = 'supervisor';

CREATE INDEX IF NOT EXISTS idx_conversations_parent_kind
    ON conversations (org_id, space_id, parent_conversation_id)
    WHERE parent_conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_space_kind_updated
    ON conversations (org_id, space_id, conversation_kind, updated_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 48),
    updated_at = now()
WHERE id = 1;
