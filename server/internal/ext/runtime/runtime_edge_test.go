package runtime_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubKernelFacade struct{}

func (stubKernelFacade) ScopedDB(context.Context) (runtime.ScopedDB, error)          { return nil, nil }
func (stubKernelFacade) Authorize(context.Context, string, ...string) (extsdk.Principal, error) {
	return extsdk.Principal{UserID: "u1", Role: extsdk.RoleAdmin}, nil
}
func (stubKernelFacade) Secrets() extsdk.SecretVault                           { return nil }
func (stubKernelFacade) Audit() extsdk.AuditRecorder                           { return nil }
func (stubKernelFacade) Approvals() extsdk.ApprovalGate                        { return nil }
func (stubKernelFacade) SpaceRoot(context.Context, string) (extsdk.SafeFS, error) { return nil, nil }

type stubJobBackend struct {
	registered   map[string]int
	unregistered map[string]int
	failErr      error
}

func (b *stubJobBackend) RegisterHandler(queue, kind string, _ extsdk.JobHandler) error {
	if b.failErr != nil {
		return b.failErr
	}
	b.registered[queue+":"+kind]++
	return nil
}
func (b *stubJobBackend) UnregisterHandler(queue, kind string) {
	b.unregistered[queue+":"+kind]++
}

type sdkTestPlugin struct {
	m       extsdk.ManifestV2
	applied atomic.Bool
	applyFn func(extsdk.PluginHost) error
}

func (p *sdkTestPlugin) ManifestV2() extsdk.ManifestV2 { return p.m }
func (p *sdkTestPlugin) Apply(host extsdk.PluginHost) error {
	p.applied.Store(true)
	if p.applyFn != nil {
		return p.applyFn(host)
	}
	return nil
}

type fnPlugin struct {
	m       extsdk.ManifestV2
	applyFn func(*runtime.Scope) error
}

func (p *fnPlugin) Manifest() extsdk.ManifestV2 { return p.m }
func (p *fnPlugin) Apply(s *runtime.Scope) error {
	if p.applyFn != nil {
		return p.applyFn(s)
	}
	return nil
}

func validV2Manifest(slug string) extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}

