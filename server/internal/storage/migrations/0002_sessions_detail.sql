-- Persist session runtime metadata and message snapshots for M1 control plane.

ALTER TABLE agent_sessions
    ADD COLUMN IF NOT EXISTS model_pattern TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS last_seq      BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS messages_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE users
    ALTER COLUMN email DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_sessions_space_updated
    ON agent_sessions(space_id, updated_at DESC);
