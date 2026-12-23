package ops

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDashboardMetricCollectors_LifecycleAndAggregation(t *testing.T) {
	ctx := context.Background()

	// Nil receiver guards.
	var nilSvc *DualLedgerService
	unregNil := nilSvc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "x",
		Fn:   func(context.Context, MetricScope) (ModuleMetricSnapshot, error) { return ModuleMetricSnapshot{}, nil },
	})
	unregNil()
	nilSvc.UnregisterMetricCollector("x")
	nilSvc.SetExplicitCollectorsOnly(true)
	if got := nilSvc.RegisteredCollectorNames(); got != nil {
		t.Fatalf("expected nil RegisteredCollectorNames on nil service, got %v", got)
	}
	if got := nilSvc.CountFailedWorkflowRuns24h(ctx, "org-1"); got != 0 {
		t.Fatalf("expected 0 failed workflow runs on nil service, got %d", got)
	}

	svc := NewDualLedgerService(nil)
	svc.SetExplicitCollectorsOnly(true)
	if !svc.explicitOnly {
		t.Fatal("expected explicitOnly=true")
	}

	// Nil collector or empty name is ignored.
	svc.RegisterMetricCollector(nil)()
	svc.RegisterMetricCollector(DashboardMetricCollectorFunc{Name: "   "})()
	if names := svc.RegisteredCollectorNames(); len(names) != 0 {
		t.Fatalf("expected 0 collectors, got %v", names)
	}

	unregB := svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "mod-workflows",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{
				DocumentsProcessed:    5,
				WorkflowsSucceeded:    10,
				FailedWorkflowRuns24h: 3,
				ExtraHoursSaved:       2.5,
			}, nil
		},
	})
	unregA := svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "mod-docs",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{
				DocumentsProcessed:    7,
				FailedWorkflowRuns24h: 2,
				ExtraHoursSaved:       1.5,
			}, nil
		},
	})
	svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "mod-broken",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{FailedWorkflowRuns24h: 99}, errors.New("boom")
		},
	})

	names := svc.RegisteredCollectorNames()
	if len(names) != 3 || names[0] != "mod-broken" || names[1] != "mod-docs" || names[2] != "mod-workflows" {
		t.Fatalf("expected sorted collector names, got %v", names)
	}

	snap := svc.collectModuleMetrics(ctx, MetricScope{OrgID: uuid.NewString()})
	if snap.DocumentsProcessed != 12 || snap.WorkflowsSucceeded != 10 || snap.FailedWorkflowRuns24h != 5 || snap.ExtraHoursSaved != 4.0 {
		t.Fatalf("unexpected aggregated module metrics: %+v", snap)
	}
	if failed := svc.CountFailedWorkflowRuns24h(ctx, uuid.NewString()); failed != 5 {
		t.Fatalf("CountFailedWorkflowRuns24h = %d, want 5", failed)
	}

	// Unregister via returned callback and explicit method.
	unregA()
	unregB()
	svc.UnregisterMetricCollector("  mod-broken  ")
	if len(svc.RegisteredCollectorNames()) != 0 {
		t.Fatalf("expected all collectors removed, got %v", svc.RegisteredCollectorNames())
	}
}

func TestClassifyAuditCategory(t *testing.T) {
	cases := []struct {
		action string
		detail map[string]any
		want   string
	}{
		{"security.login_failed", nil, "security"},
		{"GDPR.dsar.erase", nil, "security"},
		{"dsar.export", nil, "security"},
		{"auth.revoked", nil, "security"},
		{"auth.disabled.user", nil, "security"},
		{"auth.failed", nil, "security"},
		{"gateway.blocked.pii", nil, "security"},
		{"gateway.local_only.enforced", nil, "security"},
		{"budget.exceeded.org", nil, "security"},
		{"kill_switch.engaged", nil, "security"},
		{"skill.blocked", nil, "security"},
		{"approval.rejected", nil, "security"},
		{"approval.decided", map[string]any{"decision": "REJECTED"}, "security"},
		{"approval.decided", map[string]any{"decision": "approved"}, "approval"},
		{"approval.requested", nil, "approval"},
		{"doc.indexed", nil, "impact"},
		{"", nil, "impact"},
	}
	for _, tc := range cases {
		if got := classifyAuditCategory(tc.action, tc.detail); got != tc.want {
			t.Errorf("classifyAuditCategory(%q, %v) = %q, want %q", tc.action, tc.detail, got, tc.want)
		}
	}
}

