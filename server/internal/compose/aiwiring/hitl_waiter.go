package aiwiring

import (
	"context"
	"encoding/json"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// BuildTierAHITLApprover creates a HITLApprovalFunc that persists a pending `approval_requests`
// record (Kind=tool_l3, TTL=5m) so it surfaces across Web/PWA/Channels, subscribes to
// `approvals.EventApprovalDecided` (plus a 1s DB poll fallback), and enforces default-deny on
// timeout or context cancellation.
func BuildTierAHITLApprover(approvalSvc *approvals.Service, eventBus drivers.EventBus) contracts.HITLApprovalFunc {
	if approvalSvc == nil {
		return nil
	}
	return func(ctx context.Context, req contracts.HITLPermissionRequest) (contracts.HITLPermissionDecision, error) {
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
		expiresAt := time.Now().UTC().Add(contracts.DefaultACPHITLTimeout)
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
			return contracts.HITLPermissionDecision{Approved: false, Note: err.Error()}, err
		}

		decCh := make(chan contracts.HITLPermissionDecision, 1)
		sendOnce := func(d contracts.HITLPermissionDecision) {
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

		checkDB := func() (contracts.HITLPermissionDecision, bool) {
			gCtx, gCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer gCancel()
			row, gErr := approvalSvc.Get(gCtx, created.ID)
			if gErr != nil {
				return contracts.HITLPermissionDecision{}, false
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
				return contracts.HITLPermissionDecision{ApprovalID: created.ID, Approved: false, Note: "denied (timeout)"}, contracts.ErrHITLTimeout
			}
		}
	}
}

func mapApprovalStatusToDecision(approvalID, status, decisionNote string) (contracts.HITLPermissionDecision, bool) {
	switch status {
	case approvals.StatusApproved:
		note := decisionNote
		if note == "" {
			note = approvals.StatusApproved
		}
		return contracts.HITLPermissionDecision{ApprovalID: approvalID, Approved: true, Note: note}, true
	case approvals.StatusRejected, approvals.StatusExpired, approvals.StatusCancelled:
		note := decisionNote
		if note == "" {
			note = status
		}
		return contracts.HITLPermissionDecision{ApprovalID: approvalID, Approved: false, Note: note}, true
	default:
		return contracts.HITLPermissionDecision{}, false
	}
}
