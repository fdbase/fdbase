package meetingswire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- L2 MeetingHITLApprovalBridge over L1 core/approvals ---

type meetingHITLApprovalAdapter struct {
	approvals *approvals.Service
}

// BuildMeetingHITLApprovalBridge wraps L1 *approvals.Service into contracts.MeetingHITLApprovalBridge
// so mod-meetings creates HITL approval cards without importing internal/core/approvals.
func BuildMeetingHITLApprovalBridge(appSvc *approvals.Service) contracts.MeetingHITLApprovalBridge {
	if appSvc == nil {
		return nil
	}
	return &meetingHITLApprovalAdapter{approvals: appSvc}
}

func (a *meetingHITLApprovalAdapter) CreateMeetingHITLApproval(ctx context.Context, req contracts.MeetingHITLApprovalRequest) (*contracts.MeetingHITLApprovalResult, error) {
	if a == nil || a.approvals == nil {
		return nil, errors.New("meetingswire: approvals service unavailable")
	}
	kind := strings.TrimSpace(req.Kind)
	if kind == "" {
		kind = meetings.ApprovalKindEvidenceAction
	}
	summaryMap := req.ContextSummary
	if summaryMap == nil {
		summaryMap = map[string]any{}
	}
	if strings.TrimSpace(req.Title) != "" {
		if _, ok := summaryMap["title"]; !ok {
			summaryMap["title"] = strings.TrimSpace(req.Title)
		}
	}
	if strings.TrimSpace(req.RiskLevel) != "" {
		if _, ok := summaryMap["risk_level"]; !ok {
			summaryMap["risk_level"] = strings.TrimSpace(req.RiskLevel)
		}
	}
	summaryRaw, err := json.Marshal(summaryMap)
	if err != nil {
		return nil, fmt.Errorf("meetingswire: marshal approval context_summary: %w", err)
	}
	payloadRaw, err := json.Marshal(req.Payload)
	if err != nil {
		return nil, fmt.Errorf("meetingswire: marshal approval payload: %w", err)
	}
	created, err := a.approvals.Create(ctx, approvals.CreateInput{
		OrgID:          strings.TrimSpace(req.OrgID),
		SpaceID:        strings.TrimSpace(req.SpaceID),
		SpaceSlug:      strings.TrimSpace(req.SpaceSlug),
		Kind:           kind,
		ContextSummary: summaryRaw,
		Payload:        payloadRaw,
		RequestedBy:    strings.TrimSpace(req.RequestedBy),
		ActorType:      strings.TrimSpace(req.ActorType),
		ActorID:        strings.TrimSpace(req.ActorID),
	})
	if err != nil {
		return nil, err
	}
	return &contracts.MeetingHITLApprovalResult{
		ApprovalID: created.ID,
		Status:     created.Status,
	}, nil
}

// --- L2 MeetingOntologyActionBridge over L3 modules/ontology ---

type meetingOntologyActionAdapter struct {
	ontology *ontology.Service
}

// BuildMeetingOntologyActionBridge wraps *ontology.Service into contracts.MeetingOntologyActionBridge
// so mod-meetings commits approved evidence actions without importing internal/modules/ontology.
func BuildMeetingOntologyActionBridge(ontSvc *ontology.Service) contracts.MeetingOntologyActionBridge {
	if ontSvc == nil {
		return nil
	}
	return &meetingOntologyActionAdapter{ontology: ontSvc}
}

func (a *meetingOntologyActionAdapter) ExecuteMeetingOntologyAction(ctx context.Context, req contracts.MeetingOntologyActionRequest) (*contracts.MeetingOntologyActionResult, error) {
	if a == nil || a.ontology == nil {
		return nil, errors.New("meetingswire: ontology service unavailable")
	}
	if req.TargetKind == meetings.TargetKindApprovalCard {
		return &contracts.MeetingOntologyActionResult{
			Status:   meetings.EvidenceLinkStatusCommitted,
			TargetID: strings.TrimSpace(req.TargetID),
		}, nil
	}
	ns := strings.TrimSpace(req.Namespace)
	if ns == "" {
		ns = "meetings"
	}
	role := extsdk.RoleMember
	switch strings.ToLower(strings.TrimSpace(req.UserRole)) {
	case "admin", "owner", "superadmin":
		role = extsdk.RoleAdmin
	case "viewer":
		role = extsdk.RoleViewer
	}
	principal := extsdk.Principal{
		UserID: strings.TrimSpace(req.UserID),
		OrgID:  strings.TrimSpace(req.OrgID),
		Role:   role,
	}
	if principal.UserID == "" {
		principal.UserID = "system:meetings"
	}

	res, err := a.ontology.ExecuteAction(ctx, req.OrgID, req.SpaceID, req.SpaceSlug, principal, ontology.ActionExecuteInput{
		Namespace:  ns,
		ActionType: strings.TrimSpace(req.TargetType),
		Parameters: req.Parameters,
	})
	if err != nil {
		return nil, err
	}
	out := &contracts.MeetingOntologyActionResult{
		ExecutionID: res.ExecutionID,
		Status:      string(res.Status),
		TargetID:    strings.TrimSpace(req.TargetID),
		ApprovalID:  res.ApprovalID,
		Error:       res.Error,
	}
	if len(res.StagingDiff) > 0 && strings.TrimSpace(res.StagingDiff[0].ObjectID) != "" {
		out.TargetID = strings.TrimSpace(res.StagingDiff[0].ObjectID)
	}
	return out, nil
}

// BindEvidenceBridgesInScope wires L2 Ontology & L1 HITL Approval bridges plus EventApprovalDecided
// callback handling into mod-meetings within its Cordis plugin Scope with LIFO cleanup.
func BindEvidenceBridgesInScope(
	s *extruntime.Scope,
	svc *meetings.Service,
	capOntology extruntime.Token[*ontology.Service],
	appSvc *approvals.Service,
	bus drivers.EventBus,
) {
	if s == nil || svc == nil {
		return
	}
	extruntime.Inject(s, capOntology, func(child *extruntime.Scope, ontSvc *ontology.Service) error {
		svc.SetOntologyActionBridge(BuildMeetingOntologyActionBridge(ontSvc))
		child.Defer(func(context.Context) error { svc.SetOntologyActionBridge(nil); return nil })
		return nil
	})
	if appSvc != nil {
		svc.SetHITLApprovalBridge(BuildMeetingHITLApprovalBridge(appSvc))
		s.Defer(func(context.Context) error { svc.SetHITLApprovalBridge(nil); return nil })
	}
	if bus != nil {
		if sub, err := bus.Subscribe(extsdk.EventApprovalDecided, func(evtCtx context.Context, evt drivers.Event) {
			var p struct {
				ApprovalID string `json:"approval_id"`
				Kind       string `json:"kind"`
				Status     string `json:"status"`
				DecidedBy  string `json:"decided_by"`
			}
			if json.Unmarshal(evt.Data, &p) != nil || p.Kind != meetings.ApprovalKindEvidenceAction {
				return
			}
			_, _ = svc.OnEvidenceApprovalDecided(evtCtx, p.ApprovalID, p.Status, p.DecidedBy)
		}); err == nil && sub != nil {
			s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
		}
	}
}
