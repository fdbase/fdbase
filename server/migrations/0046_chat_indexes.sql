-- 0046_chat_indexes.sql
-- Adds PG17 performance indexes for chat message search, compaction record lookup,
-- and per-conversation pending approval aggregation.
-- Pure standard PostgreSQL 17, idempotent Expand-only.

CREATE INDEX IF NOT EXISTS idx_messages_org_space_created_active
    ON messages (org_id, space_id, created_at DESC)
    WHERE rewound_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_content_fts_active
    ON messages USING GIN (to_tsvector('simple', content))
    WHERE rewound_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_compaction_active
    ON messages (conversation_id, created_at DESC)
    WHERE metadata_json ? 'compaction' AND rewound_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_approvals_conversation_status_created
    ON approvals (conversation_id, status, created_at DESC);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 46),
    updated_at = now()
WHERE id = 1;
