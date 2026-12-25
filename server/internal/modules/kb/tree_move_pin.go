package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// MoveEntry atomically moves or renames either a file or a folder (and its entire subtree)
// in a single PostgreSQL transaction with cycle detection, prefix rewrites across
// space_folders / space_files, optional RAG index rel_path hooks, os.Root.Rename, and vfs.entry.moved event publication.
func (s *VFSService) MoveEntry(ctx context.Context, spaceSlug, fromPath, toPath, actorID string) (*MoveEntryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	srcClean, err := sanitizeRelPath(fromPath, false)
	if err != nil {
		return nil, err
	}
	dstClean, err := sanitizeRelPath(toPath, false)
	if err != nil {
		return nil, err
	}
	if srcClean == dstClean {
		return nil, fmt.Errorf("%w: destination path must differ from source path", ErrInvalidInput)
	}
	// Cycle detection: reject moving a folder into itself or any of its descendants.
	if strings.HasPrefix(dstClean, srcClean+"/") {
		return nil, fmt.Errorf("%w: cannot move %q into its own descendant %q", ErrInvalidPath, srcClean, dstClean)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin move entry tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Determine whether source is a file or folder.
	var srcFileID string
	errFile := tx.QueryRow(ctx, `
		SELECT id::text FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		FOR UPDATE
	`, space.ID, srcClean).Scan(&srcFileID)

	if errFile == nil {
		// Moving a single file.
		var conflict bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			) OR EXISTS(
				SELECT 1 FROM space_folders WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			)
		`, space.ID, dstClean).Scan(&conflict); err != nil {
			return nil, fmt.Errorf("kb: check file move conflict: %w", err)
		}
		if conflict {
			return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
		}

		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, dstClean); err != nil {
			return nil, err
		}

		sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
			UPDATE space_files
			SET rel_path = $3,
			    updated_by = COALESCE($4::uuid, updated_by),
			    updated_at = now()
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
			RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
		`, space.ID, srcFileID, dstClean, nullableUUID(actorID)), space.Slug)
		if err != nil {
			return nil, fmt.Errorf("kb: move space_files row: %w", err)
		}

		if err := s.rewriteACLPoliciesForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
			return nil, err
		}
		if err := s.rewriteFTSRelPathForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
			return nil, err
		}
		if err := s.rewriteProposalsForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
			return nil, err
		}

		renamedOnDisk := false
		if _, statErr := handle.root.Lstat(srcClean); statErr == nil {
			if parent := path.Dir(dstClean); parent != "." && parent != "" {
				if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
					return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
				}
			}
			if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
				return nil, fmt.Errorf("kb: rename physical file: %w", mvErr)
			}
			renamedOnDisk = true
		}

		if err := tx.Commit(ctx); err != nil {
			if renamedOnDisk {
				if rbErr := handle.root.Rename(dstClean, srcClean); rbErr != nil {
					slog.Error("kb: compensating reverse rename failed after file move tx commit error",
						"space_id", space.ID,
						"space_slug", space.Slug,
						"from", dstClean,
						"to", srcClean,
						"commit_err", err,
						"rollback_err", rbErr,
					)
				}
			}
			return nil, fmt.Errorf("kb: commit file move tx: %w", err)
		}

		s.invalidateACLPolicyCache(space.ID)
		if ci := s.resolveChunkIndex(); ci != nil {
			sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
			if err := ci.RewriteRelPath(ctx, space.ID, SourceProviderVFS, sourceURI, srcClean, dstClean); err != nil {
				slog.Warn("kb: post-commit index rel_path rewrite failed after file move",
					"space_id", space.ID,
					"space_slug", space.Slug,
					"source_uri", sourceURI,
					"from", srcClean,
					"to", dstClean,
					"error", err,
				)
			}
		}
		_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFile, dstClean)

		res := &MoveEntryResult{
			Moved:        true,
			FromPath:     srcClean,
			ToPath:       dstClean,
			Kind:         "file",
			UpdatedCount: 1,
		}
		s.publishFileEvent(ctx, "vfs.file.moved", space, sf, actorID)
		s.publishEntryMovedEvent(ctx, space, res, sf.ID, actorID)
		return res, nil
	}
	if !errors.Is(errFile, pgx.ErrNoRows) {
		return nil, fmt.Errorf("kb: lookup source file: %w", errFile)
	}

	// Check whether source is a folder (in space_folders, implicit prefix of space_files, or directory on disk).
	srcPrefixLike := escapeLikePrefix(srcClean) + "/%"
	var folderExists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $3 ESCAPE '\'
		)
	`, space.ID, srcClean, srcPrefixLike).Scan(&folderExists); err != nil {
		return nil, fmt.Errorf("kb: check source folder existence: %w", err)
	}

	diskInfo, diskStatErr := handle.root.Lstat(srcClean)
	diskExists := diskStatErr == nil
	if !folderExists && !diskExists {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, srcClean)
	}
	if !folderExists && diskExists && !diskInfo.IsDir() {
		// Disk-only file not yet in PG: move on disk.
		if _, dstErr := handle.root.Lstat(dstClean); dstErr == nil {
			return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
		}
		if parent := path.Dir(dstClean); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename disk-only file: %w", mvErr)
		}
		res := &MoveEntryResult{Moved: true, FromPath: srcClean, ToPath: dstClean, Kind: "file", UpdatedCount: 1}
		s.publishEntryMovedEvent(ctx, space, res, "", actorID)
		return res, nil
	}

	// Lock source subtree rows in deterministic order to avoid deadlocks.
	if _, err := tx.Exec(ctx, `
		SELECT id FROM space_folders
		WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, srcClean, srcPrefixLike); err != nil {
		return nil, fmt.Errorf("kb: lock source folders: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		SELECT id FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $2 ESCAPE '\'
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, srcPrefixLike); err != nil {
		return nil, fmt.Errorf("kb: lock source files: %w", err)
	}

	// Check destination conflicts (target path itself or any prefix clash).
	dstPrefixLike := escapeLikePrefix(dstClean) + "/%"
	var dstConflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		)
	`, space.ID, dstClean, dstPrefixLike).Scan(&dstConflict); err != nil {
		return nil, fmt.Errorf("kb: check folder move conflict: %w", err)
	}
	if dstConflict {
		return nil, fmt.Errorf("%w: destination %s already exists", ErrPathConflict, dstClean)
	}

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, dstClean); err != nil {
		return nil, err
	}

	// Rewrite space_folders subtree.
	folderTag, err := tx.Exec(ctx, `
		UPDATE space_folders
		SET rel_path = $3 || substr(rel_path, char_length($2) + 1),
		    updated_at = now()
		WHERE space_id = $1::uuid AND deleted_at IS NULL
		  AND (rel_path = $2 OR rel_path LIKE $4 ESCAPE '\')
	`, space.ID, srcClean, dstClean, srcPrefixLike)
	if err != nil {
		return nil, fmt.Errorf("kb: rewrite space_folders subtree: %w", err)
	}
	if folderTag.RowsAffected() == 0 {
		// Implicit folder was not yet materialized in space_folders — persist it now.
		if _, err := tx.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path)
			VALUES ($1::uuid, $2)
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL DO NOTHING
		`, space.ID, dstClean); err != nil {
			return nil, fmt.Errorf("kb: insert moved folder row: %w", err)
		}
	}

	// Rewrite space_files subtree.
	fileTag, err := tx.Exec(ctx, `
		UPDATE space_files
		SET rel_path = $3 || substr(rel_path, char_length($2) + 1),
		    updated_by = COALESCE($5::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND deleted_at IS NULL
		  AND rel_path LIKE $4 ESCAPE '\'
	`, space.ID, srcClean, dstClean, srcPrefixLike, nullableUUID(actorID))
	if err != nil {
		return nil, fmt.Errorf("kb: rewrite space_files subtree: %w", err)
	}

	if err := s.rewriteACLPoliciesForMoveTx(ctx, tx, space.ID, srcClean, dstClean, true); err != nil {
		return nil, err
	}
	if err := s.rewriteFTSRelPathForMoveTx(ctx, tx, space.ID, srcClean, dstClean, true); err != nil {
		return nil, err
	}
	if err := s.rewriteProposalsForMoveTx(ctx, tx, space.ID, srcClean, dstClean, true); err != nil {
		return nil, err
	}

	// Move physical directory via os.Root.Rename.
	renamedOnDisk := false
	if diskExists {
		if parent := path.Dir(dstClean); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename physical folder: %w", mvErr)
		}
		renamedOnDisk = true
	}

	if err := tx.Commit(ctx); err != nil {
		if renamedOnDisk {
			if rbErr := handle.root.Rename(dstClean, srcClean); rbErr != nil {
				slog.Error("kb: compensating reverse rename failed after folder move tx commit error",
					"space_id", space.ID,
					"space_slug", space.Slug,
					"from", dstClean,
					"to", srcClean,
					"commit_err", err,
					"rollback_err", rbErr,
				)
			}
		}
		return nil, fmt.Errorf("kb: commit folder move tx: %w", err)
	}

	s.invalidateACLPolicyCache(space.ID)
	// Rewrite optional RAG index rel_path metadata for the moved subtree.
	if ci := s.resolveChunkIndex(); ci != nil {
		if err := ci.RewriteRelPathSubtree(ctx, space.ID, SourceProviderVFS, srcClean, dstClean); err != nil {
			slog.Warn("kb: post-commit index subtree rel_path rewrite failed after folder move",
				"space_id", space.ID,
				"space_slug", space.Slug,
				"from", srcClean,
				"to", dstClean,
				"error", err,
			)
		}
	}
	_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFolder, dstClean)

	updatedCount := int(folderTag.RowsAffected() + fileTag.RowsAffected())
	if updatedCount == 0 {
		updatedCount = 1
	}
	res := &MoveEntryResult{
		Moved:        true,
		FromPath:     srcClean,
		ToPath:       dstClean,
		Kind:         "folder",
		UpdatedCount: updatedCount,
	}
	s.publishEntryMovedEvent(ctx, space, res, "", actorID)
	return res, nil
}