func TestBuildExecutiveBrief_UsageCostSpikePendingAndStaleBackup(t *testing.T) {
	now := time.Now().UTC()
	spikePct := 45.0
	rep := DualLedgerReport{
		OrgID:        uuid.NewString(),
		BaseCurrency: "USD",
		Days:         30,
		Since:        now.AddDate(0, 0, -30),
		GeneratedAt:  now,
		CostLedger: CostLedger{
			TotalCostCents:  2500,
			CacheSavedCents: 600,
			CacheHitRatio:   0.42,
			LocalRatio:      0.65,
			HasUsage:        true,
		},
		ImpactLedger: ImpactLedger{
			DocumentsProcessed:  100,
			ApprovalsDecided:    0,
			PendingApprovals:    4,
			EstimatedHoursSaved: 25.0,
		},
		Deltas: &MetricDeltas{
			TotalCostPct: &spikePct,
		},
	}
	gov := GovernanceHealthSummary{
		PendingApprovals: 4,
		BackupStatus:     "stale",
	}

	brief := BuildExecutiveBrief(rep, gov)
	if len(brief.HighlightsZH) == 0 || !strings.Contains(brief.HighlightsZH[0], "42%") {
		t.Fatalf("expected cache hit highlight when HasUsage=true, got %+v", brief.HighlightsZH)
	}
	if len(brief.HighlightsEN) == 0 || !strings.Contains(brief.HighlightsEN[0], "65%") {
		t.Fatalf("expected local compute highlight when HasUsage=true, got %+v", brief.HighlightsEN)
	}
	alertByID := make(map[string]ExecutiveBriefAlert)
	for _, a := range brief.Alerts {
		alertByID[a.ID] = a
	}
	if a, ok := alertByID["approvals-pending"]; !ok || a.Severity != "info" {
		t.Fatalf("expected approvals-pending info alert, got %+v", brief.Alerts)
	}
	if a, ok := alertByID["cost-spike"]; !ok || a.Severity != "warning" {
		t.Fatalf("expected cost-spike warning alert, got %+v", brief.Alerts)
	}
	if a, ok := alertByID["backup-freshness"]; !ok || a.Severity != "warning" {
		t.Fatalf("expected backup-freshness warning alert, got %+v", brief.Alerts)
	}

	// ExpiringSoonApprovals > 0 with OverdueApprovals == 0 emits warning (not critical) approvals-sla alert.
	govWarn := GovernanceHealthSummary{
		PendingApprovals:      2,
		ExpiringSoonApprovals: 1,
		OverdueApprovals:      0,
		BackupStatus:          "fresh",
	}
	briefWarn := BuildExecutiveBrief(rep, govWarn)
	foundWarnSLA := false
	for _, a := range briefWarn.Alerts {
		if a.ID == "approvals-sla" && a.Severity == "warning" {
			foundWarnSLA = true
		}
	}
	if !foundWarnSLA {
		t.Fatalf("expected warning severity approvals-sla alert, got %+v", briefWarn.Alerts)
	}
}

