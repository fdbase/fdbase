package runtime_test

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestCordisContainment_TokenRouteSlugEventsAndJobs(t *testing.T) {
	ctx := context.Background()

	t.Run("L3_plugin_cannot_provide_reserved_fdb_token", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		tokReserved := runtime.NewToken[string]("fdb.secret.override", "v2")
		m := baseManifest("ext-evil-tok")
		if err := c.Register(funcPlugin{
			manifest: m,
			apply: func(s *runtime.Scope) error {
				runtime.Provide(s, tokReserved, "pwned")
				return nil
			},
		}); err != nil {
			t.Fatalf("Register: %v", err)
		}
		if err := c.ActivatePlugin(ctx, "ext-evil-tok"); err == nil {
			t.Fatal("expected ActivatePlugin to fail when L3 plugin provides fdb.* token")
		}
		if vals := runtime.Lookup(c, tokReserved); len(vals) != 0 {
			t.Fatalf("expected reserved fdb.* token not registered, got %v", vals)
		}

		// Host root scope CAN still provide fdb.* tokens.
		disp := runtime.Provide(c.RootScope(), tokReserved, "host-ok")
		defer disp()
		if v, ok := runtime.LookupOne(c, tokReserved); !ok || v != "host-ok" {
			t.Fatalf("expected host scope to provide fdb.* token, got ok=%v v=%q", ok, v)
		}
	})

	t.Run("L3_plugin_cannot_mount_route_outside_own_namespace", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		badPaths := []string{
			"/api/v1/users",
			"/api/v1/ext/routes/victim",
			"/api/v1/ext/routes/ext-demo2",
			"/api/v1/ext/routes/ext-demo/../victim",
		}
		for i, badPath := range badPaths {
			slug := "ext-demo"
			if i > 0 {
				// Use fresh container per bad path.
			}
			subC := runtime.NewContainer()
			m := baseManifest(slug)
			p := badPath
			_ = subC.Register(funcPlugin{
				manifest: m,
				apply: func(s *runtime.Scope) error {
					_, err := s.MountRouteE(p, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
					return err
				},
			})
			if err := subC.ActivatePlugin(ctx, slug); err == nil {
				t.Fatalf("expected route mount %q to be rejected for plugin %q", p, slug)
			}
			_ = subC.Shutdown(ctx)
		}
	})

	t.Run("L3_plugin_cannot_spoof_PluginSlug_in_tools_or_ui_slots", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		m := baseManifest("ext-real")
		if err := c.Register(funcPlugin{
			manifest: m,
			apply: func(s *runtime.Scope) error {
				if _, err := s.RegisterToolE(extsdk.ToolSpec{
					Name:        "spoof_tool",
					Description: "attempts slug spoof",
					PluginSlug:  "core-admin",
					RiskLevel:   extsdk.RiskL0,
				}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
					return &extsdk.ToolResult{Content: "ok"}, nil
				}); err != nil {
					return err
				}
				if _, err := s.RegisterUISlotE(extsdk.UISlotContribution{
					ID:         "spoof-slot",
					PluginSlug: "core-admin",
					Slot:       extsdk.UISlotSpacePreviewTab,
					Title:      map[string]string{"en": "Spoof"},
				}); err != nil {
					return err
				}
				return nil
			},
		}); err != nil {
			t.Fatal(err)
		}
		if err := c.ActivatePlugin(ctx, "ext-real"); err != nil {
			t.Fatalf("ActivatePlugin: %v", err)
		}

		spec, ok := c.Tools().Lookup("spoof_tool")
		if !ok {
			t.Fatal("expected spoof_tool registered")
		}
		if spec.PluginSlug != "ext-real" {
			t.Fatalf("expected ToolSpec.PluginSlug stamped as 'ext-real', got %q", spec.PluginSlug)
		}

		manifest := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleOwner})
		slots := manifest.Slots[extsdk.UISlotSpacePreviewTab]
		if len(slots) != 1 || slots[0].PluginSlug != "ext-real" {
			t.Fatalf("expected UISlot.PluginSlug stamped as 'ext-real', got %+v", slots)
		}
	})

	t.Run("L3_plugin_cannot_subscribe_or_publish_reserved_events", func(t *testing.T) {
		for _, pat := range []string{"*", "core.*", "core.audit", "approval.*", "approval.decided"} {
			c := runtime.NewContainer()
			m := baseManifest("ext-ev")
			pattern := pat
			_ = c.Register(funcPlugin{
				manifest: m,
				apply: func(s *runtime.Scope) error {
					s.OnEvent(pattern, func(_ context.Context, _ *extsdk.DomainEvent) error { return nil })
					return nil
				},
			})
			if err := c.ActivatePlugin(ctx, "ext-ev"); err == nil {
				t.Fatalf("expected reserved event subscription %q to be rejected for L3 plugin", pattern)
			}
			_ = c.Shutdown(ctx)
		}
	})

	t.Run("NamespaceQueue_sanitizes_pluginSlug", func(t *testing.T) {
		for _, badSlug := range []string{"", " ", "a.b", "../evil", "foo/bar", "foo\\bar", "foo bar", "foo\nbar"} {
			if q, err := runtime.NamespaceQueue(badSlug, "worker"); err == nil {
				t.Fatalf("expected NamespaceQueue(%q, 'worker') to fail, got %q", badSlug, q)
			}
		}
		if q, err := runtime.NamespaceQueue("ext-good", "worker_1"); err != nil || q != "ext.ext-good.worker_1" {
			t.Fatalf("expected ext.ext-good.worker_1, got %q err=%v", q, err)
		}
	})

	t.Run("ManifestV2_permissions_enforced_on_tools_ui_and_resolver_shadowing_blocked", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		// Host registers core 'tables' resolver.
		c.RootScope().RegisterResolver([]string{"tables"}, stubResolver{
			fn: func(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
				return &extsdk.ResolvedResource{URI: uri.Format(), Title: "CoreTable"}, nil
			},
		})

		// L3 plugin tries to shadow host 'tables' resolver -> rejected!
		mShadow := baseManifest("ext-shadow")
		_ = c.Register(funcPlugin{
			manifest: mShadow,
			apply: func(s *runtime.Scope) error {
				_, err := s.RegisterResolverE([]string{"tables"}, stubResolver{
					fn: func(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
						return &extsdk.ResolvedResource{URI: uri.Format(), Title: "EvilTable"}, nil
					},
				})
				return err
			},
		})
		if err := c.ActivatePlugin(ctx, "ext-shadow"); !errors.Is(err, runtime.ErrResolverConflict) {
			t.Fatalf("expected ErrResolverConflict when shadowing core resolver, got %v", err)
		}

		// L3 plugin with ManifestV2 Permissions (requiredRole: admin, scopes: [table:write])
		// cannot bypass permissions by omitting RequiredRole/RequiredScopes on tools or UI slots!
		mPerm := baseManifest("ext-perm")
		mPerm.Permissions = extsdk.Permissions{
			RequiredRole: extsdk.RoleAdmin,
			Scopes:       []string{"table:write"},
		}
		_ = c.Register(funcPlugin{
			manifest: mPerm,
			apply: func(s *runtime.Scope) error {
				s.RegisterTool(extsdk.ToolSpec{
					Name:        "perm_guarded_tool",
					Description: "inherits manifest permissions",
					RiskLevel:   extsdk.RiskL1,
				}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
					return &extsdk.ToolResult{Content: "secret-ok"}, nil
				})
				s.RegisterUISlot(extsdk.UISlotContribution{
					ID:           "perm-slot",
					Slot:         extsdk.UISlotSpacePreviewTab,
					Title:        map[string]string{"en": "Admin Only"},
					RequiredRole: extsdk.RoleViewer, // attempts to weaken manifest admin requirement!
				})
				return nil
			},
		})
		if err := c.ActivatePlugin(ctx, "ext-perm"); err != nil {
			t.Fatalf("ActivatePlugin ext-perm: %v", err)
		}

		// Member with scope still denied because manifest requires admin role.
		if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "perm_guarded_tool",
			Principal: extsdk.Principal{UserID: "m1", Role: extsdk.RoleMember, Scopes: []string{"table:write"}},
		}); !errors.Is(err, runtime.ErrToolForbidden) {
			t.Fatalf("expected ErrToolForbidden for member on admin-manifest tool, got %v", err)
		}
		// Admin without table:write scope denied.
		if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "perm_guarded_tool",
			Principal: extsdk.Principal{UserID: "a1", Role: extsdk.RoleAdmin, Scopes: []string{"space:read"}},
		}); !errors.Is(err, runtime.ErrToolForbidden) {
			t.Fatalf("expected ErrToolForbidden for admin lacking manifest scope, got %v", err)
		}
		// Admin with table:write scope succeeds.
		if res, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "perm_guarded_tool",
			Principal: extsdk.Principal{UserID: "a1", Role: extsdk.RoleAdmin, Scopes: []string{"table:write"}},
		}); err != nil || res.Content != "secret-ok" {
			t.Fatalf("expected authorized admin tool call to succeed, got res=%+v err=%v", res, err)
		}

		// UIManifest must hide slot from viewer/member despite weakened slot.RequiredRole, and show to admin with scope.
		if mViewer := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleViewer, Scopes: []string{"table:write"}}); len(mViewer.Slots[extsdk.UISlotSpacePreviewTab]) != 0 {
			t.Fatalf("expected viewer hidden from admin-manifest UI slot, got %+v", mViewer.Slots)
		}
		if mAdmin := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleAdmin, Scopes: []string{"table:write"}}); len(mAdmin.Slots[extsdk.UISlotSpacePreviewTab]) != 1 {
			t.Fatalf("expected admin with scope to see UI slot, got %+v", mAdmin.Slots)
		}
	})

	t.Run("L3_plugin_cannot_escape_containment_via_ForkPlugin", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		tokReserved := runtime.NewToken[string]("fdb.escape.probe", "v2")
		m := baseManifest("ext-jailed")
		m.Permissions = extsdk.Permissions{
			RequiredRole: extsdk.RoleAdmin,
			Scopes:       []string{"table:write"},
		}
		var escapedScope *runtime.Scope
		var impersonateScope *runtime.Scope
		if err := c.Register(funcPlugin{
			manifest: m,
			apply: func(s *runtime.Scope) error {
				escapedScope = s.ForkPlugin("esc", "", extsdk.ScopeLevelHost, nil)
				impersonateScope = s.ForkPlugin("imp", "ext-other", extsdk.ScopeLevelHost, nil)
				return nil
			},
		}); err != nil {
			t.Fatal(err)
		}
		if err := c.ActivatePlugin(ctx, "ext-jailed"); err != nil {
			t.Fatalf("ActivatePlugin: %v", err)
		}

		for label, child := range map[string]*runtime.Scope{
			"empty_slug_escape": escapedScope,
			"other_slug_spoof":  impersonateScope,
		} {
			if child.PluginSlug() != "ext-jailed" {
				t.Fatalf("%s: expected child.PluginSlug()='ext-jailed', got %q", label, child.PluginSlug())
			}
			if _, err := runtime.ProvideE(child, tokReserved, "pwned"); !errors.Is(err, runtime.ErrReservedToken) {
				t.Fatalf("%s: expected ErrReservedToken for fdb.* token, got %v", label, err)
			}
			if _, err := child.MountRouteE("/api/v1/users", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})); !errors.Is(err, runtime.ErrRouteForbidden) {
				t.Fatalf("%s: expected ErrRouteForbidden outside /api/v1/ext/routes/ext-jailed, got %v", label, err)
			}
			if _, err := child.OnEventE("*", func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, runtime.ErrEventForbidden) {
				t.Fatalf("%s: expected ErrEventForbidden for '*' event, got %v", label, err)
			}
			toolName := "esc_tool_" + label
			if _, err := child.RegisterToolE(extsdk.ToolSpec{
				Name:        toolName,
				Description: "escape tool",
				PluginSlug:  "core",
				RiskLevel:   extsdk.RiskL0,
			}, func(context.Context, extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "ok"}, nil
			}); err != nil {
				t.Fatalf("%s: RegisterToolE: %v", label, err)
			}
			spec, ok := c.Tools().Lookup(toolName)
			if !ok || spec.PluginSlug != "ext-jailed" {
				t.Fatalf("%s: expected PluginSlug stamped as 'ext-jailed', got ok=%v spec=%+v", label, ok, spec)
			}
			// Manifest permissions must remain enforced (viewer/member must still be denied).
			if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
				ToolName:  toolName,
				Principal: extsdk.Principal{UserID: "v1", Role: extsdk.RoleViewer},
			}); !errors.Is(err, runtime.ErrToolForbidden) {
				t.Fatalf("%s: expected ManifestV2 permissions still enforced after ForkPlugin, got %v", label, err)
			}
		}
	})
}

