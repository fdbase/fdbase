package memory

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"golang.org/x/sync/semaphore"
)

// TaskKind classifies heavy workloads coordinated by the global memory admission controller.
type TaskKind string

const (
	KindPi       TaskKind = "pi"
	KindDuckDB   TaskKind = "duckdb"
	KindExcelize TaskKind = "excelize"
	KindRefinery TaskKind = "refinery"
	KindHNSW     TaskKind = "hnsw"

	// FallbackHostMemoryMB is used when host RAM cannot be detected on an unsupported platform.
	FallbackHostMemoryMB = 4096
	// MinTotalBudgetMB ensures at least one standard heavy task can be admitted.
	MinTotalBudgetMB = 512
)

var (
	ErrUnknownTaskKind = errors.New("memory: unknown task kind")
	ErrExceedsBudget   = errors.New("memory: requested weight exceeds total memory budget")
)

// Config configures the global heavy-task memory admission controller.
// All zero fields are dynamically derived from detected host/cgroup RAM so small
// 4GB/8GB boxes stay OOM-safe while larger servers can freely raise every quota.
type Config struct {
	HostMemoryMB         int
	TotalBudgetMB        int
	MaintenanceWorkMemMB int
	DefaultWeights       map[TaskKind]int
}

// Snapshot reports live memory admission utilization for observability and /metrics.
type Snapshot struct {
	HostMemoryMB         int              `json:"host_memory_mb"`
	TotalBudgetMB        int              `json:"total_budget_mb"`
	UsedMB               int              `json:"used_mb"`
	AvailableMB          int              `json:"available_mb"`
	MaintenanceWorkMemMB int              `json:"maintenance_work_mem_mb"`
	ActiveByKind         map[TaskKind]int `json:"active_by_kind"`
	UsedByKindMB         map[TaskKind]int `json:"used_by_kind_mb"`
}

// Lease represents an admitted memory reservation that must be released when the heavy task completes.
type Lease struct {
	admission  *Admission
	kind       TaskKind
	weightMB   int
	acquiredAt time.Time
	once       sync.Once
}

// Kind returns the workload class associated with this lease.
func (l *Lease) Kind() TaskKind {
	if l == nil {
		return ""
	}
	return l.kind
}

// WeightMB returns the reserved memory weight in MiB.
func (l *Lease) WeightMB() int {
	if l == nil {
		return 0
	}
	return l.weightMB
}

// AcquiredAt returns the UTC timestamp when the lease was granted.
func (l *Lease) AcquiredAt() time.Time {
	if l == nil {
		return time.Time{}
	}
	return l.acquiredAt
}

// Release returns the reserved memory weight to the admission controller. It is idempotent.
func (l *Lease) Release() {
	if l == nil || l.admission == nil {
		return
	}
	l.once.Do(func() {
		l.admission.releaseInternal(l.kind, l.weightMB)
	})
}

// Admission coordinates concurrent heavy workloads (pi, duckdb, excelize, refinery, hnsw)
// under a shared memory budget to prevent OOM spikes on small hosts.
type Admission struct {
	hostMemoryMB         int
	totalBudgetMB        int
	maintenanceWorkMemMB int
	defaultWeights       map[TaskKind]int

	sem *semaphore.Weighted

	mu           sync.Mutex
	usedMB       int
	activeByKind map[TaskKind]int
	usedByKindMB map[TaskKind]int
}

// NewAdmission initializes a global heavy-task memory admission controller.
func NewAdmission(cfg Config) *Admission {
	hostMB := cfg.HostMemoryMB
	if hostMB <= 0 {
		hostMB = DetectHostMemoryMB()
		if hostMB <= 0 {
			hostMB = FallbackHostMemoryMB
		}
	}

	maintMB := cfg.MaintenanceWorkMemMB
	if maintMB <= 0 {
		maintMB = ComputeMaintenanceWorkMemMB(hostMB)
	}

	budgetMB := cfg.TotalBudgetMB
	if budgetMB <= 0 {
		budgetMB = ComputeDefaultBudgetMB(hostMB)
	}
	if budgetMB < MinTotalBudgetMB {
		budgetMB = MinTotalBudgetMB
	}

	weights := map[TaskKind]int{
		KindPi:       384,
		KindDuckDB:   256,
		KindExcelize: 256,
		KindRefinery: 512,
		KindHNSW:     maintMB,
	}
	for k, w := range cfg.DefaultWeights {
		if w > 0 {
			weights[k] = w
		}
	}

	return &Admission{
		hostMemoryMB:         hostMB,
		totalBudgetMB:        budgetMB,
		maintenanceWorkMemMB: maintMB,
		defaultWeights:       weights,
		sem:                  semaphore.NewWeighted(int64(budgetMB)),
		activeByKind:         make(map[TaskKind]int),
		usedByKindMB:         make(map[TaskKind]int),
	}
}

// ComputeMaintenanceWorkMemMB calculates PostgreSQL HNSW maintenance_work_mem (in MB)
// from available host/cgroup memory per ARCHITECTURE.md §4.3 & TECH_STACK.md §2.2A:
//   - < 4 GB hosts:   128 MB
//   - 4 GB..7.9 GB:   256 MB (within 128–256 MB tier)
//   - >= 8 GB hosts:  512 MB
func ComputeMaintenanceWorkMemMB(hostMemoryMB int) int {
	switch {
	case hostMemoryMB < 4096:
		return 128
	case hostMemoryMB < 8192:
		return 256
	default:
		return 512
	}
}

