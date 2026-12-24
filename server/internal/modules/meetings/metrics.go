package meetings

import (
	"context"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

var _ contracts.DashboardMetricCollector = (*Service)(nil)

// CollectorName identifies mod-meetings's dashboard metric collector.
func (s *Service) CollectorName() string { return "meetings" }

// CollectDashboardMetrics counts meetings processed within scope for core/ops & core/approvals.
func (s *Service) CollectDashboardMetrics(ctx context.Context, scope contracts.MetricScope) (contracts.ModuleMetricSnapshot, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(scope.OrgID) == "" {
		return contracts.ModuleMetricSnapshot{}, nil
	}
	var spaceParam any
	if sid := strings.TrimSpace(scope.SpaceID); sid != "" {
		spaceParam = sid
	}
	var count int64
	if scope.Until.IsZero() {
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM meetings
			WHERE org_id = $1::uuid
			  AND updated_at >= $2
			  AND ($3::uuid IS NULL OR space_id = $3::uuid)
		`, scope.OrgID, scope.Since, spaceParam).Scan(&count); err != nil {
			return contracts.ModuleMetricSnapshot{}, err
		}
	} else {
		if err := s.pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM meetings
			WHERE org_id = $1::uuid
			  AND updated_at >= $2
			  AND updated_at < $3
			  AND ($4::uuid IS NULL OR space_id = $4::uuid)
		`, scope.OrgID, scope.Since, scope.Until, spaceParam).Scan(&count); err != nil {
			return contracts.ModuleMetricSnapshot{}, err
		}
	}
	return contracts.ModuleMetricSnapshot{
		DocumentsProcessed: count,
	}, nil
}
