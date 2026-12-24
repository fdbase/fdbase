package workflows

import (
	"context"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

var _ contracts.DashboardMetricCollector = (*Service)(nil)

// CollectorName identifies mod-workflows's dashboard metric collector.
func (s *Service) CollectorName() string { return "workflows" }

// CollectDashboardMetrics reports succeeded workflow runs in scope and 24h failed workflow runs.
func (s *Service) CollectDashboardMetrics(ctx context.Context, scope contracts.MetricScope) (contracts.ModuleMetricSnapshot, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(scope.OrgID) == "" {
		return contracts.ModuleMetricSnapshot{}, nil
	}
	var spaceParam any
	if sid := strings.TrimSpace(scope.SpaceID); sid != "" {
		spaceParam = sid
	}
	var out contracts.ModuleMetricSnapshot
	if !scope.Since.IsZero() {
		if scope.Until.IsZero() {
			_ = s.pool.QueryRow(ctx, `
				SELECT COUNT(*)::bigint
				FROM workflow_runs
				WHERE org_id = $1::uuid
				  AND status = 'succeeded'
				  AND COALESCE(finished_at, updated_at) >= $2
				  AND ($3::uuid IS NULL OR space_id = $3::uuid)
			`, scope.OrgID, scope.Since, spaceParam).Scan(&out.WorkflowsSucceeded)
		} else {
			_ = s.pool.QueryRow(ctx, `
				SELECT COUNT(*)::bigint
				FROM workflow_runs
				WHERE org_id = $1::uuid
				  AND status = 'succeeded'
				  AND COALESCE(finished_at, updated_at) >= $2
				  AND COALESCE(finished_at, updated_at) < $3
				  AND ($4::uuid IS NULL OR space_id = $4::uuid)
			`, scope.OrgID, scope.Since, scope.Until, spaceParam).Scan(&out.WorkflowsSucceeded)
		}
	}
	_ = s.pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint
		FROM workflow_runs
		WHERE org_id = $1::uuid
		  AND status = 'failed'
		  AND COALESCE(finished_at, updated_at) >= now() - interval '24 hours'
		  AND ($2::uuid IS NULL OR space_id = $2::uuid)
	`, scope.OrgID, spaceParam).Scan(&out.FailedWorkflowRuns24h)
	return out, nil
}
