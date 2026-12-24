package kb

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

var _ contracts.DashboardMetricCollector = (*VFSService)(nil)

// CollectorName identifies the core VFS dashboard metric collector.
func (s *VFSService) CollectorName() string { return "vfs" }

// CollectDashboardMetrics counts active space_files updated within scope.
func (s *VFSService) CollectDashboardMetrics(ctx context.Context, scope contracts.MetricScope) (contracts.ModuleMetricSnapshot, error) {
	if s == nil || s.pool == nil {
		return contracts.ModuleMetricSnapshot{}, nil
	}
	return collectSpaceFilesMetrics(ctx, s.pool, scope)
}

func collectSpaceFilesMetrics(ctx context.Context, pool *pgxpool.Pool, scope contracts.MetricScope) (contracts.ModuleMetricSnapshot, error) {
	if pool == nil || strings.TrimSpace(scope.OrgID) == "" {
		return contracts.ModuleMetricSnapshot{}, nil
	}
	var spaceParam any
	if sid := strings.TrimSpace(scope.SpaceID); sid != "" {
		spaceParam = sid
	}
	var fileCount int64
	if scope.Until.IsZero() {
		if err := pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sp.org_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND sf.updated_at >= $2
			  AND sf.rel_path NOT LIKE '.meetings/%'
			  AND ($3::uuid IS NULL OR sf.space_id = $3::uuid)
		`, scope.OrgID, scope.Since, spaceParam).Scan(&fileCount); err != nil {
			return contracts.ModuleMetricSnapshot{}, err
		}
	} else {
		if err := pool.QueryRow(ctx, `
			SELECT COUNT(*)::bigint
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sp.org_id = $1::uuid
			  AND sf.deleted_at IS NULL
			  AND sf.updated_at >= $2
			  AND sf.updated_at < $3
			  AND sf.rel_path NOT LIKE '.meetings/%'
			  AND ($4::uuid IS NULL OR sf.space_id = $4::uuid)
		`, scope.OrgID, scope.Since, scope.Until, spaceParam).Scan(&fileCount); err != nil {
			return contracts.ModuleMetricSnapshot{}, err
		}
	}
	return contracts.ModuleMetricSnapshot{
		DocumentsProcessed: fileCount,
	}, nil
}
