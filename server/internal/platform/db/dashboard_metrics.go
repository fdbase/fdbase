package db

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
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

// DashboardMetricCollector allows business modules and core capabilities to contribute their own
// summary counters to core/ops and core/approvals without the microkernel querying foreign tables.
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

// MetricCollectorFactory builds a default DashboardMetricCollector for a pgxpool.Pool.
type MetricCollectorFactory func(pool *pgxpool.Pool) DashboardMetricCollector

var (
	metricFactoriesMu sync.RWMutex
	metricFactories   = map[string]MetricCollectorFactory{}
	metricAutoDisable atomic.Bool
)

// RegisterDefaultMetricCollectorFactory registers an optional pool-backed collector factory
// (e.g. core/kb VFS space_files counter) for backwards-compatible standalone tests.
// Hosts booting in `minimal` profile or wiring collectors explicitly via Cordis Scope call
// SetMetricCollectorAutoResolveEnabled(false) so only explicitly registered collectors execute.
func RegisterDefaultMetricCollectorFactory(name string, fn MetricCollectorFactory) {
	metricFactoriesMu.Lock()
	if fn == nil {
		delete(metricFactories, name)
	} else {
		metricFactories[name] = fn
	}
	metricFactoriesMu.Unlock()
}

// SetMetricCollectorAutoResolveEnabled controls whether default pool-backed metric factories
// are consulted when no explicit collector with that name has been registered.
func SetMetricCollectorAutoResolveEnabled(enabled bool) {
	metricAutoDisable.Store(!enabled)
}

// OpenDefaultMetricCollectors instantiates any registered default metric collectors for pool,
// skipping names already present in explicitNames.
func OpenDefaultMetricCollectors(pool *pgxpool.Pool, explicitNames map[string]struct{}) []DashboardMetricCollector {
	if pool == nil || metricAutoDisable.Load() {
		return nil
	}
	metricFactoriesMu.RLock()
	defer metricFactoriesMu.RUnlock()
	if len(metricFactories) == 0 {
		return nil
	}
	out := make([]DashboardMetricCollector, 0, len(metricFactories))
	for name, factory := range metricFactories {
		if _, exists := explicitNames[name]; exists {
			continue
		}
		if c := factory(pool); c != nil {
			out = append(out, c)
		}
	}
	return out
}
