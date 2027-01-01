-- 0033_mcp_tool_controls.sql
-- Per-tool disable list (LLM schema pruning) and per-tool invocation stats on mcp_servers.
-- Pure PostgreSQL 17, expand-only and idempotent.

ALTER TABLE mcp_servers
    ADD COLUMN IF NOT EXISTS disabled_tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS tool_stats_json JSONB NOT NULL DEFAULT '{}'::jsonb;
