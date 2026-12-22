package server

import (
	"context"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
)

type DashboardOverviewInput struct {
	Days      int    `query:"days" default:"7"`
	SpaceSlug string `query:"space_slug"`
}

type DashboardOverviewOutput struct {
	Body struct {
		Ledger           coreops.DualLedgerReport        `json:"ledger"`
		GovernanceHealth coreops.GovernanceHealthSummary `json:"governance_health"`
		Brief            coreops.ExecutiveBrief          `json:"brief"`
	}
}

type DashboardAuditEventsInput struct {
	Days      int    `query:"days" default:"7"`
	Category  string `query:"category" default:"all"`
	SpaceSlug string `query:"space_slug"`
	Limit     int    `query:"limit" default:"30"`
	Offset    int    `query:"offset" default:"0"`
}

type DashboardAuditEventsOutput struct {
	Body struct {
		Items []coreops.AuditEventRecord `json:"items"`
		Total int64                      `json:"total"`
	}
}

type DashboardGovernanceOutput struct {
	Body coreops.GovernanceHealthSummary
}

type DashboardBriefOutput struct {
	Body coreops.ExecutiveBrief
}

func registerDashboardV2Routes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-overview",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/overview",
		Summary:     "Executive dashboard overview with dual ledger, period deltas, daily sparklines, governance health, and zero-token brief",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardOverviewOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 7
		}
		orgID := currentOrgID(ctx)
		spaceID, err := resolveOptionalDashboardSpaceID(ctx, deps, in.SpaceSlug)
		if err != nil {
			return nil, err
		}

		rep, err := loadDashboardDualLedger(ctx, deps, orgID, days, spaceID)
		if err != nil {
			return nil, err
		}
		gov := collectGovernanceHealth(ctx, deps, orgID, rep)
		brief := coreops.BuildExecutiveBrief(rep, gov)

		out := &DashboardOverviewOutput{}
		out.Body.Ledger = rep
		out.Body.GovernanceHealth = gov
		out.Body.Brief = brief
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-governance-health",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/governance-health",
		Summary:     "Aggregate operational governance health signals (approvals SLA, dead-letter jobs, workflow failures, backup freshness)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardGovernanceOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 7
		}
		orgID := currentOrgID(ctx)
		spaceID, err := resolveOptionalDashboardSpaceID(ctx, deps, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		rep, err := loadDashboardDualLedger(ctx, deps, orgID, days, spaceID)
		if err != nil {
			return nil, err
		}
		return &DashboardGovernanceOutput{Body: collectGovernanceHealth(ctx, deps, orgID, rep)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-brief",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/brief",
		Summary:     "Generate zero-token executive briefing and anomaly radar with AI follow-up prompt",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardBriefOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 7
		}
		orgID := currentOrgID(ctx)
		spaceID, err := resolveOptionalDashboardSpaceID(ctx, deps, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		rep, err := loadDashboardDualLedger(ctx, deps, orgID, days, spaceID)
		if err != nil {
			return nil, err
		}
		gov := collectGovernanceHealth(ctx, deps, orgID, rep)
		return &DashboardBriefOutput{Body: coreops.BuildExecutiveBrief(rep, gov)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-dashboard-audit-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/audit-events",
		Summary:     "Drill-down audit events feed for security, approval, and business impact ledger cards",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardAuditEventsInput) (*DashboardAuditEventsOutput, error) {
		out := &DashboardAuditEventsOutput{}
		out.Body.Items = []coreops.AuditEventRecord{}
		if deps.DualLedger == nil {
			return out, nil
		}
		spaceID, err := resolveOptionalDashboardSpaceID(ctx, deps, in.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if spaceID == "" && deps.Auth != nil {
			if _, err := requireAdminOrOwner(ctx, deps); err != nil {
				return nil, err
			}
		}
		items, total, err := deps.DualLedger.ListAuditEvents(ctx, coreops.AuditEventsFilter{
			OrgID:    currentOrgID(ctx),
			SpaceID:  spaceID,
			Category: in.Category,
			Days:     in.Days,
			Limit:    in.Limit,
			Offset:   in.Offset,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		out.Body.Total = total
		return out, nil
	})
}

func resolveOptionalDashboardSpaceID(ctx context.Context, deps Dependencies, slug string) (string, error) {
	trimmed := strings.TrimSpace(slug)
	if trimmed == "" || trimmed == "all" || deps.Store == nil {
		return "", nil
	}
	sp, err := deps.Store.GetSpaceBySlug(ctx, trimmed)
	if err != nil {
		return "", mapErr(err)
	}
	if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
		return "", err
	}
	return sp.ID, nil
}

func loadDashboardDualLedger(ctx context.Context, deps Dependencies, orgID string, days int, spaceID string) (coreops.DualLedgerReport, error) {
	if deps.DualLedger == nil {
		now := time.Now().UTC()
		return coreops.DualLedgerReport{
			OrgID:        orgID,
			BaseCurrency: "USD",
			Days:         days,
			Since:        now.AddDate(0, 0, -days),
			GeneratedAt:  now,
			CostLedger: coreops.CostLedger{
				BySpace: []coreops.SpaceCostItem{},
				ByModel: []coreops.ModelCostItem{},
			},
			DailySeries: []coreops.DailyMetricPoint{},
		}, nil
	}
	rep, err := deps.DualLedger.GetDualLedgerFiltered(ctx, orgID, days, spaceID)
	if err != nil {
		return coreops.DualLedgerReport{}, mapErr(err)
	}
	return rep, nil
}

func collectGovernanceHealth(ctx context.Context, deps Dependencies, orgID string, rep coreops.DualLedgerReport) coreops.GovernanceHealthSummary {
	gov := coreops.GovernanceHealthSummary{
		Status:                "healthy",
		PendingApprovals:      rep.ImpactLedger.PendingApprovals,
		ExpiringSoonApprovals: rep.ImpactLedger.ExpiringSoonApprovals,
		OverdueApprovals:      rep.ImpactLedger.OverdueApprovals,
		SecurityEvents7d:      rep.CostLedger.SecurityEvents,
		BackupStatus:          "unavailable",
	}

	if deps.Jobs != nil {
		if snap, err := deps.Jobs.Stats(ctx); err == nil {
			gov.DeadLetterJobs = snap.Total.Discarded
		}
	}
	if deps.DualLedger != nil {
		gov.FailedWorkflowRuns24h = deps.DualLedger.CountFailedWorkflowRuns24h(ctx, orgID)
	}
	if deps.Backups != nil {
		if items, err := deps.Backups.ListBackups(ctx); err == nil {
			if len(items) == 0 {
				gov.BackupStatus = "none"
			} else {
				latest := items[0].CreatedAt
				for _, b := range items[1:] {
					if b.CreatedAt.After(latest) {
						latest = b.CreatedAt
					}
				}
				gov.LatestBackupAt = &latest
				ageH := math.Round(time.Since(latest).Hours()*10) / 10
				if ageH < 0 {
					ageH = 0
				}
				gov.BackupAgeHours = &ageH
				if ageH <= 72 {
					gov.BackupStatus = "fresh"
				} else {
					gov.BackupStatus = "stale"
				}
			}
		}
	}

	if gov.OverdueApprovals > 0 || gov.DeadLetterJobs > 0 || gov.FailedWorkflowRuns24h > 0 {
		gov.Status = "critical"
	} else if gov.ExpiringSoonApprovals > 0 || gov.BackupStatus == "stale" || gov.BackupStatus == "none" || gov.PendingApprovals > 0 {
		gov.Status = "attention"
	}
	return gov
}
