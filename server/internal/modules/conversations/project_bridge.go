package conversations

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

var _ contracts.ProjectConversationBridge = (*PGProjectConversationBridge)(nil)

// PGProjectConversationBridge implements contracts.ProjectConversationBridge against
// the `conversations` table owned by `internal/modules/conversations`.
type PGProjectConversationBridge struct {
	pool *pgxpool.Pool
}

// NewPGProjectConversationBridge constructs a PostgreSQL-backed ProjectConversationBridge.
func NewPGProjectConversationBridge(pool *pgxpool.Pool) *PGProjectConversationBridge {
	return &PGProjectConversationBridge{pool: pool}
}

// ListProjectSessionSummaries returns recent non-archived conversation summaries for `(projectID, spaceID)`.
func (b *PGProjectConversationBridge) ListProjectSessionSummaries(
	ctx context.Context,
	projectID, spaceID string,
	recencyDays, limit int,
) ([]contracts.ProjectSessionSummary, error) {
	if b == nil || b.pool == nil {
		return []contracts.ProjectSessionSummary{}, nil
	}
	projectID = strings.TrimSpace(projectID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(projectID); err != nil {
		return []contracts.ProjectSessionSummary{}, nil
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return []contracts.ProjectSessionSummary{}, nil
	}
	if recencyDays <= 0 {
		recencyDays = 90
	}
	if limit <= 0 {
		limit = 10
	}

	rows, err := b.pool.Query(ctx, `
		SELECT id::text, title, COALESCE(summary_text, ''), memory_version
		FROM conversations
		WHERE project_id = $1::uuid
		  AND space_id = $2::uuid
		  AND status <> 'archived'
		  AND COALESCE(summary_text, '') <> ''
		  AND COALESCE(last_message_at, updated_at, created_at) >= now() - make_interval(days => $3)
		ORDER BY last_message_at DESC NULLS LAST, id ASC
		LIMIT $4
	`, projectID, spaceID, recencyDays, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ProjectSessionSummary, 0)
	for rows.Next() {
		var item contracts.ProjectSessionSummary
		if err := rows.Scan(&item.ID, &item.Title, &item.SummaryText, &item.MemoryVersion); err != nil {
			continue
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ListProjectConversationIDs returns all conversation UUIDs bound to `(projectID, spaceID)`.
func (b *PGProjectConversationBridge) ListProjectConversationIDs(ctx context.Context, projectID, spaceID string) ([]string, error) {
	if b == nil || b.pool == nil {
		return []string{}, nil
	}
	projectID = strings.TrimSpace(projectID)
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(projectID); err != nil {
		return []string{}, nil
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return []string{}, nil
	}

	rows, err := b.pool.Query(ctx, `
		SELECT id::text
		FROM conversations
		WHERE project_id = $1::uuid
		  AND space_id = $2::uuid
		ORDER BY created_at DESC, id ASC
	`, projectID, spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]string, 0)
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil && id != "" {
			out = append(out, id)
		}
	}
	return out, rows.Err()
}
