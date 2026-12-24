-- 0002_enterprise_kb_governance.sql: Enterprise KB Governance, Taxonomy, Fine-Grained ACL,
-- PG17 Native FTS Index, Knowledge Gaps Pool, and Share Links v2 Extensions.
-- Owned exclusively by internal/modules/kb. Strictly idempotent Expand-and-Contract DDL
-- with ZERO cross-brick physical foreign keys.
-- fdbase:risk=safe

-- 1. kb_doc_governance (doc_id == space_files.id)
CREATE TABLE IF NOT EXISTS kb_doc_governance (
    file_id              UUID PRIMARY KEY REFERENCES space_files(id) ON DELETE CASCADE,
    space_id             UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    lifecycle_status     TEXT NOT NULL DEFAULT 'published'
                         CHECK (lifecycle_status IN ('draft', 'in_review', 'published', 'deprecated', 'archived')),
    published_version_no INT,
    published_sha256     TEXT NOT NULL DEFAULT '',
    published_at         TIMESTAMPTZ,
    published_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    candidate_version_no INT,
    pending_approval_id  UUID,
    owner_id             UUID REFERENCES users(id) ON DELETE SET NULL,
    review_cycle_days    INT CHECK (review_cycle_days IS NULL OR review_cycle_days BETWEEN 7 AND 1095),
    last_verified_at     TIMESTAMPTZ,
    next_review_at       TIMESTAMPTZ,
    review_state         TEXT NOT NULL DEFAULT 'ok'
                         CHECK (review_state IN ('ok', 'due_soon', 'overdue')),
    authority_tier       TEXT NOT NULL DEFAULT 'standard'
                         CHECK (authority_tier IN ('canonical', 'standard', 'reference')),
    acl_scope_id         UUID,
    injection_risk       TEXT NOT NULL DEFAULT 'none'
                         CHECK (injection_risk IN ('none', 'low', 'high')),
    injection_signals    JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_space_status
    ON kb_doc_governance (space_id, lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_review_due
    ON kb_doc_governance (next_review_at)
    WHERE next_review_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_owner
    ON kb_doc_governance (owner_id)
    WHERE owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kb_doc_gov_acl_scope
    ON kb_doc_governance (acl_scope_id)
    WHERE acl_scope_id IS NOT NULL;

-- 2. kb_taxonomy_terms & kb_file_tags
CREATE TABLE IF NOT EXISTS kb_taxonomy_terms (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id    UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id   UUID REFERENCES kb_taxonomy_terms(id) ON DELETE CASCADE,
    slug        TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort_order  INT NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_kb_taxonomy_terms_space_parent
    ON kb_taxonomy_terms (space_id, parent_id, sort_order);

CREATE TABLE IF NOT EXISTS kb_file_tags (
    file_id    UUID NOT NULL REFERENCES space_files(id) ON DELETE CASCADE,
    space_id   UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    term_id    UUID REFERENCES kb_taxonomy_terms(id) ON DELETE CASCADE,
    tag_name   TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (file_id, tag_name)
);

CREATE INDEX IF NOT EXISTS idx_kb_file_tags_space_tag
    ON kb_file_tags (space_id, tag_name);
CREATE INDEX IF NOT EXISTS idx_kb_file_tags_term
    ON kb_file_tags (term_id)
    WHERE term_id IS NOT NULL;

-- 3. kb_acl_policies & kb_acl_entries
CREATE TABLE IF NOT EXISTS kb_acl_policies (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id    UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('folder', 'file')),
    target_path TEXT NOT NULL,
    mode        TEXT NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit', 'restricted')),
    updated_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, target_kind, target_path)
);

CREATE INDEX IF NOT EXISTS idx_kb_acl_policies_space_mode
    ON kb_acl_policies (space_id, mode);

CREATE TABLE IF NOT EXISTS kb_acl_entries (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_id    UUID NOT NULL REFERENCES kb_acl_policies(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('department', 'user')),
    subject_id   UUID NOT NULL,
    effect       TEXT NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow', 'deny')),
    permission   TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write', 'admin')),
    UNIQUE (policy_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_kb_acl_entries_policy
    ON kb_acl_entries (policy_id);

-- 4. space_file_fts (Standard PG17 native FTS index with zero pgvector dependency)
CREATE TABLE IF NOT EXISTS space_file_fts (
    file_id            UUID PRIMARY KEY REFERENCES space_files(id) ON DELETE CASCADE,
    space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path           TEXT NOT NULL,
    title              TEXT NOT NULL DEFAULT '',
    lifecycle_status   TEXT NOT NULL DEFAULT 'published',
    acl_scope_id       UUID,
    allowed_principals TEXT[] NOT NULL DEFAULT '{}',
    excerpt            TEXT NOT NULL DEFAULT '',
    search_tokens      TSVECTOR NOT NULL DEFAULT ''::tsvector,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_space_file_fts_space_status
    ON space_file_fts (space_id, lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_space_file_fts_principals
    ON space_file_fts USING GIN (allowed_principals);
CREATE INDEX IF NOT EXISTS idx_space_file_fts_tokens
    ON space_file_fts USING GIN (search_tokens);

-- 5. kb_knowledge_gaps (Knowledge Gap pool consumed by KB-5)
CREATE TABLE IF NOT EXISTS kb_knowledge_gaps (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id            UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    query_fingerprint   TEXT NOT NULL,
    sample_query        TEXT NOT NULL,
    reason              TEXT NOT NULL CHECK (reason IN ('zero_hit', 'low_confidence', 'abstention', 'user_downvote')),
    hit_count           INT NOT NULL DEFAULT 1,
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'ignored')),
    resolved_target_uri TEXT NOT NULL DEFAULT '',
    pinned_answer_md    TEXT NOT NULL DEFAULT '',
    sample_source_uri   TEXT NOT NULL DEFAULT '',
    last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_by         UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (space_id, query_fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_kb_knowledge_gaps_space_status
    ON kb_knowledge_gaps (space_id, status, hit_count DESC);

-- 6. Idempotently extend share_links for KB-2 (published snapshots, domain/org login gating)
ALTER TABLE share_links
    ADD COLUMN IF NOT EXISTS version_pin INT,
    ADD COLUMN IF NOT EXISTS published_only BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS require_org_login BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS allowed_domains TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '';

DO $$
DECLARE
    con RECORD;
BEGIN
    FOR con IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'share_links'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%target_type%'
    LOOP
        EXECUTE format('ALTER TABLE share_links DROP CONSTRAINT IF EXISTS %I', con.conname);
    END LOOP;

    ALTER TABLE share_links
        ADD CONSTRAINT chk_share_links_target_type
        CHECK (target_type IN ('file', 'folder', 'doc_published', 'table_view', 'table_form'));
END $$;
