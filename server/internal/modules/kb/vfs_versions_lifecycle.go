package kb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// SoftDeleteFile marks the active space_files row deleted_at = now() (allowing immediate
// re-upload at the same rel_path via partial unique index uq_space_files_path), purges any
// optional RAG index entries, and moves the physical payload into .trash/<file_id> via os.Root.
func (s *VFSService) SoftDeleteFile(ctx context.Context, spaceSlug, relPath string, actorID string) (*SpaceFile, error) {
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

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin soft delete tx: %w", err)
	}
	defer tx.Rollback(ctx)

	batchID := uuid.NewString()
	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET deleted_at = now(),
		    trash_batch_id = $4::uuid,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, cleanPath, nullableUUID(actorID), batchID), space.Slug)
	if err == nil && sf != nil {
		sf.TrashBatchID = batchID
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return nil, fmt.Errorf("kb: soft delete space_files: %w", err)
	}

	expiredApprovals, expErr := s.expireProposalsForDeleteTx(ctx, tx, space.ID, cleanPath, false)
	if expErr != nil {
		return nil, expErr
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit soft delete: %w", err)
	}
	s.cancelProposalApprovalsPostCommit(ctx, expiredApprovals, actorID, "target file deleted")

	if ci := s.resolveChunkIndex(); ci != nil {
		sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
		if _, err := ci.DeleteByURIs(ctx, space.ID, SourceProviderVFS, []string{sourceURI}); err != nil {
			return nil, fmt.Errorf("kb: purge deleted file chunks: %w", err)
		}
	}

	// Move physical file into .trash/<file_id> inside os.Root so re-uploading the same
	// rel_path never clobbers the restorable trash copy.
	handle, err := s.getSpaceHandleForSpace(space)
	if err == nil {
		if _, statErr := handle.root.Lstat(cleanPath); statErr == nil {
			if mkErr := handle.root.MkdirAll(trashDirName, 0o755); mkErr == nil {
				_ = handle.root.Rename(cleanPath, trashDirName+"/"+sf.ID)
			}
		}
	}

	s.publishFileEvent(ctx, extsdk.EventVFSFileDeleted, space, sf, actorID)
	return sf, nil
}

