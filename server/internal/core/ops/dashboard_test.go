package ops

import (
	"testing"
	"time"
)

func TestBuildExecutiveBriefZeroUsageAndAlerts(t *testing.T) {
	now := time.Now().UTC()
	rep := DualLedgerReport{
		OrgID:        "00000000-0000-0000-0000-000000000001",
		BaseCurrency: "CNY",
		Days:         7,
		Since:        now.AddDate(0, 0, -7),
		GeneratedAt:  now,
		CostLedger: CostLedger{
			TotalCostCents: 0,
			TotalTokens:    0,
			HasUsage:       false,
		},
		ImpactLedger: ImpactLedger{
			DocumentsProcessed:  12,
			RisksBlocked:        2,
			ApprovalsDecided:    5,
			ApprovalsApproved:   3,
			ApprovalsRejected:   2,
			PendingApprovals:    3,
			EstimatedHoursSaved: 6.4,
		},
	}
	gov := GovernanceHealthSummary{
		Status:                "critical",
		PendingApprovals:      3,
		ExpiringSoonApprovals: 1,
		OverdueApprovals:      1,
		DeadLetterJobs:        2,
		FailedWorkflowRuns24h: 1,
		BackupStatus:          "none",
	}

	brief := BuildExecutiveBrief(rep, gov)
	if brief.HeadlineZH == "" || brief.HeadlineEN == "" {
		t.Fatalf("expected bilingual headlines, got %+v", brief)
	}
	if len(brief.Alerts) < 3 {
		t.Fatalf("expected at least 3 governance alerts (approvals-sla, ops-failures, backup-freshness), got %+v", brief.Alerts)
	}
	if brief.AskAIPromptZH == "" || brief.AskAIPromptEN == "" {
		t.Fatalf("expected AI analyst prompts, got %+v", brief)
	}
}

func TestPctDeltaHelpers(t *testing.T) {
	if got := pctDeltaInt(10, 0); got != nil {
		t.Fatalf("expected nil delta when baseline is 0, got %v", *got)
	}
	got := pctDeltaInt(150, 100)
	if got == nil || *got != 50.0 {
		t.Fatalf("expected +50.0%%, got %v", got)
	}
	gotNeg := pctDeltaFloat(7.5, 10.0)
	if gotNeg == nil || *gotNeg != -25.0 {
		t.Fatalf("expected -25.0%%, got %v", gotNeg)
	}
}
