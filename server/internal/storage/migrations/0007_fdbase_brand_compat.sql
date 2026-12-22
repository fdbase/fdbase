-- FDBase Brand Compatibility Migration
-- Adds canonical fdbase_jsonb_* IMMUTABLE helpers (preserving legacy fdbox_jsonb_* for
-- existing expression indexes) and updates conversations.source_driver default & check constraint
-- to accept both 'fdbase' and legacy 'fdbox'.

CREATE OR REPLACE FUNCTION fdbase_jsonb_num(v jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'number' AND length(v #>> '{}') <= 64
             AND (v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)([eE][+-]?[0-9]{1,3})?$'
            THEN (v #>> '{}')::numeric
        WHEN jsonb_typeof(v) = 'string' AND length(trim(v #>> '{}')) BETWEEN 1 AND 64
             AND trim(v #>> '{}') ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)$'
            THEN trim(v #>> '{}')::numeric
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION fdbase_jsonb_text(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN jsonb_typeof(v) IN ('string', 'number', 'boolean') THEN left(v #>> '{}', 512) ELSE NULL END;
$$;

CREATE OR REPLACE FUNCTION fdbase_jsonb_iso_utc(v jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN jsonb_typeof(v) = 'string'
             AND (v #>> '{}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z)?$'
            THEN v #>> '{}'
        ELSE NULL
    END;
$$;

DO $$
DECLARE
    cname TEXT;
BEGIN
    FOR cname IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'conversations'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%source_driver%'
    LOOP
        EXECUTE format('ALTER TABLE conversations DROP CONSTRAINT %I', cname);
    END LOOP;
END $$;

ALTER TABLE conversations
    ALTER COLUMN source_driver SET DEFAULT 'fdbase';

ALTER TABLE conversations
    ADD CONSTRAINT conversations_source_driver_check CHECK (
        source_driver IN (
            'fdbase', 'fdbox', 'feishu', 'wecom', 'wechat_clawbot', 'dingtalk', 'slack',
            'telegram', 'discord', 'whatsapp_cloud', 'ms_teams',
            'email_imap', 'email_oauth2', 'file_import'
        ) OR source_driver LIKE 'plugin:%'
    );
