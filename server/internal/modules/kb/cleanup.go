package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

const (
	// DefaultUploadSessionTTL expires abandoned resumable upload staging directories after 24 hours.
	DefaultUploadSessionTTL = 24 * time.Hour

	// DefaultTrashRetention permanently purges soft-deleted recycle-bin entries after 30 days.
	DefaultTrashRetention = 30 * 24 * time.Hour

	// maxTrashCleanupBatch bounds a single CleanupExpiredTrash DB sweep to avoid long locks.
	maxTrashCleanupBatch = 500
)

// UploadCleanupReport summarizes expired staging upload directories reclaimed from <DataDir>/runtime/uploads.
type UploadCleanupReport struct {
	RemovedSessions int   `json:"removed_sessions"`
	ReclaimedBytes  int64 `json:"reclaimed_bytes"`
}

// TrashCleanupReport summarizes expired recycle-bin files and folders permanently purged.
type TrashCleanupReport struct {
	PurgedFiles    int   `json:"purged_files"`
	PurgedFolders  int   `json:"purged_folders"`
	ReclaimedBytes int64 `json:"reclaimed_bytes"`
}

// CleanupExpiredUploads scans <DataDir>/runtime/uploads for abandoned upload sessions whose
// UpdatedAt (or staging directory mtime when meta.json is absent/corrupt) is older than ttl,
// removes them under the per-upload lock, and evicts their in-memory session handles.
func (s *VFSService) CleanupExpiredUploads(ctx context.Context, ttl time.Duration) (UploadCleanupReport, error) {
	if s == nil {
		return UploadCleanupReport{}, nil
	}
	if err := ctx.Err(); err != nil {
		return UploadCleanupReport{}, err
	}
	if ttl <= 0 {
		ttl = DefaultUploadSessionTTL
	}

	uploadsRoot := filepath.Join(s.dataDir, uploadsSubdir)
	entries, err := os.ReadDir(uploadsRoot)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return UploadCleanupReport{}, nil
		}
		return UploadCleanupReport{}, fmt.Errorf("kb: read uploads dir: %w", err)
	}

	cutoff := s.now().Add(-ttl)
	var report UploadCleanupReport

	for _, de := range entries {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		if !de.IsDir() {
			continue
		}
		uploadID := de.Name()
		if _, parseErr := uuid.Parse(uploadID); parseErr != nil {
			// Skip non-UUID entries to avoid touching unrelated runtime artifacts.
			continue
		}

		dirPath := filepath.Join(uploadsRoot, uploadID)
		lastMod := uploadSessionLastActive(dirPath, de)
		if !lastMod.Before(cutoff) {
			continue
		}

		// Acquire per-upload mutex and re-verify timestamp to avoid racing with an active UploadPart.
		mu := s.lockForUpload(uploadID)
		mu.Lock()
		recheckMod := uploadSessionLastActive(dirPath, de)
		if recheckMod.Before(cutoff) {
			reclaimed := dirTreeSize(dirPath)
			if rmErr := os.RemoveAll(dirPath); rmErr == nil {
				report.RemovedSessions++
				report.ReclaimedBytes += reclaimed
				s.uploadsMu.Lock()
				delete(s.uploads, uploadID)
				delete(s.uploadLocks, uploadID)
				s.uploadsMu.Unlock()
			}
		}
		mu.Unlock()
	}

	return report, nil
}

