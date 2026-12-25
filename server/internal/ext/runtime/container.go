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

	"go.yaml.in/yaml/v3"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrDuplicatePlugin is returned when registering a plugin with an already-registered slug or ID.
	ErrDuplicatePlugin = errors.New("runtime: duplicate plugin")
	// ErrPluginNotFound is returned when activating/deactivating an unknown plugin slug.
	ErrPluginNotFound = errors.New("runtime: plugin not found")
	// ErrMissingDependency is returned when a required capability or plugin cannot be satisfied.
	ErrMissingDependency = errors.New("runtime: missing required dependency")
	// ErrCyclicDependency is returned when Kahn topological sort detects a dependency cycle.
	ErrCyclicDependency = errors.New("runtime: cyclic plugin dependency detected")
	// ErrMissingPGCapability is returned when an enabled plugin requires an unavailable PG capability.
	ErrMissingPGCapability = errors.New("runtime: missing required PostgreSQL capability")
)

// Plugin is the Go in-process Cordis plugin contract with direct access to typed *Scope
// (supporting generic Provide[T], Inject[T], and Fork).
type Plugin interface {
	Manifest() extsdk.ManifestV2
	Apply(s *Scope) error
}

type sdkPluginAdapter struct {
	p extsdk.Plugin
}

func (a sdkPluginAdapter) Manifest() extsdk.ManifestV2 { return a.p.ManifestV2() }
func (a sdkPluginAdapter) Apply(s *Scope) error        { return a.p.Apply(s) }

// FromSDKPlugin adapts a public extsdk.Plugin into a runtime.Plugin.
func FromSDKPlugin(p extsdk.Plugin) Plugin {
	return sdkPluginAdapter{p: p}
}

type pluginRecord struct {
	plugin   Plugin
	manifest extsdk.ManifestV2
}

type activePlugin struct {
	slug     string
	manifest extsdk.ManifestV2
	scope    *Scope
}

// ContainerOption configures a Cordis Container.
type ContainerOption func(*Container)

// WithKernelFacade sets the security KernelFacade exposed to all plugin Scopes.
func WithKernelFacade(k KernelFacade) ContainerOption {
	return func(c *Container) { c.kernel = k }
}

// WithJobBackend wires the persistent background job backend into the Container's JobRegistry.
func WithJobBackend(b JobBackend) ContainerOption {
	return func(c *Container) { c.jobs = NewJobRegistry(b) }
}

// WithPGCapabilities declares the detected PostgreSQL capabilities (e.g. "pg.extension:vector").
func WithPGCapabilities(caps ...string) ContainerOption {
	return func(c *Container) {
		for _, capName := range caps {
			if capName != "" {
				c.pgCapabilities[capName] = true
			}
		}
	}
}

// WithDriverEventBus bidirectionally bridges the Container's Cordis EventBus with a platform
// drivers.EventBus for the lifetime of the Container (automatically torn down on Shutdown).
func WithDriverEventBus(bus drivers.EventBus) ContainerOption {
	return func(c *Container) { c.driverBus = bus }
}

// Container is the FDBase Cordis plugin runtime orchestrating capability tokens,
// DAG topological activation, optional hot-plug injection, dependency cascade draining,
// dynamic routing, unified O(1) tools, CloudEvents, namespaced jobs, and UI manifests.
type Container struct {
	kernel           KernelFacade
	driverBus        drivers.EventBus
	root             *Scope
	router           *DynamicRouter
	tools            *ToolRegistry
	search           *SearchRegistry
	resolvers        *ResolverRegistry
	schedulers       *SchedulerRegistry
	metrics          *DashboardMetricRegistry
	events           *EventBus
	jobs             *JobRegistry
	ui               *UISlotRegistry
	approvalHooks    *ApprovalHookRegistry
	spaceDeleteHooks *SpaceDeleteHookRegistry

	capMu        sync.RWMutex
	nextCapID    uint64
	capProviders map[capTokenKey][]*capProviderEntry
	capWatchers  map[capTokenKey][]*capWatcherEntry
	capSnap      atomic.Pointer[map[capTokenKey][]*capProviderEntry]

	mu             sync.RWMutex
	pgCapabilities map[string]bool
	plugins        map[string]*pluginRecord // slug -> record
	byID           map[string]string        // manifest.ID -> slug
	active         map[string]*activePlugin // slug -> active
	inFlight       map[string]chan struct{} // slug -> done channel for in-flight ActivatePlugin/DeactivatePlugin
	bootOrder      []string
	pluginConfigs  map[string]map[string]any
}