// SetEntryPinned pins or unpins a file or folder in space_files / space_folders.
func (s *VFSService) SetEntryPinned(ctx context.Context, spaceSlug, relPath, kind string, pinned bool) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return "", false, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return "", false, err
	}

	normKind := strings.ToLower(strings.TrimSpace(kind))
	if normKind != "" && normKind != "file" && normKind != "folder" {
		return "", false, fmt.Errorf("%w: kind must be 'file' or 'folder'", ErrInvalidInput)
	}

	if normKind == "" {
		// Infer kind from PG tables or disk.
		var isFile bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL)
		`, space.ID, cleanPath).Scan(&isFile); err == nil && isFile {
			normKind = "file"
		} else {
			normKind = "folder"
		}
	}

	if normKind == "file" {
		tag, err := s.pool.Exec(ctx, `
			UPDATE space_files
			SET pinned = $3, updated_at = now()
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, space.ID, cleanPath, pinned)
		if err != nil {
			return "", false, fmt.Errorf("kb: pin space_files: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return "", false, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return cleanPath, pinned, nil
	}

	// Folder pin: update or materialize implicit/disk folder row.
	tag, err := s.pool.Exec(ctx, `
		UPDATE space_folders
		SET pinned = $3, updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
	`, space.ID, cleanPath, pinned)
	if err != nil {
		return "", false, fmt.Errorf("kb: pin space_folders: %w", err)
	}
	if tag.RowsAffected() == 0 {
		// Check if it exists as an implicit prefix or on disk.
		exists := false
		prefixLike := escapeLikePrefix(cleanPath) + "/%"
		_ = s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path LIKE $2 ESCAPE '\' AND deleted_at IS NULL)
		`, space.ID, prefixLike).Scan(&exists)
		if !exists {
			if handle, hErr := s.getSpaceHandleForSpace(space); hErr == nil {
				if info, stErr := handle.root.Lstat(cleanPath); stErr == nil && info.IsDir() {
					exists = true
				}
			}
		}
		if !exists {
			return "", false, fmt.Errorf("%w: folder %s", ErrFileNotFound, cleanPath)
		}
		if _, err := s.pool.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path, pinned)
			VALUES ($1::uuid, $2, $3)
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL
			DO UPDATE SET pinned = EXCLUDED.pinned, updated_at = now()
		`, space.ID, cleanPath, pinned); err != nil {
			return "", false, fmt.Errorf("kb: upsert pin space_folders: %w", err)
		}
	}
	return cleanPath, pinned, nil
}

