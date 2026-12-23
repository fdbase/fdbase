package runtime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrInvalidApprovalHook is returned when registering a nil ApprovalHook.
	ErrInvalidApprovalHook = errors.New("runtime: approval hook must not be nil")
	// ErrInvalidSpaceDeleteHook is returned when registering a nil or unnamed SpaceDeleteHook.
	ErrInvalidSpaceDeleteHook = errors.New("runtime: invalid space delete hook")
	// ErrSpaceDeleteHookConflict is returned when two active hooks share the same name.
	ErrSpaceDeleteHookConflict = errors.New("runtime: space delete hook already registered")
)

type registeredApprovalHook struct {
	id         uint64
	pluginSlug string
	hook       extsdk.ApprovalHook
}

type approvalHookSnapshot struct {
	version uint64
	entries []*registeredApprovalHook
}

// ApprovalHookRegistry is a lock-free atomic.Pointer registry of first-class
// extsdk.ApprovalHook listeners bound to Cordis Scope lifetimes.
type ApprovalHookRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*registeredApprovalHook
	order   []uint64
	snap    atomic.Pointer[approvalHookSnapshot]
}

// NewApprovalHookRegistry creates an empty lock-free ApprovalHookRegistry.
func NewApprovalHookRegistry() *ApprovalHookRegistry {
	ar := &ApprovalHookRegistry{
		byID: make(map[uint64]*registeredApprovalHook),
	}
	ar.snap.Store(&approvalHookSnapshot{})
	return ar
}

// Register adds an ApprovalHook and atomically publishes a new immutable snapshot.
func (ar *ApprovalHookRegistry) Register(pluginSlug string, hook extsdk.ApprovalHook) (uint64, error) {
	if hook == nil {
		return 0, ErrInvalidApprovalHook
	}
	ar.mu.Lock()
	defer ar.mu.Unlock()

	ar.nextID++
	id := ar.nextID
	ar.byID[id] = &registeredApprovalHook{
		id:         id,
		pluginSlug: pluginSlug,
		hook:       hook,
	}
	ar.order = append(ar.order, id)
	ar.publishLocked()
	return id, nil
}

// Unregister removes an ApprovalHook by registration ID. Safe and idempotent.
func (ar *ApprovalHookRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	ar.mu.Lock()
	defer ar.mu.Unlock()

	if _, ok := ar.byID[id]; !ok {
		return
	}
	delete(ar.byID, id)
	for i, oid := range ar.order {
		if oid == id {
			ar.order = append(ar.order[:i], ar.order[i+1:]...)
			break
		}
	}
	ar.publishLocked()
}

// Count returns the number of active ApprovalHooks (lock-free).
func (ar *ApprovalHookRegistry) Count() int {
	return len(ar.snap.Load().entries)
}

// Version returns the monotonically increasing snapshot version (lock-free).
func (ar *ApprovalHookRegistry) Version() uint64 {
	return ar.snap.Load().version
}

// Dispatch invokes every matching ApprovalHook in registration order (FIFO) with panic isolation.
func (ar *ApprovalHookRegistry) Dispatch(ctx context.Context, evt extsdk.ApprovalEvent) error {
	if ctx == nil {
		ctx = context.Background()
	}
	snap := ar.snap.Load()
	if len(snap.entries) == 0 {
		return nil
	}
	var errs []error
	for _, e := range snap.entries {
		if err := invokeApprovalHookSafe(ctx, e, evt); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) == 0 {
		return nil
	}
	return errors.Join(errs...)
}

func invokeApprovalHookSafe(ctx context.Context, e *registeredApprovalHook, evt extsdk.ApprovalEvent) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("runtime: approval hook %q panicked: %v", e.pluginSlug, r)
		}
	}()
	if !e.hook.HandlesApprovalKind(evt.Kind) {
		return nil
	}
	return e.hook.OnApprovalDecided(ctx, evt)
}

func (ar *ApprovalHookRegistry) publishLocked() {
	ar.version++
	entries := make([]*registeredApprovalHook, 0, len(ar.order))
	for _, id := range ar.order {
		if e, ok := ar.byID[id]; ok {
			entries = append(entries, e)
		}
	}
	ar.snap.Store(&approvalHookSnapshot{
		version: ar.version,
		entries: entries,
	})
}

// --- SpaceDeleteHookRegistry ---

type registeredSpaceDeleteHook struct {
	id         uint64
	pluginSlug string
	name       string
	hook       extsdk.SpaceDeleteHook
}

type spaceDeleteHookSnapshot struct {
	version uint64
	entries []*registeredSpaceDeleteHook
	names   []string
}

