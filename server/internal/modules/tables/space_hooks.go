package tables

import (
	"context"
	"strings"
)

// HasSpaceTables reports whether tables contains any rows referencing spaceID.
// Registered as a SpaceInUseGuard on storage.PostgresStore when tables is mounted.
func (s *Store) HasSpaceTables(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pooled == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pooled.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM tables WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}

// OnSpaceDelete evicts cached table schemas before a space is deleted.
// Registered as a SpaceDeleteHook on storage.PostgresStore when tables is mounted.
func (s *Store) OnSpaceDelete(_ context.Context, _, _ string) error {
	s.InvalidateAllTableSchemas()
	return nil
}
