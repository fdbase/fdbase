package approvals

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

const maxBatchDecideItems = 100

// Risk tier constants for approval triage safety.
const (
	RiskLow      = "low"
	RiskMedium   = "medium"
	RiskHigh     = "high"
	RiskCritical = "critical"
)

// IsHighRisk returns true for high and critical approval tiers (require individual human review).
func IsHighRisk(risk string) bool {
	return risk == RiskHigh || risk == RiskCritical
}

// ClassifyRisk returns the unified risk tier ("low", "medium", "high", or "critical") for an approval request.
func ClassifyRisk(req ApprovalRequest) string {
	var ctxMap map[string]any
	if len(req.ContextSummary) > 0 {
		_ = json.Unmarshal(req.ContextSummary, &ctxMap)
	}
	if ctxMap != nil {
		if raw, ok := ctxMap["risk_level"].(string); ok {
			switch strings.ToLower(strings.TrimSpace(raw)) {
			case RiskLow, RiskMedium, RiskHigh, RiskCritical:
				return strings.ToLower(strings.TrimSpace(raw))
			}
		}
		if raw, ok := ctxMap["risk"].(string); ok {
			switch strings.ToLower(strings.TrimSpace(raw)) {
			case RiskLow, RiskMedium, RiskHigh, RiskCritical:
				return strings.ToLower(strings.TrimSpace(raw))
			}
		}
		if impact, ok := asFloat64(ctxMap["impact_amount_usd"]); ok && impact >= 50000 {
			return RiskHigh
		}
		if impactCny, ok := asFloat64(ctxMap["amount_cny"]); ok && impactCny >= 300000 {
			return RiskHigh
		}
		if margin, ok := asFloat64(ctxMap["current_margin_pct"]); ok && margin < 15.0 {
			return RiskHigh
		}
		if margin, ok := asFloat64(ctxMap["margin_pct"]); ok && margin < 15.0 {
			return RiskHigh
		}
	}
	switch req.Kind {
	case KindGitWrite, KindDevWorkPublish:
		return RiskHigh
	case KindToolL3, KindWorkflowGate:
		return RiskMedium
	case KindExtractImport:
		return RiskLow
	default:
		return RiskMedium
	}
}

func asFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	default:
		return 0, false
	}
}

// BatchDecideInput configures batch approval triage (safe-guarded against high-risk approvals).
type BatchDecideInput struct {
	OrgID         string   `json:"org_id"`
	IDs           []string `json:"ids"`
	Actor         string   `json:"actor"`
	Decision      string   `json:"decision"`
	Note          string   `json:"note,omitempty"`
	AllowHighRisk bool     `json:"allow_high_risk,omitempty"`
}

// BatchDecideItemResult records the outcome for one approval ID in a batch triage call.
type BatchDecideItemResult struct {
	ID       string           `json:"id"`
	OK       bool             `json:"ok"`
	Status   string           `json:"status,omitempty"`
	Risk     string           `json:"risk,omitempty"`
	Error    string           `json:"error,omitempty"`
	Approval *ApprovalRequest `json:"approval,omitempty"`
}

// BatchDecideResult summarizes the batch triage execution.
type BatchDecideResult struct {
	Decision  string                  `json:"decision"`
	Succeeded int                     `json:"succeeded"`
	Failed    int                     `json:"failed"`
	Results   []BatchDecideItemResult `json:"results"`
}

// BatchDecide atomically decides multiple pending approvals belonging to OrgID.
// By default (AllowHighRisk=false), high-risk approvals are rejected from batch execution
// and require individual human review.
func (s *Service) BatchDecide(ctx context.Context, in BatchDecideInput) (BatchDecideResult, error) {
	if s == nil || s.pool == nil {
		return BatchDecideResult{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	decision := strings.ToLower(strings.TrimSpace(in.Decision))
	switch decision {
	case "approve":
		decision = DecisionApproved
	case "reject":
		decision = DecisionRejected
	}
	if !IsValidDecision(decision) {
		return BatchDecideResult{}, fmt.Errorf("%w: decision must be %q or %q", ErrInvalidInput, DecisionApproved, DecisionRejected)
	}
	if len(in.IDs) == 0 {
		return BatchDecideResult{}, fmt.Errorf("%w: ids must not be empty", ErrInvalidInput)
	}
	if len(in.IDs) > maxBatchDecideItems {
		return BatchDecideResult{}, fmt.Errorf("%w: maximum %d approvals per batch", ErrInvalidInput, maxBatchDecideItems)
	}
	actor := strings.TrimSpace(in.Actor)
	if actor == "" {
		return BatchDecideResult{}, fmt.Errorf("%w: actor is required", ErrInvalidInput)
	}

	out := BatchDecideResult{
		Decision: decision,
		Results:  make([]BatchDecideItemResult, 0, len(in.IDs)),
	}
	seen := make(map[string]struct{}, len(in.IDs))

	for _, rawID := range in.IDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		req, err := s.Get(ctx, id)
		if err != nil {
			out.Failed++
			out.Results = append(out.Results, BatchDecideItemResult{
				ID:    id,
				OK:    false,
				Error: err.Error(),
			})
			continue
		}
		if in.OrgID != "" && req.OrgID != in.OrgID {
			out.Failed++
			out.Results = append(out.Results, BatchDecideItemResult{
				ID:    id,
				OK:    false,
				Error: ErrNotFound.Error(),
			})
			continue
		}

		risk := ClassifyRisk(req)
		if IsHighRisk(risk) && !in.AllowHighRisk {
			out.Failed++
			out.Results = append(out.Results, BatchDecideItemResult{
				ID:     id,
				OK:     false,
				Status: req.Status,
				Risk:   risk,
				Error:  "high-risk approval requires individual review",
			})
			continue
		}

		updated, err := s.Decide(ctx, id, actor, decision, in.Note)
		if err != nil {
			out.Failed++
			out.Results = append(out.Results, BatchDecideItemResult{
				ID:     id,
				OK:     false,
				Status: req.Status,
				Risk:   risk,
				Error:  err.Error(),
			})
			continue
		}
		cp := updated
		out.Succeeded++
		out.Results = append(out.Results, BatchDecideItemResult{
			ID:       updated.ID,
			OK:       true,
			Status:   updated.Status,
			Risk:     risk,
			Approval: &cp,
		})
	}
	return out, nil
}
