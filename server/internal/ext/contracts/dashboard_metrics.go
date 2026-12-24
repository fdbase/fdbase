package contracts

import (
	"context"
	"time"
)

// MetricScope scopes a DashboardMetricCollector query to an org, optional space, and time window.
type MetricScope struct {
	OrgID   string
	SpaceID string    // empty means all spaces in OrgID
	Since   time.Time // inclusive lower bound
	Until   time.Time // exclusive upper bound; zero means unbounded (up to now)
}

// ModuleMetricSnapshot carries module-owned business impact & operational health counters.
type ModuleMetricSnapshot struct {
	DocumentsProcessed    int64
	WorkflowsSucceeded    int64
	FailedWorkflowRuns24h int64
	ExtraHoursSaved       float64
}

// DashboardMetricCollector allows business modules to contribute their own summary counters
// to core/ops and core/approvals via explicit Cordis Scope registration without global init()
// registries or microkernel SQL over foreign tables.
type DashboardMetricCollector interface {
	CollectorName() string
	CollectDashboardMetrics(ctx context.Context, scope MetricScope) (ModuleMetricSnapshot, error)
}

// DashboardMetricCollectorFunc adapts a function to DashboardMetricCollector.
type DashboardMetricCollectorFunc struct {
	Name string
	Fn   func(ctx context.Context, scope MetricScope) (ModuleMetricSnapshot, error)
}

// CollectorName returns f.Name.
func (f DashboardMetricCollectorFunc) CollectorName() string { return f.Name }

// CollectDashboardMetrics invokes f.Fn when non-nil.
func (f DashboardMetricCollectorFunc) CollectDashboardMetrics(ctx context.Context, scope MetricScope) (ModuleMetricSnapshot, error) {
	if f.Fn == nil {
		return ModuleMetricSnapshot{}, nil
	}
	return f.Fn(ctx, scope)
}
