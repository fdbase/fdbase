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

// RiskClassifier is a pluggable Layer 3 risk classification hook evaluated by approvals.Service
// when ContextSummary does not explicitly declare risk_level/risk. Returning (tier, true)
// overrides the default fallback tier for domain-specific approval policies.
type RiskClassifier func(req ApprovalRequest) (risk string, matched bool)

// IsHighRisk returns true for high and critical approval tiers (require individual human review).
func IsHighRisk(risk string) bool {
	return risk == RiskHigh || risk == RiskCritical
}

func normalizeRiskTier(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case RiskLow:
		return RiskLow, true
	case RiskMedium:
		return RiskMedium, true
	case RiskHigh:
		return RiskHigh, true
	case RiskCritical:
		return RiskCritical, true
	default:
		return "", false
	}
}

func riskTierRank(tier string) int {
	switch tier {
	case RiskLow:
		return 1
	case RiskMedium:
		return 2
	case RiskHigh:
		return 3
	case RiskCritical:
		return 4
	default:
		return 0
	}
}

func maxRiskTier(a, b string) string {
	if riskTierRank(b) > riskTierRank(a) {
		return b
	}
	return a
}

// ClassifyRisk returns the unified risk tier ("low", "medium", "high", or "critical") for an approval request
// using pure Layer 1 microkernel rules (explicit ContextSummary risk_level/risk + generic defaults).
// Domain-specific vertical heuristics belong in Layer 3 RiskClassifier hooks registered via Service.RegisterRiskClassifier.
func ClassifyRisk(req ApprovalRequest) string {
	return ClassifyRiskWith(req)
}

// ClassifyRiskWith evaluates explicit ContextSummary risk tags and all pluggable RiskClassifier
// hooks, returning max(ctxRisk, classifierRisk) whenever any classifier matches so untrusted
// context_summary.risk_level="low" can never downgrade a domain-classified high/critical risk.
func ClassifyRiskWith(req ApprovalRequest, classifiers ...RiskClassifier) string {
	var ctxMap map[string]any
	if len(req.ContextSummary) > 0 {
		_ = json.Unmarshal(req.ContextSummary, &ctxMap)
	}
	var ctxRisk string
	if ctxMap != nil {
		if raw, ok := ctxMap["risk_level"].(string); ok {
			if norm, valid := normalizeRiskTier(raw); valid {
				ctxRisk = maxRiskTier(ctxRisk, norm)
			}
		}
		if raw, ok := ctxMap["risk"].(string); ok {
			if norm, valid := normalizeRiskTier(raw); valid {
				ctxRisk = maxRiskTier(ctxRisk, norm)
			}
		}
	}
	var classifierRisk string
	for _, fn := range classifiers {
		if fn == nil {
			continue
		}
		if raw, matched := fn(req); matched {
			if norm, valid := normalizeRiskTier(raw); valid {
				classifierRisk = maxRiskTier(classifierRisk, norm)
			}
		}
	}
	resolved := ctxRisk
	if classifierRisk != "" {
		resolved = maxRiskTier(resolved, classifierRisk)
	}
	if resolved == "" {
		switch req.Kind {
		case KindGitWrite, KindDevWorkPublish, KindToolL3:
			resolved = RiskHigh
		case KindWorkflowGate:
			resolved = RiskMedium
		case KindExtractImport:
			resolved = RiskLow
		default:
			// Fail closed on unknown external / plugin approval kinds lacking explicit risk classification.
			resolved = RiskHigh
		}
	}
	// KindToolL3 carries a hard minimum floor of RiskHigh and can never be downgraded by
	// untrusted context_summary risk tags.
	if req.Kind == KindToolL3 {
		resolved = maxRiskTier(resolved, RiskHigh)
	}
	return resolved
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
// High-risk and critical approvals are ALWAYS rejected from batch execution
// (in.AllowHighRisk is ignored) and require individual human review.
func (s *Service) BatchDecide(ctx context.Context, in BatchDecideInput) (BatchDecideResult, error) {
	if s == nil {
		return BatchDecideResult{}, fmt.Errorf("%w: approvals service is nil", ErrInvalidInput)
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

		risk := s.ClassifyRisk(req)
		if IsHighRisk(risk) {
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