func TestContainerOptionsSDKPluginBootRollbackAndConcurrency(t *testing.T) {
	ctx := context.Background()
	jb := &stubJobBackend{
		registered:   make(map[string]int),
		unregistered: make(map[string]int),
	}
	kf := stubKernelFacade{}
	c := runtime.NewContainer(
		runtime.WithKernelFacade(kf),
		runtime.WithJobBackend(jb),
		runtime.WithPGCapabilities("pg.extension:vector", ""),
		nil,
	)

	if c.RootScope().Kernel() != kf || c.RootScope().Container() != c {
		t.Fatal("root scope should expose configured kernel and container")
	}
	if c.RootScope().Name() != "host" || c.RootScope().Level() != extsdk.ScopeLevelHost {
		t.Fatalf("unexpected root scope metadata: name=%q level=%q", c.RootScope().Name(), c.RootScope().Level())
	}
	if !c.HasPGCapability("pg.extension:vector") || c.HasPGCapability("pg.extension:other") {
		t.Fatal("unexpected HasPGCapability result")
	}
	if c.PluginConfig("missing") != nil {
		t.Fatal("expected nil config for unknown plugin")
	}

	// Register error paths
	if err := c.Register(nil); err == nil {
		t.Fatal("expected error registering nil plugin")
	}
	if err := c.RegisterSDKPlugin(nil); err == nil {
		t.Fatal("expected error registering nil sdk plugin")
	}
	badM := validV2Manifest("bad")
	badM.SchemaVersion = "wrong"
	if err := c.Register(&fnPlugin{m: badM}); err == nil {
		t.Fatal("expected invalid manifest error")
	}

	// RegisterSDKPlugin happy path + duplicate ID check
	sdkP := &sdkTestPlugin{
		m: validV2Manifest("ext-sdk-demo"),
		applyFn: func(h extsdk.PluginHost) error {
			h.RegisterJob("work", "sync", func(context.Context, extsdk.JobMessage) error { return nil })
			return nil
		},
	}
	if err := c.RegisterSDKPlugin(sdkP); err != nil {
		t.Fatalf("RegisterSDKPlugin failed: %v", err)
	}
	dupID := validV2Manifest("ext-other")
	dupID.ID = sdkP.m.ID
	if err := c.Register(&fnPlugin{m: dupID}); !errors.Is(err, runtime.ErrDuplicatePlugin) {
		t.Fatalf("expected ErrDuplicatePlugin on duplicate ID, got %v", err)
	}

	// ParsePatchYAML edge cases
	emptyPatch, err := runtime.ParsePatchYAML(nil)
	if err != nil || emptyPatch.Profile != "" {
		t.Fatalf("expected empty patch from nil yaml, got (%+v, %v)", emptyPatch, err)
	}
	if _, err := runtime.ParsePatchYAML([]byte(": [bad")); err == nil {
		t.Fatal("expected YAML parse error")
	}
	if _, err := runtime.ParsePatchYAML([]byte("profile: invalid_prof\n")); err == nil {
		t.Fatal("expected patch validation error")
	}

	// Boot error: explicitly enabled plugin not registered
	if err := c.Boot(ctx, extsdk.PatchConfig{
		Profile: extsdk.ProfileMinimal,
		Enable:  []string{"ext-missing"},
	}); !errors.Is(err, runtime.ErrPluginNotFound) {
		t.Fatalf("expected ErrPluginNotFound for unregistered enabled plugin, got %v", err)
	}
	// Boot error: invalid patch
	if err := c.Boot(ctx, extsdk.PatchConfig{Profile: "bogus"}); err == nil {
		t.Fatal("expected invalid profile error from Boot")
	}

	// ActivateBatch rollback when second plugin panics in Apply
	var aDisposed atomic.Bool
	mA := validV2Manifest("ext-roll-a")
	mA.Provides = []string{"cap.roll.a"}
	mB := validV2Manifest("ext-roll-b")
	mB.Requires = []string{"cap.roll.a"}

	if err := c.Register(&fnPlugin{
		m: mA,
		applyFn: func(s *runtime.Scope) error {
			s.Defer(func(context.Context) error {
				aDisposed.Store(true)
				return nil
			})
			return nil
		},
	}); err != nil {
		t.Fatalf("register ext-roll-a: %v", err)
	}
	if err := c.Register(&fnPlugin{
		m: mB,
		applyFn: func(s *runtime.Scope) error {
			panic("boom in apply")
		},
	}); err != nil {
		t.Fatalf("register ext-roll-b: %v", err)
	}

	err = c.Boot(ctx, extsdk.PatchConfig{
		Profile: extsdk.ProfileMinimal,
		Enable:  []string{"ext-roll-a", "ext-roll-b"},
	})
	if err == nil || !strings.Contains(err.Error(), "panicked") {
		t.Fatalf("expected panic error from Boot, got %v", err)
	}
	if !aDisposed.Load() || c.IsActive("ext-roll-a") {
		t.Fatal("ext-roll-a should have been rolled back and disposed when ext-roll-b failed")
	}

	// ActivatePlugin edge cases: nil ctx, idempotent, unknown, scope err, missing PG cap, missing dep
	if err := c.ActivatePlugin(nil, "ext-sdk-demo"); err != nil {
		t.Fatalf("ActivatePlugin(nil, ext-sdk-demo): %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-sdk-demo"); err != nil {
		t.Fatalf("idempotent ActivatePlugin failed: %v", err)
	}
	if active := c.ActivePlugins(); len(active) != 1 || active[0] != "ext-sdk-demo" {
		t.Fatalf("ActivePlugins() = %v, want [ext-sdk-demo]", active)
	}
	if jb.registered["ext.ext-sdk-demo.work:sync"] != 1 {
		t.Fatalf("expected job registered on backend, got %+v", jb.registered)
	}
	if err := c.ActivatePlugin(ctx, "no-such-plugin"); !errors.Is(err, runtime.ErrPluginNotFound) {
		t.Fatalf("expected ErrPluginNotFound, got %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-roll-b"); !errors.Is(err, runtime.ErrMissingDependency) {
		t.Fatalf("expected ErrMissingDependency, got %v", err)
	}

	// Plugin requiring unavailable PG capability
	mPG := validV2Manifest("ext-need-pg")
	mPG.PGCapabilities = []string{"pg.extension:postgis"}
	_ = c.Register(&fnPlugin{m: mPG})
	if err := c.ActivatePlugin(ctx, "ext-need-pg"); !errors.Is(err, runtime.ErrMissingPGCapability) {
		t.Fatalf("expected ErrMissingPGCapability, got %v", err)
	}

	// Plugin whose Apply records a non-E scope error (forbidden route prefix)
	mScopeErr := validV2Manifest("ext-scope-err")
	_ = c.Register(&fnPlugin{
		m: mScopeErr,
		applyFn: func(s *runtime.Scope) error {
			s.MountRoute("/forbidden/outside/namespace", http.NotFoundHandler())
			return nil
		},
	})
	if err := c.ActivatePlugin(ctx, "ext-scope-err"); err == nil || !strings.Contains(err.Error(), "scope registration error") {
		t.Fatalf("expected scope registration error, got %v", err)
	}

	// Concurrent ActivatePlugin waiting on in-flight activation + ctx cancel
	blockCh := make(chan struct{})
	startedCh := make(chan struct{})
	mSlow := validV2Manifest("ext-slow")
	_ = c.Register(&fnPlugin{
		m: mSlow,
		applyFn: func(s *runtime.Scope) error {
			close(startedCh)
			<-blockCh
			return nil
		},
	})
	go func() { _ = c.ActivatePlugin(ctx, "ext-slow") }()
	<-startedCh

	cancelCtx, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if err := c.ActivatePlugin(cancelCtx, "ext-slow"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded while waiting for in-flight activation, got %v", err)
	}
	close(blockCh)
	if err := c.ActivatePlugin(ctx, "ext-slow"); err != nil {
		t.Fatalf("ActivatePlugin after in-flight finished failed: %v", err)
	}

	// Deactivate inactive plugin is no-op
	if err := c.DeactivatePlugin(ctx, "never-active"); err != nil {
		t.Fatalf("DeactivatePlugin inactive returned error: %v", err)
	}

	// Shutdown with disposer returning error propagates error and cleans job backend
	mErrDisp := validV2Manifest("ext-err-disp")
	_ = c.Register(&fnPlugin{
		m: mErrDisp,
		applyFn: func(s *runtime.Scope) error {
			s.Defer(func(context.Context) error { return errors.New("dispose fail") })
			return nil
		},
	})
	if err := c.ActivatePlugin(ctx, "ext-err-disp"); err != nil {
		t.Fatalf("activate ext-err-disp: %v", err)
	}
	if err := c.Shutdown(ctx); err == nil || !strings.Contains(err.Error(), "dispose fail") {
		t.Fatalf("expected shutdown to report disposer error, got %v", err)
	}
	if jb.unregistered["ext.ext-sdk-demo.work:sync"] != 1 {
		t.Fatalf("expected job unregistered from backend on shutdown, got %+v", jb.unregistered)
	}
}

func TestScopeContainmentErrorsAndCapabilityEdgeCases(t *testing.T) {
	ctx := context.Background()
	c := runtime.NewContainer()

	// ForkPlugin containment: plugin-bound scope cannot change slug via ForkPlugin
	m := validV2Manifest("ext-confined")
	m.Events = &extsdk.EventHooks{Subscribes: []string{"ext.allowed.evt"}}
	m.Permissions = extsdk.Permissions{
		RequiredRole: extsdk.RoleAdmin,
		Scopes:       []string{"confined:use"},
	}
	pScope := c.RootScope().ForkPlugin("confined", "ext-confined", "", &m)
	if pScope.Level() != extsdk.ScopeLevelSession {
		t.Fatalf("expected empty level to default to session, got %q", pScope.Level())
	}
	escaped := pScope.ForkPlugin("child", "other-plugin", extsdk.ScopeLevelHost, nil)
	if escaped.PluginSlug() != "ext-confined" {
		t.Fatalf("child scope escaped plugin containment: slug=%q", escaped.PluginSlug())
	}

	// OnEventE enforces manifest subscription allowlist & PublishEvent blocks reserved events
	if _, err := pScope.OnEventE("", nil); err == nil {
		t.Fatal("expected error for empty pattern / nil handler")
	}
	if _, err := pScope.OnEventE("ext.undeclared.evt", func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, runtime.ErrEventForbidden) {
		t.Fatalf("expected ErrEventForbidden for undeclared subscription, got %v", err)
	}
	if _, err := pScope.OnEventE("ext.allowed.evt", func(context.Context, *extsdk.DomainEvent) error { return nil }); err != nil {
		t.Fatalf("expected declared subscription to succeed, got %v", err)
	}

	reservedEvt, err := extsdk.NewDomainEvent("e1", "approval.decided", "ext-confined", "", "", "", nil)
	if err != nil {
		t.Fatalf("NewDomainEvent: %v", err)
	}
	if err := pScope.PublishEvent(ctx, reservedEvt); !errors.Is(err, runtime.ErrEventForbidden) {
		t.Fatalf("expected ErrEventForbidden when plugin publishes reserved event, got %v", err)
	}
	if err := c.RootScope().PublishEvent(ctx, reservedEvt); err != nil {
		t.Fatalf("host scope PublishEvent failed: %v", err)
	}

	// RegisterUISlot enforces manifest RequiredRole floor (viewer -> elevated to admin) & merges scopes
	pScope.RegisterUISlot(extsdk.UISlotContribution{
		ID:             "slot-1",
		Slot:           extsdk.UISlotNavWorkspace,
		RequiredRole:   extsdk.RoleViewer,
		RequiredScopes: []string{"", "confined:use", "extra:read"},
	})
	viewerMan := c.UIManifest(ctx, extsdk.Principal{UserID: "v", Role: extsdk.RoleViewer, Scopes: []string{"*"}})
	if len(viewerMan.Slots[extsdk.UISlotNavWorkspace]) != 0 {
		t.Fatal("viewer should not see slot elevated to admin role by manifest policy")
	}
	adminMan := c.UIManifest(ctx, extsdk.Principal{UserID: "a", Role: extsdk.RoleAdmin, Scopes: []string{"confined:use", "extra:read"}})
	if len(adminMan.Slots[extsdk.UISlotNavWorkspace]) != 1 {
		t.Fatalf("admin with required scopes should see slot, got %+v", adminMan.Slots)
	}

	// Non-E error recording on Scope helpers
	errScope := c.RootScope().ForkPlugin("err-rec", "ext-err-rec", extsdk.ScopeLevelSession, nil)
	errScope.RegisterTool(extsdk.ToolSpec{}, nil)
	errScope.RegisterJob("bad suffix!", "", nil)
	errScope.RegisterUISlot(extsdk.UISlotContribution{})
	errScope.RegisterSearchProvider(nil)
	errScope.RegisterResolver([]string{"x"}, nil)
	errScope.RegisterScheduler(runtime.ScheduledJobSpec{}, nil)
	errScope.RegisterMetricProvider(nil)
	if errScope.Err() == nil {
		t.Fatal("expected accumulated errors in errScope.Err()")
	}
	_ = errScope.Dispose(nil)

	// Defer(nil) no-op; Defer and Fork on already-disposed scope
	var immediateRan atomic.Bool
	errScope.Defer(nil)
	errScope.Defer(func(context.Context) error {
		immediateRan.Store(true)
		panic("immediate panic recovered")
	})
	if !immediateRan.Load() {
		t.Fatal("expected Defer on disposed scope to run immediately")
	}
	deadChild := errScope.Fork("dead", extsdk.ScopeLevelSession)
	if !deadChild.Disposed() {
		t.Fatal("forking from disposed scope should return already-disposed child")
	}

	// Token defaults & Provide/Inject/Lookup edge cases
	tok := runtime.NewToken[string]("ext.custom.str", "")
	if tok.Version != "v2" || tok.Key() != "ext.custom.str@v2" {
		t.Fatalf("unexpected token: %+v key=%q", tok, tok.Key())
	}
	bareTok := runtime.Token[string]{ID: "ext.bare"}
	if bareTok.Key() != "ext.bare@v2" {
		t.Fatalf("expected bare token default @v2, got %q", bareTok.Key())
	}

	if got := runtime.Lookup(nil, tok); got != nil {
		t.Fatalf("Lookup(nil) = %v, want nil", got)
	}
	if _, ok := runtime.LookupOne(nil, tok); ok {
		t.Fatal("LookupOne(nil) should return false")
	}
	if _, err := runtime.ProvideE(nil, tok, "x"); err == nil {
		t.Fatal("ProvideE(nil) should fail")
	}
	// Disposed scope Provide/Inject are safe no-ops
	if disp, err := runtime.ProvideE(errScope, tok, "x"); err != nil {
		t.Fatalf("ProvideE on disposed scope returned err: %v", err)
	} else {
		disp()
	}
	runtime.Inject(errScope, tok, func(*runtime.Scope, string) error { return nil })()

	// Inject watcher returning error & panicking cleanly disposes child scope
	watchScope := c.RootScope().Fork("watch", extsdk.ScopeLevelSession)
	var childDisposed atomic.Bool
	runtime.Inject(watchScope, tok, func(child *runtime.Scope, svc string) error {
		child.Defer(func(context.Context) error {
			childDisposed.Store(true)
			return nil
		})
		return errors.New("reject provider")
	})
	provScope := c.RootScope().Fork("prov", extsdk.ScopeLevelSession)
	runtime.Provide(provScope, tok, "hello")
	if !childDisposed.Load() {
		t.Fatal("expected child scope to be disposed when Inject callback returns error")
	}
	if val, ok := runtime.LookupOne(c, tok); !ok || val != "hello" {
		t.Fatalf("LookupOne got (%q, %v), want (hello, true)", val, ok)
	}
	if vals := runtime.Lookup(c, tok); len(vals) != 1 || vals[0] != "hello" {
		t.Fatalf("Lookup got %v, want [hello]", vals)
	}
	_ = provScope.Dispose(ctx)
	_ = watchScope.Dispose(ctx)
	_ = pScope.Dispose(ctx)
}

type testSearchProvider struct {
	name string
	fn   func(context.Context, extsdk.Principal, extsdk.SearchQuery) (*extsdk.SearchResponse, error)
}

func (p testSearchProvider) SearchProviderName() string { return p.name }
func (p testSearchProvider) Search(ctx context.Context, pr extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return p.fn(ctx, pr, q)
}

type testResolver struct {
	can func(extsdk.ResourceURI) bool
	fn  func(context.Context, extsdk.Principal, extsdk.ResourceURI) (*extsdk.ResolvedResource, error)
}

func (r testResolver) CanResolve(u extsdk.ResourceURI) bool { return r.can(u) }
func (r testResolver) ResolveResource(ctx context.Context, p extsdk.Principal, u extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return r.fn(ctx, p, u)
}

func TestRegistriesEdgeCasesAndConcurrency(t *testing.T) {
	ctx := context.Background()

	// 1. EventBus
	eb := runtime.NewEventBus()
	if id := eb.Subscribe("ext-a", "*", func(context.Context, *extsdk.DomainEvent) error { return nil }); id != 0 {
		t.Fatalf("expected 0 for forbidden wildcard subscribe, got %d", id)
	}
	if eb.SubscriberCount() != 0 {
		t.Fatalf("expected 0 subscribers, got %d", eb.SubscriberCount())
	}
	eb.Unsubscribe(0)
	eb.Unsubscribe(999)
	if err := eb.Publish(ctx, &extsdk.DomainEvent{}); err == nil {
		t.Fatal("expected validation error publishing invalid event")
	}
	validEvt, _ := extsdk.NewDomainEvent("ev1", "ext.a.done", "a", "", "", "", nil)
	if err := eb.Publish(ctx, validEvt); err != nil {
		t.Fatalf("Publish with 0 subscribers should succeed, got %v", err)
	}

	// 2. JobRegistry
	jb := &stubJobBackend{registered: map[string]int{}, unregistered: map[string]int{}}
	jr := runtime.NewJobRegistry(jb)
	if _, _, err := jr.Register("a", "q", "k", nil); err == nil {
		t.Fatal("expected nil handler error")
	}
	if _, _, err := jr.Register("a", "q", " ", func(context.Context, extsdk.JobMessage) error { return nil }); !errors.Is(err, runtime.ErrInvalidJobNamespace) {
		t.Fatalf("expected ErrInvalidJobNamespace for empty kind, got %v", err)
	}
	jb.failErr = errors.New("backend down")
	if _, _, err := jr.Register("a", "q", "k", func(context.Context, extsdk.JobMessage) error { return nil }); err == nil || !strings.Contains(err.Error(), "backend down") {
		t.Fatalf("expected backend error, got %v", err)
	}
	jb.failErr = nil
	jid, _, err := jr.Register("a", "q1", "k", func(context.Context, extsdk.JobMessage) error { return nil })
	if err != nil {
		t.Fatalf("register job: %v", err)
	}
	if _, _, err := jr.Register("a", "q1", "k", func(context.Context, extsdk.JobMessage) error { return nil }); !errors.Is(err, runtime.ErrJobHandlerConflict) {
		t.Fatalf("expected ErrJobHandlerConflict, got %v", err)
	}
	if queues := jr.ListQueues(); len(queues) != 1 || queues[0] != "ext.a.q1" {
		t.Fatalf("ListQueues = %v", queues)
	}
	jr.Unregister(0)
	jr.Unregister(999)
	jr.Unregister(jid)
	if jb.unregistered["ext.a.q1:k"] != 1 {
		t.Fatal("expected backend UnregisterHandler called")
	}

	// 3. DashboardMetricRegistry
	mr := runtime.NewDashboardMetricRegistry()
	if _, err := mr.Register("a", nil); !errors.Is(err, runtime.ErrInvalidMetricProvider) {
		t.Fatalf("expected ErrInvalidMetricProvider for nil, got %v", err)
	}
	if _, err := mr.Register("a", runtime.MetricProviderFunc{Name: "  "}); !errors.Is(err, runtime.ErrInvalidMetricProvider) {
		t.Fatalf("expected ErrInvalidMetricProvider for blank name, got %v", err)
	}
	if res := mr.Collect(nil, "org", "sp"); len(res.Flat) != 0 || len(res.Errors) != 0 {
		t.Fatalf("empty Collect returned %+v", res)
	}
	mid1, _ := mr.Register("a", runtime.MetricProviderFunc{Name: "nil-fn"})
	_, _ = mr.Register("b", runtime.MetricProviderFunc{Name: "panicker", Fn: func(context.Context, string, string) (runtime.MetricSnapshot, error) {
		panic("metric boom")
	}})
	_, _ = mr.Register("c", runtime.MetricProviderFunc{Name: "failer", Fn: func(context.Context, string, string) (runtime.MetricSnapshot, error) {
		return nil, errors.New("db down")
	}})
	if _, err := mr.Register("d", runtime.MetricProviderFunc{Name: "failer"}); !errors.Is(err, runtime.ErrMetricProviderConflict) {
		t.Fatalf("expected ErrMetricProviderConflict, got %v", err)
	}
	if names := mr.Names(); strings.Join(names, ",") != "failer,nil-fn,panicker" {
		t.Fatalf("Names() = %v", names)
	}
	mres := mr.Collect(ctx, "org", "sp")
	if mres.Errors["panicker"] == nil || !strings.Contains(mres.Errors["panicker"].Error(), "panicked") {
		t.Fatalf("expected panic error in mres.Errors, got %+v", mres.Errors)
	}
	if mres.Errors["failer"] == nil {
		t.Fatalf("expected failer error, got %+v", mres.Errors)
	}
	mr.Unregister(0)
	mr.Unregister(999)
	mr.Unregister(mid1)

	// 4. ResolverRegistry
	rr := runtime.NewResolverRegistry()
	if _, err := rr.Register("a", []string{"vfs"}, nil); !errors.Is(err, runtime.ErrInvalidResolver) {
		t.Fatalf("expected ErrInvalidResolver, got %v", err)
	}
	rid1, err := rr.Register("a", []string{"  ", "VFS", "vfs"}, testResolver{
		can: func(u extsdk.ResourceURI) bool { return u.Kind == "file" },
		fn: func(context.Context, extsdk.Principal, extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
			return nil, runtime.ErrResolverNotFound
		},
	})
	if err != nil {
		t.Fatalf("register resolver: %v", err)
	}
	if _, err := rr.Register("b", []string{"vfs"}, testResolver{can: func(extsdk.ResourceURI) bool { return true }}); !errors.Is(err, runtime.ErrResolverConflict) {
		t.Fatalf("expected ErrResolverConflict, got %v", err)
	}
	// Wildcard fallback resolver
	wid, _ := rr.Register("w", nil, testResolver{
		can: func(u extsdk.ResourceURI) bool { return u.ResourceID != "skip" },
		fn: func(_ context.Context, _ extsdk.Principal, u extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
			if u.ResourceID == "err" {
				return nil, errors.New("forbidden")
			}
			if u.ResourceID == "miss" {
				return nil, runtime.ErrResolverNotFound
			}
			return &extsdk.ResolvedResource{URI: u.String(), Title: "Wild"}, nil
		},
	})
	if !rr.HasProvider("VFS") || rr.Version() == 0 || len(rr.Providers()) != 1 {
		t.Fatalf("unexpected resolver metadata: has=%v ver=%d provs=%v", rr.HasProvider("VFS"), rr.Version(), rr.Providers())
	}
	// Uppercase provider fallback + fallthrough to wildcard
	res, err := rr.Resolve(ctx, extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "VFS", Kind: "file", ResourceID: "ok"})
	if err != nil || res.Title != "Wild" {
		t.Fatalf("expected wildcard resolution, got (%+v, %v)", res, err)
	}
	if _, err := rr.Resolve(ctx, extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "vfs", Kind: "other", ResourceID: "err"}); err == nil || !strings.Contains(err.Error(), "forbidden") {
		t.Fatalf("expected error propagation from wildcard resolver, got %v", err)
	}
	if _, err := rr.Resolve(ctx, extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "vfs", Kind: "other", ResourceID: "miss"}); !errors.Is(err, runtime.ErrResolverNotFound) {
		t.Fatalf("expected ErrResolverNotFound, got %v", err)
	}
	if _, err := rr.Resolve(ctx, extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "vfs", Kind: "other", ResourceID: "skip"}); !errors.Is(err, runtime.ErrResolverNotFound) {
		t.Fatalf("expected ErrResolverNotFound when CanResolve=false, got %v", err)
	}
	rr.Unregister(0)
	rr.Unregister(999)
	rr.Unregister(rid1)
	rr.Unregister(wid)

	// 5. DynamicRouter
	dr := runtime.NewDynamicRouter()
	if got := dr.MountedPrefixes(); got != nil {
		t.Fatalf("expected nil MountedPrefixes on empty router, got %v", got)
	}
	if _, err := dr.Mount("", "/a", nil); err == nil {
		t.Fatal("expected nil handler error")
	}
	for _, bad := range []string{"", "no-slash", "/a//b", "/a/../b", "/a/./b", "/a\nb"} {
		if _, err := dr.Mount("", bad, http.NotFoundHandler()); !errors.Is(err, runtime.ErrInvalidRoutePrefix) {
			t.Fatalf("Mount(%q) = %v, want ErrInvalidRoutePrefix", bad, err)
		}
	}
	rRoot, _ := dr.Mount("", "/", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) }))
	rA, _ := dr.Mount("", "/aa", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusAccepted) }))
	rB, _ := dr.Mount("", "/bb", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusCreated) }))
	if prefs := dr.MountedPrefixes(); strings.Join(prefs, ",") != "/,/aa,/bb" {
		t.Fatalf("MountedPrefixes = %v", prefs)
	}
	rec := httptest.NewRecorder()
	dr.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/aa-not-segment", nil))
	if rec.Code != http.StatusTeapot {
		t.Fatalf("expected root fallback 418 for /aa-not-segment, got %d", rec.Code)
	}
	dr.Unmount(0)
	dr.Unmount(999)
	dr.Unmount(rRoot)
	dr.Unmount(rA)
	dr.Unmount(rB)

	// 6. SchedulerRegistry
	sr := runtime.NewSchedulerRegistry()
	if _, err := sr.Register(ctx, "a", runtime.ScheduledJobSpec{Interval: time.Second}, func(context.Context) {}); !errors.Is(err, runtime.ErrInvalidSchedule) {
		t.Fatalf("expected ErrInvalidSchedule for empty name, got %v", err)
	}
	if _, err := sr.Register(ctx, "a", runtime.ScheduledJobSpec{Name: "j1", Interval: 0}, func(context.Context) {}); !errors.Is(err, runtime.ErrInvalidSchedule) {
		t.Fatalf("expected ErrInvalidSchedule for zero interval, got %v", err)
	}
	if _, err := sr.Register(ctx, "a", runtime.ScheduledJobSpec{Name: "j1", Interval: time.Second}, nil); !errors.Is(err, runtime.ErrInvalidSchedule) {
		t.Fatalf("expected ErrInvalidSchedule for nil fn, got %v", err)
	}

	// Self-unregister from inside tick (must not deadlock!)
	selfDone := make(chan struct{})
	var selfID atomic.Uint64
	idSelf, err := sr.Register(nil, "a", runtime.ScheduledJobSpec{
		Name:           "self-stop",
		Interval:       5 * time.Millisecond,
		RunImmediately: false,
	}, func(tickCtx context.Context) {
		id := selfID.Load()
		if id != 0 {
			_ = sr.UnregisterContext(tickCtx, id)
			select {
			case <-selfDone:
			default:
				close(selfDone)
			}
		}
	})
	if err != nil {
		t.Fatalf("register self-stop: %v", err)
	}
	selfID.Store(idSelf)
	if _, err := sr.Register(ctx, "b", runtime.ScheduledJobSpec{Name: "self-stop", Interval: time.Second}, func(context.Context) {}); !errors.Is(err, runtime.ErrSchedulerConflict) {
		t.Fatalf("expected ErrSchedulerConflict, got %v", err)
	}
	<-selfDone
	sr.Unregister(0)
	sr.Unregister(999)

	// StopAll & List & Version + StopAllContext with deadline exceeded on blocking job
	blockStart := make(chan struct{})
	blockRelease := make(chan struct{})
	_, err = sr.Register(ctx, "a", runtime.ScheduledJobSpec{
		Name:           "blocker",
		Interval:       time.Hour,
		RunImmediately: true,
	}, func(tickCtx context.Context) {
		close(blockStart)
		<-blockRelease
	})
	if err != nil {
		t.Fatalf("register blocker: %v", err)
	}
	<-blockStart
	if len(sr.List()) != 1 || sr.Version() == 0 {
		t.Fatalf("unexpected scheduler list=%+v ver=%d", sr.List(), sr.Version())
	}
	shortCtx, shortCancel := context.WithTimeout(ctx, 15*time.Millisecond)
	defer shortCancel()
	if err := sr.StopAllContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded from StopAllContext on blocked job, got %v", err)
	}
	close(blockRelease)
	// Clean StopAll + StopAllContext(nil)
	_, _ = sr.Register(ctx, "a", runtime.ScheduledJobSpec{Name: "quick", Interval: time.Hour}, func(context.Context) {})
	sr.StopAll()
	_, _ = sr.Register(ctx, "a", runtime.ScheduledJobSpec{Name: "quick2", Interval: time.Hour}, func(context.Context) {})
	if err := sr.StopAllContext(nil); err != nil {
		t.Fatalf("StopAllContext(nil): %v", err)
	}

	// 7. SearchRegistry
	searchReg := runtime.NewSearchRegistry()
	if _, err := searchReg.Register("a", nil); !errors.Is(err, runtime.ErrInvalidSearchProvider) {
		t.Fatalf("expected ErrInvalidSearchProvider for nil, got %v", err)
	}
	if _, err := searchReg.Register("a", testSearchProvider{name: "  "}); !errors.Is(err, runtime.ErrInvalidSearchProvider) {
		t.Fatalf("expected ErrInvalidSearchProvider for blank name, got %v", err)
	}
	if res, err := searchReg.Search(nil, extsdk.Principal{}, extsdk.SearchQuery{Query: "hi"}, runtime.WithSearchDefaultTimeout(time.Second)); err != nil || len(res.Hits) != 0 {
		t.Fatalf("empty Search got (%+v, %v)", res, err)
	}
	sp1, _ := searchReg.Register("a", testSearchProvider{
		name: "p1",
		fn: func(context.Context, extsdk.Principal, extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			return nil, nil // nil response branch
		},
	}, runtime.WithSearchKinds("docs", "docs"), runtime.WithSearchPriority(10))
	if _, err := searchReg.Register("b", testSearchProvider{name: "p1"}); !errors.Is(err, runtime.ErrSearchProviderConflict) {
		t.Fatalf("expected ErrSearchProviderConflict, got %v", err)
	}
	if searchReg.Count() != 1 || searchReg.Version() == 0 || len(searchReg.Providers()) != 1 {
		t.Fatalf("unexpected search metadata: count=%d ver=%d provs=%+v", searchReg.Count(), searchReg.Version(), searchReg.Providers())
	}
	// Kind mismatch returns empty
	if res, err := searchReg.Search(ctx, extsdk.Principal{}, extsdk.SearchQuery{Query: "hi", Kinds: []string{"tables"}}); err != nil || len(res.Hits) != 0 {
		t.Fatalf("kind mismatch got (%+v, %v)", res, err)
	}
	// Single-provider fast path with nil response
	if res, err := searchReg.Search(ctx, extsdk.Principal{}, extsdk.SearchQuery{Query: "hi", Kinds: []string{"docs"}}); err != nil || len(res.Hits) != 0 {
		t.Fatalf("single provider nil resp got (%+v, %v)", res, err)
	}
	// Multi-provider with pre-canceled ctx hitting semaphore ctx.Done()
	sp2, _ := searchReg.Register("b", testSearchProvider{
		name: "p2",
		fn: func(c context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			<-c.Done()
			return nil, c.Err()
		},
	}, runtime.WithSearchKinds("docs"), runtime.WithSearchPriority(5))
	canceledCtx, cancelNow := context.WithCancel(ctx)
	cancelNow()
	sRes, err := searchReg.Search(canceledCtx, extsdk.Principal{}, extsdk.SearchQuery{Query: "hi", Kinds: []string{"docs"}}, runtime.WithSearchMaxConcurrency(1))
	if err != nil || len(sRes.ProviderErrors) == 0 {
		t.Fatalf("expected provider errors under canceled ctx, got res=%+v err=%v", sRes, err)
	}
	searchReg.Unregister(0)
	searchReg.Unregister(999)
	searchReg.Unregister(sp1)
	searchReg.Unregister(sp2)

	// 8. ToolRegistry
	tr := runtime.NewToolRegistry()
	tr.OnToolsChanged(nil)()
	if _, err := tr.Register("a", extsdk.ToolSpec{Name: "t1"}, nil); err == nil {
		t.Fatal("expected nil handler error")
	}
	if _, err := tr.Register("a", extsdk.ToolSpec{Name: ""}, func(context.Context, extsdk.ToolInvocation) (*extsdk.ToolResult, error) { return nil, nil }); err == nil {
		t.Fatal("expected invalid spec error")
	}
	tid1, err := tr.Register("a", extsdk.ToolSpec{Name: "t.public", RequiredScopes: []string{"s:read"}}, func(context.Context, extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	})
	if err != nil {
		t.Fatalf("register t.public: %v", err)
	}
	tid2, err := tr.RegisterWithPolicy("a", extsdk.ToolSpec{Name: "t.admin"}, extsdk.RoleAdmin, func(context.Context, extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "admin"}, nil
	})
	if err != nil {
		t.Fatalf("register t.admin: %v", err)
	}
	if tr.Version() == 0 || len(tr.List()) != 2 {
		t.Fatalf("unexpected tools ver=%d list=%+v", tr.Version(), tr.List())
	}
	viewerTools := tr.ListForPrincipal(extsdk.Principal{UserID: "v", Role: extsdk.RoleViewer, Scopes: []string{"s:read"}})
	if len(viewerTools) != 1 || viewerTools[0].Name != "t.public" {
		t.Fatalf("ListForPrincipal(viewer) = %+v, want [t.public]", viewerTools)
	}
	adminTools := tr.ListForPrincipal(extsdk.Principal{UserID: "a", Role: extsdk.RoleAdmin, Scopes: []string{"s:read"}})
	if len(adminTools) != 2 {
		t.Fatalf("ListForPrincipal(admin) = %+v, want 2 tools", adminTools)
	}
	tr.Unregister(0)
	tr.Unregister(999)
	tr.Unregister(tid1)
	tr.Unregister(tid2)

	// 9. UISlotRegistry sorting tie-breakers & Unregister edge cases
	ur := runtime.NewUISlotRegistry()
	if _, err := ur.Register("a", extsdk.UISlotContribution{}); err == nil {
		t.Fatal("expected invalid UI slot error")
	}
	u1, err := ur.Register("p-b", extsdk.UISlotContribution{ID: "z", Slot: extsdk.UISlotNavOperations, Order: 1})
	if err != nil {
		t.Fatalf("register u1: %v", err)
	}
	u2, err := ur.Register("p-a", extsdk.UISlotContribution{ID: "b", Slot: extsdk.UISlotNavOperations, Order: 1})
	if err != nil {
		t.Fatalf("register u2: %v", err)
	}
	u3, err := ur.Register("p-a", extsdk.UISlotContribution{ID: "a", Slot: extsdk.UISlotNavOperations, Order: 1})
	if err != nil {
		t.Fatalf("register u3: %v", err)
	}
	u4, err := ur.Register("p-a", extsdk.UISlotContribution{ID: "x", Slot: extsdk.UISlotNavOperations, Order: 0})
	if err != nil {
		t.Fatalf("register u4: %v", err)
	}
	u5, err := ur.Register("p-a", extsdk.UISlotContribution{ID: "y", Slot: extsdk.UISlotNavWorkspace, Order: 5})
	if err != nil {
		t.Fatalf("register u5: %v", err)
	}
	man := ur.Build(ctx, extsdk.Principal{Role: extsdk.RoleOwner})
	if len(man.Slots[extsdk.UISlotNavWorkspace]) != 1 || len(man.Slots[extsdk.UISlotNavOperations]) != 4 {
		t.Fatalf("unexpected UIManifest slots: %+v", man.Slots)
	}
	s1 := man.Slots[extsdk.UISlotNavOperations]
	if s1[0].ID != "x" || s1[1].ID != "a" || s1[2].ID != "b" || s1[3].ID != "z" {
		t.Fatalf("unexpected s1 sort order: %+v", s1)
	}
	ur.Unregister(0)
	ur.Unregister(999)
	for _, id := range []uint64{u1, u2, u3, u4, u5} {
		ur.Unregister(id)
	}
}
