package runtime

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// isValidJobNamespaceSegment matches ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$ with zero allocations.
func isValidJobNamespaceSegment(s string) bool {
	n := len(s)
	if n == 0 || n > 64 {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || (c0 >= '0' && c0 <= '9')) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

var (
	// ErrInvalidJobNamespace is returned when a job queue suffix or kind is empty or unsafe.
	ErrInvalidJobNamespace = errors.New("runtime: invalid job queue or kind")
	// ErrJobHandlerConflict is returned when a queue+kind already has an active handler.
	ErrJobHandlerConflict = errors.New("runtime: job handler already registered")
	// ErrJobHandlerNotFound is returned when Dispatch cannot find a handler for queue+kind.
	ErrJobHandlerNotFound = errors.New("runtime: job handler not found")
)

// JobBackend bridges runtime plugin job registrations to a persistent queue worker pool
// (e.g. internal/platform/jobs.WorkerPool) without coupling ext/runtime to pgxpool.
type JobBackend interface {
	RegisterHandler(queue, kind string, fn extsdk.JobHandler) error
	UnregisterHandler(queue, kind string)
}

type jobKey struct {
	queue string
	kind  string
}

type registeredJob struct {
	id         uint64
	pluginSlug string
	queue      string
	kind       string
	handler    extsdk.JobHandler
}

// JobRegistry tracks plugin-scoped background job handlers and automatically prefixes
// every plugin queue with `ext.<pluginSlug>.<queueSuffix>`.
type JobRegistry struct {
	mu      sync.RWMutex
	nextID  uint64
	byID    map[uint64]registeredJob
	byKey   map[jobKey]registeredJob
	backend JobBackend
}

// NewJobRegistry creates a JobRegistry with an optional persistent JobBackend.
func NewJobRegistry(backend JobBackend) *JobRegistry {
	return &JobRegistry{
		byID:    make(map[uint64]registeredJob),
		byKey:   make(map[jobKey]registeredJob),
		backend: backend,
	}
}

// NamespaceQueue formats the mandatory plugin queue namespace `ext.<pluginSlug>.<queueSuffix>`.
func NamespaceQueue(pluginSlug, queueSuffix string) (string, error) {
	slug := strings.TrimSpace(pluginSlug)
	suffix := strings.TrimSpace(queueSuffix)
	if !isValidJobNamespaceSegment(slug) || !isValidJobNamespaceSegment(suffix) {
		return "", fmt.Errorf("%w: slug=%q suffix=%q", ErrInvalidJobNamespace, pluginSlug, queueSuffix)
	}
	return "ext." + slug + "." + suffix, nil
}

// Register binds fn under `ext.<pluginSlug>.<queueSuffix>` and kind.
func (jr *JobRegistry) Register(pluginSlug, queueSuffix, kind string, fn extsdk.JobHandler) (uint64, string, error) {
	if fn == nil {
		return 0, "", errors.New("runtime: job handler must not be nil")
	}
	queue, err := NamespaceQueue(pluginSlug, queueSuffix)
	if err != nil {
		return 0, "", err
	}
	kind = strings.TrimSpace(kind)
	if kind == "" {
		return 0, "", fmt.Errorf("%w: kind is empty", ErrInvalidJobNamespace)
	}

	key := jobKey{queue: queue, kind: kind}

	jr.mu.Lock()
	defer jr.mu.Unlock()

	if existing, dup := jr.byKey[key]; dup {
		return 0, "", fmt.Errorf("%w: queue=%q kind=%q (owned by %q)", ErrJobHandlerConflict, queue, kind, existing.pluginSlug)
	}
	if jr.backend != nil {
		if err := jr.backend.RegisterHandler(queue, kind, fn); err != nil {
			return 0, "", err
		}
	}

	jr.nextID++
	id := jr.nextID
	entry := registeredJob{
		id:         id,
		pluginSlug: pluginSlug,
		queue:      queue,
		kind:       kind,
		handler:    fn,
	}
	jr.byID[id] = entry
	jr.byKey[key] = entry
	return id, queue, nil
}

// Unregister removes a job handler by registration ID. Safe and idempotent.
func (jr *JobRegistry) Unregister(id uint64) {
	if id == 0 {
		return
	}
	jr.mu.Lock()
	defer jr.mu.Unlock()

	entry, ok := jr.byID[id]
	if !ok {
		return
	}
	delete(jr.byID, id)
	key := jobKey{queue: entry.queue, kind: entry.kind}
	if cur, exists := jr.byKey[key]; exists && cur.id == id {
		delete(jr.byKey, key)
		if jr.backend != nil {
			jr.backend.UnregisterHandler(entry.queue, entry.kind)
		}
	}
}

// Dispatch invokes a registered handler directly (used by tests and in-process dispatchers).
func (jr *JobRegistry) Dispatch(ctx context.Context, msg extsdk.JobMessage) error {
	jr.mu.RLock()
	entry, ok := jr.byKey[jobKey{queue: msg.Queue, kind: msg.Kind}]
	jr.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: queue=%q kind=%q", ErrJobHandlerNotFound, msg.Queue, msg.Kind)
	}
	return entry.handler(ctx, msg)
}

// HasBackend reports whether this JobRegistry is connected to a persistent JobBackend.
func (jr *JobRegistry) HasBackend() bool {
	if jr == nil {
		return false
	}
	jr.mu.RLock()
	defer jr.mu.RUnlock()
	return jr.backend != nil
}

// ListQueues returns all active namespaced job queues sorted deterministically.
func (jr *JobRegistry) ListQueues() []string {
	jr.mu.RLock()
	defer jr.mu.RUnlock()

	seen := make(map[string]struct{}, len(jr.byKey))
	for k := range jr.byKey {
		seen[k.queue] = struct{}{}
	}
	out := make([]string, 0, len(seen))
	for q := range seen {
		out = append(out, q)
	}
	sort.Strings(out)
	return out
}
