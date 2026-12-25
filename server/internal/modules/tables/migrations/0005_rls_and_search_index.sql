-- 0005_rls_and_search_index.sql: PG17 transaction-scoped RLS GUC helpers,
-- connection-pool-safe table_records RLS policy, and unified table_search_index
-- (FTS + optional pg_trgm/pgvector hybrid search).
-- Owned exclusively by internal/modules/tables. Strictly idempotent Expand-only DDL.
-- fdbase:risk=safe

-- 1. Safe transaction-scoped GUC helper functions (PgBouncer transaction-pooling safe).
CREATE OR REPLACE FUNCTION fdbase_ctx_principal_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(btrim(COALESCE(current_setting('fdbase.principal_id', true), '')), '');
$$;

CREATE OR REPLACE FUNCTION fdbase_ctx_space_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    raw_val TEXT;
BEGIN
    raw_val := NULLIF(btrim(COALESCE(current_setting('fdbase.space_id', true), '')), '');
    IF raw_val IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN raw_val::uuid;
EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION fdbase_ctx_rls_bypass()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT lower(btrim(COALESCE(current_setting('fdbase.rls_bypass', true), ''))) IN ('true', 'on', '1', 'yes');
$$;

-- 2. Enable connection-pool-safe PG17 Row Level Security on table_records.
--    When a transaction explicitly executes SET LOCAL fdbase.space_id = '<uuid>', cross-space
--    reads and writes are strictly blocked at the PG17 engine level (fail-closed even on
--    malformed UUID strings). System/legacy transactions without fdbase.space_id (or with
--    fdbase.rls_bypass = 'on') remain 100% backward-compatible.
ALTER TABLE table_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_records FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_policies
        WHERE schemaname = current_schema()
          AND tablename = 'table_records'
          AND policyname = 'table_records_space_isolation'
    ) THEN
        CREATE POLICY table_records_space_isolation ON table_records
            USING (
                fdbase_ctx_rls_bypass()
                OR NULLIF(btrim(COALESCE(current_setting('fdbase.space_id', true), '')), '') IS NULL
                OR space_id = fdbase_ctx_space_id()
            )
            WITH CHECK (
                fdbase_ctx_rls_bypass()
                OR NULLIF(btrim(COALESCE(current_setting('fdbase.space_id', true), '')), '') IS NULL
                OR space_id = fdbase_ctx_space_id()
            );
    END IF;
END $$;

-- 3. Unified hybrid search index covering both Tier-1 JSONB and Tier-2 physical tables.
--    Stores strictly non-sensitive, non-PSP-masked text to eliminate blind-injection oracles.
CREATE TABLE IF NOT EXISTS table_search_index (
    table_id       UUID NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
    record_id      UUID NOT NULL,
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    search_text    TEXT NOT NULL DEFAULT '',
    search_tsv     TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', coalesce(search_text, ''))) STORED,
    embedding_json JSONB,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (table_id, record_id)
);

CREATE INDEX IF NOT EXISTS idx_table_search_index_space_updated
    ON table_search_index (space_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_table_search_index_tsv_gin
    ON table_search_index USING gin (search_tsv);

ALTER TABLE table_search_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_search_index FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_policies
        WHERE schemaname = current_schema()
          AND tablename = 'table_search_index'
          AND policyname = 'table_search_index_space_isolation'
    ) THEN
        CREATE POLICY table_search_index_space_isolation ON table_search_index
            USING (
                fdbase_ctx_rls_bypass()
                OR NULLIF(btrim(COALESCE(current_setting('fdbase.space_id', true), '')), '') IS NULL
                OR space_id = fdbase_ctx_space_id()
            )
            WITH CHECK (
                fdbase_ctx_rls_bypass()
                OR NULLIF(btrim(COALESCE(current_setting('fdbase.space_id', true), '')), '') IS NULL
                OR space_id = fdbase_ctx_space_id()
            );
    END IF;
END $$;

-- 4. Conditionally activate pg_trgm GIN trigram index if extension is installed or installable.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') THEN
            BEGIN
                CREATE EXTENSION IF NOT EXISTS pg_trgm;
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        BEGIN
            EXECUTE 'CREATE INDEX IF NOT EXISTS idx_table_search_index_trgm_gin ON table_search_index USING gin (search_text gin_trgm_ops)';
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;
END $$;

-- 5. Conditionally activate pgvector halfvec/vector column & HNSW index if vector extension exists.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
            BEGIN
                CREATE EXTENSION IF NOT EXISTS vector;
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        BEGIN
            IF to_regtype('halfvec') IS NOT NULL THEN
                EXECUTE 'ALTER TABLE table_search_index ADD COLUMN IF NOT EXISTS embedding_vec halfvec(1536)';
                EXECUTE 'CREATE INDEX IF NOT EXISTS idx_table_search_index_vec_hnsw ON table_search_index USING hnsw (embedding_vec halfvec_cosine_ops)';
            ELSIF to_regtype('vector') IS NOT NULL THEN
                EXECUTE 'ALTER TABLE table_search_index ADD COLUMN IF NOT EXISTS embedding_vec vector(1536)';
                EXECUTE 'CREATE INDEX IF NOT EXISTS idx_table_search_index_vec_hnsw ON table_search_index USING hnsw (embedding_vec vector_cosine_ops)';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;
END $$;
