-- 0003_mod_dev_studio_portal.sql
-- Historical no-op: webhook_endpoints and webhook_deliveries are platform-level Layer 0/1
-- tables owned by internal/platform/webhooks and now created by core storage migration
-- `0012_kernel_webhooks_and_single_track_schema.sql`. This file is retained as an idempotent
-- no-op to preserve module_schema_migrations version history for upgraded deployments.
SELECT 1;
