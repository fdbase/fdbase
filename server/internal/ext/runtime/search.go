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

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	defaultSearchMaxConcurrency = 8
	defaultSearchProviderTimeout = 3 * time.Second
)

var (
	// ErrInvalidSearchProvider is returned when registering a nil or unnamed SearchProvider.
	ErrInvalidSearchProvider = errors.New("runtime: invalid search provider")
	// ErrSearchProviderConflict is returned when two active registrations share the same provider name.
	ErrSearchProviderConflict = errors.New("runtime: search provider already registered")
)

// SearchOption configures a registered SearchProvider entry.
type SearchOption func(*searchProviderConfig)

type searchProviderConfig struct {
	kinds    []string
	priority int
	timeout  time.Duration
}

// WithSearchKinds declares the logical search kinds/groups served by a SearchProvider
// (e.g., "meetings", "documents", "tables", "records"). Empty means wildcard (all kinds).
func WithSearchKinds(kinds ...string) SearchOption {
	return func(c *searchProviderConfig) {
		for _, k := range kinds {
			norm := strings.ToLower(strings.TrimSpace(k))
			if norm != "" {
				c.kinds = append(c.kinds, norm)
			}
		}
	}
}

// WithSearchPriority sets deterministic fan-out / merge priority (higher priority merges first).
func WithSearchPriority(priority int) SearchOption {
	return func(c *searchProviderConfig) {
		c.priority = priority
	}
}

// WithSearchTimeout overrides the per-provider execution timeout during federated search fan-out.
func WithSearchTimeout(d time.Duration) SearchOption {
	return func(c *searchProviderConfig) {
		if d > 0 {
			c.timeout = d
		}
	}
}

// SearchFanOutOption customizes a single SearchRegistry.Search invocation.
type SearchFanOutOption func(*searchFanOutConfig)

type searchFanOutConfig struct {
	maxConcurrency int
	defaultTimeout time.Duration
}

// WithSearchMaxConcurrency bounds concurrent provider goroutines during fan-out.
func WithSearchMaxConcurrency(n int) SearchFanOutOption {
	return func(c *searchFanOutConfig) {
		if n > 0 {
			c.maxConcurrency = n
		}
	}
}

// WithSearchDefaultTimeout sets the default per-provider timeout when a provider did not set one.
func WithSearchDefaultTimeout(d time.Duration) SearchFanOutOption {
	return func(c *searchFanOutConfig) {
		if d > 0 {
			c.defaultTimeout = d
		}
	}
}

// SearchProviderDescriptor summarizes an active registered SearchProvider.
type SearchProviderDescriptor struct {
	PluginSlug string
	Name       string
	Kinds      []string
	Priority   int
	Timeout    time.Duration
}

// FederatedSearchResult aggregates hits and isolated per-provider errors from SearchRegistry.Search.
type FederatedSearchResult struct {
	Hits           []extsdk.SearchHit
	ByProvider     map[string][]extsdk.SearchHit
	ProviderErrors map[string]error
}

type registeredSearchProvider struct {
	id         uint64
	pluginSlug string
	name       string
	kinds      map[string]struct{}
	kindsSlice []string
	priority   int
	timeout    time.Duration
	provider   extsdk.SearchProvider
}

func (e *registeredSearchProvider) matchesKinds(requested map[string]struct{}) bool {
	if len(requested) == 0 || len(e.kinds) == 0 {
		return true
	}
	for k := range e.kinds {
		if _, ok := requested[k]; ok {
			return true
		}
	}
	return false
}

type searchSnapshot struct {
	version uint64
	entries []*registeredSearchProvider
	byName  map[string]*registeredSearchProvider
}

// SearchRegistry is a lock-free atomic.Pointer registry of federated SearchProviders
// supporting priority ordering, kind filtering, bounded parallel fan-out, and per-provider
// timeout + panic isolation.
type SearchRegistry struct {
	mu      sync.Mutex
	nextID  uint64
	version uint64
	byID    map[uint64]*registeredSearchProvider
	byName  map[string]*registeredSearchProvider
	snap    atomic.Pointer[searchSnapshot]
}

