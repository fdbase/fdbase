-- 0039_oidc_identities.sql
-- Immutable (provider_id, subject) OIDC identity bindings to prevent email-based account takeover.
-- Pure PostgreSQL 17, expand-only and idempotent.

CREATE TABLE IF NOT EXISTS oidc_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    provider_id UUID NOT NULL REFERENCES oidc_providers(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    email_at_link TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider_id, subject),
    UNIQUE (provider_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_oidc_identities_user
    ON oidc_identities (user_id);
