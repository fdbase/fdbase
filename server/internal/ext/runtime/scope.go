package runtime

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ScopedDB is the narrow database capability handle exposed through KernelFacade.
// Plugins never receive the global *pgxpool.Pool and physically cannot execute DDL
// or DROP TABLE during Scope.Dispose.
type ScopedDB interface {
	SchemaName() string
	IsolationMode() extsdk.PGIsolationMode
}

// KernelFacade exposes the 7 immutable microkernel security boundaries to plugins
// without ever leaking global *pgxpool.Pool, chi.Router, or master encryption keys.
type KernelFacade interface {
	ScopedDB(ctx context.Context) (ScopedDB, error)
	Authorize(ctx context.Context, spaceID string, requiredScopes ...string) (extsdk.Principal, error)
	Secrets() extsdk.SecretVault
	Audit() extsdk.AuditRecorder
	Approvals() extsdk.ApprovalGate
	SpaceRoot(ctx context.Context, spaceID string) (extsdk.SafeFS, error)
}

// Scope is a Cordis spatiotemporal resource lifetime (Host -> Space -> Session).
// Every route, tool, event subscription, job handler, UI slot, capability provider,
// and custom Defer hook registered against a Scope is pushed onto a strict LIFO
// disposers stack and atomically rolled back on Dispose(ctx).
//
// Scope.Dispose never performs destructive database DDL (never drops tables).
type Scope struct {
	ctx        context.Context
	cancel     context.CancelFunc
	name       string
	pluginSlug string
	level      extsdk.ScopeLevel
	kernel     KernelFacade
	container  *Container

	mu        sync.Mutex
	parent    *Scope
	children  map[*Scope]struct{}
	childOrd  []*Scope
	disposers []func(context.Context) error
	disposed  bool
	errs      []error
}

// Compile-time assertion that *Scope implements extsdk.PluginHost.
var _ extsdk.PluginHost = (*Scope)(nil)

func newScope(parentCtx context.Context, parent *Scope, name, pluginSlug string, level extsdk.ScopeLevel, kernel KernelFacade, c *Container) *Scope {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	return &Scope{
		ctx:        ctx,
		cancel:     cancel,
		name:       name,
		pluginSlug: pluginSlug,
		level:      level,
		kernel:     kernel,
		container:  c,
		parent:     parent,
		children:   make(map[*Scope]struct{}),
	}
}

// Context returns the Scope's cancellable context. It is canceled when Dispose completes.
func (s *Scope) Context() context.Context { return s.ctx }

// Name returns the human-readable scope identifier.
func (s *Scope) Name() string { return s.name }

// PluginSlug returns the owning plugin slug (empty for the root host scope).
func (s *Scope) PluginSlug() string { return s.pluginSlug }

// Level returns the scope hierarchy level (host, space, or session).
func (s *Scope) Level() extsdk.ScopeLevel { return s.level }

// Kernel returns the microkernel security facade bound to this scope (may be nil in unit tests).
func (s *Scope) Kernel() KernelFacade { return s.kernel }

// Container returns the owning Cordis Container.
func (s *Scope) Container() *Container { return s.container }

// Disposed reports whether Dispose has already been initiated on this Scope.
func (s *Scope) Disposed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.disposed
}

// Err returns any registration error accumulated during non-error-returning Apply calls.
func (s *Scope) Err() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return errors.Join(s.errs...)
}

func (s *Scope) recordErr(err error) {
	if err == nil {
		return
	}
	s.mu.Lock()
	s.errs = append(s.errs, err)
	s.mu.Unlock()
}

// Fork creates a child Scope whose lifetime is bounded by the parent Scope.
// Disposing the parent recursively disposes all forked children first.
func (s *Scope) Fork(name string, level extsdk.ScopeLevel) *Scope {
	return s.forkWithSlug(name, s.pluginSlug, level)
}

func (s *Scope) forkWithSlug(name, pluginSlug string, level extsdk.ScopeLevel) *Scope {
	if level == "" {
		level = extsdk.ScopeLevelSession
	}
	child := newScope(s.ctx, s, name, pluginSlug, level, s.kernel, s.container)

	s.mu.Lock()
	if s.disposed {
		s.mu.Unlock()
		_ = child.Dispose(context.Background())
		return child
	}
	s.children[child] = struct{}{}
	s.childOrd = append(s.childOrd, child)
	s.mu.Unlock()
	return child
}