// NewContainer creates a ready-to-use Cordis Container.
func NewContainer(opts ...ContainerOption) *Container {
	c := &Container{
		router:           NewDynamicRouter(),
		tools:            NewToolRegistry(),
		search:           NewSearchRegistry(),
		resolvers:        NewResolverRegistry(),
		schedulers:       NewSchedulerRegistry(),
		metrics:          NewDashboardMetricRegistry(),
		events:           NewEventBus(),
		jobs:             NewJobRegistry(nil),
		ui:               NewUISlotRegistry(),
		approvalHooks:    NewApprovalHookRegistry(),
		spaceDeleteHooks: NewSpaceDeleteHookRegistry(),
		capProviders:     make(map[capTokenKey][]*capProviderEntry),
		capWatchers:      make(map[capTokenKey][]*capWatcherEntry),
		pgCapabilities:   make(map[string]bool),
		plugins:          make(map[string]*pluginRecord),
		byID:             make(map[string]string),
		active:           make(map[string]*activePlugin),
		inFlight:         make(map[string]chan struct{}),
		pluginConfigs:    make(map[string]map[string]any),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(c)
		}
	}
	c.root = newScope(context.Background(), nil, "host", "", extsdk.ScopeLevelHost, c.kernel, c)
	if c.driverBus != nil {
		if br, err := c.events.BridgeDriverBus(c.driverBus); err == nil && br != nil {
			c.root.Defer(func(context.Context) error { return br.Close() })
		}
	}
	emptyCapSnap := make(map[capTokenKey][]*capProviderEntry)
	c.capSnap.Store(&emptyCapSnap)
	return c
}

// RootScope returns the top-level host Scope.
func (c *Container) RootScope() *Scope { return c.root }

// Router returns the dynamic lock-free HTTP prefix router.
func (c *Container) Router() *DynamicRouter { return c.router }

// Tools returns the unified O(1) Agent + MCP ToolRegistry.
func (c *Container) Tools() *ToolRegistry { return c.tools }

// Search returns the lock-free federated SearchRegistry.
func (c *Container) Search() *SearchRegistry { return c.search }

// Resolvers returns the lock-free O(1) fdb:// ResolverRegistry.
func (c *Container) Resolvers() *ResolverRegistry { return c.resolvers }

// Schedulers returns the Scope-bound periodic SchedulerRegistry.
func (c *Container) Schedulers() *SchedulerRegistry { return c.schedulers }

// Metrics returns the lock-free optional DashboardMetricRegistry.
func (c *Container) Metrics() *DashboardMetricRegistry { return c.metrics }

// Events returns the in-process CloudEvents v1.0 EventBus.
func (c *Container) Events() *EventBus { return c.events }

// Jobs returns the namespaced plugin JobRegistry.
func (c *Container) Jobs() *JobRegistry { return c.jobs }

// ApprovalHooks returns the lock-free first-class ApprovalHookRegistry.
func (c *Container) ApprovalHooks() *ApprovalHookRegistry { return c.approvalHooks }

// SpaceDeleteHooks returns the lock-free first-class SpaceDeleteHookRegistry.
func (c *Container) SpaceDeleteHooks() *SpaceDeleteHookRegistry { return c.spaceDeleteHooks }

// UIManifest builds the RBAC/scope-filtered UI slot manifest with a deterministic SHA-256 ETag.
func (c *Container) UIManifest(ctx context.Context, principal extsdk.Principal) UIManifest {
	return c.ui.Build(ctx, principal)
}

