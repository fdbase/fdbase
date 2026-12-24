package aiwiring

import (
	"context"
	"encoding/json"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// BuildTierAHITLApprover creates a HITLApprovalFunc that persists a pending `approval_requests`
// record (Kind=tool_l3, TTL=5m) so it surfaces across Web/PWA/Channels, subscribes to
// `approvals.EventApprovalDecided` (plus a 1s DB poll fallback), and enforces default-deny on
// timeout or context cancellation.
func BuildTierAHITLApprover(approvalSvc *approvals.Service, eventBus drivers.EventBus) conversations.HITLApprovalFunc {
	if approvalSvc == nil {
		return nil
	}
	return func(ctx context.Context, req conversations.HITLPermissionRequest) (conversations.HITLPermissionDecision, error) {
		summaryRaw, _ := json.Marshal(map[string]any{
			"action":    "tier_a_permission",
			"tool_name": req.ToolName,
			"summary":   req.Summary,
			"run_id":    req.RunID,
		})
		payload := req.Payload
		if len(payload) == 0 {
			payload = json.RawMessage(`{}`)
		}
		expiresAt := time.Now().UTC().Add(conversations.DefaultACPHITLTimeout)
		created, err := approvalSvc.Create(ctx, approvals.CreateInput{
			SpaceID:        req.SpaceID,
			ConversationID: req.ConversationID,
			RunID:          req.RunID,
			Kind:           approvals.KindToolL3,
			ContextSummary: summaryRaw,
			Payload:        payload,
			ExpiresAt:      &expiresAt,
		})
		if err != nil {
			return conversations.HITLPermissionDecision{Approved: false, Note: err.Error()}, err
		}

		decCh := make(chan conversations.HITLPermissionDecision, 1)
		sendOnce := func(d conversations.HITLPermissionDecision) {
			select {
			case decCh <- d:
			default:
			}
		}

		if eventBus != nil {
			unsub, subErr := eventBus.Subscribe(approvals.EventApprovalDecided, func(_ context.Context, ev drivers.Event) {
				var data approvals.ApprovalEventData
				if json.Unmarshal(ev.Data, &data) != nil || data.ApprovalID != created.ID {
					return
				}
				if d, decided := mapApprovalStatusToDecision(created.ID, data.Status, ""); decided {
					sendOnce(d)
				}
			})
			if subErr == nil && unsub != nil {
				defer unsub.Unsubscribe()
			}
		}

		checkDB := func() (conversations.HITLPermissionDecision, bool) {
			gCtx, gCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer gCancel()
			row, gErr := approvalSvc.Get(gCtx, created.ID)
			if gErr != nil {
				return conversations.HITLPermissionDecision{}, false
			}
			return mapApprovalStatusToDecision(row.ID, row.Status, row.DecisionNote)
		}
		if d, done := checkDB(); done {
			return d, nil
		}

		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case d := <-decCh:
				return d, nil
			case <-ticker.C:
				if d, done := checkDB(); done {
					return d, nil
				}
			case <-ctx.Done():
				return conversations.HITLPermissionDecision{ApprovalID: created.ID, Approved: false, Note: "denied (timeout)"}, conversations.ErrHITLTimeout
			}
		}
	}
}

func mapApprovalStatusToDecision(approvalID, status, decisionNote string) (conversations.HITLPermissionDecision, bool) {
	switch status {
	case approvals.StatusApproved:
		note := decisionNote
		if note == "" {
			note = approvals.StatusApproved
		}
		return conversations.HITLPermissionDecision{ApprovalID: approvalID, Approved: true, Note: note}, true
	case approvals.StatusRejected, approvals.StatusExpired, approvals.StatusCancelled:
		note := decisionNote
		if note == "" {
			note = status
		}
		return conversations.HITLPermissionDecision{ApprovalID: approvalID, Approved: false, Note: note}, true
	default:
		return conversations.HITLPermissionDecision{}, false
	}
}
