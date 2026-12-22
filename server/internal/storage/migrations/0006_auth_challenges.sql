-- 0006_auth_challenges.sql
-- Adds the unified short-lived auth_challenges table (HA-safe OIDC state, Desktop OIDC exchange code,
-- Web->Desktop fdb://pair code, CLI PKCE auth code, and RFC 8628 CLI device code) and users.must_change_password.
-- 100% idempotent.

CREATE TABLE IF NOT EXISTS auth_challenges (
    code_hash      BYTEA PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN (
                       'oidc_state',
                       'desktop_oidc_code',
                       'pair_code',
                       'cli_auth_code',
                       'cli_device_code'
                   )),
    org_id         UUID REFERENCES organizations(id) ON DELETE CASCADE,
    user_id        UUID REFERENCES users(id) ON DELETE CASCADE,
    origin         TEXT NOT NULL DEFAULT '',
    code_challenge TEXT NOT NULL DEFAULT '',
    user_code      TEXT,
    payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
    expires_at     TIMESTAMPTZ NOT NULL,
    consumed_at    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires
    ON auth_challenges (expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_challenges_user_code
    ON auth_challenges (user_code)
    WHERE user_code IS NOT NULL AND consumed_at IS NULL;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