// UIManifestVersion returns the current live UI manifest version.
func (c *Container) UIManifestVersion() uint64 {
	if c == nil || c.ui == nil {
		return 0
	}
	return c.ui.Version()
}

// BumpUIManifestVersion invalidates UI manifest ETag caches immediately.
func (c *Container) BumpUIManifestVersion() uint64 {
	if c == nil || c.ui == nil {
		return 0
	}
	return c.ui.BumpVersion()
}

// SubscribeUIManifestChanges subscribes to live ui_manifest_changed notifications.
func (c *Container) SubscribeUIManifestChanges() (<-chan UIManifestChangeEvent, func()) {
	if c == nil || c.ui == nil {
		ch := make(chan UIManifestChangeEvent)
		close(ch)
		return ch, func() {}
	}
	return c.ui.Subscribe()
}

// NotifyUIManifestChanged bumps the UI manifest version, broadcasts to SSE subscribers,
// and publishes an ext.ui_manifest.changed CloudEvent on the container event bus.
func (c *Container) NotifyUIManifestChanged(ctx context.Context, slug string, enabled bool, reason string) UIManifestChangeEvent {
	ev := UIManifestChangeEvent{
		Slug:      strings.TrimSpace(slug),
		Enabled:   enabled,
		Reason:    strings.TrimSpace(reason),
		Timestamp: time.Now().UTC(),
	}
	if c == nil || c.ui == nil {
		return ev
	}
	ev.Version = c.ui.BumpVersion()
	c.ui.NotifyChange(ev)
	if c.root != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		id := fmt.Sprintf("uimanifest-%d-%d", ev.Version, ev.Timestamp.UnixNano())
		if domainEvt, err := extsdk.NewDomainEvent(id, EventUIManifestChanged, "fdbase/ext/runtime", "", "", "", ev); err == nil {
			_ = c.root.PublishEvent(ctx, domainEvt)
		}
	}
	return ev
}

// SetPGCapabilities replaces the detected PostgreSQL capabilities set (e.g., "pg.extension:vector").
func (c *Container) SetPGCapabilities(caps ...string) {
	c.mu.Lock()
	c.pgCapabilities = make(map[string]bool, len(caps))
	for _, capName := range caps {
		if capName != "" {
			c.pgCapabilities[capName] = true
		}
	}
	c.mu.Unlock()
}

// HasPGCapability reports whether the host PostgreSQL instance advertises capName.
func (c *Container) HasPGCapability(capName string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.pgCapabilities[capName]
}

// PluginConfig returns the resolved patch configuration map for slug, if any.
func (c *Container) PluginConfig(slug string) map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()
	cfg := c.pluginConfigs[slug]
	if cfg == nil {
		return nil
	}
	cp := make(map[string]any, len(cfg))
	for k, v := range cfg {
		cp[k] = v
	}
	return cp
}

