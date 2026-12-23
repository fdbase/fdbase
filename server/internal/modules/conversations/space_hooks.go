package conversations

import (
	"context"
	"strings"
)

// HasSpaceConversations reports whether conversations contains any rows referencing spaceID.
// Registered as a SpaceInUseGuard on storage.PostgresStore when conversations is mounted.
func (s *PGStore) HasSpaceConversations(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM conversations WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}

// HasSpaceConversations delegates to the underlying Store when backed by PostgreSQL.
func (s *Service) HasSpaceConversations(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.store == nil {
		return false, nil
	}
	if checker, ok := s.store.(interface {
		HasSpaceConversations(ctx context.Context, spaceID string) (bool, error)
	}); ok {
		return checker.HasSpaceConversations(ctx, spaceID)
	}
	return false, nil
}
