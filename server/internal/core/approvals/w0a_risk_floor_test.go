package approvals

import (
	"encoding/json"
	"testing"
)

func TestClassifyRiskWith_ToolL3MinimumHighFloor(t *testing.T) {
	cases := []struct {
		name           string
		kind           string
		contextSummary string
		want           string
	}{
		{
			name:           "tool_l3_cannot_be_downgraded_by_risk_level_low",
			kind:           KindToolL3,
			contextSummary: `{"risk_level":"low"}`,
			want:           RiskHigh,
		},
		{
			name:           "tool_l3_cannot_be_downgraded_by_risk_medium",
			kind:           KindToolL3,
			contextSummary: `{"risk":"medium"}`,
			want:           RiskHigh,
		},
		{
			name:           "tool_l3_can_still_escalate_to_critical",
			kind:           KindToolL3,
			contextSummary: `{"risk_level":"critical"}`,
			want:           RiskCritical,
		},
		{
			name:           "tool_l3_empty_context_defaults_to_high",
			kind:           KindToolL3,
			contextSummary: `{}`,
			want:           RiskHigh,
		},
		{
			name:           "workflow_gate_allows_explicit_low",
			kind:           KindWorkflowGate,
			contextSummary: `{"risk_level":"low"}`,
			want:           RiskLow,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := ApprovalRequest{
				Kind:           tc.kind,
				ContextSummary: json.RawMessage(tc.contextSummary),
			}
			got := ClassifyRiskWith(req)
			if got != tc.want {
				t.Fatalf("ClassifyRiskWith(%s, %s) = %q, want %q", tc.kind, tc.contextSummary, got, tc.want)
			}
		})
	}
}
