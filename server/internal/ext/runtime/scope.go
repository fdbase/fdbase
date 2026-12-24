package runtime

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrReservedToken is returned when a non-host plugin scope attempts to provide a host-reserved fdb.* capability token.
	ErrReservedToken = errors.New("runtime: capability token namespace reserved for host scope")
)

func isReservedTokenID(id string) bool {
	norm := strings.ToLower(strings.TrimSpace(id))
	return norm == "fdb" || strings.HasPrefix(norm, "fdb.")
}

func mergeRequiredScopes(base, extra []string) []string {
	if len(extra) == 0 {
		return base
	}
	seen := make(map[string]struct{}, len(base)+len(extra))
	out := make([]string, 0, len(base)+len(extra))
	for _, s := range base {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; !dup {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	for _, s := range extra {
		if s == "" {
			continue
		}
		if _, dup := seen[s]; !dup {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

func runDisposerSafe(ctx context.Context, fn func(context.Context) error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("runtime: disposer panicked: %v", r)
		}
	}()
	return fn(ctx)
}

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
	manifest   *extsdk.ManifestV2

	mu        sync.Mutex
	parent    *Scope
	children  map[*Scope]*list.Element
	childOrd  *list.List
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
		children:   make(map[*Scope]*list.Element),
		childOrd:   list.New(),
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

// ActiveChildCount returns the number of currently active (non-disposed) direct child Scopes.
func (s *Scope) ActiveChildCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.childOrd == nil {
		return 0
	}
	return s.childOrd.Len()
}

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
	return s.forkWithSlug(name, s.pluginSlug, level, s.manifest)
}

// ForkPlugin creates a child Scope bound to a concrete pluginSlug and optional ManifestV2 policy.
// Only host scopes (s.pluginSlug == "") may assign or change pluginSlug/manifest; if s is already
// plugin-bound, the child inherits s.pluginSlug and s.manifest unconditionally so plugins cannot
// escape containment via ForkPlugin.
func (s *Scope) ForkPlugin(name, pluginSlug string, level extsdk.ScopeLevel, manifest *extsdk.ManifestV2) *Scope {
	if s.pluginSlug != "" {
		return s.forkWithSlug(name, s.pluginSlug, level, s.manifest)
	}
	return s.forkWithSlug(name, pluginSlug, level, manifest)
}

func (s *Scope) forkWithSlug(name, pluginSlug string, level extsdk.ScopeLevel, manifest *extsdk.ManifestV2) *Scope {
	if level == "" {
		level = extsdk.ScopeLevelSession
	}
	child := newScope(s.ctx, s, name, pluginSlug, level, s.kernel, s.container)
	child.manifest = manifest

	s.mu.Lock()
	if s.disposed {
		s.mu.Unlock()
		_ = child.Dispose(context.Background())
		return child
	}
	if s.childOrd == nil {
		s.childOrd = list.New()
	}
	s.children[child] = s.childOrd.PushBack(child)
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
		_ = runDisposerSafe(context.Background(), fn)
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
	requiredRole := ""
	if s.manifest != nil {
		requiredRole = strings.TrimSpace(s.manifest.Permissions.RequiredRole)
		spec.RequiredScopes = mergeRequiredScopes(spec.RequiredScopes, s.manifest.Permissions.Scopes)
	}
	id, err := s.container.tools.RegisterWithPolicy(s.pluginSlug, spec, requiredRole, fn)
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
	disp, err := s.OnEventE(pattern, fn)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// OnEventE is like OnEvent but returns any namespace or manifest policy error directly.
func (s *Scope) OnEventE(pattern string, fn extsdk.EventHandlerFunc) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	if fn == nil || strings.TrimSpace(pattern) == "" {
		return func() {}, errors.New("runtime: event handler and pattern are required")
	}
	if s.pluginSlug != "" && s.manifest != nil {
		allowed := false
		if s.manifest.Events != nil {
			for _, decl := range s.manifest.Events.Subscribes {
				if decl == pattern {
					allowed = true
					break
				}
			}
		}
		if !allowed {
			return func() {}, fmt.Errorf("%w: plugin %q did not declare event subscription %q in manifest", ErrEventForbidden, s.pluginSlug, pattern)
		}
	}
	id, err := s.container.events.SubscribeE(s.pluginSlug, pattern, fn)
	if err != nil {
		return func() {}, err
	}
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
	return dispose, nil
}

// PublishEvent validates and publishes a CloudEvents v1.0 DomainEvent on the Container's EventBus.
func (s *Scope) PublishEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s.container == nil {
		return errors.New("runtime: scope has no container")
	}
	if s.pluginSlug != "" && evt != nil {
		if IsReservedEventPattern(evt.Type) {
			return fmt.Errorf("%w: plugin %q cannot publish reserved event %q", ErrEventForbidden, s.pluginSlug, evt.Type)
		}
		if s.manifest != nil {
			allowed := false
			if s.manifest.Events != nil {
				for _, decl := range s.manifest.Events.Emits {
					if decl == evt.Type {
						allowed = true
						break
					}
					if strings.HasSuffix(decl, ".*") {
						prefix := strings.TrimSuffix(decl, "*")
						if strings.HasPrefix(evt.Type, prefix) && len(evt.Type) > len(prefix) {
							allowed = true
							break
						}
					}
				}
			}
			if !allowed {
				return fmt.Errorf("%w: plugin %q did not declare event emission %q in manifest", ErrEventForbidden, s.pluginSlug, evt.Type)
			}
		}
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
	if s.manifest != nil {
		if reqRole := strings.TrimSpace(s.manifest.Permissions.RequiredRole); reqRole != "" {
			if slot.RequiredRole == "" || !(extsdk.Principal{Role: slot.RequiredRole}).HasMinRole(reqRole) {
				slot.RequiredRole = reqRole
			}
		}
		slot.RequiredScopes = mergeRequiredScopes(slot.RequiredScopes, s.manifest.Permissions.Scopes)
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
	disposeCtx := func(dCtx context.Context) error {
		var uErr error
		once.Do(func() {
			uErr = s.container.schedulers.UnregisterContext(dCtx, id)
		})
		return uErr
	}
	s.Defer(func(dCtx context.Context) error {
		return disposeCtx(dCtx)
	})
	return func() { _ = disposeCtx(context.Background()) }, nil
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

// RegisterApprovalHook registers a first-class HITL ApprovalHook on the Container's
// lock-free ApprovalHookRegistry and removes it automatically on Scope.Dispose.
func (s *Scope) RegisterApprovalHook(h extsdk.ApprovalHook) extsdk.Disposer {
	disp, err := s.RegisterApprovalHookE(h)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterApprovalHookE is like RegisterApprovalHook but returns any validation error directly.
func (s *Scope) RegisterApprovalHookE(h extsdk.ApprovalHook) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.approvalHooks.Register(s.pluginSlug, h)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.approvalHooks.Unregister(id)
		})
	}
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})
	return dispose, nil
}

