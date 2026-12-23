package runtime

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const defaultSchedulerTickTimeout = 30 * time.Second

type schedulerTickKey struct{}

var (
	// ErrInvalidSchedule is returned when a scheduled job spec has an empty name, non-positive interval, or nil handler.
	ErrInvalidSchedule = errors.New("runtime: invalid scheduled job")
	// ErrSchedulerConflict is returned when an active scheduled job already owns the same name.
	ErrSchedulerConflict = errors.New("runtime: scheduled job already registered")
)

// ScheduledJobSpec configures a named periodic background job bound to a Cordis Scope lifetime.
type ScheduledJobSpec struct {
	Name           string
	Interval       time.Duration
	TickTimeout    time.Duration
	RunImmediately bool
	Logger         *slog.Logger
}

// ScheduledJobFunc executes a single bounded tick of a periodic job.
type ScheduledJobFunc func(ctx context.Context)

// ScheduledJobInfo is a read-only descriptor of an active scheduled job.
type ScheduledJobInfo struct {
	Name        string
	PluginSlug  string
	Interval    time.Duration
	TickTimeout time.Duration
	StartedAt   time.Time
}

type scheduledJobEntry struct {
	id          uint64
	pluginSlug  string
	name        string
	interval    time.Duration
	tickTimeout time.Duration
	startedAt   time.Time
	cancel      context.CancelFunc
	done        chan struct{}
}

type schedulerSnapshot struct {
	version uint64
	byName  map[string]ScheduledJobInfo
	list    []ScheduledJobInfo
}

// SchedulerRegistry manages named periodic background goroutines bound to Cordis Scopes.
// Unregistering a job (or disposing its owning Scope) cancels its context and waits until
// the goroutine exits completely, guaranteeing zero goroutine leaks.
type SchedulerRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*scheduledJobEntry
	byName  map[string]*scheduledJobEntry
	snap    atomic.Pointer[schedulerSnapshot]
}

// NewSchedulerRegistry creates an empty SchedulerRegistry.
func NewSchedulerRegistry() *SchedulerRegistry {
	sr := &SchedulerRegistry{
		byID:   make(map[uint64]*scheduledJobEntry),
		byName: make(map[string]*scheduledJobEntry),
	}
	sr.snap.Store(&schedulerSnapshot{
		byName: make(map[string]ScheduledJobInfo),
	})
	return sr
}

