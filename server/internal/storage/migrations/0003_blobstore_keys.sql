-- 0003_blobstore_keys.sql: Protocol-neutral content-addressed BlobStore pointers (ADR-0001).
-- Strictly Expand-and-Contract: nullable columns preserve 100% compatibility with legacy local POSIX files.

ALTER TABLE space_files
    ADD COLUMN IF NOT EXISTS blob_key TEXT;

ALTER TABLE space_file_versions
    ADD COLUMN IF NOT EXISTS blob_key TEXT;

CREATE INDEX IF NOT EXISTS idx_space_files_blob_key
    ON space_files (blob_key)
    WHERE blob_key IS NOT NULL;
