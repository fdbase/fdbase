-- 0002_mod_agent_rooms_fabric.sql
-- Additive evolution for Unified Intelligence Fabric in mod-agent-rooms (0 new tables, 100% idempotent).
-- Expands agent_profiles.engine to support pi, mcp, webhook, and any acp:* / cli:* runtime,
-- and adds billing_mode and node_selector for BYOK/BYOS and remote node routing.

ALTER TABLE agent_profiles
    ADD COLUMN IF NOT EXISTS billing_mode  TEXT NOT NULL DEFAULT 'byok_api',
    ADD COLUMN IF NOT EXISTS node_selector JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
DECLARE
    con_name TEXT;
BEGIN
    FOR con_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'agent_profiles'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%engine%'
    LOOP
        EXECUTE format('ALTER TABLE agent_profiles DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    ALTER TABLE agent_profiles
        ADD CONSTRAINT chk_agent_profiles_engine
        CHECK (
            engine IN ('pi', 'mcp', 'webhook')
            OR engine ~ '^(acp|cli):[a-z0-9_-]{1,32}$'
        );

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_agent_profiles_billing_mode'
          AND conrelid = 'agent_profiles'::regclass
    ) THEN
        ALTER TABLE agent_profiles
            ADD CONSTRAINT chk_agent_profiles_billing_mode
            CHECK (billing_mode IN ('byok_api', 'byos_subscription', 'local_free'));
    END IF;
END $$;