// Defer registers a cleanup callback onto the Scope's LIFO disposers stack.
// If the Scope is already disposed, fn is invoked immediately to prevent leaks.
func (s *Scope) Defer(fn func(context.Context) error) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	if s.disposed {
		s.mu.Unlock()
		_ = fn(context.Background())
		return
	}
	s.disposers = append(s.disposers, fn)
	s.mu.Unlock()
}

// MountRoute attaches an HTTP handler under prefix in the Container's lock-free DynamicRouter.
// Disposing the Scope or calling the returned Disposer immediately unmounts the route (returning 404).
func (s *Scope) MountRoute(prefix string, h http.Handler) extsdk.Disposer {
	disp, err := s.MountRouteE(prefix, h)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// MountRouteE is like MountRoute but returns any validation or conflict error directly.
func (s *Scope) MountRouteE(prefix string, h http.Handler) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.router.Mount(s.pluginSlug, prefix, h)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.router.Unmount(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterTool registers a unified Agent + MCP tool in the O(1) atomic ToolRegistry
// and emits OnToolsChanged so MCP servers push notifications/tools/list_changed.
func (s *Scope) RegisterTool(spec extsdk.ToolSpec, fn extsdk.ToolHandler) extsdk.Disposer {
	disp, err := s.RegisterToolE(spec, fn)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterToolE is like RegisterTool but returns any validation or conflict error directly.
func (s *Scope) RegisterToolE(spec extsdk.ToolSpec, fn extsdk.ToolHandler) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.tools.Register(s.pluginSlug, spec, fn)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.tools.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// OnEvent subscribes to CloudEvents matching pattern and auto-unsubscribes on Dispose.
func (s *Scope) OnEvent(pattern string, fn extsdk.EventHandlerFunc) extsdk.Disposer {
	if s.container == nil || fn == nil || pattern == "" {
		return func() {}
	}
	id := s.container.events.Subscribe(s.pluginSlug, pattern, fn)
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.events.Unsubscribe(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose
}

// PublishEvent validates and publishes a CloudEvents v1.0 DomainEvent on the Container's EventBus.
func (s *Scope) PublishEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s.container == nil {
		return errors.New("runtime: scope has no container")
	}
	return s.container.events.Publish(ctx, evt)
}

// RegisterJob registers a background job handler automatically namespaced as `ext.<slug>.<queueSuffix>`.
func (s *Scope) RegisterJob(queueSuffix, kind string, fn extsdk.JobHandler) extsdk.Disposer {
	disp, _, err := s.RegisterJobE(queueSuffix, kind, fn)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterJobE is like RegisterJob and returns the resolved namespaced queue name and any error.
func (s *Scope) RegisterJobE(queueSuffix, kind string, fn extsdk.JobHandler) (extsdk.Disposer, string, error) {
	if s.container == nil {
		return func() {}, "", errors.New("runtime: scope has no container")
	}
	slug := s.pluginSlug
	if slug == "" {
		slug = s.name
	}
	id, queue, err := s.container.jobs.Register(slug, queueSuffix, kind, fn)
	if err != nil {
		return func() {}, "", err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.jobs.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, queue, nil
}

// RegisterUISlot registers a dynamic UI slot contribution for GET /api/v1/extensions/ui-manifest.
func (s *Scope) RegisterUISlot(slot extsdk.UISlotContribution) extsdk.Disposer {
	disp, err := s.RegisterUISlotE(slot)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterUISlotE is like RegisterUISlot but returns any validation error directly.
func (s *Scope) RegisterUISlotE(slot extsdk.UISlotContribution) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.ui.Register(s.pluginSlug, slot)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.ui.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterSearchProvider registers a federated SearchProvider on the Container's lock-free
// SearchRegistry and removes it automatically when this Scope disposes.
func (s *Scope) RegisterSearchProvider(p extsdk.SearchProvider, opts ...SearchOption) extsdk.Disposer {
	disp, err := s.RegisterSearchProviderE(p, opts...)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterSearchProviderE is like RegisterSearchProvider but returns any validation or conflict error.
func (s *Scope) RegisterSearchProviderE(p extsdk.SearchProvider, opts ...SearchOption) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.search.Register(s.pluginSlug, p, opts...)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.search.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterResolver registers an fdb:// ResourceResolver for the given provider keys in the
// Container's O(1) lock-free ResolverRegistry and removes it automatically on Scope.Dispose.
func (s *Scope) RegisterResolver(providers []string, r extsdk.ResourceResolver) extsdk.Disposer {
	disp, err := s.RegisterResolverE(providers, r)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterResolverE is like RegisterResolver but returns any validation error directly.
func (s *Scope) RegisterResolverE(providers []string, r extsdk.ResourceResolver) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.resolvers.Register(s.pluginSlug, providers, r)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.resolvers.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterScheduler launches a named periodic background job bound to this Scope's lifetime.
// Disposing the Scope cancels the job context and blocks until its goroutine exits (zero leaks).
func (s *Scope) RegisterScheduler(spec ScheduledJobSpec, fn ScheduledJobFunc) extsdk.Disposer {
	disp, err := s.RegisterSchedulerE(spec, fn)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterSchedulerE is like RegisterScheduler but returns any validation or conflict error.
func (s *Scope) RegisterSchedulerE(spec ScheduledJobSpec, fn ScheduledJobFunc) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.schedulers.Register(s.ctx, s.pluginSlug, spec, fn)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.schedulers.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterMetricProvider registers an optional dashboard MetricProvider bound to this Scope.
func (s *Scope) RegisterMetricProvider(p MetricProvider) extsdk.Disposer {
	disp, err := s.RegisterMetricProviderE(p)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterMetricProviderE is like RegisterMetricProvider but returns any error directly.
func (s *Scope) RegisterMetricProviderE(p MetricProvider) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.metrics.Register(s.pluginSlug, p)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.metrics.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// Dispose recursively disposes all forked child Scopes (in LIFO order), executes this
// Scope's disposers stack in strict LIFO order, and cancels the Scope context.
// Calling Dispose multiple times is safe and idempotent.
func (s *Scope) Dispose(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}

	s.mu.Lock()
	if s.disposed {
		s.mu.Unlock()
		return nil
	}
	s.disposed = true
	parent := s.parent
	s.parent = nil

	children := make([]*Scope, 0, len(s.childOrd))
	for i := len(s.childOrd) - 1; i >= 0; i-- {
		ch := s.childOrd[i]
		if _, ok := s.children[ch]; ok {
			children = append(children, ch)
		}
	}
	s.children = nil
	s.childOrd = nil

	disposers := s.disposers
	s.disposers = nil
	s.mu.Unlock()

	if parent != nil {
		parent.detachChild(s)
	}

	var errs []error
	// 1. Recursively dispose children first (reverse creation order).
	for _, ch := range children {
		if err := ch.Dispose(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	// 2. Execute registered disposers in strict LIFO order.
	for i := len(disposers) - 1; i >= 0; i-- {
		if err := disposers[i](ctx); err != nil {
			errs = append(errs, err)
		}
	}
	// 3. Cancel scope context so any background goroutines watching s.Context().Done() exit cleanly.
	s.cancel()

	return errors.Join(errs...)
}

func (s *Scope) detachChild(child *Scope) {
	s.mu.Lock()
	if s.children != nil {
		delete(s.children, child)
	}
	s.mu.Unlock()
}

// --- Go 1.26 Generic Capability Provide / Inject / Lookup ---

type capProviderEntry struct {
	id         uint64
	tokenKey   string
	pluginSlug string
	val        any
	// child scopes created for Inject watchers bound to this provider's lifetime.
	boundScopes []*Scope
}

type capWatcherEntry struct {
	id         uint64
	tokenKey   string
	ownerScope *Scope
	onProvide  func(child *Scope, val any) error
	// child scopes created by this watcher across all matching providers.
	boundScopes map[uint64]*Scope // providerID -> childScope
}

// Provide publishes a strongly typed capability implementation under Token[T] bound
// to Scope s. Any active Inject[T] watchers are immediately notified in forked child scopes.
// Disposing s (or invoking the returned Disposer) removes the provider and automatically
// disposes all watcher child scopes bound to this provider (without harming unrelated plugins).
func Provide[T any](s *Scope, tok Token[T], impl T) extsdk.Disposer {
	if s == nil || s.container == nil {
		return func() {}
	}
	c := s.container
	key := tok.Key()

	c.capMu.Lock()
	c.nextCapID++
	provID := c.nextCapID
	prov := &capProviderEntry{
		id:         provID,
		tokenKey:   key,
		pluginSlug: s.pluginSlug,
		val:        impl,
	}
	c.capProviders[key] = append(c.capProviders[key], prov)

	watchers := make([]*capWatcherEntry, len(c.capWatchers[key]))
	copy(watchers, c.capWatchers[key])
	c.capMu.Unlock()

	// Notify existing watchers outside capMu.
	for _, w := range watchers {
		if w.ownerScope.Disposed() {
			continue
		}
		child := w.ownerScope.Fork("inject:"+key, w.ownerScope.level)
		c.capMu.Lock()
		prov.boundScopes = append(prov.boundScopes, child)
		if w.boundScopes != nil {
			w.boundScopes[provID] = child
		}
		c.capMu.Unlock()

		if err := w.onProvide(child, impl); err != nil {
			_ = child.Dispose(context.Background())
		}
	}

	var once sync.Once
	dispose := func() {
		once.Do(func() {
			var toDispose []*Scope
			c.capMu.Lock()
			list := c.capProviders[key]
			for i, p := range list {
				if p.id == provID {
					toDispose = p.boundScopes
					p.boundScopes = nil
					c.capProviders[key] = append(list[:i], list[i+1:]...)
					break
				}
			}
			for _, w := range c.capWatchers[key] {
				if w.boundScopes != nil {
					delete(w.boundScopes, provID)
				}
			}
			c.capMu.Unlock()

			for i := len(toDispose) - 1; i >= 0; i-- {
				_ = toDispose[i].Dispose(context.Background())
			}
		})
	}

	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose
}

// Inject subscribes Scope s to optional or dynamic capability Token[T] (Cordis ctx.inject).
// Whenever a matching provider is already active or hot-plugged later, Inject forks a child
// Scope and invokes fn(child, svc). When either s is disposed OR the provider is hot-unplugged,
// child is automatically disposed cleanly while s itself keeps running!
func Inject[T any](s *Scope, tok Token[T], fn func(child *Scope, svc T) error) extsdk.Disposer {
	if s == nil || s.container == nil || fn == nil {
		return func() {}
	}
	c := s.container
	key := tok.Key()

	wrapped := func(child *Scope, val any) error {
		typed, ok := val.(T)
		if !ok {
			return errors.New("runtime: capability token type mismatch")
		}
		return fn(child, typed)
	}

	c.capMu.Lock()
	c.nextCapID++
	watchID := c.nextCapID
	watcher := &capWatcherEntry{
		id:          watchID,
		tokenKey:    key,
		ownerScope:  s,
		onProvide:   wrapped,
		boundScopes: make(map[uint64]*Scope),
	}
	c.capWatchers[key] = append(c.capWatchers[key], watcher)

	existing := make([]*capProviderEntry, len(c.capProviders[key]))
	copy(existing, c.capProviders[key])
	c.capMu.Unlock()

	for _, prov := range existing {
		if s.Disposed() {
			break
		}
		child := s.Fork("inject:"+key, s.level)
		c.capMu.Lock()
		prov.boundScopes = append(prov.boundScopes, child)
		watcher.boundScopes[prov.id] = child
		c.capMu.Unlock()

		if err := wrapped(child, prov.val); err != nil {
			_ = child.Dispose(context.Background())
		}
	}

	var once sync.Once
	dispose := func() {
		once.Do(func() {
			var toDispose []*Scope
			c.capMu.Lock()
			list := c.capWatchers[key]
			for i, w := range list {
				if w.id == watchID {
					for _, sc := range w.boundScopes {
						toDispose = append(toDispose, sc)
					}
					w.boundScopes = nil
					c.capWatchers[key] = append(list[:i], list[i+1:]...)
					break
				}
			}
			c.capMu.Unlock()

			for _, sc := range toDispose {
				_ = sc.Dispose(context.Background())
			}
		})
	}

	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose
}

// Lookup returns all currently provided implementations for Token[T] without reflection.
func Lookup[T any](c *Container, tok Token[T]) []T {
	if c == nil {
		return nil
	}
	key := tok.Key()
	c.capMu.RLock()
	entries := c.capProviders[key]
	out := make([]T, 0, len(entries))
	for _, e := range entries {
		if v, ok := e.val.(T); ok {
			out = append(out, v)
		}
	}
	c.capMu.RUnlock()
	return out
}

// LookupOne returns the first active implementation of Token[T], if any.
func LookupOne[T any](c *Container, tok Token[T]) (T, bool) {
	var zero T
	if c == nil {
		return zero, false
	}
	key := tok.Key()
	c.capMu.RLock()
	defer c.capMu.RUnlock()
	for _, e := range c.capProviders[key] {
		if v, ok := e.val.(T); ok {
			return v, true
		}
	}
	return zero, false
}
