-- 0032_mcp_tool_controls.sql: Per-tool disable list (token schema pruning) and per-tool call/error/latency statistics on mcp_servers.

ALTER TABLE mcp_servers
    ADD COLUMN IF NOT EXISTS disabled_tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS tool_stats_json JSONB NOT NULL DEFAULT '{}'::jsonb;
