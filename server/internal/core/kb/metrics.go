package kb

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

var _ db.DashboardMetricCollector = (*VFSService)(nil)

func init() {
	// Register core VFS space_files counter for legacy standalone tests that construct
	// DualLedgerService without Cordis Scope wiring. Minimal/DI hosts disable auto-resolve.
	db.RegisterDefaultMetricCollectorFactory("vfs", func(pool *pgxpool.Pool) db.DashboardMetricCollector {
		return db.DashboardMetricCollectorFunc{
			Name: "vfs",
			Fn: func(ctx context.Context, scope db.MetricScope) (db.ModuleMetricSnapshot, error) {
				return collectSpaceFilesMetrics(ctx, pool, scope)
			},
		}
	})
}

// CollectorName identifies the core VFS dashboard metric collector.
func (s *VFSService) CollectorName() string { return "vfs" }

// CollectDashboardMetrics counts active space_files updated within scope.
func (s *VFSService) CollectDashboardMetrics(ctx context.Context, scope db.MetricScope) (db.ModuleMetricSnapshot, error) {
	if s == nil || s.pool == nil {
		return db.ModuleMetricSnapshot{}, nil
	}
	return collectSpaceFilesMetrics(ctx, s.pool, scope)
}

func collectSpaceFilesMetrics(ctx context.Context, pool *pgxpool.Pool, scope db.MetricScope) (db.ModuleMetricSnapshot, error) {
	if pool == nil || strings.TrimSpace(scope.OrgID) == "" {
		return db.ModuleMetricSnapshot{}, nil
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
			return db.ModuleMetricSnapshot{}, err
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
			return db.ModuleMetricSnapshot{}, err
		}
	}
	return db.ModuleMetricSnapshot{
		DocumentsProcessed: fileCount,
	}, nil
}
