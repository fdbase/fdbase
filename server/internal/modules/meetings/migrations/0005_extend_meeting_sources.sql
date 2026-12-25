-- mod-meetings v5 migration: extend meetings.source CHECK constraint with tencent_meeting and external_sync.
-- fdbase:risk=safe

DO $$
DECLARE
    chk_rec RECORD;
BEGIN
    FOR chk_rec IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace ns ON ns.oid = t.relnamespace
        WHERE c.contype = 'c'
          AND ns.nspname = current_schema()
          AND t.relname = 'meetings'
          AND pg_get_constraintdef(c.oid) ~* '\ysource\y'
    LOOP
        EXECUTE format('ALTER TABLE %I.meetings DROP CONSTRAINT IF EXISTS %I', current_schema(), chk_rec.conname);
    END LOOP;
END $$;

ALTER TABLE meetings DROP CONSTRAINT IF EXISTS meetings_source_check;
ALTER TABLE meetings
    ADD CONSTRAINT meetings_source_check
    CHECK (source IN (
        'desktop_dual_track',
        'upload',
        'im_import',
        'audio_ingest',
        'tencent_meeting',
        'external_sync'
    ));