// ComputeDefaultBudgetMB allocates ~50% of host RAM for heavy workloads (leaving room
// for OS page cache, PostgreSQL shared_buffers, and fdbased control plane), floored at 512 MB.
func ComputeDefaultBudgetMB(hostMemoryMB int) int {
	budget := hostMemoryMB / 2
	if budget < MinTotalBudgetMB {
		return MinTotalBudgetMB
	}
	return budget
}

// HostMemoryMB returns the configured or detected host/cgroup memory in MB.
func (a *Admission) HostMemoryMB() int {
	return a.hostMemoryMB
}

// TotalBudgetMB returns the total heavy-task memory budget in MB.
func (a *Admission) TotalBudgetMB() int {
	return a.totalBudgetMB
}

// MaintenanceWorkMemMB returns the dynamic PG HNSW maintenance_work_mem in MB.
func (a *Admission) MaintenanceWorkMemMB() int {
	return a.maintenanceWorkMemMB
}

// MaintenanceWorkMem returns the PostgreSQL GUC literal (e.g. "256MB" or "512MB").
func (a *Admission) MaintenanceWorkMem() string {
	return fmt.Sprintf("%dMB", a.maintenanceWorkMemMB)
}

// DefaultWeightMB returns the default memory weight in MB for kind.
func (a *Admission) DefaultWeightMB(kind TaskKind) int {
	if w, ok := a.defaultWeights[kind]; ok && w > 0 {
		return w
	}
	return 256
}

// Acquire blocks until weightMB of budget is available for kind or ctx is canceled.
// When weightMB <= 0, the configured default weight for kind is used.
func (a *Admission) Acquire(ctx context.Context, kind TaskKind, weightMB int) (*Lease, error) {
	w, err := a.resolveWeight(kind, weightMB)
	if err != nil {
		return nil, err
	}
	if err := a.sem.Acquire(ctx, int64(w)); err != nil {
		return nil, err
	}
	a.recordAcquire(kind, w)
	return &Lease{
		admission:  a,
		kind:       kind,
		weightMB:   w,
		acquiredAt: time.Now().UTC(),
	}, nil
}

// TryAcquire attempts to acquire weightMB without blocking.
func (a *Admission) TryAcquire(kind TaskKind, weightMB int) (*Lease, bool, error) {
	w, err := a.resolveWeight(kind, weightMB)
	if err != nil {
		return nil, false, err
	}
	if !a.sem.TryAcquire(int64(w)) {
		return nil, false, nil
	}
	a.recordAcquire(kind, w)
	return &Lease{
		admission:  a,
		kind:       kind,
		weightMB:   w,
		acquiredAt: time.Now().UTC(),
	}, true, nil
}

// Release releases a previously acquired Lease (convenience alias for lease.Release()).
func (a *Admission) Release(lease *Lease) {
	if lease != nil {
		lease.Release()
	}
}

// Snapshot returns a point-in-time copy of current memory budget usage.
func (a *Admission) Snapshot() Snapshot {
	a.mu.Lock()
	defer a.mu.Unlock()

	active := make(map[TaskKind]int, len(a.activeByKind))
	for k, v := range a.activeByKind {
		if v > 0 {
			active[k] = v
		}
	}
	usedKind := make(map[TaskKind]int, len(a.usedByKindMB))
	for k, v := range a.usedByKindMB {
		if v > 0 {
			usedKind[k] = v
		}
	}
	return Snapshot{
		HostMemoryMB:         a.hostMemoryMB,
		TotalBudgetMB:        a.totalBudgetMB,
		UsedMB:               a.usedMB,
		AvailableMB:          a.totalBudgetMB - a.usedMB,
		MaintenanceWorkMemMB: a.maintenanceWorkMemMB,
		ActiveByKind:         active,
		UsedByKindMB:         usedKind,
	}
}

func (a *Admission) resolveWeight(kind TaskKind, weightMB int) (int, error) {
	if !isValidTaskKind(kind) {
		return 0, fmt.Errorf("%w: %q", ErrUnknownTaskKind, kind)
	}
	w := weightMB
	if w <= 0 {
		w = a.DefaultWeightMB(kind)
	}
	if w > a.totalBudgetMB {
		return 0, fmt.Errorf("%w: requested %dMB for %s > budget %dMB", ErrExceedsBudget, w, kind, a.totalBudgetMB)
	}
	return w, nil
}

func (a *Admission) recordAcquire(kind TaskKind, weightMB int) {
	a.mu.Lock()
	a.usedMB += weightMB
	a.activeByKind[kind]++
	a.usedByKindMB[kind] += weightMB
	a.mu.Unlock()
}

func (a *Admission) releaseInternal(kind TaskKind, weightMB int) {
	a.mu.Lock()
	a.usedMB -= weightMB
	if a.usedMB < 0 {
		a.usedMB = 0
	}
	a.activeByKind[kind]--
	if a.activeByKind[kind] <= 0 {
		delete(a.activeByKind, kind)
	}
	a.usedByKindMB[kind] -= weightMB
	if a.usedByKindMB[kind] <= 0 {
		delete(a.usedByKindMB, kind)
	}
	a.mu.Unlock()

	a.sem.Release(int64(weightMB))
}

func isValidTaskKind(kind TaskKind) bool {
	switch kind {
	case KindPi, KindDuckDB, KindExcelize, KindRefinery, KindHNSW:
		return true
	default:
		return false
	}
}
