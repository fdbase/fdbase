package approvals

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/auth"
)

// Decide atomically approves or rejects a pending approval request using a PostgreSQL
// conditional UPDATE lock (`WHERE id = $1 AND status = 'pending'`). Under concurrent
// multi-channel decisions, exactly one caller succeeds and all others receive ErrAlreadyDecided.
func (s *Service) Decide(ctx context.Context, id, actor, decision, note string) (ApprovalRequest, error) {
	return s.DecideWithOptions(ctx, id, actor, decision, note, DecideOptions{})
}

func (s *Service) attachSelfApprovalAuditDetail(detail map[string]any, singleOwnerSelfApproved bool) {
	if singleOwnerSelfApproved && detail != nil {
		detail["single_owner_self_approved"] = true
		detail["self_confirm_ack"] = true
	}
}

// CanSingleOwnerSelfApprove reports whether actorID is the sole active approver (owner/admin)
// with role=owner inside an organization running in personal (opc) mode.
func (s *Service) CanSingleOwnerSelfApprove(ctx context.Context, orgID, actorID string) bool {
	if s == nil || s.pool == nil {
		return false
	}
	eligible, err := checkSingleOwnerSelfApprovalEligible(ctx, s.pool, orgID, actorID)
	return err == nil && eligible
}

func checkSingleOwnerSelfApprovalEligible(ctx context.Context, q queryExecer, orgID, actorID string) (bool, error) {
	orgID = strings.TrimSpace(orgID)
	actorID = strings.TrimSpace(actorID)
	if _, err := uuid.Parse(orgID); err != nil {
		return false, nil
	}
	if _, err := uuid.Parse(actorID); err != nil {
		return false, nil
	}
	var (
		orgMode         string
		activeApprovers int64
		actorRole       string
	)
	err := q.QueryRow(ctx, `
		SELECT
			o.mode,
			(SELECT COUNT(*) FROM users u WHERE u.org_id = o.id AND u.status = 'active' AND u.role IN ('owner', 'admin')),
			COALESCE((SELECT u.role FROM users u WHERE u.id = $2::uuid AND u.org_id = o.id AND u.status = 'active' LIMIT 1), '')
		FROM organizations o
		WHERE o.id = $1::uuid
	`, orgID, actorID).Scan(&orgMode, &activeApprovers, &actorRole)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		return false, err
	}
	return orgMode == auth.ModeOPC && activeApprovers == 1 && actorRole == auth.RoleOwner, nil
}

// evaluateSelfApprovalPolicy enforces Zero-Trust separation of duties on high/critical-risk approvals.
// Enterprise orgs and any org with >1 active approver (owner/admin) ALWAYS return ErrSelfApprovalForbidden (403).
// Only the sole active owner in personal (opc) mode may self-approve with explicit self_confirm_ack=true.
func (s *Service) evaluateSelfApprovalPolicy(ctx context.Context, q queryExecer, req ApprovalRequest, actor, decision string, opts DecideOptions) (bool, error) {
	if decision != DecisionApproved || req.RequestedBy == "" || !strings.EqualFold(req.RequestedBy, actor) || !IsHighRisk(s.ClassifyRisk(req)) {
		return false, nil
	}
	eligible, err := checkSingleOwnerSelfApprovalEligible(ctx, q, req.OrgID, actor)
	if err != nil {
		return false, fmt.Errorf("approvals: verify self-approval policy: %w", err)
	}
	if !eligible {
		return false, ErrSelfApprovalForbidden
	}
	if !opts.SelfConfirmAck {
		return false, ErrSelfApprovalConfirmationRequired
	}
	return true, nil
}
