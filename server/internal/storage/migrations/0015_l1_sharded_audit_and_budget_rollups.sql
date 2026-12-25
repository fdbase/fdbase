-- 0013_l1_sharded_audit_and_budget_rollups.sql:
--   1. Upgrade audit_logs & audit_log_chain_heads to 16-shard synchronous tamper-evident
--      hash chains (v2|<shard>|... while preserving legacy v1|... rows on chain_shard = 0)
--      plus audit_merkle_epochs for cross-shard Merkle root anchoring.
--   2. Add llm_budget_rollups for O(1) multi-replica fail-closed budget checks & fast
--      metrics totals without scanning llm_usage_logs, with idempotent backfill.
-- fdbase:risk=safe

-- ============================================================================
-- 1. 16-Shard Synchronous Audit Hash Chain (v1/v2 backward compatible)
-- ============================================================================

ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS chain_shard SMALLINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_shard_chain_seq
    ON audit_logs (org_id, chain_shard, chain_seq ASC)
    WHERE chain_seq > 0;

ALTER TABLE audit_log_chain_heads
    ADD COLUMN IF NOT EXISTS chain_shard SMALLINT NOT NULL DEFAULT 0;

DO $$
DECLARE
    v_pk_name TEXT;
    v_pk_cols TEXT[];
BEGIN
    SELECT c.conname,
           array_agg(a.attname::text ORDER BY u.ord)
    INTO v_pk_name, v_pk_cols
    FROM pg_constraint c
    JOIN unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
    WHERE c.conrelid = 'audit_log_chain_heads'::regclass
      AND c.contype = 'p'
    GROUP BY c.conname;

    IF v_pk_name IS NOT NULL AND v_pk_cols IS DISTINCT FROM ARRAY['org_id', 'chain_shard'] THEN
        EXECUTE format('ALTER TABLE audit_log_chain_heads DROP CONSTRAINT %I', v_pk_name);
        v_pk_name := NULL;
    END IF;

    IF v_pk_name IS NULL THEN
        ALTER TABLE audit_log_chain_heads
            ADD CONSTRAINT audit_log_chain_heads_pkey PRIMARY KEY (org_id, chain_shard);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS audit_merkle_epochs (
    id            BIGSERIAL PRIMARY KEY,
    org_id        UUID NOT NULL,
    epoch_seq     BIGINT NOT NULL,
    merkle_root   TEXT NOT NULL,
    shard_heads   JSONB NOT NULL DEFAULT '{}'::jsonb,
    total_entries BIGINT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, epoch_seq)
);

CREATE INDEX IF NOT EXISTS idx_audit_merkle_epochs_org_created
    ON audit_merkle_epochs (org_id, created_at DESC);

-- Replace BEFORE INSERT hash-chain trigger function with 16-shard deterministic locking
-- and versioned v2|<shard>|... payload hashing. Legacy v1 rows on chain_shard = 0 remain
-- 100% verifiable and seamlessly chain into subsequent v2 entries on shard 0.
CREATE OR REPLACE FUNCTION fdbase_audit_logs_chain_hash()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_shard     SMALLINT;
    v_prev_seq  BIGINT;
    v_seq       BIGINT;
    v_prev_hash TEXT;
    v_payload   TEXT;
BEGIN
    IF NEW.created_at IS NULL THEN
        NEW.created_at := now();
    END IF;

    v_shard := (hashtextextended(
        NEW.org_id::text || ':' || COALESCE(NEW.id::text, '') || ':' || COALESCE(NEW.actor_id, '') || ':' || COALESCE(NEW.action, ''),
        0
    ) & 15)::smallint;

    PERFORM pg_advisory_xact_lock(
        hashtextextended('fdbase_audit_chain:' || NEW.org_id::text || ':' || v_shard::text, 0)
    );

    SELECT last_seq, last_entry_hash
    INTO v_prev_seq, v_prev_hash
    FROM audit_log_chain_heads
    WHERE org_id = NEW.org_id
      AND chain_shard = v_shard
    FOR UPDATE;

    IF NOT FOUND THEN
        v_prev_seq := 0;
        v_prev_hash := '0000000000000000000000000000000000000000000000000000000000000000';
    END IF;

    v_seq := v_prev_seq + 1;

    v_payload := format(
        'v2|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s',
        v_shard::text,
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

    NEW.chain_shard := v_shard;
    NEW.chain_seq   := v_seq;
    NEW.prev_hash   := v_prev_hash;
    NEW.entry_hash  := encode(sha256(convert_to(v_payload, 'UTF8')), 'hex');

    INSERT INTO audit_log_chain_heads (
        org_id, chain_shard, last_seq, last_id, last_created_at, last_entry_hash, updated_at
    ) VALUES (
        NEW.org_id, v_shard, v_seq, NEW.id, NEW.created_at, NEW.entry_hash, now()
    )
    ON CONFLICT (org_id, chain_shard) DO UPDATE
    SET last_seq        = EXCLUDED.last_seq,
        last_id         = EXCLUDED.last_id,
        last_created_at = EXCLUDED.last_created_at,
        last_entry_hash = EXCLUDED.last_entry_hash,
        updated_at      = EXCLUDED.updated_at;

    RETURN NEW;
END;
$$;

-- ============================================================================
-- 2. Synchronous Gateway Budget Rollups (O(1) PK Lookup & Atomic Upsert)
-- ============================================================================

CREATE TABLE IF NOT EXISTS llm_budget_rollups (
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope_type        TEXT NOT NULL
                      CONSTRAINT chk_llm_budget_rollups_scope_type
                      CHECK (scope_type IN ('space_month', 'user_month', 'alias_day', 'org_total')),
    scope_key         TEXT NOT NULL,
    period_key        TEXT NOT NULL,
    request_count     BIGINT NOT NULL DEFAULT 0,
    prompt_tokens     BIGINT NOT NULL DEFAULT 0,
    completion_tokens BIGINT NOT NULL DEFAULT 0,
    cached_tokens     BIGINT NOT NULL DEFAULT 0,
    cost_micros       BIGINT NOT NULL DEFAULT 0,
    cost_cents        BIGINT NOT NULL DEFAULT 0,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, scope_type, scope_key, period_key)
);