// NewSearchRegistry creates an empty lock-free SearchRegistry.
func NewSearchRegistry() *SearchRegistry {
	sr := &SearchRegistry{
		byID:   make(map[uint64]*registeredSearchProvider),
		byName: make(map[string]*registeredSearchProvider),
	}
	sr.snap.Store(&searchSnapshot{
		byName: make(map[string]*registeredSearchProvider),
	})
	return sr
}

// Register adds a SearchProvider and atomically publishes a new immutable snapshot.
func (sr *SearchRegistry) Register(pluginSlug string, provider extsdk.SearchProvider, opts ...SearchOption) (uint64, error) {
	if provider == nil {
		return 0, fmt.Errorf("%w: provider must not be nil", ErrInvalidSearchProvider)
	}
	name := strings.TrimSpace(provider.SearchProviderName())
	if name == "" {
		return 0, fmt.Errorf("%w: provider name is required", ErrInvalidSearchProvider)
	}

	var cfg searchProviderConfig
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	kindsMap := make(map[string]struct{}, len(cfg.kinds))
	kindsSlice := make([]string, 0, len(cfg.kinds))
	for _, k := range cfg.kinds {
		if _, dup := kindsMap[k]; !dup {
			kindsMap[k] = struct{}{}
			kindsSlice = append(kindsSlice, k)
		}
	}
	sort.Strings(kindsSlice)

	sr.mu.Lock()
	defer sr.mu.Unlock()

	if existing, dup := sr.byName[name]; dup {
		return 0, fmt.Errorf("%w: %q (owned by %q)", ErrSearchProviderConflict, name, existing.pluginSlug)
	}

	sr.nextID++
	id := sr.nextID
	entry := &registeredSearchProvider{
		id:         id,
		pluginSlug: pluginSlug,
		name:       name,
		kinds:      kindsMap,
		kindsSlice: kindsSlice,
		priority:   cfg.priority,
		timeout:    cfg.timeout,
		provider:   provider,
	}
	sr.byID[id] = entry
	sr.byName[name] = entry
	sr.publishLocked()
	return id, nil
}

// Unregister removes a SearchProvider by registration ID. Safe and idempotent.
func (sr *SearchRegistry) Unregister(id uint64) {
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
	sr.publishLocked()
}

// Has reports whether a SearchProvider with name is currently registered (lock-free).
func (sr *SearchRegistry) Has(name string) bool {
	snap := sr.snap.Load()
	_, ok := snap.byName[name]
	return ok
}

// Count returns the number of active SearchProviders (lock-free).
func (sr *SearchRegistry) Count() int {
	return len(sr.snap.Load().entries)
}

// Version returns the monotonically increasing snapshot version (lock-free).
func (sr *SearchRegistry) Version() uint64 {
	return sr.snap.Load().version
}

// Providers returns descriptors of all active SearchProviders in priority order (lock-free).
func (sr *SearchRegistry) Providers() []SearchProviderDescriptor {
	snap := sr.snap.Load()
	out := make([]SearchProviderDescriptor, len(snap.entries))
	for i, e := range snap.entries {
		kindsCopy := make([]string, len(e.kindsSlice))
		copy(kindsCopy, e.kindsSlice)
		out[i] = SearchProviderDescriptor{
			PluginSlug: e.pluginSlug,
			Name:       e.name,
			Kinds:      kindsCopy,
			Priority:   e.priority,
			Timeout:    e.timeout,
		}
	}
	return out
}

