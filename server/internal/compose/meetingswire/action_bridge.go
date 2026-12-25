package meetingswire

import (
	"context"
	"encoding/json"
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

// ExecuteOntologyAction strictly verifies the Layer 1 core/approvals record (fail-closed on
// missing/unapproved/mismatched org/space/proposal/action_uri/decider) and executes the canonical
// `action://<namespace>/<action_type>` against Open Enterprise Ontology with PreApprovedID bound.
func (b *ActionApprovalBridge) ExecuteOntologyAction(ctx context.Context, req contracts.MeetingActionExecuteRequest) (*contracts.MeetingActionExecuteResult, error) {
	if b == nil {
		return nil, errors.New("meetingswire: action approval bridge is nil")
	}
	b.mu.RLock()
	apvSvc := b.approvals
	ontSvc := b.ontology
	authSvc := b.auth
	b.mu.RUnlock()
	if ontSvc == nil {
		return nil, errors.New("meetingswire: ontology module unavailable")
	}
	if apvSvc == nil {
		return nil, errors.New("meetingswire: core/approvals service unavailable")
	}

	parsedURI, err := extsdk.ParseActionURI(strings.TrimSpace(req.ActionURI))
	if err != nil {
		return nil, fmt.Errorf("meetingswire: parse action_uri: %w", err)
	}

	approvalID := strings.TrimSpace(req.ApprovalID)
	orgID := strings.TrimSpace(req.OrgID)
	spaceID := strings.TrimSpace(req.SpaceID)
	proposalID := strings.TrimSpace(req.ProposalID)
	actorID := strings.TrimSpace(req.ActorUserID)
	if approvalID == "" || orgID == "" || spaceID == "" || proposalID == "" || actorID == "" {
		return nil, errors.New("meetingswire: approval_id, org_id, space_id, proposal_id, and actor_user_id are required")
	}

	// Live-verify the Layer 1 approval record (fail-closed against forgery, cross-tenant, or wrong proposal/action).
	apv, err := apvSvc.Get(ctx, approvalID)
	if err != nil {
		return nil, fmt.Errorf("meetingswire: verify approval %s: %w", approvalID, err)
	}
	if apv.Status != approvals.StatusApproved {
		return nil, fmt.Errorf("meetingswire: approval %s is not approved (status=%s)", approvalID, apv.Status)
	}
	if apv.Kind != meetings.ApprovalKindMeetingActionProposal {
		return nil, fmt.Errorf("meetingswire: approval %s kind %q != %q", approvalID, apv.Kind, meetings.ApprovalKindMeetingActionProposal)
	}
	if apv.OrgID != orgID || apv.SpaceID != spaceID {
		return nil, fmt.Errorf("meetingswire: approval %s org/space mismatch", approvalID)
	}
	decidedBy := strings.TrimSpace(apv.DecidedBy)
	if decidedBy == "" || decidedBy != actorID {
		return nil, fmt.Errorf("meetingswire: approval %s decided_by mismatch", approvalID)
	}
	var apvPayload map[string]any
	if err := json.Unmarshal(apv.Payload, &apvPayload); err != nil {
		return nil, fmt.Errorf("meetingswire: decode approval %s payload: %w", approvalID, err)
	}
	boundProposal, _ := apvPayload["proposal_id"].(string)
	boundAction, _ := apvPayload["action_uri"].(string)
	if strings.TrimSpace(boundProposal) != proposalID || strings.TrimSpace(boundAction) != parsedURI.String() {
		return nil, fmt.Errorf("meetingswire: approval %s proposal/action binding mismatch", approvalID)
	}

	// Fail-closed principal & role resolution: never fall back to system:meetings or default RoleMember.
	role := normalizePrincipalRole(req.ActorRole)
	if authSvc != nil {
		u, uErr := authSvc.GetUser(ctx, actorID)
		if uErr != nil {
			return nil, fmt.Errorf("meetingswire: resolve approving actor %s: %w", actorID, uErr)
		}
		if u.Status != auth.StatusActive {
			return nil, fmt.Errorf("meetingswire: approving actor %s is not active", actorID)
		}
		if u.OrgID != "" && u.OrgID != orgID {
			return nil, fmt.Errorf("meetingswire: approving actor %s org mismatch", actorID)
		}
		role = normalizePrincipalRole(u.Role)
	}
	if role == "" {
		return nil, fmt.Errorf("meetingswire: approving actor %s has unrecognized role", actorID)
	}

	principal := extsdk.Principal{
		UserID:    actorID,
		OrgID:     orgID,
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
