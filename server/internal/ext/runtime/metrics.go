package runtime

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const defaultMetricProviderTimeout = 2 * time.Second

var (
	// ErrInvalidMetricProvider is returned when registering a nil or unnamed MetricProvider.
	ErrInvalidMetricProvider = errors.New("runtime: invalid dashboard metric provider")
	// ErrMetricProviderConflict is returned when two active providers share the same name.
	ErrMetricProviderConflict = errors.New("runtime: dashboard metric provider already registered")
)

// MetricSnapshot holds key-value dashboard metrics contributed by a plugin/module.
type MetricSnapshot map[string]any

// MetricProvider supplies optional ops/dashboard summary metrics from a plugin or module
// so core/ops never needs to query optional module SQL tables directly.
type MetricProvider interface {
	MetricProviderName() string
	CollectMetrics(ctx context.Context, orgID, spaceID string) (MetricSnapshot, error)
}

// MetricProviderFunc adapts a function into a MetricProvider.
type MetricProviderFunc struct {
	Name string
	Fn   func(ctx context.Context, orgID, spaceID string) (MetricSnapshot, error)
}

func (f MetricProviderFunc) MetricProviderName() string { return f.Name }

func (f MetricProviderFunc) CollectMetrics(ctx context.Context, orgID, spaceID string) (MetricSnapshot, error) {
	if f.Fn == nil {
		return nil, nil
	}
	return f.Fn(ctx, orgID, spaceID)
}

// DashboardMetricsResult aggregates metrics returned by all registered MetricProviders.
type DashboardMetricsResult struct {
	ByProvider map[string]MetricSnapshot
	Flat       MetricSnapshot
	Errors     map[string]error
}

type registeredMetricProvider struct {
	id         uint64
	pluginSlug string
	name       string
	provider   MetricProvider
}

type metricSnapshot struct {
	version uint64
	entries []*registeredMetricProvider
	byName  map[string]*registeredMetricProvider
}

// DashboardMetricRegistry is a lock-free atomic.Pointer registry of optional dashboard MetricProviders.
type DashboardMetricRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*registeredMetricProvider
	byName  map[string]*registeredMetricProvider
	snap    atomic.Pointer[metricSnapshot]
}

// NewDashboardMetricRegistry creates an empty DashboardMetricRegistry.
func NewDashboardMetricRegistry() *DashboardMetricRegistry {
	mr := &DashboardMetricRegistry{
		byID:   make(map[uint64]*registeredMetricProvider),
		byName: make(map[string]*registeredMetricProvider),
	}
	mr.snap.Store(&metricSnapshot{
		byName: make(map[string]*registeredMetricProvider),
	})
	return mr
}

// Register adds a MetricProvider and atomically publishes a new immutable snapshot.
func (mr *DashboardMetricRegistry) Register(pluginSlug string, p MetricProvider) (uint64, error) {
	if p == nil {
		return 0, fmt.Errorf("%w: provider must not be nil", ErrInvalidMetricProvider)
	}
	name := strings.TrimSpace(p.MetricProviderName())
	if name == "" {
		return 0, fmt.Errorf("%w: provider name is required", ErrInvalidMetricProvider)
	}

	mr.mu.Lock()
	defer mr.mu.Unlock()

	if existing, dup := mr.byName[name]; dup {
		return 0, fmt.Errorf("%w: %q (owned by %q)", ErrMetricProviderConflict, name, existing.pluginSlug)
	}
	mr.nextID++
	id := mr.nextID
	entry := &registeredMetricProvider{
		id:         id,
		pluginSlug: pluginSlug,
		name:       name,
		provider:   p,
	}
	mr.byID[id] = entry
	mr.byName[name] = entry
	mr.publishLocked()
	return id, nil
}

// Unregister removes a MetricProvider by registration ID. Safe and idempotent.
func (mr *DashboardMetricRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	mr.mu.Lock()
	defer mr.mu.Unlock()

	entry, ok := mr.byID[id]
	if !ok {
		return
	}
	delete(mr.byID, id)
	if cur := mr.byName[entry.name]; cur == entry {
		delete(mr.byName, entry.name)
	}
	mr.publishLocked()
}

// Names returns all active MetricProvider names in sorted order (lock-free).
func (mr *DashboardMetricRegistry) Names() []string {
	snap := mr.snap.Load()
	out := make([]string, len(snap.entries))
	for i, e := range snap.entries {
		out[i] = e.name
	}
	return out
}

// Collect invokes all registered MetricProviders concurrently with per-provider timeout & panic isolation.
func (mr *DashboardMetricRegistry) Collect(ctx context.Context, orgID, spaceID string) DashboardMetricsResult {
	if ctx == nil {
		ctx = context.Background()
	}
	snap := mr.snap.Load()
	res := DashboardMetricsResult{
		ByProvider: make(map[string]MetricSnapshot, len(snap.entries)),
		Flat:       make(MetricSnapshot),
		Errors:     make(map[string]error),
	}
	if len(snap.entries) == 0 {
		return res
	}

	type outcome struct {
		name string
		data MetricSnapshot
		err  error
	}
	outcomes := make([]outcome, len(snap.entries))

	var wg sync.WaitGroup
	for i, entry := range snap.entries {
		idx := i
		e := entry
		wg.Add(1)
		go func() {
			defer wg.Done()
			data, err := collectMetricsSafe(ctx, e, orgID, spaceID)
			outcomes[idx] = outcome{name: e.name, data: data, err: err}
		}()
	}
	wg.Wait()

	for _, o := range outcomes {
		if o.err != nil {
			res.Errors[o.name] = o.err
			continue
		}
		if len(o.data) > 0 {
			res.ByProvider[o.name] = o.data
			for k, v := range o.data {
				res.Flat[k] = v
			}
		}
	}
	return res
}

func collectMetricsSafe(parentCtx context.Context, e *registeredMetricProvider, orgID, spaceID string) (snap MetricSnapshot, err error) {
	mCtx, cancel := context.WithTimeout(parentCtx, defaultMetricProviderTimeout)
	defer cancel()

	defer func() {
		if r := recover(); r != nil {
			snap = nil
			err = fmt.Errorf("metric provider %q panicked: %v", e.name, r)
		}
	}()
	return e.provider.CollectMetrics(mCtx, orgID, spaceID)
}

func (mr *DashboardMetricRegistry) publishLocked() {
	mr.version++
	entries := make([]*registeredMetricProvider, 0, len(mr.byID))
	byName := make(map[string]*registeredMetricProvider, len(mr.byName))
	for _, e := range mr.byID {
		entries = append(entries, e)
		byName[e.name] = e
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].name < entries[j].name
	})
	mr.snap.Store(&metricSnapshot{
		version: mr.version,
		entries: entries,
		byName:  byName,
	})
}
