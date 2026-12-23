-- 0006_gateway_hardening.sql: Enforce org-scoped composite FKs on model_aliases
-- and persist RunToken revocation watermarks across control-plane restarts.
-- fdbase:risk=safe

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_model_providers_org_id_id'
          AND conrelid = 'model_providers'::regclass
    ) THEN
        ALTER TABLE model_providers
            ADD CONSTRAINT uq_model_providers_org_id_id UNIQUE (org_id, id);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_model_aliases_org_provider'
          AND conrelid = 'model_aliases'::regclass
    ) THEN
        ALTER TABLE model_aliases
            ADD CONSTRAINT fk_model_aliases_org_provider
            FOREIGN KEY (org_id, provider_id)
            REFERENCES model_providers (org_id, id)
            ON DELETE CASCADE;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_model_aliases_org_fallback_provider'
          AND conrelid = 'model_aliases'::regclass
    ) THEN
        ALTER TABLE model_aliases
            ADD CONSTRAINT fk_model_aliases_org_fallback_provider
            FOREIGN KEY (org_id, fallback_provider_id)
            REFERENCES model_providers (org_id, id)
            ON DELETE SET NULL (fallback_provider_id);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS run_token_revocations (
    kind       TEXT NOT NULL
               CONSTRAINT chk_run_token_revocations_kind CHECK (kind IN ('run', 'user')),
    target_id  TEXT NOT NULL,
    cutoff_ns  BIGINT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_run_token_revocations_expires_at
    ON run_token_revocations (expires_at);