// RestoreFile restores a soft-deleted file by fileID (or relPath fallback to the most recent
// soft-deleted row) if no active file occupies the target rel_path.
func (s *VFSService) RestoreFile(ctx context.Context, spaceSlug, fileIDOrPath string, actorID string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target := strings.TrimSpace(fileIDOrPath)
	if target == "" {
		return nil, fmt.Errorf("%w: fileID or relPath is required", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin restore tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var candidateID, relPath string
	if _, parseErr := uuid.Parse(target); parseErr == nil {
		err = tx.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_files
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NOT NULL
			FOR UPDATE
		`, space.ID, target).Scan(&candidateID, &relPath)
	} else {
		cleanPath, sanErr := sanitizeRelPath(target, false)
		if sanErr != nil {
			return nil, sanErr
		}
		err = tx.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NOT NULL
			ORDER BY deleted_at DESC
			LIMIT 1
			FOR UPDATE
		`, space.ID, cleanPath).Scan(&candidateID, &relPath)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, target)
		}
		return nil, fmt.Errorf("kb: lookup trashed file: %w", err)
	}

	var activeExists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, relPath).Scan(&activeExists); err != nil {
		return nil, fmt.Errorf("kb: check restore path conflict: %w", err)
	}
	if activeExists {
		return nil, fmt.Errorf("%w: %s", ErrPathConflict, relPath)
	}

	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NOT NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, candidateID, nullableUUID(actorID)), space.Slug)
	if err != nil {
		return nil, fmt.Errorf("kb: restore space_files: %w", err)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	trashPath := trashDirName + "/" + sf.ID
	if _, statErr := handle.root.Lstat(trashPath); statErr == nil {
		parent := path.Dir(sf.RelPath)
		if parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: recreate parent dir on restore: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(trashPath, sf.RelPath); mvErr != nil {
			return nil, fmt.Errorf("kb: move file from trash: %w", mvErr)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit restore: %w", err)
	}

	s.publishFileEvent(ctx, "vfs.file.restored", space, sf, actorID)
	return sf, nil
}

// FileVersion represents a recorded historical snapshot in space_file_versions.
type FileVersion struct {
	ID           string    `json:"id"`
	FileID       string    `json:"file_id"`
	RelPath      string    `json:"rel_path"`
	VersionNo    int       `json:"version_no"`
	SHA256       string    `json:"sha256"`
	ExternalRev  string    `json:"external_rev,omitempty"`
	SizeBytes    int64     `json:"size_bytes"`
	Note         string    `json:"note"`
	SnapshotPath string    `json:"snapshot_path,omitempty"`
	BlobKey      string    `json:"blob_key,omitempty"`
	CreatedBy    string    `json:"created_by,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

// ListFileVersions lists recorded versions for a file in a space (ordered newest version first).
func (s *VFSService) ListFileVersions(ctx context.Context, spaceSlug, relPath string) ([]FileVersion, error) {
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
	rows, err := s.pool.Query(ctx, `
		SELECT v.id::text, v.file_id::text, f.rel_path, v.version_no,
		       COALESCE(v.sha256, ''), COALESCE(v.external_rev, ''),
		       v.size_bytes, COALESCE(v.note, ''), COALESCE(v.snapshot_path, ''),
		       COALESCE(v.created_by::text, ''), v.created_at
		FROM space_file_versions v
		JOIN space_files f ON f.id = v.file_id
		WHERE f.space_id = $1::uuid AND f.rel_path = $2
		ORDER BY v.version_no DESC, v.created_at DESC
		LIMIT 100
	`, space.ID, cleanPath)
	if err != nil {
		return nil, fmt.Errorf("kb: list file versions: %w", err)
	}
	defer rows.Close()

	versions := make([]FileVersion, 0)
	for rows.Next() {
		var v FileVersion
		if err := rows.Scan(
			&v.ID, &v.FileID, &v.RelPath, &v.VersionNo,
			&v.SHA256, &v.ExternalRev, &v.SizeBytes, &v.Note,
			&v.SnapshotPath, &v.CreatedBy, &v.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan file version: %w", err)
		}
		versions = append(versions, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return versions, nil
}

// ListTrashedFiles lists soft-deleted files in a space ordered by most recently deleted first.
func (s *VFSService) ListTrashedFiles(ctx context.Context, spaceSlug string) ([]SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
		       COALESCE(trash_batch_id::text, '')
		FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NOT NULL
		ORDER BY deleted_at DESC
		LIMIT 200
	`, space.ID)
	if err != nil {
		return nil, fmt.Errorf("kb: list trashed files: %w", err)
	}
	defer rows.Close()

	out := make([]SpaceFile, 0)
	for rows.Next() {
		var sf SpaceFile
		var refinedAt, deletedAt sql.NullTime
		if scanErr := rows.Scan(
			&sf.ID, &sf.SpaceID, &sf.RelPath, &sf.SizeBytes, &sf.MimeType, &sf.SHA256,
			&sf.RefineryTier, &sf.RefineryStatus, &sf.RefineryCacheSHA256,
			&refinedAt, &sf.UpdatedBy, &sf.UpdatedAt, &sf.CreatedAt, &deletedAt,
			&sf.TrashBatchID,
		); scanErr != nil {
			return nil, fmt.Errorf("kb: scan trashed file: %w", scanErr)
		}
		sf.SpaceSlug = space.Slug
		if refinedAt.Valid {
			t := refinedAt.Time.UTC()
			sf.RefinedAt = &t
		}
		if deletedAt.Valid {
			t := deletedAt.Time.UTC()
			sf.DeletedAt = &t
		}
		sf.UpdatedAt = sf.UpdatedAt.UTC()
		sf.CreatedAt = sf.CreatedAt.UTC()
		out = append(out, sf)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// MoveFile atomically renames or moves an active file within a space (both on disk via os.Root and in PG).
func (s *VFSService) MoveFile(ctx context.Context, spaceSlug, fromPath, toPath, actorID string) (*SpaceFile, error) {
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
	if strings.HasPrefix(dstClean, trashDirName+"/") || dstClean == trashDirName ||
		strings.HasPrefix(dstClean, versionsDirName+"/") || dstClean == versionsDirName {
		return nil, fmt.Errorf("%w: cannot move file into reserved directory", ErrInvalidPath)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin move tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var conflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, dstClean).Scan(&conflict); err != nil {
		return nil, fmt.Errorf("kb: check move conflict: %w", err)
	}
	if conflict {
		return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
	}

	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET rel_path = $3,
		    updated_by = COALESCE($4::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, srcClean, dstClean, nullableUUID(actorID)), space.Slug)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, srcClean)
		}
		return nil, fmt.Errorf("kb: update space_files rel_path: %w", err)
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

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	if _, statErr := handle.root.Lstat(srcClean); statErr == nil {
		parent := path.Dir(dstClean)
		if parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename physical file: %w", mvErr)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit move tx: %w", err)
	}
	s.invalidateACLPolicyCache(space.ID)

	if ci := s.resolveChunkIndex(); ci != nil {
		sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
		_ = ci.RewriteRelPath(ctx, space.ID, SourceProviderVFS, sourceURI, srcClean, dstClean)
	}
	_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFile, dstClean)

	s.publishFileEvent(ctx, "vfs.file.moved", space, sf, actorID)
	s.publishEntryMovedEvent(ctx, space, &MoveEntryResult{
		Moved:        true,
		FromPath:     srcClean,
		ToPath:       dstClean,
		Kind:         "file",
		UpdatedCount: 1,
	}, sf.ID, actorID)
	return sf, nil
}

