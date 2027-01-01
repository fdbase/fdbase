-- 0033_approvals_stored_actions.sql
-- Expand approvals into PG17 Stored Actions state machine (call_id idempotency,
-- base_revision CAS optimistic lock, execution lifecycle timestamps, result_json,
-- disable_allow_always, restart replay guard) and persist message trust/ceiling taint.

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS call_id TEXT,
    ADD COLUMN IF NOT EXISTS base_revision BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS result_json JSONB,
    ADD COLUMN IF NOT EXISTS execution_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS disable_allow_always BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS trust_level TEXT NOT NULL DEFAULT 'standard',
    ADD COLUMN IF NOT EXISTS held_ceiling TEXT NOT NULL DEFAULT 'auto',
    ADD COLUMN IF NOT EXISTS replayed_after_restart BOOLEAN NOT NULL DEFAULT FALSE;

-- Expand status constraint to cover the full Stored Actions lifecycle:
-- pending -> approved -> executing -> done | failed (or rejected | expired).
ALTER TABLE approvals
    DROP CONSTRAINT IF EXISTS approvals_status_check;

ALTER TABLE approvals
    ADD CONSTRAINT approvals_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'executing', 'done', 'failed', 'expired'));

ALTER TABLE approvals
    DROP CONSTRAINT IF EXISTS approvals_trust_level_check;

ALTER TABLE approvals
    ADD CONSTRAINT approvals_trust_level_check
    CHECK (trust_level IN ('untrusted', 'low', 'standard', 'elevated', 'owner'));

ALTER TABLE approvals
    DROP CONSTRAINT IF EXISTS approvals_held_ceiling_check;

ALTER TABLE approvals
    ADD CONSTRAINT approvals_held_ceiling_check
    CHECK (held_ceiling IN ('read_only', 'ask', 'auto', 'full'));

-- Idempotent call_id uniqueness (nullable for legacy approvals created prior to 0033).
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_call_id_unique
    ON approvals (call_id)
    WHERE call_id IS NOT NULL;

-- Fast index for expires_at reaper over pending approvals.
CREATE INDEX IF NOT EXISTS idx_approvals_pending_expires_at
    ON approvals (expires_at)
    WHERE status = 'pending' AND expires_at IS NOT NULL;

-- Fast index for startup recovery scan & rebind.
CREATE INDEX IF NOT EXISTS idx_approvals_restart_recovery
    ON approvals (org_id, status, created_at ASC)
    WHERE status IN ('pending', 'approved', 'executing');

-- Persist message trust_level & held_ceiling so taint survives process restarts.
ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS trust_level TEXT NOT NULL DEFAULT 'standard',
    ADD COLUMN IF NOT EXISTS held_ceiling TEXT NOT NULL DEFAULT 'auto';

ALTER TABLE messages
    DROP CONSTRAINT IF EXISTS messages_trust_level_check;

ALTER TABLE messages
    ADD CONSTRAINT messages_trust_level_check
    CHECK (trust_level IN ('untrusted', 'low', 'standard', 'elevated', 'owner'));

ALTER TABLE messages
    DROP CONSTRAINT IF EXISTS messages_held_ceiling_check;

ALTER TABLE messages
    ADD CONSTRAINT messages_held_ceiling_check
    CHECK (held_ceiling IN ('read_only', 'ask', 'auto', 'full'));

-- Persist taint metadata on bot_thread_messages for cross-Bot propagation across restarts.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'bot_thread_messages'
    ) THEN
        ALTER TABLE bot_thread_messages
            ADD COLUMN IF NOT EXISTS trust_level TEXT NOT NULL DEFAULT 'standard',
            ADD COLUMN IF NOT EXISTS held_ceiling TEXT NOT NULL DEFAULT 'auto';

        ALTER TABLE bot_thread_messages
            DROP CONSTRAINT IF EXISTS bot_thread_messages_trust_level_check;
        ALTER TABLE bot_thread_messages
            ADD CONSTRAINT bot_thread_messages_trust_level_check
            CHECK (trust_level IN ('untrusted', 'low', 'standard', 'elevated', 'owner'));

        ALTER TABLE bot_thread_messages
            DROP CONSTRAINT IF EXISTS bot_thread_messages_held_ceiling_check;
        ALTER TABLE bot_thread_messages
            ADD CONSTRAINT bot_thread_messages_held_ceiling_check
            CHECK (held_ceiling IN ('read_only', 'ask', 'auto', 'full'));
    END IF;
END $$;
