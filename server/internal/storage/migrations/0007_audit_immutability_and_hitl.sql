-- 0007_audit_immutability_and_hitl.sql: Enforce DB-level audit_logs immutability
-- (BEFORE UPDATE OR DELETE / BEFORE TRUNCATE triggers raising insufficient_privilege),
-- per-org tamper-evident SHA-256 hash chain (chain_seq, prev_hash, entry_hash),
-- and ensure fdbase_jobs exists for transactional HITL resume enqueue inside Decide/Cancel.
-- fdbase:risk=safe

-- 1. Ensure transactional persistent job queue table exists on every migrated DB
--    so approvals.Service.Decide/Cancel can atomically call jobs.EnqueueTx inside
--    the same PostgreSQL transaction.
CREATE TABLE IF NOT EXISTS fdbase_jobs (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    queue        TEXT NOT NULL,
    kind         TEXT NOT NULL,
    payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
    state        TEXT NOT NULL CHECK (state IN ('pending','running','completed','retryable','discarded')),
    priority     INT NOT NULL DEFAULT 0,
    attempt      INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    run_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    leased_by    TEXT,
    leased_until TIMESTAMPTZ,
    dedupe_key   TEXT,
    last_error   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_queue_ready
    ON fdbase_jobs (queue, state, priority DESC, run_at ASC)
    WHERE state IN ('pending', 'retryable');

CREATE UNIQUE INDEX IF NOT EXISTS uq_fdbase_jobs_queue_dedupe_active
    ON fdbase_jobs (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running', 'retryable');

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_running_lease
    ON fdbase_jobs (leased_until ASC)
    WHERE state = 'running' AND leased_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fdbase_jobs_created_at
    ON fdbase_jobs (created_at DESC);

-- 2. Expand audit_logs with per-org tamper-evident hash-chain columns (safe defaults).
ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS chain_seq BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS prev_hash TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS entry_hash TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_chain_seq
    ON audit_logs (org_id, chain_seq ASC)
    WHERE chain_seq > 0;

-- 3. Per-org chain head state for O(1) serialized hash chaining across partitions.
CREATE TABLE IF NOT EXISTS audit_log_chain_heads (
    org_id          UUID PRIMARY KEY,
    last_seq        BIGINT NOT NULL,
    last_id         BIGINT NOT NULL,
    last_created_at TIMESTAMPTZ NOT NULL,
    last_entry_hash TEXT NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. DB-level immutability trigger function: unconditionally forbid UPDATE/DELETE/TRUNCATE.
CREATE OR REPLACE FUNCTION fdbase_audit_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is immutable and append-only: % is forbidden', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- 5. Tamper-evident per-org SHA-256 hash chain BEFORE INSERT trigger function.
--    Uses core PG17 built-in sha256(bytea) (zero extension dependency) and serializes
--    per-org appends via transaction-scoped advisory lock + chain head row lock.
CREATE OR REPLACE FUNCTION fdbase_audit_logs_chain_hash()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_prev_seq  BIGINT;
    v_seq       BIGINT;
    v_prev_hash TEXT;
    v_payload   TEXT;
BEGIN
    IF NEW.created_at IS NULL THEN
        NEW.created_at := now();
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('fdbase_audit_chain:' || NEW.org_id::text, 0));

    SELECT last_seq, last_entry_hash
    INTO v_prev_seq, v_prev_hash
    FROM audit_log_chain_heads
    WHERE org_id = NEW.org_id
    FOR UPDATE;

    IF NOT FOUND THEN
        v_prev_seq := 0;
        v_prev_hash := '0000000000000000000000000000000000000000000000000000000000000000';
    END IF;

    v_seq := v_prev_seq + 1;

    v_payload := format(
        'v1|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s',
        v_seq::text,
        v_prev_hash,
        NEW.id::text,
        to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        NEW.org_id::text,
        COALESCE(NEW.space_id::text, ''),
        encode(sha256(convert_to(COALESCE(NEW.actor_type, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.actor_id, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.action, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.target_type, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.target_id, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.impact_metrics::text, ''), 'UTF8')), 'hex'),
        encode(sha256(convert_to(COALESCE(NEW.detail::text, ''), 'UTF8')), 'hex'),
        COALESCE(host(NEW.ip_addr), '')
    );

    NEW.chain_seq  := v_seq;
    NEW.prev_hash  := v_prev_hash;
    NEW.entry_hash := encode(sha256(convert_to(v_payload, 'UTF8')), 'hex');

    INSERT INTO audit_log_chain_heads (
        org_id, last_seq, last_id, last_created_at, last_entry_hash, updated_at
    ) VALUES (
        NEW.org_id, v_seq, NEW.id, NEW.created_at, NEW.entry_hash, now()
    )
    ON CONFLICT (org_id) DO UPDATE
    SET last_seq        = EXCLUDED.last_seq,
        last_id         = EXCLUDED.last_id,
        last_created_at = EXCLUDED.last_created_at,
        last_entry_hash = EXCLUDED.last_entry_hash,
        updated_at      = EXCLUDED.updated_at;

    RETURN NEW;
END;
$$;

-- 6. Idempotently attach triggers to partitioned parent audit_logs (PG17 automatically
--    propagates FOR EACH ROW triggers to all existing and future child partitions)
--    and guard TRUNCATE on parent + existing child partitions.
DO $$
DECLARE
    v_part RECORD;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_logs_immutable'
          AND tgrelid = 'audit_logs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_logs_immutable
            BEFORE UPDATE OR DELETE ON audit_logs
            FOR EACH ROW
            EXECUTE FUNCTION fdbase_audit_logs_immutable();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_logs_chain_hash'
          AND tgrelid = 'audit_logs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_logs_chain_hash
            BEFORE INSERT ON audit_logs
            FOR EACH ROW
            EXECUTE FUNCTION fdbase_audit_logs_chain_hash();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_logs_no_truncate'
          AND tgrelid = 'audit_logs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_logs_no_truncate
            BEFORE TRUNCATE ON audit_logs
            FOR EACH STATEMENT
            EXECUTE FUNCTION fdbase_audit_logs_immutable();
    END IF;

    FOR v_part IN
        SELECT inhrelid::regclass AS part_rel, inhrelid
        FROM pg_inherits
        WHERE inhparent = 'audit_logs'::regclass
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_trigger
            WHERE tgname = 'trg_audit_logs_no_truncate'
              AND tgrelid = v_part.inhrelid
        ) THEN
            EXECUTE format(
                'CREATE TRIGGER trg_audit_logs_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION fdbase_audit_logs_immutable()',
                v_part.part_rel
            );
        END IF;
    END LOOP;
END $$;