// RestoreFileVersion rolls back an active (or previously deleted) file to a historical version_id
// recorded in space_file_versions by reading its snapshot from .versions/<file_id>/v<n> and writing
// it as a new current version.
func (s *VFSService) RestoreFileVersion(ctx context.Context, spaceSlug, versionID, relPathHint, actorID string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vid := strings.TrimSpace(versionID)
	if _, err := uuid.Parse(vid); err != nil {
		return nil, fmt.Errorf("%w: invalid version_id %q", ErrInvalidInput, versionID)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	var (
		fileID       string
		relPath      string
		mimeType     string
		currentSHA   string
		versionNo    int
		versionSHA   string
		snapshotPath string
		versionBlob  string
	)
	if s.hasBlobKeyColumn(ctx) {
		err = s.pool.QueryRow(ctx, `
			SELECT f.id::text, f.rel_path, COALESCE(f.mime_type, ''), COALESCE(f.sha256, ''),
			       v.version_no, COALESCE(v.sha256, ''), COALESCE(v.snapshot_path, ''),
			       COALESCE(v.blob_key, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.id = $1::uuid AND f.space_id = $2::uuid
		`, vid, space.ID).Scan(&fileID, &relPath, &mimeType, &currentSHA, &versionNo, &versionSHA, &snapshotPath, &versionBlob)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT f.id::text, f.rel_path, COALESCE(f.mime_type, ''), COALESCE(f.sha256, ''),
			       v.version_no, COALESCE(v.sha256, ''), COALESCE(v.snapshot_path, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.id = $1::uuid AND f.space_id = $2::uuid
		`, vid, space.ID).Scan(&fileID, &relPath, &mimeType, &currentSHA, &versionNo, &versionSHA, &snapshotPath)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: version %s", ErrFileNotFound, vid)
		}
		return nil, fmt.Errorf("kb: lookup file version: %w", err)
	}

	if hint := strings.TrimSpace(relPathHint); hint != "" {
		if cleanHint, hErr := sanitizeRelPath(hint, false); hErr == nil && cleanHint != relPath {
			return nil, fmt.Errorf("%w: version %s does not belong to %s", ErrInvalidInput, vid, cleanHint)
		}
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	var data []byte
	if versionBlob != "" && s.blobStore != nil {
		raw, bErr := s.fetchBlobStoreBytes(ctx, versionBlob)
		if bErr != nil {
			return nil, bErr
		}
		data = raw
	} else if snapshotPath != "" {
		f, openErr := handle.root.Open(snapshotPath)
		if openErr != nil {
			if os.IsNotExist(openErr) {
				return nil, fmt.Errorf("%w: version snapshot missing for v%d", ErrFileNotFound, versionNo)
			}
			return nil, fmt.Errorf("kb: open version snapshot: %w", openErr)
		}
		data, err = io.ReadAll(io.LimitReader(f, maxVersionSnapshotBytes+1))
		_ = f.Close()
		if err != nil {
			return nil, fmt.Errorf("kb: read version snapshot: %w", err)
		}
	} else if versionSHA != "" && versionSHA == currentSHA {
		// Legacy version matching current active content on disk: read active bytes and record rollback version.
		raw, _, rErr := s.ReadFile(ctx, spaceSlug, relPath)
		if rErr != nil {
			return nil, rErr
		}
		data = raw
	} else {
		return nil, fmt.Errorf("%w: snapshot not available for legacy version v%d", ErrFileNotFound, versionNo)
	}

	return s.WriteFile(ctx, spaceSlug, relPath, data, mimeType, actorID)
}
