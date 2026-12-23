-- FDBase Knowledge Base: Real Folder Entities, Parent-Path Indexing, Pinning & Batch Trash
-- Idempotent migration (PG17) — safe to re-run and backward-compatible with existing space_files rows.

-- 1. space_folders: first-class folder entity (never pollutes space_files COUNT/SUM quota metrics)
CREATE TABLE IF NOT EXISTS space_folders (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rel_path       TEXT NOT NULL,
    parent_path    TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    pinned         BOOLEAN NOT NULL DEFAULT FALSE,
    trash_batch_id UUID,
    deleted_at     TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_space_folders_path
    ON space_folders (space_id, rel_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_folders_parent
    ON space_folders (space_id, parent_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_folders_rel_prefix
    ON space_folders (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_folders_trash_batch
    ON space_folders (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;

-- 2. space_files: add stored generated parent_path, pinned, trash_batch_id & O(log N) tree/prefix indexes
ALTER TABLE space_files
    ADD COLUMN IF NOT EXISTS parent_path TEXT GENERATED ALWAYS AS (
        CASE
            WHEN strpos(rel_path, '/') = 0 THEN ''
            ELSE left(rel_path, length(rel_path) - strpos(reverse(rel_path), '/'))
        END
    ) STORED,
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS trash_batch_id UUID;

CREATE INDEX IF NOT EXISTS idx_space_files_parent
    ON space_files (space_id, parent_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_files_rel_prefix
    ON space_files (space_id, rel_path text_pattern_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_files_trash_batch
    ON space_files (space_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;
