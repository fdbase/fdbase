package approvals

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

var _ contracts.ProjectApprovalBridge = (*Service)(nil)

// ListPendingProjectApprovals implements contracts.ProjectApprovalBridge using ONLY the Layer 1
// `approval_requests` table owned by `internal/core/approvals` (zero cross-layer SQL on `conversations`).
func (s *Service) ListPendingProjectApprovals(
	ctx context.Context,
	spaceID, projectID string,
	conversationIDs []string,
	limit int,
) ([]contracts.ProjectPendingApproval, error) {
	if s == nil || s.pool == nil {
		return []contracts.ProjectPendingApproval{}, nil
	}
	spaceID = strings.TrimSpace(spaceID)
	projectID = strings.TrimSpace(projectID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return []contracts.ProjectPendingApproval{}, nil
	}
	if _, err := uuid.Parse(projectID); err != nil {
		return []contracts.ProjectPendingApproval{}, nil
	}
	if limit <= 0 {
		limit = 10
	}

	validConvIDs := make([]string, 0, len(conversationIDs))
	seen := make(map[string]struct{}, len(conversationIDs))
	for _, raw := range conversationIDs {
		cid := strings.TrimSpace(raw)
		if _, err := uuid.Parse(cid); err != nil {
			continue
		}
		if _, dup := seen[cid]; dup {
			continue
		}
		seen[cid] = struct{}{}
		validConvIDs = append(validConvIDs, cid)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT a.id::text, a.kind, a.status, a.context_summary
		FROM approval_requests a
		WHERE a.space_id = $1::uuid
		  AND a.status = 'pending'
		  AND (
		      a.payload->>'project_id' = $2::text
		      OR COALESCE(a.conversation_id = ANY($3::uuid[]), false)
		  )
		ORDER BY a.created_at DESC, a.id ASC
		LIMIT $4
	`, spaceID, projectID, validConvIDs, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]contracts.ProjectPendingApproval, 0)
	for rows.Next() {
		var item contracts.ProjectPendingApproval
		var summaryRaw []byte
		if err := rows.Scan(&item.ID, &item.Kind, &item.Status, &summaryRaw); err != nil {
			continue
		}
		if len(summaryRaw) > 0 {
			item.ContextSummary = json.RawMessage(append([]byte(nil), summaryRaw...))
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