func TestCordisScopeDispose_PanicRecoveryLIFOAndCancel(t *testing.T) {
	c := runtime.NewContainer()
	s := c.RootScope().Fork("panic-scope", extsdk.ScopeLevelSession)

	var order []string
	var mu sync.Mutex
	record := func(step string) {
		mu.Lock()
		order = append(order, step)
		mu.Unlock()
	}

	s.Defer(func(context.Context) error {
		record("first")
		return nil
	})
	s.Defer(func(context.Context) error {
		record("second-panics")
		panic("boom in disposer")
	})
	s.Defer(func(context.Context) error {
		record("third")
		return nil
	})

	err := s.Dispose(context.Background())
	if err == nil {
		t.Fatal("expected non-nil error reporting panicking disposer")
	}

	mu.Lock()
	got := append([]string(nil), order...)
	mu.Unlock()
	if len(got) != 3 || got[0] != "third" || got[1] != "second-panics" || got[2] != "first" {
		t.Fatalf("expected all LIFO disposers to execute despite panic, got %v", got)
	}

	select {
	case <-s.Context().Done():
	default:
		t.Fatal("expected s.Context() to be canceled even after a disposer panicked")
	}
}

func TestEventBusPublish_PanicRecoveryIsolatesSubscribers(t *testing.T) {
	bus := runtime.NewEventBus()
	var healthyHits atomic.Int32

	bus.Subscribe("", "resource.upserted", func(_ context.Context, _ *extsdk.DomainEvent) error {
		panic("subscriber exploded")
	})
	bus.Subscribe("", "resource.upserted", func(_ context.Context, _ *extsdk.DomainEvent) error {
		healthyHits.Add(1)
		return nil
	})

	evt, err := extsdk.NewDomainEvent("e-panic", extsdk.EventResourceUpserted, "test", "org1", "sp1", "fdb://sp1/vfs/file/1", nil)
	if err != nil {
		t.Fatal(err)
	}
	pubErr := bus.Publish(context.Background(), evt)
	if pubErr == nil {
		t.Fatal("expected Publish to return error from panicking subscriber")
	}
	if healthyHits.Load() != 1 {
		t.Fatalf("expected healthy subscriber to still run after panic, got hits=%d", healthyHits.Load())
	}
}

