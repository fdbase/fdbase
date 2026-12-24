package ops

import (
	"context"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

// MetricScope scopes a DashboardMetricCollector query to an org, optional space, and time window.
type MetricScope = contracts.MetricScope

// ModuleMetricSnapshot carries module-owned business impact & health counters.
type ModuleMetricSnapshot = contracts.ModuleMetricSnapshot

// DashboardMetricCollector lets business modules and core capabilities register their own
// summary counters on DualLedgerService via Cordis/DI without core/ops querying foreign tables.
type DashboardMetricCollector = contracts.DashboardMetricCollector

// DashboardMetricCollectorFunc adapts a function into a DashboardMetricCollector.
type DashboardMetricCollectorFunc = contracts.DashboardMetricCollectorFunc

// RegisterMetricCollector attaches a DashboardMetricCollector to DualLedgerService and returns
// an idempotent unregister callback suitable for Cordis Scope.Dispose().
func (s *DualLedgerService) RegisterMetricCollector(c DashboardMetricCollector) func() {
	if s == nil || c == nil {
		return func() {}
	}
	name := strings.TrimSpace(c.CollectorName())
	if name == "" {
		return func() {}
	}
	s.collectorsMu.Lock()
	if s.collectors == nil {
		s.collectors = make(map[string]DashboardMetricCollector)
	}
	s.collectors[name] = c
	s.collectorsMu.Unlock()
	return func() {
		s.UnregisterMetricCollector(name)
	}
}

// UnregisterMetricCollector removes a previously registered DashboardMetricCollector by name.
func (s *DualLedgerService) UnregisterMetricCollector(name string) {
	if s == nil {
		return
	}
	s.collectorsMu.Lock()
	delete(s.collectors, strings.TrimSpace(name))
	s.collectorsMu.Unlock()
}

// SetExplicitCollectorsOnly controls whether DualLedgerService ignores auto-resolved default
// collectors and consults ONLY explicitly registered collectors (true for minimal/DI hosts).
func (s *DualLedgerService) SetExplicitCollectorsOnly(only bool) {
	if s == nil {
		return
	}
	s.collectorsMu.Lock()
	s.explicitOnly = only
	s.collectorsMu.Unlock()
}

// RegisteredCollectorNames returns sorted names of explicitly registered metric collectors.
func (s *DualLedgerService) RegisteredCollectorNames() []string {
	if s == nil {
		return nil
	}
	s.collectorsMu.RLock()
	names := make([]string, 0, len(s.collectors))
	for name := range s.collectors {
		names = append(names, name)
	}
	s.collectorsMu.RUnlock()
	sort.Strings(names)
	return names
}

func (s *DualLedgerService) activeCollectors() []DashboardMetricCollector {
	if s == nil {
		return nil
	}
	s.collectorsMu.RLock()
	out := make([]DashboardMetricCollector, 0, len(s.collectors))
	for _, c := range s.collectors {
		out = append(out, c)
	}
	s.collectorsMu.RUnlock()
	return out
}

func (s *DualLedgerService) collectModuleMetrics(ctx context.Context, scope MetricScope) ModuleMetricSnapshot {
	var total ModuleMetricSnapshot
	for _, c := range s.activeCollectors() {
		if c == nil {
			continue
		}
		snap, err := c.CollectDashboardMetrics(ctx, scope)
		if err != nil {
			continue
		}
		total.DocumentsProcessed += snap.DocumentsProcessed
		total.WorkflowsSucceeded += snap.WorkflowsSucceeded
		total.FailedWorkflowRuns24h += snap.FailedWorkflowRuns24h
		total.ExtraHoursSaved += snap.ExtraHoursSaved
	}
	return total
}
