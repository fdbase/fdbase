package compose

import (
	"context"
	"math"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// DashboardService aggregates Dual Ledger, Governance Health, Executive Brief,
// and drill-down Audit Events across core ops, jobs, backups, and storage.
type DashboardService struct {
	Auth       *auth.Service
	Store      storage.Store
	DualLedger *coreops.DualLedgerService
	Jobs       *platformjobs.WorkerPool
	Backups    *coreops.BackupManager
	Container  *extruntime.Container
	Metrics    *extruntime.DashboardMetricRegistry
}

// DashboardOverview aliases coreops.DashboardOverview so core api/ops never needs to import compose.
type DashboardOverview = coreops.DashboardOverview

func (s *DashboardService) ResolveOptionalSpaceID(ctx context.Context, slug string) (string, error) {
	trimmed := strings.TrimSpace(slug)
	if trimmed == "" || strings.EqualFold(trimmed, "all") {
		if s.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return "", auth.ErrUnauthorized
			}
			if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				return "", auth.ErrForbidden
			}
		}
		return "", nil
	}
	if s.Store == nil {
		if s.Auth != nil {
			p, ok := auth.PrincipalFromContext(ctx)
			if !ok {
				return "", auth.ErrUnauthorized
			}
			if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
				return "", auth.ErrForbidden
			}
		}
		return "", nil
	}
	sp, err := s.Store.GetSpaceBySlug(ctx, currentOrgIDCompose(ctx), trimmed)
	if err != nil {
		return "", err
	}
	if s.Auth != nil {
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return "", auth.ErrUnauthorized
		}
		allowed, err := s.Auth.CanAccessSpace(ctx, p.User, sp.ID, auth.PermRead)
		if err != nil {
			return "", err
		}
		if !allowed {
			return "", auth.ErrForbidden
		}
	}
	return sp.ID, nil
}

func (s *DashboardService) LoadDualLedger(ctx context.Context, orgID string, days int, spaceID string) (coreops.DualLedgerReport, error) {
	if days <= 0 {
		days = 7
	}
	if s.DualLedger == nil {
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
	return s.DualLedger.GetDualLedgerFiltered(ctx, orgID, days, spaceID)
}

func (s *DashboardService) CollectGovernanceHealth(ctx context.Context, orgID string, rep coreops.DualLedgerReport) coreops.GovernanceHealthSummary {
	gov := coreops.GovernanceHealthSummary{
		Status:                "healthy",
		PendingApprovals:      rep.ImpactLedger.PendingApprovals,
		ExpiringSoonApprovals: rep.ImpactLedger.ExpiringSoonApprovals,
		OverdueApprovals:      rep.ImpactLedger.OverdueApprovals,
		SecurityEvents7d:      rep.CostLedger.SecurityEvents,
		BackupStatus:          "unavailable",
	}

	if s.Jobs != nil {
		if snap, err := s.Jobs.Stats(ctx); err == nil {
			gov.DeadLetterJobs = snap.Total.Discarded
		}
	}
	// Prefer registry-driven module metrics (e.g. failed_workflow_runs_24h from ext-workflows)
	// and fall back gracefully to DualLedger when no metric provider is registered.
	metricReg := s.Metrics
	if metricReg == nil && s.Container != nil {
		metricReg = s.Container.Metrics()
	}
	if metricReg != nil && len(metricReg.Names()) > 0 {
		collected := metricReg.Collect(ctx, orgID, "")
		if v, ok := metricInt64(collected.Flat["failed_workflow_runs_24h"]); ok {
			gov.FailedWorkflowRuns24h = v
		} else if s.DualLedger != nil {
			gov.FailedWorkflowRuns24h = s.DualLedger.CountFailedWorkflowRuns24h(ctx, orgID)
		}
	} else if s.DualLedger != nil {
		gov.FailedWorkflowRuns24h = s.DualLedger.CountFailedWorkflowRuns24h(ctx, orgID)
	}
	if s.Backups != nil {
		if items, err := s.Backups.ListBackups(ctx); err == nil {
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

func (s *DashboardService) GetOverview(ctx context.Context, orgID string, days int, spaceSlug string) (DashboardOverview, error) {
	if days <= 0 {
		days = 7
	}
	spaceID, err := s.ResolveOptionalSpaceID(ctx, spaceSlug)
	if err != nil {
		return DashboardOverview{}, err
	}
	rep, err := s.LoadDualLedger(ctx, orgID, days, spaceID)
	if err != nil {
		return DashboardOverview{}, err
	}
	gov := s.CollectGovernanceHealth(ctx, orgID, rep)
	brief := coreops.BuildExecutiveBrief(rep, gov)
	return DashboardOverview{
		Ledger:           rep,
		GovernanceHealth: gov,
		Brief:            brief,
	}, nil
}

func (s *DashboardService) GetGovernanceHealth(ctx context.Context, orgID string, days int, spaceSlug string) (coreops.GovernanceHealthSummary, error) {
	if days <= 0 {
		days = 7
	}
	spaceID, err := s.ResolveOptionalSpaceID(ctx, spaceSlug)
	if err != nil {
		return coreops.GovernanceHealthSummary{}, err
	}
	rep, err := s.LoadDualLedger(ctx, orgID, days, spaceID)
	if err != nil {
		return coreops.GovernanceHealthSummary{}, err
	}
	return s.CollectGovernanceHealth(ctx, orgID, rep), nil
}

func (s *DashboardService) GetBrief(ctx context.Context, orgID string, days int, spaceSlug string) (coreops.ExecutiveBrief, error) {
	ov, err := s.GetOverview(ctx, orgID, days, spaceSlug)
	if err != nil {
		return coreops.ExecutiveBrief{}, err
	}
	return ov.Brief, nil
}

func (s *DashboardService) ListAuditEvents(ctx context.Context, orgID, spaceSlug, category string, days, limit, offset int) ([]coreops.AuditEventRecord, int64, error) {
	if s.DualLedger == nil {
		return []coreops.AuditEventRecord{}, 0, nil
	}
	spaceID, err := s.ResolveOptionalSpaceID(ctx, spaceSlug)
	if err != nil {
		return nil, 0, err
	}
	if spaceID == "" && s.Auth != nil {
		p, ok := auth.PrincipalFromContext(ctx)
		if !ok {
			return nil, 0, auth.ErrUnauthorized
		}
		if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
			return nil, 0, auth.ErrForbidden
		}
	}
	items, total, err := s.DualLedger.ListAuditEvents(ctx, coreops.AuditEventsFilter{
		OrgID:    orgID,
		SpaceID:  spaceID,
		Category: category,
		Days:     days,
		Limit:    limit,
		Offset:   offset,
	})
	if err != nil {
		return nil, 0, err
	}
	if items == nil {
		items = []coreops.AuditEventRecord{}
	}
	return items, total, nil
}

func metricInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	case float64:
		return int64(n), true
	default:
		return 0, false
	}
}
