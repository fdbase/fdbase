-- 0002_channels_inbound_dedupe.sql: Persist per-channel inbound delivery_id deduplication ledger
-- directly on im_channels for multi-replica HA & restart replay protection.
-- Owned exclusively by internal/modules/channels.
-- fdbase:risk=safe

ALTER TABLE im_channels
    ADD COLUMN IF NOT EXISTS inbound_dedupe JSONB NOT NULL DEFAULT '{}'::jsonb;