// Register registers a Plugin definition without activating it yet.
func (c *Container) Register(p Plugin) error {
	if p == nil {
		return errors.New("runtime: cannot register nil plugin")
	}
	m := p.Manifest()
	if err := m.Validate(); err != nil {
		return fmt.Errorf("runtime: invalid manifest for %q: %w", m.Slug, err)
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	if _, exists := c.plugins[m.Slug]; exists {
		return fmt.Errorf("%w: slug %q", ErrDuplicatePlugin, m.Slug)
	}
	if existingSlug, exists := c.byID[m.ID]; exists {
		return fmt.Errorf("%w: id %q (owned by %q)", ErrDuplicatePlugin, m.ID, existingSlug)
	}
	c.plugins[m.Slug] = &pluginRecord{plugin: p, manifest: m}
	c.byID[m.ID] = m.Slug
	return nil
}

// RegisterSDKPlugin validates and registers a public extsdk.Plugin.
func (c *Container) RegisterSDKPlugin(p extsdk.Plugin) error {
	if p == nil {
		return errors.New("runtime: cannot register nil sdk plugin")
	}
	return c.Register(FromSDKPlugin(p))
}

// Unregister removes an inactive plugin registration so it can be re-registered or re-mounted.
func (c *Container) Unregister(slug string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, busy := c.inFlight[slug]; busy {
		return fmt.Errorf("runtime: cannot unregister plugin %q while lifecycle transition is in flight", slug)
	}
	if _, active := c.active[slug]; active {
		return fmt.Errorf("runtime: cannot unregister active plugin %q", slug)
	}
	rec, ok := c.plugins[slug]
	if !ok {
		return nil
	}
	delete(c.plugins, slug)
	delete(c.byID, rec.manifest.ID)
	return nil
}

// ParsePatchYAML parses a YAML PatchConfig (e.g. fdbase.patch.yaml) and validates it.
func ParsePatchYAML(data []byte) (extsdk.PatchConfig, error) {
	var cfg extsdk.PatchConfig
	if len(data) == 0 {
		return cfg, nil
	}
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		return extsdk.PatchConfig{}, fmt.Errorf("runtime: parse patch yaml: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return extsdk.PatchConfig{}, err
	}
	return cfg, nil
}

// ResolveActivationOrder validates PG capabilities and hard capability dependencies for the
// target enabled plugin slugs, returning a deterministic Kahn DAG topological activation order.
// Any cyclic dependency returns ErrCyclicDependency.
func (c *Container) ResolveActivationOrder(enabledSlugs []string) ([]string, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.resolveActivationOrderLocked(enabledSlugs)
}

func (c *Container) resolveActivationOrderLocked(enabledSlugs []string) ([]string, error) {
	selected := make(map[string]*pluginRecord, len(enabledSlugs))
	for _, slug := range enabledSlugs {
		rec, ok := c.plugins[slug]
		if !ok {
			return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
		}
		for _, pgCap := range rec.manifest.PGCapabilities {
			if !c.pgCapabilities[pgCap] {
				return nil, fmt.Errorf("%w: plugin %q requires %q", ErrMissingPGCapability, slug, pgCap)
			}
		}
		selected[slug] = rec
	}

	// Build capability -> providing plugin slugs index across the selected set.
	providersByCap := make(map[string][]string)
	for slug, rec := range selected {
		for _, capID := range rec.manifest.Provides {
			providersByCap[capID] = append(providersByCap[capID], slug)
		}
	}
	for capID := range providersByCap {
		sort.Strings(providersByCap[capID])
	}

	// Build directed dependency graph: provider -> consumer.
	adj := make(map[string]map[string]struct{}, len(selected))
	inDegree := make(map[string]int, len(selected))
	for slug := range selected {
		adj[slug] = make(map[string]struct{})
		inDegree[slug] = 0
	}

	for consumer, rec := range selected {
		for _, req := range rec.manifest.Requires {
			// A Requires entry may match either another plugin's Provides capability
			// or directly name another plugin slug.
			var providers []string
			if ps := providersByCap[req]; len(ps) > 0 {
				providers = ps
			} else if _, isSlug := selected[req]; isSlug {
				providers = []string{req}
			} else if c.isRequirementSatisfiedLocked(req) {
				continue
			} else {
				return nil, fmt.Errorf("%w: plugin %q requires %q", ErrMissingDependency, consumer, req)
			}
			for _, provider := range providers {
				if provider == consumer {
					return nil, fmt.Errorf("%w: plugin %q self-depends on %q", ErrCyclicDependency, consumer, req)
				}
				if _, exists := adj[provider][consumer]; !exists {
					adj[provider][consumer] = struct{}{}
					inDegree[consumer]++
				}
			}
		}
	}

	// Kahn's algorithm with deterministic lexicographical tie-breaking.
	ready := make([]string, 0, len(selected))
	for slug, deg := range inDegree {
		if deg == 0 {
			ready = append(ready, slug)
		}
	}
	sort.Strings(ready)

	order := make([]string, 0, len(selected))
	for len(ready) > 0 {
		curr := ready[0]
		ready = ready[1:]
		order = append(order, curr)

		var nextReady []string
		for dep := range adj[curr] {
			inDegree[dep]--
			if inDegree[dep] == 0 {
				nextReady = append(nextReady, dep)
			}
		}
		if len(nextReady) > 0 {
			ready = append(ready, nextReady...)
			sort.Strings(ready)
		}
	}

	if len(order) != len(selected) {
		var cycleNodes []string
		for slug, deg := range inDegree {
			if deg > 0 {
				cycleNodes = append(cycleNodes, slug)
			}
		}
		sort.Strings(cycleNodes)
		return nil, fmt.Errorf("%w: [%s]", ErrCyclicDependency, strings.Join(cycleNodes, ", "))
	}
	return order, nil
}

// Boot resolves enabled plugins from the Profile/Patch configuration, computes the Kahn
// DAG topological order, and activates each plugin in order. If any plugin fails during
// Apply, every previously activated plugin in this Boot is rolled back in reverse order.
//
// Only plugins registered in the Container and enabled by the effective profile/patch are
// booted. If a slug explicitly listed in patch.Enable is not registered, Boot returns ErrPluginNotFound.
func (c *Container) Boot(ctx context.Context, patch extsdk.PatchConfig) error {
	effective, err := extsdk.ResolveEffectivePlugins(patch)
	if err != nil {
		return err
	}

	explicitEnable := make(map[string]bool, len(patch.Enable))
	for _, s := range patch.Enable {
		explicitEnable[s] = true
	}

	c.mu.Lock()
	c.pluginConfigs = make(map[string]map[string]any, len(patch.Config))
	for slug, cfg := range patch.Config {
		cp := make(map[string]any, len(cfg))
		for k, v := range cfg {
			cp[k] = v
		}
		c.pluginConfigs[slug] = cp
	}

	var toBoot []string
	for _, slug := range effective {
		if _, ok := c.plugins[slug]; ok {
			toBoot = append(toBoot, slug)
		} else if explicitEnable[slug] {
			c.mu.Unlock()
			return fmt.Errorf("%w: explicitly enabled plugin %q is not registered", ErrPluginNotFound, slug)
		}
	}
	order, err := c.resolveActivationOrderLocked(toBoot)
	c.mu.Unlock()
	if err != nil {
		return err
	}

	return c.activateBatch(ctx, order)
}

// BootAll resolves the Kahn DAG across ALL registered plugins and activates them.
func (c *Container) BootAll(ctx context.Context) error {
	c.mu.RLock()
	slugs := make([]string, 0, len(c.plugins))
	for slug := range c.plugins {
		slugs = append(slugs, slug)
	}
	order, err := c.resolveActivationOrderLocked(slugs)
	c.mu.RUnlock()
	if err != nil {
		return err
	}
	return c.activateBatch(ctx, order)
}

func (c *Container) activateBatch(ctx context.Context, order []string) error {
	activated := make([]string, 0, len(order))
	for _, slug := range order {
		if err := c.ActivatePlugin(ctx, slug); err != nil {
			// Roll back previously activated plugins in strict reverse order.
			for i := len(activated) - 1; i >= 0; i-- {
				_ = c.DeactivatePlugin(ctx, activated[i])
			}
			return err
		}
		activated = append(activated, slug)
	}
	return nil
}

// ActivatePlugin activates a single registered plugin, checking PG capabilities and
// verifying that all hard Requires are already satisfied by currently active plugins.
func (c *Container) ActivatePlugin(ctx context.Context, slug string) error {
	if ctx == nil {
		ctx = context.Background()
	}

	var rec *pluginRecord
	var doneCh chan struct{}
	for {
		c.mu.Lock()
		if waitCh, busy := c.inFlight[slug]; busy {
			c.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		if _, already := c.active[slug]; already {
			c.mu.Unlock()
			return nil
		}
		var ok bool
		rec, ok = c.plugins[slug]
		if !ok {
			c.mu.Unlock()
			return fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
		}
		for _, pgCap := range rec.manifest.PGCapabilities {
			if !c.pgCapabilities[pgCap] {
				c.mu.Unlock()
				return fmt.Errorf("%w: plugin %q requires %q", ErrMissingPGCapability, slug, pgCap)
			}
		}
		for _, req := range rec.manifest.Requires {
			if !c.isRequirementSatisfiedLocked(req) {
				c.mu.Unlock()
				return fmt.Errorf("%w: plugin %q requires active capability %q", ErrMissingDependency, slug, req)
			}
		}
		doneCh = make(chan struct{})
		c.inFlight[slug] = doneCh
		c.mu.Unlock()
		break
	}

	finished := false
	releaseInFlight := func() {
		if finished {
			return
		}
		finished = true
		c.mu.Lock()
		if cur, ok := c.inFlight[slug]; ok && cur == doneCh {
			delete(c.inFlight, slug)
			close(doneCh)
		}
		c.mu.Unlock()
	}
	defer releaseInFlight()

	manifestCopy := rec.manifest
	pluginScope := c.root.forkWithSlug("plugin:"+slug, slug, extsdk.ScopeLevelHost, &manifestCopy)

	// Automatically register static ManifestV2 UISlots on this plugin's Scope.
	for _, slot := range rec.manifest.UISlots {
		if _, err := pluginScope.RegisterUISlotE(slot); err != nil {
			_ = pluginScope.Dispose(ctx)
			return fmt.Errorf("runtime: register static ui slot for %q: %w", slug, err)
		}
	}

	applyErr := func() (err error) {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("plugin apply panicked: %v", r)
			}
		}()
		return rec.plugin.Apply(pluginScope)
	}()
	if applyErr != nil {
		_ = pluginScope.Dispose(ctx)
		return fmt.Errorf("runtime: apply plugin %q: %w", slug, applyErr)
	}
	if err := pluginScope.Err(); err != nil {
		_ = pluginScope.Dispose(ctx)
		return fmt.Errorf("runtime: scope registration error for %q: %w", slug, err)
	}

	c.mu.Lock()
	if _, already := c.active[slug]; already {
		c.mu.Unlock()
		_ = pluginScope.Dispose(ctx)
		return nil
	}
	for _, pgCap := range rec.manifest.PGCapabilities {
		if !c.pgCapabilities[pgCap] {
			c.mu.Unlock()
			_ = pluginScope.Dispose(ctx)
			return fmt.Errorf("%w: plugin %q requires %q", ErrMissingPGCapability, slug, pgCap)
		}
	}
	for _, req := range rec.manifest.Requires {
		if !c.isRequirementSatisfiedLocked(req) {
			c.mu.Unlock()
			_ = pluginScope.Dispose(ctx)
			return fmt.Errorf("%w: plugin %q requires active capability %q", ErrMissingDependency, slug, req)
		}
	}
	c.active[slug] = &activePlugin{
		slug:     slug,
		manifest: rec.manifest,
		scope:    pluginScope,
	}
	c.bootOrder = append(c.bootOrder, slug)
	delete(c.inFlight, slug)
	close(doneCh)
	finished = true
	c.mu.Unlock()
	return nil
}