func (s *VFSService) publishEntryMovedEvent(ctx context.Context, space spaceRecord, res *MoveEntryResult, fileID, actorID string) {
	if s.eventBus == nil || res == nil {
		return
	}
	payload, err := json.Marshal(EntryMovedEventPayload{
		SpaceID:      space.ID,
		SpaceSlug:    space.Slug,
		FromPath:     res.FromPath,
		ToPath:       res.ToPath,
		Kind:         res.Kind,
		FileID:       fileID,
		UpdatedCount: res.UpdatedCount,
		ActorID:      actorID,
	})
	if err != nil {
		return
	}
	subjectURI := buildVFSEntrySubjectURI(space.Slug, res.Kind, res.ToPath)
	if fileID != "" {
		subjectURI = BuildFileSourceURI(space.Slug, fileID)
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        EventVFSEntryMoved,
		Source:      "/core/kb/vfs",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}

func buildVFSEntrySubjectURI(spaceSlug, kind, relPath string) string {
	clean := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	raw := fmt.Sprintf("fdb://%s/%s/%s/%s", spaceSlug, SourceProviderVFS, kind, clean)
	if _, err := extsdk.ParseURI(raw); err == nil {
		return raw
	}
	segs := strings.Split(clean, "/")
	for i, seg := range segs {
		segs[i] = url.PathEscape(seg)
	}
	return fmt.Sprintf("fdb://%s/%s/%s/%s", spaceSlug, SourceProviderVFS, kind, strings.Join(segs, "/"))
}
