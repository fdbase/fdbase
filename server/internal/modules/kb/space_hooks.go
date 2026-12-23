package kb

import (
	"context"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

var _ storage.SpaceFileLookup = (*VFSService)(nil)

// ResolveSpaceFilePathByID resolves a space_files row UUID to its active rel_path.
// Registered as a SpaceFileLookup hook on storage.PostgresStore when KB/VFS is mounted.
func (s *VFSService) ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	if s == nil || s.pool == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(candidate)
	if _, err := uuid.Parse(trimmed); err != nil {
		return "", false
	}
	var relPath string
	if err := s.pool.QueryRow(ctx, `
		SELECT rel_path
		FROM space_files
		WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, trimmed).Scan(&relPath); err != nil || strings.TrimSpace(relPath) == "" {
		return "", false
	}
	return relPath, true
}

// LookupSpaceFile resolves a space_files row by UUID or relative path (including URL-unescaped paths).
// Registered as a SpaceFileLookup hook on storage.PostgresStore when KB/VFS is mounted.
func (s *VFSService) LookupSpaceFile(ctx context.Context, spaceID, resourceID string) (*storage.SpaceFileMeta, bool) {
	if s == nil || s.pool == nil {
		return nil, false
	}
	var m storage.SpaceFileMeta
	if _, err := uuid.Parse(resourceID); err == nil {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
			FROM space_files
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
		`, spaceID, resourceID).Scan(&m.ID, &m.RelPath, &m.MimeType, &m.SizeBytes, &m.SHA256, &m.RefineryStatus)
		if err == nil {
			return &m, true
		}
		return nil, false
	}

	candidates := []string{resourceID}
	if unesc, uErr := url.PathUnescape(resourceID); uErr == nil && unesc != "" && unesc != resourceID {
		candidates = append(candidates, unesc)
	}
	for _, candidate := range candidates {
		err := s.pool.QueryRow(ctx, `
			SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, spaceID, candidate).Scan(&m.ID, &m.RelPath, &m.MimeType, &m.SizeBytes, &m.SHA256, &m.RefineryStatus)
		if err == nil {
			return &m, true
		}
	}
	return nil, false
}

// HasSpaceFiles reports whether space_files contains any rows referencing spaceID.
// Registered as a SpaceInUseGuard on storage.PostgresStore when KB/VFS is mounted.
func (s *VFSService) HasSpaceFiles(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM space_files WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}