// RegisterSpaceDeleteHook registers a first-class SpaceDeleteHook on the Container's
// lock-free SpaceDeleteHookRegistry and removes it automatically on Scope.Dispose.
func (s *Scope) RegisterSpaceDeleteHook(h extsdk.SpaceDeleteHook) extsdk.Disposer {
	disp, err := s.RegisterSpaceDeleteHookE(h)
	if err != nil {
		s.recordErr(err)
	}
	return disp
}

// RegisterSpaceDeleteHookE is like RegisterSpaceDeleteHook but returns any validation or conflict error directly.
func (s *Scope) RegisterSpaceDeleteHookE(h extsdk.SpaceDeleteHook) (extsdk.Disposer, error) {
	if s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	id, err := s.container.spaceDeleteHooks.Register(s.pluginSlug, h)
	if err != nil {
		return func() {}, err
	}
	var once sync.Once
	dispose := func() {
		once.Do(func() {
			s.container.spaceDeleteHooks.Unregister(id)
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

	var children []*Scope
	if s.childOrd != nil && s.childOrd.Len() > 0 {
		children = make([]*Scope, 0, s.childOrd.Len())
		for e := s.childOrd.Back(); e != nil; e = e.Prev() {
			if ch, ok := e.Value.(*Scope); ok && ch != nil {
				children = append(children, ch)
			}
			e.Value = nil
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
	// Always cancel scope context even if a child scope or disposer panics.
	defer s.cancel()

	var errs []error
	// 1. Recursively dispose children first (reverse creation order).
	for _, ch := range children {
		child := ch
		if err := runDisposerSafe(ctx, func(dCtx context.Context) error {
			return child.Dispose(dCtx)
		}); err != nil {
			errs = append(errs, err)
		}
	}
	// 2. Execute registered disposers in strict LIFO order with per-disposer panic isolation.
	for i := len(disposers) - 1; i >= 0; i-- {
		if err := runDisposerSafe(ctx, disposers[i]); err != nil {
			errs = append(errs, err)
		}
	}

	return errors.Join(errs...)
}

func (s *Scope) detachChild(child *Scope) {
	s.mu.Lock()
	if s.children != nil {
		if elem, ok := s.children[child]; ok {
			delete(s.children, child)
			if s.childOrd != nil {
				s.childOrd.Remove(elem)
			}
			elem.Value = nil
		}
	}
	s.mu.Unlock()
}

// --- Go 1.26 Generic Capability Provide / Inject / Lookup ---

type capProviderEntry struct {
	id         uint64
	tokenKey   capTokenKey
	pluginSlug string
	ownerScope *Scope
	val        any
	alive      bool
	// child scopes created for Inject watchers bound to this provider's lifetime (watcherID -> childScope).
	boundScopes map[uint64]*Scope
}

type capWatcherEntry struct {
	id         uint64
	tokenKey   capTokenKey
	ownerScope *Scope
	onProvide  func(child *Scope, val any) error
	alive      bool
	// child scopes created by this watcher across all matching providers (providerID -> childScope).
	// A nil value reserves the slot while Fork is in flight to prevent double invocation.
	boundScopes map[uint64]*Scope
}

func bindProviderWatcher(c *Container, prov *capProviderEntry, w *capWatcherEntry) {
	if c == nil || prov == nil || w == nil {
		return
	}
	if prov.ownerScope == nil || w.ownerScope == nil {
		return
	}

	c.capMu.Lock()
	if !prov.alive || !w.alive || w.boundScopes == nil || prov.boundScopes == nil {
		c.capMu.Unlock()
		return
	}
	if _, already := w.boundScopes[prov.id]; already {
		c.capMu.Unlock()
		return
	}
	// Reserve binding slot under capMu so concurrent Provide/Inject can never double-invoke onProvide.
	w.boundScopes[prov.id] = nil
	c.capMu.Unlock()

	if prov.ownerScope.Disposed() || w.ownerScope.Disposed() {
		c.capMu.Lock()
		if w.boundScopes != nil && w.boundScopes[prov.id] == nil {
			delete(w.boundScopes, prov.id)
		}
		c.capMu.Unlock()
		return
	}

	child := w.ownerScope.Fork("inject:"+prov.tokenKey.String(), w.ownerScope.level)

	c.capMu.Lock()
	if !prov.alive || !w.alive || w.boundScopes == nil || prov.boundScopes == nil || prov.ownerScope.Disposed() || w.ownerScope.Disposed() {
		if w.boundScopes != nil && w.boundScopes[prov.id] == nil {
			delete(w.boundScopes, prov.id)
		}
		c.capMu.Unlock()
		_ = child.Dispose(context.Background())
		return
	}
	prov.boundScopes[w.id] = child
	w.boundScopes[prov.id] = child
	c.capMu.Unlock()

	err := invokeOnProvideSafe(w.onProvide, child, prov.val)
	if err != nil {
		c.capMu.Lock()
		if prov.boundScopes != nil && prov.boundScopes[w.id] == child {
			delete(prov.boundScopes, w.id)
		}
		if w.boundScopes != nil && w.boundScopes[prov.id] == child {
			delete(w.boundScopes, prov.id)
		}
		c.capMu.Unlock()
		_ = child.Dispose(context.Background())
	}
}

func invokeOnProvideSafe(fn func(child *Scope, val any) error, child *Scope, val any) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("runtime: inject callback panicked: %v", r)
		}
	}()
	return fn(child, val)
}

// Provide publishes a strongly typed capability implementation under Token[T] bound
// to Scope s. Any active Inject[T] watchers are immediately notified in forked child scopes.
// Disposing s (or invoking the returned Disposer) removes the provider and automatically
// disposes all watcher child scopes bound to this provider (without harming unrelated plugins).
func Provide[T any](s *Scope, tok Token[T], impl T) extsdk.Disposer {
	disp, err := ProvideE(s, tok, impl)
	if err != nil && s != nil {
		s.recordErr(err)
	}
	return disp
}

type capTokenKey struct {
	id      string
	version string
}

func (k capTokenKey) String() string {
	return k.id + "@" + k.version
}

func tokenMapKey[T any](tok Token[T]) capTokenKey {
	v := tok.Version
	if v == "" {
		v = "v2"
	}
	return capTokenKey{id: tok.ID, version: v}
}

func (c *Container) rebuildCapSnapLocked() {
	snap := make(map[capTokenKey][]*capProviderEntry, len(c.capProviders))
	for k, list := range c.capProviders {
		if len(list) == 0 {
			continue
		}
		cp := make([]*capProviderEntry, len(list))
		copy(cp, list)
		snap[k] = cp
	}
	c.capSnap.Store(&snap)
}

// ProvideE is like Provide but returns any namespace reservation error directly.
func ProvideE[T any](s *Scope, tok Token[T], impl T) (extsdk.Disposer, error) {
	if s == nil || s.container == nil {
		return func() {}, errors.New("runtime: scope has no container")
	}
	if s.pluginSlug != "" && isReservedTokenID(tok.ID) {
		return func() {}, fmt.Errorf("%w: plugin %q cannot provide %q", ErrReservedToken, s.pluginSlug, tok.ID)
	}
	if s.Disposed() {
		return func() {}, nil
	}

	c := s.container
	key := tokenMapKey(tok)

	c.capMu.Lock()
	c.nextCapID++
	provID := c.nextCapID
	prov := &capProviderEntry{
		id:          provID,
		tokenKey:    key,
		pluginSlug:  s.pluginSlug,
		ownerScope:  s,
		val:         impl,
		alive:       true,
		boundScopes: make(map[uint64]*Scope),
	}
	c.capProviders[key] = append(c.capProviders[key], prov)
	c.rebuildCapSnapLocked()

	watchers := make([]*capWatcherEntry, len(c.capWatchers[key]))
	copy(watchers, c.capWatchers[key])
	c.capMu.Unlock()

	var once sync.Once
	dispose := func() {
		once.Do(func() {
			var toDispose []*Scope
			c.capMu.Lock()
			prov.alive = false
			list := c.capProviders[key]
			for i, p := range list {
				if p.id == provID {
					c.capProviders[key] = append(list[:i], list[i+1:]...)
					break
				}
			}
			c.rebuildCapSnapLocked()
			for _, sc := range prov.boundScopes {
				if sc != nil {
					toDispose = append(toDispose, sc)
				}
			}
			prov.boundScopes = nil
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

	// Register Defer BEFORE notifying watchers so concurrent Dispose or panicking callbacks never leak prov.
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})

	// Notify existing watchers outside capMu with liveness/dedup checks and panic isolation.
	for _, w := range watchers {
		bindProviderWatcher(c, prov, w)
	}

	return dispose, nil
}

// Inject subscribes Scope s to optional or dynamic capability Token[T] (Cordis ctx.inject).
// Whenever a matching provider is already active or hot-plugged later, Inject forks a child
// Scope and invokes fn(child, svc). When either s is disposed OR the provider is hot-unplugged,
// child is automatically disposed cleanly while s itself keeps running!
func Inject[T any](s *Scope, tok Token[T], fn func(child *Scope, svc T) error) extsdk.Disposer {
	if s == nil || s.container == nil || fn == nil || s.Disposed() {
		return func() {}
	}
	c := s.container
	key := tokenMapKey(tok)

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
		alive:       true,
		boundScopes: make(map[uint64]*Scope),
	}
	c.capWatchers[key] = append(c.capWatchers[key], watcher)

	existing := make([]*capProviderEntry, len(c.capProviders[key]))
	copy(existing, c.capProviders[key])
	c.capMu.Unlock()

	var once sync.Once
	dispose := func() {
		once.Do(func() {
			var toDispose []*Scope
			c.capMu.Lock()
			watcher.alive = false
			list := c.capWatchers[key]
			for i, w := range list {
				if w.id == watchID {
					c.capWatchers[key] = append(list[:i], list[i+1:]...)
					break
				}
			}
			for _, sc := range watcher.boundScopes {
				if sc != nil {
					toDispose = append(toDispose, sc)
				}
			}
			watcher.boundScopes = nil
			for _, p := range c.capProviders[key] {
				if p.boundScopes != nil {
					delete(p.boundScopes, watchID)
				}
			}
			c.capMu.Unlock()

			for _, sc := range toDispose {
				_ = sc.Dispose(context.Background())
			}
		})
	}

	// Register Defer BEFORE notifying existing providers so concurrent Dispose or panicking callbacks never leak watcher.
	s.Defer(func(context.Context) error {
		dispose()
		return nil
	})

	for _, prov := range existing {
		bindProviderWatcher(c, prov, watcher)
	}

	return dispose
}

// Lookup returns all currently provided implementations for Token[T] without reflection or locks.
func Lookup[T any](c *Container, tok Token[T]) []T {
	if c == nil {
		return nil
	}
	snapPtr := c.capSnap.Load()
	if snapPtr == nil {
		return nil
	}
	entries := (*snapPtr)[tokenMapKey(tok)]
	out := make([]T, 0, len(entries))
	for _, e := range entries {
		if v, ok := e.val.(T); ok {
			out = append(out, v)
		}
	}
	return out
}

// LookupOne returns the first active implementation of Token[T], if any, lock-free.
func LookupOne[T any](c *Container, tok Token[T]) (T, bool) {
	var zero T
	if c == nil {
		return zero, false
	}
	snapPtr := c.capSnap.Load()
	if snapPtr == nil {
		return zero, false
	}
	for _, e := range (*snapPtr)[tokenMapKey(tok)] {
		if v, ok := e.val.(T); ok {
			return v, true
		}
	}
	return zero, false
}
