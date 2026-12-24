package ops

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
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

func TestROIImpactReconciliation_SingleSourceOfTruth(t *testing.T) {
	w := approvals.DefaultImpactWeights()
	if w.HoursPerDocument != 0.35 || w.HoursPerRiskBlocked != 0.50 || w.HoursPerApproval != 0.25 || w.HoursPerDraftAccept != 0.20 || w.HoursPerWorkflowRun != 0.25 {
		t.Fatalf("unexpected DefaultImpactWeights: %+v", w)
	}

	got := approvals.ReconcileImpactMetrics(approvals.ImpactReconcileInput{
		AuditDocumentsProcessed:  2,
		AuditRisksBlocked:        1,
		AuditApprovalsCreated:    2,
		AuditApprovalsDecided:    1,
		AuditApprovalsApproved:   1,
		AuditApprovalsRejected:   0,
		AuditWorkflowsDone:       1,
		AuditBlockedSecurity:     2,
		AuditHoursSaved:          1.45,
		TablePending:             4,
		TableCreated:             5,
		TableApproved:            2,
		TableRejected:            1,
		ModuleDocumentsProcessed: 6,
		ModuleWorkflowsSucceeded: 3,
		ModuleExtraHoursSaved:    0.75,
	}, w)

	// Table decided = 3 vs audit 1 -> +2 * 0.25 = +0.50
	// Table risks blocked = 1 rejected + 2 blocked sec = 3 vs audit 1 -> +2 * 0.50 = +1.00
	// Module docs = 6 vs audit 2 -> +4 * 0.35 = +1.40
	// Module workflows = 3 vs audit 1 -> +2 * 0.25 = +0.50
	// Extra hours = +0.75
	// Total = 1.45 + 0.50 + 1.00 + 1.40 + 0.50 + 0.75 = 5.60
	if got.DocumentsProcessed != 6 || got.RisksBlocked != 3 || got.ApprovalsCreated != 5 ||
		got.ApprovalsDecided != 3 || got.ApprovalsApproved != 2 || got.ApprovalsRejected != 1 ||
		got.PendingApprovals != 4 || got.EstimatedHoursSaved != 5.6 {
		t.Fatalf("unexpected ReconcileImpactMetrics result: %+v", got)
	}

	est := approvals.EstimateImpactHours(10, 2, 4, 5, 2, w)
	// 10*0.35 + 2*0.50 + 4*0.25 + 5*0.20 + 2*0.25 = 3.5 + 1.0 + 1.0 + 1.0 + 0.5 = 7.0
	if est != 7.0 {
		t.Fatalf("EstimateImpactHours = %v, want 7.0", est)
	}
}

func TestDualLedgerAndApprovalsImpactParity_PG17(t *testing.T) {
	pool := openTestPool(t)
	ctx := context.Background()

	orgID := seedTestOrg(t, pool, "USD")
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, slug, name, kind, mount_path)
		VALUES ($1::uuid, $2::uuid, $3, 'ROI Parity Space', 'team', '/tmp/fdbase-roi-parity')
	`, spaceID, orgID, "roi-parity-"+spaceID[:8]); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	apvSvc := approvals.NewService(pool, nil)
	opsSvc := NewDualLedgerService(pool)

	collector := DashboardMetricCollectorFunc{
		Name: "roi-parity-mod",
		Fn: func(_ context.Context, _ MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{
				DocumentsProcessed: 5,
				WorkflowsSucceeded: 2,
				ExtraHoursSaved:    0.4,
			}, nil
		},
	}
	unregApv := apvSvc.RegisterMetricCollector(collector)
	defer unregApv()
	unregOps := opsSvc.RegisterMetricCollector(collector)
	defer unregOps()

	// Seed audit logs (documents, drafts, explicit hours, security block).
	if err := apvSvc.RecordAudit(ctx, approvals.AuditEntry{
		OrgID:     orgID,
		SpaceID:   spaceID,
		ActorType: "user",
		ActorID:   "tester",
		Action:    "kb.document.processed",
		ImpactMetrics: map[string]any{
			"documents_processed": 2,
			"ai_drafts_accepted":  3,
			"ai_drafts_edited":    1,
		},
	}); err != nil {
		t.Fatalf("RecordAudit #1: %v", err)
	}
	if err := apvSvc.RecordAudit(ctx, approvals.AuditEntry{
		OrgID:     orgID,
		SpaceID:   spaceID,
		ActorType: "system",
		ActorID:   "gateway",
		Action:    "gateway.blocked.dlp",
	}); err != nil {
		t.Fatalf("RecordAudit #2: %v", err)
	}

	// Seed 3 approval requests: 1 approved, 1 rejected, 1 pending.
	req1, err := apvSvc.Create(ctx, approvals.CreateInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		Kind:    "tool_l3",
	})
	if err != nil {
		t.Fatalf("Create approval #1: %v", err)
	}
	if _, err := apvSvc.Decide(ctx, req1.ID, "reviewer-1", approvals.DecisionApproved, "ok"); err != nil {
		t.Fatalf("Decide #1: %v", err)
	}
	req2, err := apvSvc.Create(ctx, approvals.CreateInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		Kind:    "tool_l3",
	})
	if err != nil {
		t.Fatalf("Create approval #2: %v", err)
	}
	if _, err := apvSvc.Decide(ctx, req2.ID, "reviewer-1", approvals.DecisionRejected, "risk"); err != nil {
		t.Fatalf("Decide #2: %v", err)
	}
	if _, err := apvSvc.Create(ctx, approvals.CreateInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		Kind:    "tool_l3",
	}); err != nil {
		t.Fatalf("Create approval #3: %v", err)
	}

	apvImpact, err := apvSvc.ImpactSummary(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("approvals.ImpactSummary: %v", err)
	}
	opsReport, err := opsSvc.GetDualLedger(ctx, orgID, 7)
	if err != nil {
		t.Fatalf("ops.GetDualLedger: %v", err)
	}
	opsImpact := opsReport.ImpactLedger

	if apvImpact.DocumentsProcessed != opsImpact.DocumentsProcessed ||
		apvImpact.RisksBlocked != opsImpact.RisksBlocked ||
		apvImpact.ApprovalsCreated != opsImpact.ApprovalsCreated ||
		apvImpact.ApprovalsDecided != opsImpact.ApprovalsDecided ||
		apvImpact.ApprovalsApproved != opsImpact.ApprovalsApproved ||
		apvImpact.ApprovalsRejected != opsImpact.ApprovalsRejected ||
		apvImpact.PendingApprovals != opsImpact.PendingApprovals ||
		apvImpact.AIDraftsAccepted != opsImpact.AIDraftsAccepted ||
		apvImpact.AIDraftsEdited != opsImpact.AIDraftsEdited ||
		apvImpact.TotalAuditEvents != opsImpact.TotalAuditEvents ||
		apvImpact.EstimatedHoursSaved != opsImpact.EstimatedHoursSaved {
		t.Fatalf("ROI parity mismatch between approvals.ImpactSummary and ops.DualLedger:\n  approvals=%+v\n  ops=%+v",
			apvImpact, opsImpact)
	}
}
