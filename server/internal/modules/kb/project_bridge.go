package kb

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
)

var (
	_ platformdb.ProjectVFSBridge = (*PGProjectVFSBridge)(nil)
	_ platformdb.ProjectVFSBridge = (*VFSService)(nil)
)

// PGProjectVFSBridge implements platformdb.ProjectVFSBridge against ext-vfs (`space_files`)
// so `internal/modules/projects` resolves path<->UUID VFS metadata with zero cross-brick SQL.
type PGProjectVFSBridge struct {
	pool *pgxpool.Pool
}

// NewPGProjectVFSBridge constructs a PostgreSQL-backed ProjectVFSBridge owned by ext-vfs (`kb`).
func NewPGProjectVFSBridge(pool *pgxpool.Pool) *PGProjectVFSBridge {
	return &PGProjectVFSBridge{pool: pool}
}

// ResolveVFSFileIDsByRelPaths maps active (non-deleted) relative paths in spaceID to file UUIDs.
func (b *PGProjectVFSBridge) ResolveVFSFileIDsByRelPaths(ctx context.Context, spaceID string, relPaths []string) (map[string]string, error) {
	out := make(map[string]string)
	if b == nil || b.pool == nil || len(relPaths) == 0 {
		return out, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return out, nil
	}
	cleaned := make([]string, 0, len(relPaths))
	for _, rp := range relPaths {
		rp = strings.TrimPrefix(strings.TrimSpace(rp), "/")
		if rp != "" {
			cleaned = append(cleaned, rp)
		}
	}
	if len(cleaned) == 0 {
		return out, nil
	}

	rows, err := b.pool.Query(ctx, `
		SELECT id::text, rel_path
		FROM space_files
		WHERE space_id = $1::uuid
		  AND deleted_at IS NULL
		  AND rel_path = ANY($2::text[])
	`, spaceID, cleaned)
	if err != nil {
		return out, err
	}
	defer rows.Close()

	for rows.Next() {
		var fid, rp string
		if rows.Scan(&fid, &rp) == nil && fid != "" && rp != "" {
			out[rp] = fid
		}
	}
	return out, rows.Err()
}

// LookupVFSFileRelPathByID resolves `(rel_path, space_slug)` for a VFS file UUID.
func (b *PGProjectVFSBridge) LookupVFSFileRelPathByID(ctx context.Context, fileID string) (string, string, bool, error) {
	if b == nil || b.pool == nil {
		return "", "", false, nil
	}
	fileID = strings.TrimSpace(fileID)
	if _, err := uuid.Parse(fileID); err != nil {
		return "", "", false, nil
	}

	var relPath, spaceSlug string
	err := b.pool.QueryRow(ctx, `
		SELECT sf.rel_path, sp.slug
		FROM space_files sf
		JOIN spaces sp ON sp.id = sf.space_id
		WHERE sf.id = $1::uuid
		LIMIT 1
	`, fileID).Scan(&relPath, &spaceSlug)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", false, nil
		}
		return "", "", false, err
	}
	return strings.TrimSpace(relPath), strings.TrimSpace(spaceSlug), true, nil
}

// ResolveVFSFileIDsByRelPaths satisfies platformdb.ProjectVFSBridge directly on VFSService.
func (s *VFSService) ResolveVFSFileIDsByRelPaths(ctx context.Context, spaceID string, relPaths []string) (map[string]string, error) {
	if s == nil || s.pool == nil {
		return map[string]string{}, nil
	}
	return NewPGProjectVFSBridge(s.pool).ResolveVFSFileIDsByRelPaths(ctx, spaceID, relPaths)
}

// LookupVFSFileRelPathByID satisfies platformdb.ProjectVFSBridge directly on VFSService.
func (s *VFSService) LookupVFSFileRelPathByID(ctx context.Context, fileID string) (string, string, bool, error) {
	if s == nil || s.pool == nil {
		return "", "", false, nil
	}
	return NewPGProjectVFSBridge(s.pool).LookupVFSFileRelPathByID(ctx, fileID)
}
