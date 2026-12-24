-- mod-meetings v3 migration (Expand-and-Contract):
-- 1. Dynamically drops any legacy cross-module physical foreign keys referencing Layer 3 sibling tables
--    (`space_files`, `tables`) across `meetings`, `meeting_rules`, `meeting_attachments`, and legacy `meeting_artifacts`.
-- 2. Adds canonical fdb:// URI columns (`audio_file_uri`, `target_table_uri`, `file_uri`) and backfills them
--    from existing non-null UUID columns while retaining UUID columns (without FK) for full API compatibility.

DO $$
DECLARE
    fk_rec RECORD;
BEGIN
    FOR fk_rec IN
        SELECT c.conname, src.relname AS table_name
        FROM pg_constraint c
        JOIN pg_class src ON src.oid = c.conrelid
        JOIN pg_namespace ns ON ns.oid = src.relnamespace
        JOIN pg_class dst ON dst.oid = c.confrelid
        WHERE c.contype = 'f'
          AND ns.nspname = current_schema()
          AND src.relname IN ('meetings', 'meeting_rules', 'meeting_attachments', 'meeting_artifacts')
          AND dst.relname IN ('space_files', 'tables')
    LOOP
        EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT IF EXISTS %I', current_schema(), fk_rec.table_name, fk_rec.conname);
    END LOOP;
END $$;

ALTER TABLE meetings
    ADD COLUMN IF NOT EXISTS audio_file_uri TEXT,
    ADD COLUMN IF NOT EXISTS target_table_uri TEXT;

UPDATE meetings
SET audio_file_uri = 'fdb://files/' || audio_file_id::text
WHERE audio_file_id IS NOT NULL
  AND (audio_file_uri IS NULL OR audio_file_uri = '');

ALTER TABLE meeting_rules
    ADD COLUMN IF NOT EXISTS target_table_uri TEXT;

UPDATE meeting_rules
SET target_table_uri = 'fdb://tables/' || target_table_id::text
WHERE target_table_id IS NOT NULL
  AND (target_table_uri IS NULL OR target_table_uri = '');

ALTER TABLE meeting_attachments
    ADD COLUMN IF NOT EXISTS file_uri TEXT;

UPDATE meeting_attachments
SET file_uri = 'fdb://files/' || file_id::text
WHERE file_id IS NOT NULL
  AND (file_uri IS NULL OR file_uri = '');

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'meetings'
          AND column_name = 'target_table_id'
    ) THEN
        EXECUTE $sql$
            UPDATE meetings
            SET target_table_uri = 'fdb://tables/' || target_table_id::text
            WHERE target_table_id IS NOT NULL
              AND (target_table_uri IS NULL OR target_table_uri = '')
        $sql$;
    END IF;

    IF to_regclass(format('%I.%I', current_schema(), 'meeting_artifacts')) IS NOT NULL THEN
        EXECUTE format('ALTER TABLE %I.%I ADD COLUMN IF NOT EXISTS file_uri TEXT', current_schema(), 'meeting_artifacts');
        IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'meeting_artifacts'
              AND column_name = 'file_id'
        ) THEN
            EXECUTE $sql$
                UPDATE meeting_artifacts
                SET file_uri = 'fdb://files/' || file_id::text
                WHERE file_id IS NOT NULL
                  AND (file_uri IS NULL OR file_uri = '')
            $sql$;
        END IF;
    END IF;
END $$;
