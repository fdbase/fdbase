package projects

import (
	"context"
	"strings"
)

// HasSpaceProjects reports whether projects contains any rows referencing spaceID.
// Registered as a Scope-bound SpaceInUseGuard on storage.PostgresStore when mod-projects is active.
func (s *Service) HasSpaceProjects(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM projects WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}
