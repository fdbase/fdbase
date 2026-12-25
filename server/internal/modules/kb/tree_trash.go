package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// SoftDeleteEntry soft-deletes either a single file or an entire folder subtree with a shared
// trash_batch_id — eliminating ghost rows in space_files and optional RAG indexes without hard-deleting
// folders via os.RemoveAll.
func (s *VFSService) SoftDeleteEntry(ctx context.Context, spaceSlug, relPath, actorID string) (*TrashEntryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	// Check if cleanPath is an active file first.
	var isActiveFile bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, cleanPath).Scan(&isActiveFile); err != nil {
		return nil, fmt.Errorf("kb: check file for soft delete: %w", err)
	}
	if isActiveFile {
		sf, err := s.SoftDeleteFile(ctx, spaceSlug, cleanPath, actorID)
		if err != nil {
			return nil, err
		}
		return &TrashEntryResult{
			TrashBatchID: sf.TrashBatchID,
			RelPath:      sf.RelPath,
			Kind:         "file",
			DeletedCount: 1,
		}, nil
	}

	// Otherwise treat as folder subtree (or disk-only entry).
	prefixLike := escapeLikePrefix(cleanPath) + "/%"
	var hasPGFolder bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $3 ESCAPE '\'
		)
	`, space.ID, cleanPath, prefixLike).Scan(&hasPGFolder); err != nil {
		return nil, fmt.Errorf("kb: check folder for soft delete: %w", err)
	}

	diskInfo, diskErr := handle.root.Lstat(cleanPath)
	diskExists := diskErr == nil
	if !hasPGFolder && !diskExists {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	batchID := uuid.NewString()
	kind := "folder"
	if !hasPGFolder && diskExists && !diskInfo.IsDir() {
		kind = "file"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin folder soft delete tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var deletedFolders int64
	var deletedFileIDs []string
	var deletedRelPaths []string

	if kind == "folder" {
		fTag, err := tx.Exec(ctx, `
			UPDATE space_folders
			SET deleted_at = now(),
			    trash_batch_id = $4::uuid,
			    updated_at = now()
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		`, space.ID, cleanPath, prefixLike, batchID)
		if err != nil {
			return nil, fmt.Errorf("kb: soft delete space_folders subtree: %w", err)
		}
		deletedFolders = fTag.RowsAffected()

		// Ensure the root folder itself has a soft-deleted anchor row for batch restore.
		var rootRecorded bool
		_ = tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_folders
				WHERE space_id = $1::uuid AND rel_path = $2 AND trash_batch_id = $3::uuid
			)
		`, space.ID, cleanPath, batchID).Scan(&rootRecorded)
		if !rootRecorded {
			if _, err := tx.Exec(ctx, `
				INSERT INTO space_folders (space_id, rel_path, trash_batch_id, deleted_at)
				VALUES ($1::uuid, $2, $3::uuid, now())
			`, space.ID, cleanPath, batchID); err != nil {
				return nil, fmt.Errorf("kb: record soft-deleted root folder: %w", err)
			}
			deletedFolders++
		}

		rows, err := tx.Query(ctx, `
			UPDATE space_files
			SET deleted_at = now(),
			    trash_batch_id = $3::uuid,
			    updated_by = COALESCE($4::uuid, updated_by),
			    updated_at = now()
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND rel_path LIKE $2 ESCAPE '\'
			RETURNING id::text, rel_path
		`, space.ID, prefixLike, batchID, nullableUUID(actorID))
		if err != nil {
			return nil, fmt.Errorf("kb: soft delete space_files subtree: %w", err)
		}
		for rows.Next() {
			var fid, rp string
			if err := rows.Scan(&fid, &rp); err != nil {
				rows.Close()
				return nil, err
			}
			deletedFileIDs = append(deletedFileIDs, fid)
			if rp != "" {
				deletedRelPaths = append(deletedRelPaths, rp)
			}
		}
		rows.Close()
	}

	var expiredApprovals []string
	if kind == "folder" {
		expIDs, expErr := s.expireProposalsForDeleteTx(ctx, tx, space.ID, cleanPath, true)
		if expErr != nil {
			return nil, expErr
		}
		expiredApprovals = expIDs
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit folder soft delete tx: %w", err)
	}
	s.cancelProposalApprovalsPostCommit(ctx, expiredApprovals, actorID, "target folder deleted")

	var deletedFileURIs []string
	if len(deletedFileIDs) > 0 {
		deletedFileURIs = make([]string, len(deletedFileIDs))
		for i, fid := range deletedFileIDs {
			deletedFileURIs[i] = BuildFileSourceURI(space.Slug, fid)
		}
		// Purge optional RAG index entries for every deleted file in the subtree.
		if ci := s.resolveChunkIndex(); ci != nil {
			if _, err := ci.DeleteByURIs(ctx, space.ID, SourceProviderVFS, deletedFileURIs); err != nil {
				return nil, fmt.Errorf("kb: purge subtree chunks: %w", err)
			}
		}
	}

	// Move physical directory/file into .trash/<batchID>/tree via os.Root (never os.RemoveAll).
	if diskExists {
		if mkErr := handle.root.MkdirAll(trashDirName+"/"+batchID, 0o755); mkErr == nil {
			_ = handle.root.Rename(cleanPath, trashDirName+"/"+batchID+"/tree")
		}
	}

	deletedCount := int(deletedFolders) + len(deletedFileIDs)
	if deletedCount == 0 {
		deletedCount = 1
	}

	if s.eventBus != nil {
		payload, _ := json.Marshal(extsdk.VFSFileDeletedPayload{
			SpaceID:         space.ID,
			SpaceSlug:       space.Slug,
			RelPath:         cleanPath,
			Kind:            kind,
			TrashBatchID:    batchID,
			DeletedCount:    deletedCount,
			DeletedFileIDs:  deletedFileIDs,
			DeletedFileURIs: deletedFileURIs,
			DeletedRelPaths: deletedRelPaths,
			ActorID:         actorID,
		})
		_ = s.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          uuid.NewString(),
			Type:        extsdk.EventVFSFileDeleted,
			Source:      "/core/kb/vfs",
			OrgID:       space.OrgID,
			SpaceID:     space.ID,
			SubjectURI:  buildVFSEntrySubjectURI(space.Slug, kind, cleanPath),
			Time:        time.Now().UTC(),
			Data:        payload,
		})
	}

	return &TrashEntryResult{
		TrashBatchID: batchID,
		RelPath:      cleanPath,
		Kind:         kind,
		DeletedCount: deletedCount,
	}, nil
}