func TestDualLedgerService_PG17_ListAuditEventsAndFilteredLedger(t *testing.T) {
	pool, orgID := openTempAuditPG(t)
	ctx := context.Background()
	svc := NewDualLedgerService(pool)

	// Input validation errors.
	if _, _, err := svc.ListAuditEvents(ctx, AuditEventsFilter{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListAuditEvents invalid org: expected ErrInvalidInput, got %v", err)
	}
	if _, _, err := svc.ListAuditEvents(ctx, AuditEventsFilter{OrgID: orgID, SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListAuditEvents invalid space: expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.GetDualLedgerFiltered(ctx, "bad", 7, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetDualLedgerFiltered invalid org: expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.GetDualLedgerFiltered(ctx, orgID, 7, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetDualLedgerFiltered invalid space: expected ErrInvalidInput, got %v", err)
	}

	// Seed space + user.
	spaceID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'enterprise', 'exec-space', 'Executive Space', 'exec-space')
	`, spaceID, orgID); err != nil {
		t.Fatalf("seed space: %v", err)
	}
	userID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, org_id, username, display_name, role, status)
		VALUES ($1::uuid, $2::uuid, 'exec_bob', 'Bob Exec', 'admin', 'active')
	`, userID, orgID); err != nil {
		t.Fatalf("seed user: %v", err)
	}

	// Seed audit events covering security, approval, and impact categories.
	seedAudits := []AuditWriteInput{
		{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    userID,
			Action:     "security.kill_switch",
			TargetType: "org",
			TargetID:   orgID,
			Detail:     map[string]any{"severity": "critical"},
		},
		{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ActorType:  "user",
			ActorID:    userID,
			Action:     "approval.decided",
			TargetType: "approval_request",
			TargetID:   uuid.NewString(),
			Detail:     map[string]any{"decision": "approved"},
		},
		{
			OrgID:         orgID,
			SpaceID:       spaceID,
			ActorType:     "agent",
			ActorID:       "doc-agent",
			Action:        "doc.summarized",
			TargetType:    "document",
			TargetID:      "doc-1",
			ImpactMetrics: map[string]any{"hours_saved": 1.25},
			Detail:        map[string]any{"pages": 12},
		},
		{
			OrgID:      orgID,
			ActorType:  "system",
			ActorID:    "guard",
			Action:     "approval.decided",
			TargetType: "approval_request",
			TargetID:   uuid.NewString(),
			Detail:     map[string]any{"decision": "rejected"},
		},
	}
	for i, in := range seedAudits {
		if err := RecordAudit(ctx, pool, in); err != nil {
			t.Fatalf("RecordAudit[%d]: %v", i, err)
		}
	}

	// Query all events (clamps Days <= 0, Limit > 100, Offset < 0).
	allItems, allTotal, err := svc.ListAuditEvents(ctx, AuditEventsFilter{
		OrgID:  orgID,
		Days:   0,
		Limit:  500,
		Offset: -5,
	})
	if err != nil || allTotal != 4 || len(allItems) != 4 {
		t.Fatalf("ListAuditEvents all: len=%d total=%d err=%v", len(allItems), allTotal, err)
	}

	// Category: security (security.kill_switch + approval.decided rejected = 2).
	secItems, secTotal, err := svc.ListAuditEvents(ctx, AuditEventsFilter{
		OrgID:    orgID,
		Days:     999,
		Category: "security",
		Limit:    0,
	})
	if err != nil || secTotal != 2 || len(secItems) != 2 {
		t.Fatalf("ListAuditEvents security: len=%d total=%d err=%v", len(secItems), secTotal, err)
	}
	for _, it := range secItems {
		if it.Category != "security" {
			t.Fatalf("expected classified category 'security', got %q for action %q", it.Category, it.Action)
		}
	}

	// Category: approval + SpaceID scope (only the approval inside exec-space).
	apvItems, apvTotal, err := svc.ListAuditEvents(ctx, AuditEventsFilter{
		OrgID:    orgID,
		SpaceID:  spaceID,
		Category: "approval",
	})
	if err != nil || apvTotal != 1 || len(apvItems) != 1 {
		t.Fatalf("ListAuditEvents approval+space: len=%d total=%d err=%v", len(apvItems), apvTotal, err)
	}
	if apvItems[0].SpaceSlug != "exec-space" || apvItems[0].ActorName != "Bob Exec" || apvItems[0].Category != "approval" {
		t.Fatalf("unexpected joined approval event: %+v", apvItems[0])
	}

	// Category: impact (only doc.summarized with non-empty impact_metrics).
	impItems, impTotal, err := svc.ListAuditEvents(ctx, AuditEventsFilter{
		OrgID:    orgID,
		SpaceID:  spaceID,
		Category: "impact",
		Limit:    1,
		Offset:   0,
	})
	if err != nil || impTotal != 1 || len(impItems) != 1 || impItems[0].Category != "impact" || impItems[0].ImpactMetrics["hours_saved"] != 1.25 {
		t.Fatalf("ListAuditEvents impact unexpected: items=%+v total=%d err=%v", impItems, impTotal, err)
	}

	// Also exercise space-scoped GetDualLedgerFiltered with clamped days and registered module collector.
	svc.RegisterMetricCollector(DashboardMetricCollectorFunc{
		Name: "mod-test",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{
				DocumentsProcessed:    4,
				WorkflowsSucceeded:    3,
				FailedWorkflowRuns24h: 1,
				ExtraHoursSaved:       2.0,
			}, nil
		},
	})
	rep, err := svc.GetDualLedgerFiltered(ctx, orgID, 500, spaceID)
	if err != nil {
		t.Fatalf("GetDualLedgerFiltered space-scoped failed: %v", err)
	}
	if rep.Days != maxDualLedgerDays || rep.SpaceSlug != "exec-space" {
		t.Fatalf("expected clamped days=%d and space_slug=exec-space, got days=%d slug=%q", maxDualLedgerDays, rep.Days, rep.SpaceSlug)
	}
	if rep.ImpactLedger.DocumentsProcessed < 4 || rep.ImpactLedger.EstimatedHoursSaved < 2.0 {
		t.Fatalf("expected module collector metrics in dual ledger, got %+v", rep.ImpactLedger)
	}
}
