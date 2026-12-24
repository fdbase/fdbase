-- 0011_oidc_providers.sql: Formalize Layer 1 OIDC identity provider configuration schema.
-- Matches core/auth.EnsureOIDCSchema idempotently so core migrations own oidc_providers
-- alongside organizations, spaces, and users.

CREATE TABLE IF NOT EXISTS oidc_providers (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug              TEXT NOT NULL,
    display_name      TEXT NOT NULL,
    issuer_url        TEXT NOT NULL,
    client_id         TEXT NOT NULL,
    client_secret_enc TEXT NOT NULL DEFAULT '',
    scopes            TEXT[] NOT NULL DEFAULT ARRAY['openid','profile','email'],
    auto_provision    BOOLEAN NOT NULL DEFAULT true,
    default_role      TEXT NOT NULL DEFAULT 'member' CHECK (default_role IN ('admin', 'fde', 'member')),
    enabled           BOOLEAN NOT NULL DEFAULT true,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_oidc_providers_slug ON oidc_providers (slug);
CREATE INDEX IF NOT EXISTS idx_oidc_providers_org ON oidc_providers (org_id);
