package workflows

import (
	"context"
	"strings"
)

// HasSpaceWorkflows reports whether workflows contains any rows referencing spaceID.
// Registered as a Scope-bound SpaceInUseGuard on storage.PostgresStore when mod-workflows is active.
func (s *Service) HasSpaceWorkflows(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM workflows WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}
