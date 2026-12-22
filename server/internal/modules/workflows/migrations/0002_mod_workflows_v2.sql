-- 0002_mod_workflows_v2.sql
-- Additive evolution for mod-workflows (0 new tables, 100% idempotent):
--   - Inbound webhook trigger token + Vault-encrypted HMAC signing secret on workflows
--   - Dry-run flag and parent_run_id replay lineage on workflow_runs

ALTER TABLE workflows
    ADD COLUMN IF NOT EXISTS webhook_token      TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS webhook_secret_enc TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_workflows_webhook_token
    ON workflows (webhook_token)
    WHERE webhook_token <> '';

ALTER TABLE workflow_runs
    ADD COLUMN IF NOT EXISTS is_dry_run    BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS parent_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent
    ON workflow_runs (parent_run_id)
    WHERE parent_run_id IS NOT NULL;
