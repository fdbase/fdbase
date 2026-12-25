package meetingswire

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- L2 Gateway PII Redactor Adapter ---

type gatewayPIIRedactor struct{}

// BuildPIIRedactor wraps Layer 1 core/gateway ScanAndRedactText into contracts.PIIRedactor
// so mod-meetings can redact PII during explicit space promotion with zero direct L1 gateway import.
func BuildPIIRedactor() contracts.PIIRedactor {
	return gatewayPIIRedactor{}
}

func (gatewayPIIRedactor) RedactText(text string) (string, int) {
	redacted, findings, _ := gateway.ScanAndRedactText(text, true)
	return redacted, len(findings)
}

// --- L2 Meeting Action Proposal <-> L1 core/approvals & L3 modules/ontology Bridge ---

// ActionApprovalBridge implements contracts.MeetingActionApprovalBridge in internal/compose,
// connecting mod-meetings action proposals to Layer 1 core/approvals HITL and Layer 3
// Open Enterprise Ontology action execution with zero L3 cross-module imports.
type ActionApprovalBridge struct {
	mu        sync.RWMutex
	approvals *approvals.Service
	ontology  *ontology.Service
	auth      *auth.Service
}

// Compile-time contract assertion.
var _ contracts.MeetingActionApprovalBridge = (*ActionApprovalBridge)(nil)

// NewActionApprovalBridge constructs a thread-safe Layer 2 bridge between mod-meetings,
// core/approvals, and modules/ontology. Ontology can be bound later via SetOntology when
// Cordis Inject resolves CapOntologyService.
func NewActionApprovalBridge(approvalSvc *approvals.Service, ontSvc *ontology.Service, authSvc *auth.Service) *ActionApprovalBridge {
	return &ActionApprovalBridge{
		approvals: approvalSvc,
		ontology:  ontSvc,
		auth:      authSvc,
	}
}

// SetOntology binds or detaches the live Ontology service (called from Cordis Scope Inject/Defer).
func (b *ActionApprovalBridge) SetOntology(ontSvc *ontology.Service) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.ontology = ontSvc
	b.mu.Unlock()
}

// CreateApproval persists a Layer 1 core/approvals high-risk HITL approval request
// carrying the Tone IR ApprovalActionCard payload and 15-second audio playback anchor.
func (b *ActionApprovalBridge) CreateApproval(ctx context.Context, req contracts.MeetingActionApprovalRequest) (*contracts.MeetingActionApprovalReceipt, error) {
	if b == nil {
		return nil, errors.New("meetingswire: action approval bridge is nil")
	}
	b.mu.RLock()
	apvSvc := b.approvals
	b.mu.RUnlock()
	if apvSvc == nil {
		return nil, errors.New("meetingswire: core/approvals service unavailable")
	}

	actorID := strings.TrimSpace(req.RequestedBy)
	actorType := "user"
	if actorID == "" {
		actorType = "system"
		actorID = "meetings:action_proposal"
	}

	apv, err := apvSvc.Create(ctx, approvals.CreateInput{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.SpaceSlug,
		Kind:           meetings.ApprovalKindMeetingActionProposal,
		ContextSummary: req.ContextSummary,
		Payload:        req.Payload,
		RequestedBy:    strings.TrimSpace(req.RequestedBy),
		ActorType:      actorType,
		ActorID:        actorID,
	})
	if err != nil {
		return nil, fmt.Errorf("meetingswire: create approval: %w", err)
	}
	return &contracts.MeetingActionApprovalReceipt{
		ApprovalID: apv.ID,
		Status:     apv.Status,
	}, nil
}

// ExecuteOntologyAction executes the approved canonical `action://<namespace>/<action_type>`
// against Open Enterprise Ontology with PreApprovedID bound to the granted L1 approval.
func (b *ActionApprovalBridge) ExecuteOntologyAction(ctx context.Context, req contracts.MeetingActionExecuteRequest) (*contracts.MeetingActionExecuteResult, error) {
	if b == nil {
		return nil, errors.New("meetingswire: action approval bridge is nil")
	}
	b.mu.RLock()
	ontSvc := b.ontology
	authSvc := b.auth
	b.mu.RUnlock()
	if ontSvc == nil {
		return nil, errors.New("meetingswire: ontology module unavailable")
	}

	parsedURI, err := extsdk.ParseActionURI(strings.TrimSpace(req.ActionURI))
	if err != nil {
		return nil, fmt.Errorf("meetingswire: parse action_uri: %w", err)
	}

	role := normalizePrincipalRole(req.ActorRole)
	userID := strings.TrimSpace(req.ActorUserID)
	if authSvc != nil && userID != "" && role == "" {
		if u, uErr := authSvc.GetUser(ctx, userID); uErr == nil {
			role = normalizePrincipalRole(u.Role)
		}
	}
	if role == "" {
		role = extsdk.RoleMember
	}
	if userID == "" {
		userID = "system:meetings"
	}

	principal := extsdk.Principal{
		UserID:    userID,
		OrgID:     strings.TrimSpace(req.OrgID),
		SpaceSlug: strings.TrimSpace(req.SpaceSlug),
		Role:      role,
		Scopes:    []string{"space:read", "space:write", "ontology:execute"},
	}

	params := make(map[string]any, len(req.Payload)+2)
	for k, v := range req.Payload {
		params[k] = v
	}
	if req.EvidenceURI != "" {
		if _, exists := params["evidence_uri"]; !exists {
			params["evidence_uri"] = req.EvidenceURI
		}
	}
	if req.MeetingID != "" {
		if _, exists := params["meeting_id"]; !exists {
			params["meeting_id"] = req.MeetingID
		}
	}

	res, err := ontSvc.ExecuteAction(ctx, req.OrgID, req.SpaceID, req.SpaceSlug, principal, ontology.ActionExecuteInput{
		Namespace:     parsedURI.Namespace,
		ActionType:    parsedURI.ActionType,
		Parameters:    params,
		PreApprovedID: strings.TrimSpace(req.ApprovalID),
	})
	if err != nil {
		return &contracts.MeetingActionExecuteResult{
			ActionURI: parsedURI.String(),
			Status:    "failed",
			Error:     err.Error(),
		}, err
	}

	out := map[string]any{
		"namespace":      res.Namespace,
		"action_type":    res.ActionType,
		"effects_result": res.EffectsResult,
		"staging_diff":   res.StagingDiff,
	}
	if len(res.ValidationErrors) > 0 {
		out["validation_errors"] = res.ValidationErrors
	}
	if res.ApprovalID != "" {
		out["approval_id"] = res.ApprovalID
	}

	status := res.Status
	if status == ontology.ActionStatusSucceeded {
		status = "executed"
	}
	return &contracts.MeetingActionExecuteResult{
		ExecutionID: res.ExecutionID,
		ActionURI:   res.ActionURI,
		Status:      status,
		Output:      out,
		Error:       res.Error,
	}, nil
}

func normalizePrincipalRole(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "owner":
		return extsdk.RoleOwner
	case "admin":
		return extsdk.RoleAdmin
	case "member":
		return extsdk.RoleMember
	case "viewer":
		return extsdk.RoleViewer
	default:
		return ""
	}
}