// Search executes a bounded parallel federated search across all matching SearchProviders
// with per-provider timeout and panic isolation.
func (sr *SearchRegistry) Search(
	ctx context.Context,
	principal extsdk.Principal,
	q extsdk.SearchQuery,
	opts ...SearchFanOutOption,
) (*FederatedSearchResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cfg := searchFanOutConfig{
		maxConcurrency: defaultSearchMaxConcurrency,
		defaultTimeout: defaultSearchProviderTimeout,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	snap := sr.snap.Load()
	if len(snap.entries) == 0 {
		return &FederatedSearchResult{
			Hits:           []extsdk.SearchHit{},
			ByProvider:     map[string][]extsdk.SearchHit{},
			ProviderErrors: map[string]error{},
		}, nil
	}

	var requestedKinds map[string]struct{}
	if len(q.Kinds) > 0 {
		requestedKinds = make(map[string]struct{}, len(q.Kinds))
		for _, k := range q.Kinds {
			if norm := strings.ToLower(strings.TrimSpace(k)); norm != "" {
				requestedKinds[norm] = struct{}{}
			}
		}
	}

	matched := make([]*registeredSearchProvider, 0, len(snap.entries))
	for _, e := range snap.entries {
		if e.matchesKinds(requestedKinds) {
			matched = append(matched, e)
		}
	}
	if len(matched) == 0 {
		return &FederatedSearchResult{
			Hits:           []extsdk.SearchHit{},
			ByProvider:     map[string][]extsdk.SearchHit{},
			ProviderErrors: map[string]error{},
		}, nil
	}

	type providerOutcome struct {
		name string
		hits []extsdk.SearchHit
		err  error
	}
	outcomes := make([]providerOutcome, len(matched))

	maxConc := cfg.maxConcurrency
	if maxConc > len(matched) {
		maxConc = len(matched)
	}
	if maxConc <= 0 {
		maxConc = 1
	}

	// Single-provider fast path avoids semaphore channel allocation.
	if len(matched) == 1 {
		e := matched[0]
		hits, err := executeSearchProviderSafe(ctx, e, principal, q, cfg.defaultTimeout)
		outcomes[0] = providerOutcome{name: e.name, hits: hits, err: err}
	} else {
		sem := make(chan struct{}, maxConc)
		var wg sync.WaitGroup
		for i, entry := range matched {
			idx := i
			e := entry
			wg.Add(1)
			go func() {
				defer wg.Done()
				select {
				case sem <- struct{}{}:
					defer func() { <-sem }()
				case <-ctx.Done():
					outcomes[idx] = providerOutcome{name: e.name, err: ctx.Err()}
					return
				}
				hits, err := executeSearchProviderSafe(ctx, e, principal, q, cfg.defaultTimeout)
				outcomes[idx] = providerOutcome{name: e.name, hits: hits, err: err}
			}()
		}
		wg.Wait()
	}

	totalHits := 0
	for _, o := range outcomes {
		totalHits += len(o.hits)
	}
	res := &FederatedSearchResult{
		Hits:           make([]extsdk.SearchHit, 0, totalHits),
		ByProvider:     make(map[string][]extsdk.SearchHit, len(outcomes)),
		ProviderErrors: make(map[string]error),
	}
	for _, o := range outcomes {
		if o.err != nil {
			res.ProviderErrors[o.name] = o.err
		}
		if len(o.hits) > 0 {
			res.ByProvider[o.name] = o.hits
			res.Hits = append(res.Hits, o.hits...)
		}
	}
	return res, nil
}

func executeSearchProviderSafe(
	parentCtx context.Context,
	e *registeredSearchProvider,
	principal extsdk.Principal,
	q extsdk.SearchQuery,
	defaultTimeout time.Duration,
) (hits []extsdk.SearchHit, err error) {
	timeout := e.timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	pCtx := parentCtx
	var cancel context.CancelFunc
	if timeout > 0 {
		pCtx, cancel = context.WithTimeout(parentCtx, timeout)
		defer cancel()
	}

	defer func() {
		if r := recover(); r != nil {
			hits = nil
			err = fmt.Errorf("search provider %q panicked: %v", e.name, r)
		}
	}()

	resp, callErr := e.provider.Search(pCtx, principal, q)
	if callErr != nil {
		return nil, callErr
	}
	if resp == nil || len(resp.Hits) == 0 {
		return nil, nil
	}
	return resp.Hits, nil
}

func (sr *SearchRegistry) publishLocked() {
	sr.version++
	entries := make([]*registeredSearchProvider, 0, len(sr.byID))
	byName := make(map[string]*registeredSearchProvider, len(sr.byName))
	for _, e := range sr.byID {
		entries = append(entries, e)
		byName[e.name] = e
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].priority != entries[j].priority {
			return entries[i].priority > entries[j].priority
		}
		if entries[i].name != entries[j].name {
			return entries[i].name < entries[j].name
		}
		return entries[i].id < entries[j].id
	})
	sr.snap.Store(&searchSnapshot{
		version: sr.version,
		entries: entries,
		byName:  byName,
	})
}
