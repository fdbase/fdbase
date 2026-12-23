package drivers

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
)

// ProbeStatus represents the health state of a probe check or aggregated report.
type ProbeStatus string

const (
	StatusOK       ProbeStatus = "ok"
	StatusDegraded ProbeStatus = "degraded"
	StatusDown     ProbeStatus = "down"

	DefaultProbeTimeout = 3 * time.Second
)

// CheckResult captures the outcome of a single liveness or readiness probe.
type CheckResult struct {
	Name      string      `json:"name"`
	Status    ProbeStatus `json:"status"`
	Message   string      `json:"message,omitempty"`
	LatencyMS int64       `json:"latency_ms"`
	CheckedAt time.Time   `json:"checked_at"`
}

// ProbeReport is the JSON payload served by /healthz and /readyz endpoints.
type ProbeReport struct {
	Status    ProbeStatus   `json:"status"`
	Ready     bool          `json:"ready"`
	Version   string        `json:"version,omitempty"`
	BootID    string        `json:"boot_id,omitempty"`
	Migrating bool          `json:"migrating,omitempty"`
	Timestamp time.Time     `json:"timestamp"`
	Checks    []CheckResult `json:"checks"`
}

// CheckFunc evaluates a single dependency or invariant and returns its CheckResult.
type CheckFunc func(ctx context.Context) CheckResult

// OpsProbe is the decoupled L1 observability and liveness/readiness aggregation driver.
type OpsProbe interface {
	Name() string
	RegisterLiveness(name string, check CheckFunc)
	RegisterReadiness(name string, check CheckFunc)
	SetMigrating(migrating bool)
	IsMigrating() bool
	Healthz(ctx context.Context) ProbeReport
	Readyz(ctx context.Context) ProbeReport
	HealthzHandler() http.HandlerFunc
	ReadyzHandler() http.HandlerFunc
}

// StandardOpsProbe is the default concurrent /healthz and /readyz status aggregator.
type StandardOpsProbe struct {
	timeout time.Duration

	mu        sync.RWMutex
	liveness  map[string]CheckFunc
	readiness map[string]CheckFunc
	migrating atomic.Bool
}

// NewStandardOpsProbe creates an OpsProbe aggregator with per-check timeout protection.
func NewStandardOpsProbe(checkTimeout time.Duration) *StandardOpsProbe {
	if checkTimeout <= 0 {
		checkTimeout = DefaultProbeTimeout
	}
	return &StandardOpsProbe{
		timeout:   checkTimeout,
		liveness:  make(map[string]CheckFunc),
		readiness: make(map[string]CheckFunc),
	}
}

func (p *StandardOpsProbe) Name() string { return "standard-ops-probe" }

func (p *StandardOpsProbe) RegisterLiveness(name string, check CheckFunc) {
	if name == "" || check == nil {
		return
	}
	p.mu.Lock()
	p.liveness[name] = check
	p.mu.Unlock()
}

func (p *StandardOpsProbe) RegisterReadiness(name string, check CheckFunc) {
	if name == "" || check == nil {
		return
	}
	p.mu.Lock()
	p.readiness[name] = check
	p.mu.Unlock()
}

// SetMigrating toggles database migration state so /readyz cleanly returns 503 while /healthz stays 200.
func (p *StandardOpsProbe) SetMigrating(migrating bool) {
	p.migrating.Store(migrating)
}

func (p *StandardOpsProbe) IsMigrating() bool {
	return p.migrating.Load()
}

func (p *StandardOpsProbe) Healthz(ctx context.Context) ProbeReport {
	p.mu.RLock()
	checks := make(map[string]CheckFunc, len(p.liveness))
	for k, v := range p.liveness {
		checks[k] = v
	}
	p.mu.RUnlock()

	results := p.runChecks(ctx, checks)
	status, healthy := aggregateResults(results)
	return ProbeReport{
		Status:    status,
		Ready:     healthy,
		Version:   config.Version,
		BootID:    config.CurrentBootID(),
		Migrating: p.migrating.Load(),
		Timestamp: time.Now().UTC(),
		Checks:    results,
	}
}

func (p *StandardOpsProbe) Readyz(ctx context.Context) ProbeReport {
	if p.migrating.Load() {
		return ProbeReport{
			Status:    StatusDegraded,
			Ready:     false,
			Version:   config.Version,
			BootID:    config.CurrentBootID(),
			Migrating: true,
			Timestamp: time.Now().UTC(),
			Checks: []CheckResult{
				{
					Name:      "migrations",
					Status:    StatusDegraded,
					Message:   "database migrations in progress",
					CheckedAt: time.Now().UTC(),
				},
			},
		}
	}

	p.mu.RLock()
	checks := make(map[string]CheckFunc, len(p.readiness))
	for k, v := range p.readiness {
		checks[k] = v
	}
	p.mu.RUnlock()

	results := p.runChecks(ctx, checks)
	status, ready := aggregateResults(results)
	return ProbeReport{
		Status:    status,
		Ready:     ready,
		Version:   config.Version,
		BootID:    config.CurrentBootID(),
		Timestamp: time.Now().UTC(),
		Checks:    results,
	}
}

// HealthzHandler returns an http.HandlerFunc serving JSON liveness reports (200 OK / 503 Unavailable).
func (p *StandardOpsProbe) HealthzHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		writeProbeResponse(w, p.Healthz(r.Context()))
	}
}

// ReadyzHandler returns an http.HandlerFunc serving JSON readiness reports (200 OK / 503 Unavailable).
func (p *StandardOpsProbe) ReadyzHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		writeProbeResponse(w, p.Readyz(r.Context()))
	}
}

func (p *StandardOpsProbe) runChecks(ctx context.Context, checks map[string]CheckFunc) []CheckResult {
	if len(checks) == 0 {
		return []CheckResult{}
	}

	results := make([]CheckResult, len(checks))
	names := make([]string, 0, len(checks))
	for name := range checks {
		names = append(names, name)
	}
	sort.Strings(names)

	var wg sync.WaitGroup
	for i, name := range names {
		fn := checks[name]
		wg.Add(1)
		go func(idx int, checkName string, checkFn CheckFunc) {
			defer wg.Done()
			results[idx] = executeSafeCheck(ctx, p.timeout, checkName, checkFn)
		}(i, name, fn)
	}
	wg.Wait()
	return results
}

func executeSafeCheck(ctx context.Context, timeout time.Duration, name string, fn CheckFunc) (res CheckResult) {
	checkCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	start := time.Now()
	defer func() {
		if r := recover(); r != nil {
			res = CheckResult{
				Name:      name,
				Status:    StatusDown,
				Message:   "probe panicked",
				LatencyMS: time.Since(start).Milliseconds(),
				CheckedAt: time.Now().UTC(),
			}
		}
	}()

	res = fn(checkCtx)
	if res.Name == "" {
		res.Name = name
	}
	if res.Status == "" {
		res.Status = StatusOK
	}
	if res.CheckedAt.IsZero() {
		res.CheckedAt = time.Now().UTC()
	}
	res.LatencyMS = time.Since(start).Milliseconds()
	return res
}

func aggregateResults(results []CheckResult) (ProbeStatus, bool) {
	status := StatusOK
	ready := true
	for _, r := range results {
		switch r.Status {
		case StatusDown:
			return StatusDown, false
		case StatusDegraded:
			status = StatusDegraded
		}
	}
	return status, ready
}

func writeProbeResponse(w http.ResponseWriter, report ProbeReport) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if report.Ready {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	_ = json.NewEncoder(w).Encode(report)
}
