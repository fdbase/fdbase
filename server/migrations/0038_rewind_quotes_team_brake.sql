-- 0038_rewind_quotes_team_brake.sql
-- Adds PG17 transactional rewind tombstones, quote-reply metadata isolated from
-- Dreaming, team delegation hop depth & usage-brake pause tracking, and opt-in
-- (default OFF) bot usage-brake thresholds (C12).
-- Pure standard PostgreSQL 17, idempotent Expand-and-Contract.

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS rewound_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_active
    ON messages (conversation_id, created_at ASC)
    WHERE rewound_at IS NULL;

ALTER TABLE bot_thread_messages
    ADD COLUMN IF NOT EXISTS reply_to_message_id UUID REFERENCES bot_thread_messages(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reply_quote_json JSONB;

CREATE INDEX IF NOT EXISTS idx_bot_thread_messages_reply_to
    ON bot_thread_messages (reply_to_message_id)
    WHERE reply_to_message_id IS NOT NULL;

ALTER TABLE bot_team_tasks
    ADD COLUMN IF NOT EXISTS hop_depth SMALLINT NOT NULL DEFAULT 0 CHECK (hop_depth >= 0),
    ADD COLUMN IF NOT EXISTS paused_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_bot_team_tasks_paused
    ON bot_team_tasks (space_id, updated_at DESC)
    WHERE paused_reason IS NOT NULL;

ALTER TABLE bots
    ADD COLUMN IF NOT EXISTS max_conversation_rounds SMALLINT
        CHECK (max_conversation_rounds IS NULL OR max_conversation_rounds > 0),
    ADD COLUMN IF NOT EXISTS pause_near_usage_pct SMALLINT
        CHECK (pause_near_usage_pct IS NULL OR (pause_near_usage_pct BETWEEN 1 AND 100));

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 38),
    updated_at = NOW()
WHERE id = 1;
