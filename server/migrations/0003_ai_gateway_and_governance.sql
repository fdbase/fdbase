-- 0003_ai_gateway_and_governance.sql
-- LLM providers, token usage ledger, HITL approvals, and append-only audit logs.
-- Pure standard PostgreSQL 17, idempotent.

CREATE TABLE IF NOT EXISTS llm_providers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('openai_compatible', 'anthropic', 'ollama', 'gemini')),
    base_url TEXT NOT NULL,
    default_model TEXT NOT NULL,
    models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_llm_providers_org_id ON llm_providers (org_id);

CREATE TABLE IF NOT EXISTS llm_usage_ledger (
    id BIGSERIAL PRIMARY KEY,
    org_id UUID NOT NULL,
    space_id UUID,
    user_id UUID,
    provider_id UUID,
    model TEXT NOT NULL,
    prompt_tokens INT NOT NULL DEFAULT 0,
    completion_tokens INT NOT NULL DEFAULT 0,
    latency_ms INT NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_ledger_org_created
    ON llm_usage_ledger (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_ledger_space_created
    ON llm_usage_ledger (space_id, created_at DESC)
    WHERE space_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    conversation_id UUID,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    action_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    risk_level TEXT NOT NULL DEFAULT 'high' CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
    decision_note TEXT,
    decided_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_approvals_org_status_created
    ON approvals (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_space_status_created
    ON approvals (space_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_conversation_id
    ON approvals (conversation_id)
    WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGSERIAL PRIMARY KEY,
    org_id UUID NOT NULL,
    space_id UUID,
    actor_user_id UUID,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip_addr TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
    ON audit_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_space_created
    ON audit_logs (space_id, created_at DESC)
    WHERE space_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_created
    ON audit_logs (actor_user_id, created_at DESC)
    WHERE actor_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION fdbase_prevent_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only: % operations are forbidden', TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE TRIGGER trg_audit_logs_prevent_mutation
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW
    EXECUTE FUNCTION fdbase_prevent_audit_mutation();