// SpaceDeleteHookRegistry is a lock-free atomic.Pointer registry of first-class
// extsdk.SpaceDeleteHook listeners bound to Cordis Scope lifetimes.
type SpaceDeleteHookRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*registeredSpaceDeleteHook
	byName  map[string]*registeredSpaceDeleteHook
	order   []uint64
	snap    atomic.Pointer[spaceDeleteHookSnapshot]
}

// NewSpaceDeleteHookRegistry creates an empty lock-free SpaceDeleteHookRegistry.
func NewSpaceDeleteHookRegistry() *SpaceDeleteHookRegistry {
	sr := &SpaceDeleteHookRegistry{
		byID:   make(map[uint64]*registeredSpaceDeleteHook),
		byName: make(map[string]*registeredSpaceDeleteHook),
	}
	sr.snap.Store(&spaceDeleteHookSnapshot{})
	return sr
}

// Register adds a SpaceDeleteHook and atomically publishes a new immutable snapshot.
func (sr *SpaceDeleteHookRegistry) Register(pluginSlug string, hook extsdk.SpaceDeleteHook) (uint64, error) {
	if hook == nil {
		return 0, fmt.Errorf("%w: hook must not be nil", ErrInvalidSpaceDeleteHook)
	}
	name := strings.TrimSpace(hook.SpaceDeleteHookName())
	if name == "" {
		return 0, fmt.Errorf("%w: hook name is required", ErrInvalidSpaceDeleteHook)
	}

	sr.mu.Lock()
	defer sr.mu.Unlock()

	if existing, dup := sr.byName[name]; dup {
		return 0, fmt.Errorf("%w: %q (owned by %q)", ErrSpaceDeleteHookConflict, name, existing.pluginSlug)
	}
	sr.nextID++
	id := sr.nextID
	entry := &registeredSpaceDeleteHook{
		id:         id,
		pluginSlug: pluginSlug,
		name:       name,
		hook:       hook,
	}
	sr.byID[id] = entry
	sr.byName[name] = entry
	sr.order = append(sr.order, id)
	sr.publishLocked()
	return id, nil
}

// Unregister removes a SpaceDeleteHook by registration ID. Safe and idempotent.
func (sr *SpaceDeleteHookRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	sr.mu.Lock()
	defer sr.mu.Unlock()

	entry, ok := sr.byID[id]
	if !ok {
		return
	}
	delete(sr.byID, id)
	if cur := sr.byName[entry.name]; cur == entry {
		delete(sr.byName, entry.name)
	}
	for i, oid := range sr.order {
		if oid == id {
			sr.order = append(sr.order[:i], sr.order[i+1:]...)
			break
		}
	}
	sr.publishLocked()
}

// Names returns all active SpaceDeleteHook names in registration order (lock-free).
func (sr *SpaceDeleteHookRegistry) Names() []string {
	snap := sr.snap.Load()
	if len(snap.names) == 0 {
		return nil
	}
	out := make([]string, len(snap.names))
	copy(out, snap.names)
	return out
}

// Count returns the number of active SpaceDeleteHooks (lock-free).
func (sr *SpaceDeleteHookRegistry) Count() int {
	return len(sr.snap.Load().entries)
}

// Version returns the monotonically increasing snapshot version (lock-free).
func (sr *SpaceDeleteHookRegistry) Version() uint64 {
	return sr.snap.Load().version
}

// Run executes all registered SpaceDeleteHooks in registration order (FIFO) with panic isolation.
// The first non-nil error vetoes space deletion and stops remaining hooks immediately.
func (sr *SpaceDeleteHookRegistry) Run(ctx context.Context, spaceID, orgID string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	snap := sr.snap.Load()
	for _, e := range snap.entries {
		if err := invokeSpaceDeleteHookSafe(ctx, e, spaceID, orgID); err != nil {
			return fmt.Errorf("space delete hook %q: %w", e.name, err)
		}
	}
	return nil
}

func invokeSpaceDeleteHookSafe(ctx context.Context, e *registeredSpaceDeleteHook, spaceID, orgID string) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panicked: %v", r)
		}
	}()
	return e.hook.OnSpaceDelete(ctx, spaceID, orgID)
}

func (sr *SpaceDeleteHookRegistry) publishLocked() {
	sr.version++
	entries := make([]*registeredSpaceDeleteHook, 0, len(sr.order))
	names := make([]string, 0, len(sr.order))
	for _, id := range sr.order {
		if e, ok := sr.byID[id]; ok {
			entries = append(entries, e)
			names = append(names, e.name)
		}
	}
	sr.snap.Store(&spaceDeleteHookSnapshot{
		version: sr.version,
		entries: entries,
		names:   names,
	})
}
