package compose

import (
	"context"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
)

// ChannelApprovalAdapter bridges Channel Plugin Protocol v1.0 card_action & plaintext
// approval commands to microkernel approvals.Service.Decide with strict OrgID scoping,
// >=8-hex unique short-ID resolution, and space/approverRoles RBAC enforcement.
type ChannelApprovalAdapter struct {
	Approvals *approvals.Service
	Auth      *auth.Service
	OrgID     string
	PublicURL string
}

func (a *ChannelApprovalAdapter) DecideByShortID(ctx context.Context, shortID, actor, decision, note string) (channels.ApprovalDecisionResult, error) {
	if a == nil || a.Approvals == nil {
		return channels.ApprovalDecisionResult{}, channels.ErrDeciderUnavailable
	}
	authSvc := a.Auth
	if authSvc == nil && a.Approvals.Pool() != nil {
		authSvc = auth.NewService(a.Approvals.Pool(), nil, auth.WithAuthCacheTTL(0))
	}

	scopedOrgID := strings.TrimSpace(a.OrgID)
	var actorUser auth.User
	var haveActor bool
	if authSvc != nil {
		if u, uErr := authSvc.ResolveActiveActor(ctx, scopedOrgID, actor); uErr == nil {
			actorUser = u
			haveActor = true
			if scopedOrgID == "" {
				scopedOrgID = u.OrgID
			}
		}
	}

	targetID := strings.TrimSpace(shortID)
	targetReq, getErr := a.Approvals.Get(ctx, targetID)
	if getErr != nil {
		cleanPrefix := strings.ToLower(strings.ReplaceAll(targetID, "-", ""))
		if len(cleanPrefix) < 8 {
			return channels.ApprovalDecisionResult{}, fmt.Errorf("%w: approval short id prefix must be at least 8 characters", approvals.ErrInvalidInput)
		}
		if scopedOrgID == "" && a.Approvals.Pool() != nil {
			scopedOrgID = auth.LookupDefaultOrgIDPG(ctx, a.Approvals.Pool())
		}
		if scopedOrgID == "" {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		pending, listErr := a.Approvals.List(ctx, approvals.ListFilter{
			OrgID:  scopedOrgID,
			Status: approvals.StatusPending,
			Limit:  200,
		})
		if listErr != nil {
			return channels.ApprovalDecisionResult{}, listErr
		}
		var matches []approvals.ApprovalRequest
		for _, item := range pending {
			compact := strings.ToLower(strings.ReplaceAll(item.ID, "-", ""))
			if compact == cleanPrefix || strings.HasPrefix(compact, cleanPrefix) {
				matches = append(matches, item)
			}
		}
		if len(matches) == 0 {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		if len(matches) > 1 {
			return channels.ApprovalDecisionResult{}, fmt.Errorf("%w: ambiguous approval short id prefix %q matches %d requests", approvals.ErrInvalidInput, targetID, len(matches))
		}
		targetReq = matches[0]
		targetID = targetReq.ID
	}

	if scopedOrgID != "" && targetReq.OrgID != scopedOrgID {
		return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
	}

	canonicalActor := strings.TrimSpace(actor)
	if authSvc != nil {
		if !haveActor {
			u, uErr := authSvc.ResolveActiveActor(ctx, targetReq.OrgID, actor)
			if uErr != nil {
				return channels.ApprovalDecisionResult{}, auth.ErrForbidden
			}
			actorUser = u
			haveActor = true
		}
		if actorUser.OrgID != targetReq.OrgID {
			return channels.ApprovalDecisionResult{}, auth.ErrForbidden
		}
		roleOK, rErr := a.Approvals.CanActorDecide(ctx, targetReq, actorUser.ID)
		if rErr != nil {
			return channels.ApprovalDecisionResult{}, rErr
		}
		if !roleOK {
			return channels.ApprovalDecisionResult{}, approvals.ErrUnauthorizedApprover
		}
		if targetReq.SpaceID != "" && actorUser.Role != auth.RoleOwner && actorUser.Role != auth.RoleAdmin {
			reqPerm := auth.PermWrite
			if len(approvals.ExtractApproverRoles(targetReq)) > 0 {
				// Declarative Fit-Out business role approvers require at least space read visibility.
				reqPerm = auth.PermRead
			}
			spaceOK, sErr := authSvc.CanAccessSpace(ctx, actorUser, targetReq.SpaceID, reqPerm)
			if sErr != nil {
				return channels.ApprovalDecisionResult{}, sErr
			}
			if !spaceOK {
				return channels.ApprovalDecisionResult{}, auth.ErrForbidden
			}
		}
		canonicalActor = actorUser.ID
	}

	updated, err := a.Approvals.Decide(ctx, targetID, canonicalActor, decision, note)
	if err != nil {
		return channels.ApprovalDecisionResult{}, err
	}
	card, _ := a.Approvals.BuildAbstractCard(updated, a.PublicURL)
	return channels.ApprovalDecisionResult{
		ApprovalID:   updated.ID,
		Status:       updated.Status,
		DecidedBy:    updated.DecidedBy,
		DecisionNote: updated.DecisionNote,
		UpdatedCard:  card,
	}, nil
}
