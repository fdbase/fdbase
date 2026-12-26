package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func TestIsValidKind_OpenNamespacedSlug(t *testing.T) {
	valid := []string{
		KindToolL3,
		KindWorkflowGate,
		KindExtractImport,
		KindDevWorkPublish,
		KindGitWrite,
		"billing.refund",
		"crm:export",
		"ext-custom_gate.v2",
	}
	for _, k := range valid {
		if !IsValidKind(k) {
			t.Errorf("IsValidKind(%q) = false, want true", k)
		}
	}
	invalid := []string{"", " ", "UPPER_CASE", "123numeric", "has space", "a", "bad/slash"}
	for _, k := range invalid {
		if IsValidKind(k) {
			t.Errorf("IsValidKind(%q) = true, want false", k)
		}
	}
}

func TestClassifyRisk_CoreDefaultsAndPluggableHooks(t *testing.T) {
	cases := []struct {
		name string
		req  ApprovalRequest
		want string
	}{
		{
			name: "extract import defaults to low",
			req:  ApprovalRequest{Kind: KindExtractImport},
			want: RiskLow,
		},
		{
			name: "tool l3 defaults to high fail-closed",
			req:  ApprovalRequest{Kind: KindToolL3},
			want: RiskHigh,
		},
		{
			name: "workflow gate defaults to medium",
			req:  ApprovalRequest{Kind: KindWorkflowGate},
			want: RiskMedium,
		},
		{
			name: "git write defaults to high",
			req:  ApprovalRequest{Kind: KindGitWrite},
			want: RiskHigh,
		},
		{
			name: "custom namespaced kind defaults to high fail-closed",
			req:  ApprovalRequest{Kind: "billing.refund"},
			want: RiskHigh,
		},
		{
			name: "vertical finance fields on workflow gate do not trigger hardcoded core heuristics",
			req: ApprovalRequest{
				Kind:           KindWorkflowGate,
				ContextSummary: json.RawMessage(`{"impact_amount_usd": 75000, "current_margin_pct": 11.4}`),
			},
			want: RiskMedium,
		},
		{
			name: "explicit risk_level honored",
			req: ApprovalRequest{
				Kind:           KindGitWrite,
				ContextSummary: json.RawMessage(`{"risk_level": "low"}`),
			},
			want: RiskLow,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClassifyRisk(tc.req); got != tc.want {
				t.Fatalf("ClassifyRisk() = %q, want %q", got, tc.want)
			}
		})
	}

	// Pluggable Layer 3 RiskClassifier hook registered on Service overrides defaults and unregisters cleanly.
	svc := NewService(nil, nil)
	unsub := svc.RegisterRiskClassifier("finance-plugin", func(req ApprovalRequest) (string, bool) {
		var m map[string]any
		if json.Unmarshal(req.ContextSummary, &m) == nil {
			if amt, ok := m["impact_amount_usd"].(float64); ok && amt >= 50000 {
				return RiskHigh, true
			}
		}
		return "", false
	})
	req := ApprovalRequest{
		Kind:           KindWorkflowGate,
		ContextSummary: json.RawMessage(`{"impact_amount_usd": 75000}`),
	}
	if got := svc.ClassifyRisk(req); got != RiskHigh {
		t.Fatalf("expected pluggable RiskClassifier to elevate to high, got %q", got)
	}

	// Client-supplied risk_level="low" MUST NOT downgrade a classifier-determined high/critical risk.
	downgradeAttempt := ApprovalRequest{
		Kind:           "kb:proposal_apply",
		ContextSummary: json.RawMessage(`{"risk_level": "low", "impact_amount_usd": 75000}`),
	}
	if got := svc.ClassifyRisk(downgradeAttempt); got != RiskHigh {
		t.Fatalf("expected max(ctxRisk=low, classifierRisk=high) = high, got %q", got)
	}

	// Higher ctxRisk still wins when classifier returns a lower risk tier.
	elevatedCtx := ApprovalRequest{
		Kind:           "kb:proposal_apply",
		ContextSummary: json.RawMessage(`{"risk_level": "critical", "impact_amount_usd": 75000}`),
	}
	if got := svc.ClassifyRisk(elevatedCtx); got != RiskCritical {
		t.Fatalf("expected max(ctxRisk=critical, classifierRisk=high) = critical, got %q", got)
	}

	// Multiple classifiers: highest risk across all matching classifiers wins.
	kbClassifier := func(r ApprovalRequest) (string, bool) {
		if r.Kind == "kb:proposal_apply" {
			return RiskCritical, true
		}
		return "", false
	}
	lowClassifier := func(r ApprovalRequest) (string, bool) {
		if r.Kind == "kb:proposal_apply" {
			return RiskLow, true
		}
		return "", false
	}
	if got := ClassifyRiskWith(downgradeAttempt, lowClassifier, kbClassifier); got != RiskCritical {
		t.Fatalf("expected max across classifiers = critical, got %q", got)
	}

	unsub()
	if got := svc.ClassifyRisk(req); got != RiskMedium {
		t.Fatalf("expected default medium after unregistering RiskClassifier, got %q", got)
	}
}

func TestBatchDecideValidation(t *testing.T) {
	var svc *Service
	if _, err := svc.BatchDecide(context.Background(), BatchDecideInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil service, got %v", err)
	}
}