// CleanupExpiredTrash permanently deletes soft-deleted space_files (plus their physical
// .trash/<file_id> payload and .versions/<file_id>/ snapshots) and soft-deleted space_folders
// whose deleted_at is older than retention.
func (s *VFSService) CleanupExpiredTrash(ctx context.Context, retention time.Duration) (TrashCleanupReport, error) {
	if s == nil || s.pool == nil {
		return TrashCleanupReport{}, nil
	}
	if err := ctx.Err(); err != nil {
		return TrashCleanupReport{}, err
	}
	if retention <= 0 {
		retention = DefaultTrashRetention
	}

	cutoff := s.now().Add(-retention)
	var report TrashCleanupReport

	type expiredFile struct {
		id    string
		space spaceRecord
	}

	rows, err := s.pool.Query(ctx, `
		SELECT sf.id::text, sp.id::text, sp.org_id::text, sp.slug, COALESCE(sp.mount_path, '')
		FROM space_files sf
		JOIN spaces sp ON sp.id = sf.space_id
		WHERE sf.deleted_at IS NOT NULL
		  AND sf.deleted_at < $1
		ORDER BY sf.deleted_at ASC
		LIMIT $2
	`, cutoff, maxTrashCleanupBatch)
	if err != nil {
		return report, fmt.Errorf("kb: query expired trash files: %w", err)
	}
	var candidates []expiredFile
	for rows.Next() {
		var ef expiredFile
		if scanErr := rows.Scan(&ef.id, &ef.space.ID, &ef.space.OrgID, &ef.space.Slug, &ef.space.MountPath); scanErr != nil {
			rows.Close()
			return report, fmt.Errorf("kb: scan expired trash file: %w", scanErr)
		}
		candidates = append(candidates, ef)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return report, fmt.Errorf("kb: iterate expired trash files: %w", err)
	}

	purgedIDs := make([]string, 0, len(candidates))
	for _, ef := range candidates {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		if _, parseErr := uuid.Parse(ef.id); parseErr != nil {
			continue
		}
		if handle, hErr := s.getSpaceHandleForSpace(ef.space); hErr == nil {
			trashRel := trashDirName + "/" + ef.id
			if info, statErr := handle.root.Lstat(trashRel); statErr == nil && !info.IsDir() {
				if rmErr := handle.root.Remove(trashRel); rmErr == nil {
					report.ReclaimedBytes += info.Size()
				}
			}
			// Remove historical snapshots directory (.versions/<uuid>) strictly inside space root.
			versionsAbs := filepath.Join(handle.storage.RootDir(), versionsDirName, ef.id)
			if _, statErr := os.Lstat(versionsAbs); statErr == nil {
				verBytes := dirTreeSize(versionsAbs)
				if rmErr := os.RemoveAll(versionsAbs); rmErr == nil {
					report.ReclaimedBytes += verBytes
				}
			}
		}
		purgedIDs = append(purgedIDs, ef.id)
	}

	if len(purgedIDs) > 0 {
		tag, delErr := s.pool.Exec(ctx, `
			DELETE FROM space_files
			WHERE id = ANY($1::uuid[]) AND deleted_at IS NOT NULL
		`, purgedIDs)
		if delErr != nil {
			return report, fmt.Errorf("kb: delete expired space_files rows: %w", delErr)
		}
		report.PurgedFiles = int(tag.RowsAffected())
	}

	// Also purge expired soft-deleted folder metadata rows.
	folderTag, folderErr := s.pool.Exec(ctx, `
		DELETE FROM space_folders
		WHERE id IN (
			SELECT id FROM space_folders
			WHERE deleted_at IS NOT NULL AND deleted_at < $1
			ORDER BY deleted_at ASC
			LIMIT $2
		)
	`, cutoff, maxTrashCleanupBatch)
	if folderErr != nil {
		return report, fmt.Errorf("kb: delete expired space_folders rows: %w", folderErr)
	}
	report.PurgedFolders = int(folderTag.RowsAffected())

	return report, nil
}

func uploadSessionLastActive(dirPath string, fallback fs.DirEntry) time.Time {
	metaPath := filepath.Join(dirPath, uploadMetaFilename)
	if raw, err := os.ReadFile(metaPath); err == nil {
		var sess UploadSession
		if json.Unmarshal(raw, &sess) == nil {
			if !sess.UpdatedAt.IsZero() {
				return sess.UpdatedAt.UTC()
			}
			if !sess.CreatedAt.IsZero() {
				return sess.CreatedAt.UTC()
			}
		}
	}
	if info, err := os.Stat(dirPath); err == nil {
		return info.ModTime().UTC()
	}
	if fallback != nil {
		if info, err := fallback.Info(); err == nil {
			return info.ModTime().UTC()
		}
	}
	return time.Time{}
}

func dirTreeSize(root string) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, statErr := d.Info(); statErr == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}
