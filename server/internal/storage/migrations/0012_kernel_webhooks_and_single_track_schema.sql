-- 0012_kernel_webhooks_and_single_track_schema.sql
-- Single-track versioned Layer 0/1 core migration consolidating:
--   1. Platform outbound webhooks (`webhook_endpoints`, `webhook_deliveries`) promoted out of L3 devstudio.
--   2. Idempotent backstop for `auth_challenges`, `users.must_change_password`, `run_token_revocations`,
--      `fdbase_jobs`, and `oidc_providers` so existing upgraded databases never depend on runtime DDL
--      or out-of-band `Ensure*Schema` bypasses.
-- fdbase:risk=safe

-- 1. Platform outbound webhook endpoints & delivery ledger (owned by internal/platform/webhooks)
CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    space_id           UUID REFERENCES spaces(id) ON DELETE SET NULL,
    name               TEXT NOT NULL DEFAULT '',
    url                TEXT NOT NULL,
    events             TEXT[] NOT NULL DEFAULT '{}',
    signing_secret_enc TEXT NOT NULL DEFAULT '',
    description        TEXT NOT NULL DEFAULT '',
    enabled            BOOLEAN NOT NULL DEFAULT true,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_org_enabled
    ON webhook_endpoints (org_id, enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    endpoint_id           UUID REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
    direction             TEXT NOT NULL DEFAULT 'outbound'
                          CHECK (direction IN ('outbound', 'inbound')),
    source_kind           TEXT NOT NULL DEFAULT 'event_subscription',
    source_id             TEXT NOT NULL DEFAULT '',
    event_type            TEXT NOT NULL DEFAULT '',
    target_url            TEXT NOT NULL DEFAULT '',
    request_headers_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    request_body_preview  TEXT NOT NULL DEFAULT '',
    response_status       INT NOT NULL DEFAULT 0,
    response_body_preview TEXT NOT NULL DEFAULT '',
    duration_ms           INT NOT NULL DEFAULT 0,
    attempt               INT NOT NULL DEFAULT 1,
    status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'succeeded', 'failed')),
    error                 TEXT NOT NULL DEFAULT '',
    replayed_from_id      UUID REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_org_created
    ON webhook_deliveries (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint_created
    ON webhook_deliveries (endpoint_id, created_at DESC)
    WHERE endpoint_id IS NOT NULL;

-- 2. Auth challenges & forced-password-change column (idempotent upgrade backstop)
CREATE TABLE IF NOT EXISTS auth_challenges (
    code_hash      BYTEA PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN (
                       'oidc_state',
                       'desktop_oidc_code',
                       'pair_code',
                       'cli_auth_code',
                       'cli_device_code',
                       'web_session_ticket'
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

-- 3. Gateway RunToken revocation ledger (idempotent upgrade backstop; eliminates runtime Pooled() DDL)
CREATE TABLE IF NOT EXISTS run_token_revocations (
    kind       TEXT NOT NULL CHECK (kind IN ('run', 'user')),
    target_id  TEXT NOT NULL,
    cutoff_ns  BIGINT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_run_token_revocations_expires_at
    ON run_token_revocations (expires_at);

-- 4. Platform PG17 transactional job queue (idempotent upgrade backstop)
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
