package connectors

import (
	"context"
	"strings"
)

// HasSpaceConnectorSources reports whether connector_sources contains any rows referencing spaceID.
// Registered as a Scope-bound SpaceInUseGuard on storage.PostgresStore when mod-connectors is active.
func (s *Service) HasSpaceConnectorSources(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM connector_sources WHERE space_id = $1::uuid)`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}
