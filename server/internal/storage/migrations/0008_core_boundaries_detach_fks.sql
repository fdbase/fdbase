-- 0008_core_boundaries_detach_fks.sql: Expand-and-Contract upgrade for legacy databases
-- that applied pre-boundary core migrations.
--   1. Detach any L1->L3 physical FKs on approval_requests (conversation_id / run_id ->
--      optional L3 tables conversations / agent_runs) so core approval_requests stays
--      100% independent of optional Layer 3 bricks.
--   2. Relax legacy closed-enum approval_requests.kind CHECK constraint to open
--      namespaced slug pattern (`^[a-z][a-z0-9_.:-]{1,63}$`).
-- fdbase:risk=safe

DO $$
DECLARE
    r RECORD;
BEGIN
    -- 1. Drop any foreign key on approval_requests referencing non-core Layer 3 tables.
    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_class ref ON ref.oid = c.confrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public'
          AND rel.relname = 'approval_requests'
          AND c.contype = 'f'
          AND ref.relname NOT IN ('organizations', 'spaces', 'users')
    LOOP
        EXECUTE format('ALTER TABLE approval_requests DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;

    -- 2. Drop legacy closed-enum CHECK constraint on approval_requests.kind (if present).
    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public'
          AND rel.relname = 'approval_requests'
          AND c.contype = 'c'
          AND c.conname <> 'chk_approval_requests_kind_slug'
          AND (
              c.conname = 'approval_requests_kind_check'
              OR pg_get_constraintdef(c.oid) ~* '\ykind\y'
          )
    LOOP
        EXECUTE format('ALTER TABLE approval_requests DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;

    -- 3. Ensure open namespaced-slug CHECK constraint exists on approval_requests.kind.
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = 'public'
          AND rel.relname = 'approval_requests'
          AND c.conname = 'chk_approval_requests_kind_slug'
    ) THEN
        ALTER TABLE approval_requests
            ADD CONSTRAINT chk_approval_requests_kind_slug
            CHECK (kind ~ '^[a-z][a-z0-9_.:-]{1,63}$');
    END IF;
END $$;
