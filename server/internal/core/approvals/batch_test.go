package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func TestClassifyRisk(t *testing.T) {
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
			name: "tool l3 defaults to medium",
			req:  ApprovalRequest{Kind: KindToolL3},
			want: RiskMedium,
		},
		{
			name: "git write defaults to high",
			req:  ApprovalRequest{Kind: KindGitWrite},
			want: RiskHigh,
		},
		{
			name: "high impact amount elevates to high",
			req: ApprovalRequest{
				Kind:           KindToolL3,
				ContextSummary: json.RawMessage(`{"impact_amount_usd": 75000}`),
			},
			want: RiskHigh,
		},
		{
			name: "low margin elevates to high",
			req: ApprovalRequest{
				Kind:           KindToolL3,
				ContextSummary: json.RawMessage(`{"current_margin_pct": 11.4}`),
			},
			want: RiskHigh,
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
}

func TestBatchDecideValidation(t *testing.T) {
	var svc *Service
	if _, err := svc.BatchDecide(context.Background(), BatchDecideInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil service, got %v", err)
	}
}