// DeactivatePlugin performs a dependency-safe cascade drain: any active plugins whose hard
// Requires can no longer be satisfied once slug stops are disposed first (transitively in
// reverse dependency order), followed by slug itself. Unrelated plugins remain completely
// unaffected (and optional Inject[T] watchers only dispose their forked child scopes).
// Lifecycle transitions are serialized per plugin slug so a concurrent ActivatePlugin cannot
// race into Apply while Scope.Dispose is still unmounting routes, tools, or hooks.
func (c *Container) DeactivatePlugin(ctx context.Context, slug string) error {
	if ctx == nil {
		ctx = context.Background()
	}

	var (
		drainOrder []string
		toDispose  []*activePlugin
		doneCh     chan struct{}
	)
	for {
		// Atomically check per-slug in-flight transitions, compute the full cascade drain set,
		// detach every draining plugin from c.active, and mark every draining slug in-flight
		// until its Scope.Dispose finishes.
		c.mu.Lock()
		if waitCh, busy := c.inFlight[slug]; busy {
			c.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		drainOrder = c.computeCascadeDrainOrderLocked(slug)
		if len(drainOrder) == 0 {
			c.mu.Unlock()
			return nil
		}
		var waitCh chan struct{}
		for _, target := range drainOrder {
			if ch, busy := c.inFlight[target]; busy {
				waitCh = ch
				break
			}
		}
		if waitCh != nil {
			c.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		doneCh = make(chan struct{})
		toDispose = make([]*activePlugin, 0, len(drainOrder))
		for _, target := range drainOrder {
			c.inFlight[target] = doneCh
			if ap, ok := c.active[target]; ok {
				delete(c.active, target)
				c.removeFromBootOrderLocked(target)
				toDispose = append(toDispose, ap)
			}
		}
		c.mu.Unlock()
		break
	}

	defer func() {
		c.mu.Lock()
		for _, target := range drainOrder {
			if cur, ok := c.inFlight[target]; ok && cur == doneCh {
				delete(c.inFlight, target)
			}
		}
		close(doneCh)
		c.mu.Unlock()
	}()

	var errs []error
	for _, ap := range toDispose {
		if ap != nil && ap.scope != nil {
			if err := ap.scope.Dispose(ctx); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// computeCascadeDrainOrder returns the ordered list of plugins to dispose (dependents first,
// root target last) when deactivating targetSlug.
func (c *Container) computeCascadeDrainOrder(targetSlug string) []string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.computeCascadeDrainOrderLocked(targetSlug)
}

func (c *Container) computeCascadeDrainOrderLocked(targetSlug string) []string {
	if _, ok := c.active[targetSlug]; !ok {
		return nil
	}

	// Iteratively compute the full set of plugins that lose a hard requirement.
	draining := map[string]bool{targetSlug: true}
	changed := true
	for changed {
		changed = false
		for slug, ap := range c.active {
			if draining[slug] {
				continue
			}
			for _, req := range ap.manifest.Requires {
				if !c.isRequirementSatisfiedExcludingLocked(req, draining) {
					draining[slug] = true
					changed = true
					break
				}
			}
		}
	}

	// Order draining plugins in reverse boot order so dependents always dispose before providers.
	order := make([]string, 0, len(draining))
	for i := len(c.bootOrder) - 1; i >= 0; i-- {
		s := c.bootOrder[i]
		if draining[s] {
			order = append(order, s)
		}
	}
	return order
}

func (c *Container) isRequirementSatisfiedLocked(req string) bool {
	return c.isRequirementSatisfiedExcludingLocked(req, nil)
}

func (c *Container) isRequirementSatisfiedExcludingLocked(req string, excluded map[string]bool) bool {
	if _, ok := c.active[req]; ok && !excluded[req] {
		return true
	}
	for slug, ap := range c.active {
		if excluded[slug] {
			continue
		}
		for _, capID := range ap.manifest.Provides {
			if capID == req {
				return true
			}
		}
	}
	return false
}

func (c *Container) removeFromBootOrderLocked(slug string) {
	for i, s := range c.bootOrder {
		if s == slug {
			c.bootOrder = append(c.bootOrder[:i], c.bootOrder[i+1:]...)
			return
		}
	}
}

// ActivePlugins returns a sorted list of currently active plugin slugs.
func (c *Container) ActivePlugins() []string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]string, 0, len(c.active))
	for slug := range c.active {
		out = append(out, slug)
	}
	sort.Strings(out)
	return out
}

// IsActive reports whether slug is currently active in the container.
func (c *Container) IsActive(slug string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	_, ok := c.active[slug]
	return ok
}

// Shutdown disposes all active plugins in reverse activation order and disposes the root Scope.
func (c *Container) Shutdown(ctx context.Context) error {
	c.mu.Lock()
	order := make([]string, len(c.bootOrder))
	copy(order, c.bootOrder)
	c.mu.Unlock()

	var errs []error
	for i := len(order) - 1; i >= 0; i-- {
		if err := c.DeactivatePlugin(ctx, order[i]); err != nil {
			errs = append(errs, err)
		}
	}
	if err := c.root.Dispose(ctx); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}
