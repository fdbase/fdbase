package calendar

import (
	"context"
	"strings"

	"github.com/fdbase/fdbase/server/internal/storage"
)

// HasSpaceCalendars reports whether calendars or calendar_events contain active rows for spaceID.
// Registered as a Scope-bound SpaceInUseGuard on storage.PostgresStore when mod-calendar is active.
func (s *Service) HasSpaceCalendars(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(spaceID) == "" {
		return false, nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM calendars WHERE space_id = $1::uuid AND deleted_at IS NULL
		) OR EXISTS (
			SELECT 1 FROM calendar_events WHERE space_id = $1::uuid AND deleted_at IS NULL
		)
	`, spaceID).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}

// DeleteSpaceCalendars cleans up all mod-calendar data belonging to a deleted space.
// Registered as a Scope-bound SpaceDeleteHook on storage.PostgresStore when mod-calendar is active.
// Uses the shared DeleteSpace transaction from ctx when available so a downstream veto rolls back atomically.
func (s *Service) DeleteSpaceCalendars(ctx context.Context, spaceID, _ string) error {
	if s == nil || strings.TrimSpace(spaceID) == "" {
		return nil
	}
	if tx := storage.SpaceDeleteTxFromContext(ctx); tx != nil {
		_, err := tx.Exec(ctx, `DELETE FROM calendars WHERE space_id = $1::uuid`, spaceID)
		return err
	}
	if s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM calendars WHERE space_id = $1::uuid`, spaceID)
	return err
}