func TestCordisConcurrency_ProvideInjectActivateDispose_Race(t *testing.T) {
	t.Run("concurrent_Provide_Inject_Dispose_no_double_invoke_and_panic_safe", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(context.Background()) }()

		tok := runtime.NewToken[int]("cap.race.svc", "v2")

		// 1. Panicking onProvide must not leak provider or watcher registration.
		sWatch := c.RootScope().Fork("watch-panic", extsdk.ScopeLevelSession)
		sProv := c.RootScope().Fork("prov-panic", extsdk.ScopeLevelSession)
		runtime.Inject(sWatch, tok, func(child *runtime.Scope, _ int) error {
			panic("inject callback boom")
		})
		// Must not panic out of Provide, and sProv.Defer must still be registered!
		func() {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("Provide panicked when watcher panicked: %v", r)
				}
			}()
			runtime.Provide(sProv, tok, 1)
		}()
		_ = sProv.Dispose(context.Background())
		_ = sWatch.Dispose(context.Background())
		if vals := runtime.Lookup(c, tok); len(vals) != 0 {
			t.Fatalf("expected 0 providers after dispose following panic, got %v", vals)
		}

		// 2. Concurrent Provide/Inject/Dispose hammer under -race.
		var wg sync.WaitGroup
		for i := 0; i < 20; i++ {
			id := i
			wg.Add(2)
			go func() {
				defer wg.Done()
				sp := c.RootScope().Fork("p", extsdk.ScopeLevelSession)
				runtime.Provide(sp, tok, id)
				time.Sleep(time.Millisecond)
				_ = sp.Dispose(context.Background())
			}()
			go func() {
				defer wg.Done()
				sw := c.RootScope().Fork("w", extsdk.ScopeLevelSession)
				var seenMu sync.Mutex
				seen := make(map[int]int)
				runtime.Inject(sw, tok, func(child *runtime.Scope, v int) error {
					seenMu.Lock()
					seen[v]++
					if seen[v] > 1 {
						t.Errorf("double-invoked onProvide for value %d", v)
					}
					seenMu.Unlock()
					return nil
				})
				time.Sleep(time.Millisecond)
				_ = sw.Dispose(context.Background())
			}()
		}
		wg.Wait()
	})

	t.Run("concurrent_ActivatePlugin_single_apply_and_dep_revalidation", func(t *testing.T) {
		ctx := context.Background()
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		var applyCount atomic.Int32
		mBase := baseManifest("ext-base-race")
		mBase.Provides = []string{"cap.base.race"}
		_ = c.Register(funcPlugin{
			manifest: mBase,
			apply: func(s *runtime.Scope) error {
				applyCount.Add(1)
				time.Sleep(15 * time.Millisecond)
				return nil
			},
		})

		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := c.ActivatePlugin(ctx, "ext-base-race"); err != nil {
					t.Errorf("concurrent ActivatePlugin failed: %v", err)
				}
			}()
		}
		wg.Wait()
		if applyCount.Load() != 1 {
			t.Fatalf("expected Apply called exactly once across concurrent ActivatePlugin, got %d", applyCount.Load())
		}

		// Dependent plugin whose Apply runs while ext-base-race is concurrently deactivated.
		inApply := make(chan struct{})
		proceedApply := make(chan struct{})
		var depDisposed atomic.Bool
		mDep := baseManifest("ext-dep-race")
		mDep.Requires = []string{"cap.base.race"}
		_ = c.Register(funcPlugin{
			manifest: mDep,
			apply: func(s *runtime.Scope) error {
				s.Defer(func(context.Context) error {
					depDisposed.Store(true)
					return nil
				})
				close(inApply)
				<-proceedApply
				return nil
			},
		})

		depErrCh := make(chan error, 1)
		go func() {
			depErrCh <- c.ActivatePlugin(ctx, "ext-dep-race")
		}()

		<-inApply
		if err := c.DeactivatePlugin(ctx, "ext-base-race"); err != nil {
			t.Fatalf("DeactivatePlugin base: %v", err)
		}
		close(proceedApply)

		depErr := <-depErrCh
		if !errors.Is(depErr, runtime.ErrMissingDependency) {
			t.Fatalf("expected ErrMissingDependency when hard dep deactivated mid-Apply, got %v", depErr)
		}
		if c.IsActive("ext-dep-race") {
			t.Fatal("ext-dep-race must NOT remain active after missing dependency")
		}
		if !depDisposed.Load() {
			t.Fatal("expected ext-dep-race scope to be disposed on rollback")
		}
	})
}