CREATE INDEX IF NOT EXISTS idx_llm_budget_rollups_scope_period
    ON llm_budget_rollups (scope_type, period_key);

-- Idempotent one-time backfill for upgraded databases that already have llm_usage_logs rows.
-- Guarded by NOT EXISTS on llm_budget_rollups so re-running migration is a safe no-op.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM llm_budget_rollups LIMIT 1) THEN
        INSERT INTO llm_budget_rollups (
            org_id, scope_type, scope_key, period_key,
            request_count, prompt_tokens, completion_tokens, cached_tokens,
            cost_micros, cost_cents, updated_at
        )
        SELECT
            u.org_id,
            'space_month',
            u.space_id::text,
            to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM'),
            COUNT(*)::bigint,
            COALESCE(SUM(u.prompt_tokens), 0)::bigint,
            COALESCE(SUM(u.completion_tokens), 0)::bigint,
            COALESCE(SUM(u.cached_tokens), 0)::bigint,
            COALESCE(SUM(u.cost_micros), 0)::bigint,
            COALESCE(SUM(u.estimated_cost_cents), 0)::bigint,
            now()
        FROM llm_usage_logs u
        JOIN organizations o ON o.id = u.org_id
        WHERE u.space_id IS NOT NULL
          AND u.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        GROUP BY u.org_id, u.space_id, to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM')
        ON CONFLICT (org_id, scope_type, scope_key, period_key) DO NOTHING;

        INSERT INTO llm_budget_rollups (
            org_id, scope_type, scope_key, period_key,
            request_count, prompt_tokens, completion_tokens, cached_tokens,
            cost_micros, cost_cents, updated_at
        )
        SELECT
            u.org_id,
            'user_month',
            u.user_id::text,
            to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM'),
            COUNT(*)::bigint,
            COALESCE(SUM(u.prompt_tokens), 0)::bigint,
            COALESCE(SUM(u.completion_tokens), 0)::bigint,
            COALESCE(SUM(u.cached_tokens), 0)::bigint,
            COALESCE(SUM(u.cost_micros), 0)::bigint,
            COALESCE(SUM(u.estimated_cost_cents), 0)::bigint,
            now()
        FROM llm_usage_logs u
        JOIN organizations o ON o.id = u.org_id
        WHERE u.user_id IS NOT NULL
          AND u.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        GROUP BY u.org_id, u.user_id, to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM')
        ON CONFLICT (org_id, scope_type, scope_key, period_key) DO NOTHING;

        INSERT INTO llm_budget_rollups (
            org_id, scope_type, scope_key, period_key,
            request_count, prompt_tokens, completion_tokens, cached_tokens,
            cost_micros, cost_cents, updated_at
        )
        SELECT
            u.org_id,
            'alias_day',
            u.model,
            to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
            COUNT(*)::bigint,
            COALESCE(SUM(u.prompt_tokens), 0)::bigint,
            COALESCE(SUM(u.completion_tokens), 0)::bigint,
            COALESCE(SUM(u.cached_tokens), 0)::bigint,
            COALESCE(SUM(u.cost_micros), 0)::bigint,
            COALESCE(SUM(u.estimated_cost_cents), 0)::bigint,
            now()
        FROM llm_usage_logs u
        JOIN organizations o ON o.id = u.org_id
        WHERE u.model <> ''
          AND u.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        GROUP BY u.org_id, u.model, to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
        ON CONFLICT (org_id, scope_type, scope_key, period_key) DO NOTHING;

        INSERT INTO llm_budget_rollups (
            org_id, scope_type, scope_key, period_key,
            request_count, prompt_tokens, completion_tokens, cached_tokens,
            cost_micros, cost_cents, updated_at
        )
        SELECT
            u.org_id,
            'org_total',
            u.org_id::text,
            'all',
            COUNT(*)::bigint,
            COALESCE(SUM(u.prompt_tokens), 0)::bigint,
            COALESCE(SUM(u.completion_tokens), 0)::bigint,
            COALESCE(SUM(u.cached_tokens), 0)::bigint,
            COALESCE(SUM(u.cost_micros), 0)::bigint,
            COALESCE(SUM(u.estimated_cost_cents), 0)::bigint,
            now()
        FROM llm_usage_logs u
        JOIN organizations o ON o.id = u.org_id
        GROUP BY u.org_id
        ON CONFLICT (org_id, scope_type, scope_key, period_key) DO NOTHING;
    END IF;
END $$;