// Register starts a panic-recovered, context-cancellable periodic job under parentCtx.
func (sr *SchedulerRegistry) Register(
	parentCtx context.Context,
	pluginSlug string,
	spec ScheduledJobSpec,
	fn ScheduledJobFunc,
) (uint64, error) {
	name := strings.TrimSpace(spec.Name)
	if name == "" {
		return 0, fmt.Errorf("%w: job name is required", ErrInvalidSchedule)
	}
	if spec.Interval <= 0 {
		return 0, fmt.Errorf("%w: interval must be positive for %q", ErrInvalidSchedule, name)
	}
	if fn == nil {
		return 0, fmt.Errorf("%w: handler must not be nil for %q", ErrInvalidSchedule, name)
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	tickTimeout := spec.TickTimeout
	if tickTimeout <= 0 {
		tickTimeout = defaultSchedulerTickTimeout
	}
	logger := spec.Logger
	if logger == nil {
		logger = slog.Default()
	}

	sr.mu.Lock()
	if existing, dup := sr.byName[name]; dup {
		sr.mu.Unlock()
		return 0, fmt.Errorf("%w: %q (owned by %q)", ErrSchedulerConflict, name, existing.pluginSlug)
	}

	jobCtx, cancel := context.WithCancel(parentCtx)
	done := make(chan struct{})

	sr.nextID++
	id := sr.nextID
	entry := &scheduledJobEntry{
		id:          id,
		pluginSlug:  pluginSlug,
		name:        name,
		interval:    spec.Interval,
		tickTimeout: tickTimeout,
		startedAt:   time.Now().UTC(),
		cancel:      cancel,
		done:        done,
	}
	sr.byID[id] = entry
	sr.byName[name] = entry
	sr.publishLocked()
	sr.mu.Unlock()

	go func() {
		defer close(done)
		ticker := time.NewTicker(spec.Interval)
		defer ticker.Stop()

		runSafe := func() {
			defer func() {
				if r := recover(); r != nil {
					logger.Error("cordis scheduler panic recovered", "job", name, "plugin", pluginSlug, "panic", r)
				}
			}()
			tCtx, tCancel := context.WithTimeout(jobCtx, tickTimeout)
			defer tCancel()
			tCtx = context.WithValue(tCtx, schedulerTickKey{}, id)
			fn(tCtx)
		}

		if spec.RunImmediately && jobCtx.Err() == nil {
			runSafe()
		}

		for {
			select {
			case <-jobCtx.Done():
				return
			case <-ticker.C:
				runSafe()
			}
		}
	}()

	return id, nil
}

// Unregister cancels the job's context, removes it from the registry, and waits for its
// goroutine to exit completely (zero goroutine leak). Safe and idempotent.
func (sr *SchedulerRegistry) Unregister(id uint64) {
	_ = sr.UnregisterContext(context.Background(), id)
}

// UnregisterContext cancels the job's context, removes it from the registry, and waits for its
// goroutine to exit while respecting ctx.Done() and avoiding self-deadlock when invoked from
// inside the job's own tick context.
func (sr *SchedulerRegistry) UnregisterContext(ctx context.Context, id uint64) error {
	if id == 0 {
		return nil
	}
	sr.mu.Lock()
	entry, ok := sr.byID[id]
	if !ok {
		sr.mu.Unlock()
		return nil
	}
	delete(sr.byID, id)
	if cur := sr.byName[entry.name]; cur == entry {
		delete(sr.byName, entry.name)
	}
	sr.publishLocked()
	sr.mu.Unlock()

	entry.cancel()

	// Avoid self-deadlock if the job tick is disposing its own Scope using its tick context.
	if ctx != nil {
		if tickID, ok := ctx.Value(schedulerTickKey{}).(uint64); ok && tickID == id {
			return nil
		}
		select {
		case <-entry.done:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	<-entry.done
	return nil
}

// StopAll cancels and drains all currently active scheduled jobs.
func (sr *SchedulerRegistry) StopAll() {
	_ = sr.StopAllContext(context.Background())
}

// StopAllContext cancels and drains all currently active scheduled jobs while respecting ctx.Done().
func (sr *SchedulerRegistry) StopAllContext(ctx context.Context) error {
	sr.mu.Lock()
	entries := make([]*scheduledJobEntry, 0, len(sr.byID))
	for _, e := range sr.byID {
		entries = append(entries, e)
	}
	sr.byID = make(map[uint64]*scheduledJobEntry)
	sr.byName = make(map[string]*scheduledJobEntry)
	sr.publishLocked()
	sr.mu.Unlock()

	for _, e := range entries {
		e.cancel()
	}
	var errs []error
	for _, e := range entries {
		if ctx != nil {
			if tickID, ok := ctx.Value(schedulerTickKey{}).(uint64); ok && tickID == e.id {
				continue
			}
			select {
			case <-e.done:
			case <-ctx.Done():
				errs = append(errs, ctx.Err())
			}
		} else {
			<-e.done
		}
	}
	return errors.Join(errs...)
}

// Has reports whether a scheduled job with name is currently active (lock-free).
func (sr *SchedulerRegistry) Has(name string) bool {
	snap := sr.snap.Load()
	_, ok := snap.byName[name]
	return ok
}

// List returns all active scheduled jobs sorted by name (lock-free).
func (sr *SchedulerRegistry) List() []ScheduledJobInfo {
	snap := sr.snap.Load()
	out := make([]ScheduledJobInfo, len(snap.list))
	copy(out, snap.list)
	return out
}

// Version returns the monotonically increasing snapshot version (lock-free).
func (sr *SchedulerRegistry) Version() uint64 {
	return sr.snap.Load().version
}

func (sr *SchedulerRegistry) publishLocked() {
	sr.version++
	byName := make(map[string]ScheduledJobInfo, len(sr.byName))
	list := make([]ScheduledJobInfo, 0, len(sr.byName))
	for name, e := range sr.byName {
		info := ScheduledJobInfo{
			Name:        e.name,
			PluginSlug:  e.pluginSlug,
			Interval:    e.interval,
			TickTimeout: e.tickTimeout,
			StartedAt:   e.startedAt,
		}
		byName[name] = info
		list = append(list, info)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].Name < list[j].Name
	})
	sr.snap.Store(&schedulerSnapshot{
		version: sr.version,
		byName:  byName,
		list:    list,
	})
}