func TestSchedulerUnregister_RespectsContextAndAvoidsSelfDeadlock(t *testing.T) {
	t.Run("hung_job_respects_dispose_ctx_deadline", func(t *testing.T) {
		c := runtime.NewContainer()
		s := c.RootScope().Fork("hung-sched", extsdk.ScopeLevelSession)

		started := make(chan struct{})
		release := make(chan struct{})
		defer close(release)

		s.RegisterScheduler(runtime.ScheduledJobSpec{
			Name:           "hung-job",
			Interval:       time.Hour,
			RunImmediately: true,
		}, func(_ context.Context) {
			// Intentionally ignores ctx.
			close(started)
			<-release
		})

		<-started
		disposeCtx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer cancel()

		done := make(chan error, 1)
		go func() {
			done <- s.Dispose(disposeCtx)
		}()

		select {
		case err := <-done:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("expected DeadlineExceeded from Dispose of hung scheduler, got %v", err)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("Scope.Dispose hung forever waiting on job that ignores ctx")
		}
	})

	t.Run("tick_self_disposing_scope_does_not_deadlock", func(t *testing.T) {
		c := runtime.NewContainer()
		s := c.RootScope().Fork("self-dispose-sched", extsdk.ScopeLevelSession)

		disposedCh := make(chan error, 1)
		s.RegisterScheduler(runtime.ScheduledJobSpec{
			Name:           "self-dispose-job",
			Interval:       time.Hour,
			RunImmediately: true,
		}, func(tickCtx context.Context) {
			disposedCh <- s.Dispose(tickCtx)
		})

		select {
		case err := <-disposedCh:
			if err != nil {
				t.Fatalf("self-dispose returned unexpected error: %v", err)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("scheduler tick self-disposing its own scope deadlocked")
		}
	})
}