// RestoreTrashBatch atomically restores an entire soft-deleted folder/file batch by trash_batch_id.
func (s *VFSService) RestoreTrashBatch(ctx context.Context, spaceSlug, trashBatchID, actorID string) (*RestoreBatchResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	batchID := strings.TrimSpace(trashBatchID)
	if _, err := uuid.Parse(batchID); err != nil {
		return nil, fmt.Errorf("%w: invalid trash_batch_id %q", ErrInvalidInput, trashBatchID)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin restore batch tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Load folders and files belonging to this batch.
	var folderPaths []string
	fRows, err := tx.Query(ctx, `
		SELECT rel_path FROM space_folders
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		ORDER BY char_length(rel_path) ASC, rel_path ASC
		FOR UPDATE
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: lookup trashed batch folders: %w", err)
	}
	for fRows.Next() {
		var p string
		if err := fRows.Scan(&p); err != nil {
			fRows.Close()
			return nil, err
		}
		folderPaths = append(folderPaths, p)
	}
	fRows.Close()

	var filePaths []string
	fiRows, err := tx.Query(ctx, `
		SELECT rel_path FROM space_files
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: lookup trashed batch files: %w", err)
	}
	for fiRows.Next() {
		var p string
		if err := fiRows.Scan(&p); err != nil {
			fiRows.Close()
			return nil, err
		}
		filePaths = append(filePaths, p)
	}
	fiRows.Close()

	if len(folderPaths) == 0 && len(filePaths) == 0 {
		return nil, fmt.Errorf("%w: trash batch %s", ErrFileNotFound, batchID)
	}

	// Check for active path conflicts.
	allPaths := append(append([]string(nil), folderPaths...), filePaths...)
	var hasConflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders WHERE space_id = $1::uuid AND rel_path = ANY($2::text[]) AND deleted_at IS NULL
		) OR EXISTS(
			SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = ANY($2::text[]) AND deleted_at IS NULL
		)
	`, space.ID, allPaths).Scan(&hasConflict); err != nil {
		return nil, fmt.Errorf("kb: check restore batch conflicts: %w", err)
	}
	if hasConflict {
		return nil, fmt.Errorf("%w: one or more paths in trash batch %s already exist", ErrPathConflict, batchID)
	}

	// Ensure ancestors of top-level restored entry exist.
	rootRestorePath := ""
	if len(folderPaths) > 0 {
		rootRestorePath = folderPaths[0]
		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, rootRestorePath); err != nil {
			return nil, err
		}
	} else if len(filePaths) > 0 {
		rootRestorePath = filePaths[0]
		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, rootRestorePath); err != nil {
			return nil, err
		}
	}

	fTag, err := tx.Exec(ctx, `
		UPDATE space_folders
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_at = now()
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: restore batch folders: %w", err)
	}

	restoredRows, err := tx.Query(ctx, `
		UPDATE space_files
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, batchID, nullableUUID(actorID))
	if err != nil {
		return nil, fmt.Errorf("kb: restore batch files: %w", err)
	}
	restoredFiles := make([]SpaceFile, 0, len(filePaths))
	for restoredRows.Next() {
		sf, scanErr := scanSpaceFileRow(restoredRows, space.Slug)
		if scanErr != nil {
			restoredRows.Close()
			return nil, fmt.Errorf("kb: scan restored batch file: %w", scanErr)
		}
		restoredFiles = append(restoredFiles, *sf)
	}
	restoredRows.Close()

	// Restore physical payload from .trash/<batchID>/tree or per-file .trash/<fileID>.
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	batchTreeTrash := trashDirName + "/" + batchID + "/tree"
	if _, statErr := handle.root.Lstat(batchTreeTrash); statErr == nil && rootRestorePath != "" {
		if parent := path.Dir(rootRestorePath); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: recreate parent dir on batch restore: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(batchTreeTrash, rootRestorePath); mvErr != nil {
			return nil, fmt.Errorf("kb: restore physical folder from trash: %w", mvErr)
		}
		_ = handle.root.Remove(trashDirName + "/" + batchID)
	} else {
		for _, sf := range restoredFiles {
			trashPath := trashDirName + "/" + sf.ID
			if _, statErr := handle.root.Lstat(trashPath); statErr == nil {
				if parent := path.Dir(sf.RelPath); parent != "." && parent != "" {
					_ = handle.root.MkdirAll(parent, 0o755)
				}
				_ = handle.root.Rename(trashPath, sf.RelPath)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit restore batch tx: %w", err)
	}

	for i := range restoredFiles {
		s.publishFileEvent(ctx, "vfs.file.restored", space, &restoredFiles[i], actorID)
	}

	return &RestoreBatchResult{
		TrashBatchID:  batchID,
		RestoredCount: int(fTag.RowsAffected()) + len(restoredFiles),
		Files:         restoredFiles,
	}, nil
}
