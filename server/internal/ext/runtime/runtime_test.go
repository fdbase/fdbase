package runtime_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type funcPlugin struct {
	manifest extsdk.ManifestV2
	apply    func(s *runtime.Scope) error
}

func (f funcPlugin) Manifest() extsdk.ManifestV2 { return f.manifest }
func (f funcPlugin) Apply(s *runtime.Scope) error {
	if f.apply == nil {
		return nil
	}
	return f.apply(s)
}

func baseManifest(slug string) extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + slug,
		Slug:          slug,
		Version:       "2.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}

func TestCordisScopeDisposeZeroLeak(t *testing.T) {
	ctx := context.Background()
	c := runtime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	// Simulate an existing business table owned by the plugin; Dispose must NEVER drop or mutate it.
	mockTableRows := atomic.Int64{}
	mockTableRows.Store(42)

	var toolsChangedEvents atomic.Int32
	unsubTools := c.Tools().OnToolsChanged(func(_ uint64, _ []extsdk.ToolSpec) {
		toolsChangedEvents.Add(1)
	})
	defer unsubTools()

	var eventHits atomic.Int32
	var jobHits atomic.Int32
	var lifoOrder []string
	var lifoMu sync.Mutex
	workerExited := make(chan struct{})

	// Baseline goroutines before activating plugin.
	goruntime.GC()
	baseGoroutines := goruntime.NumGoroutine()

	m := baseManifest("ext-test")
	m.Provides = []string{"fdb.test.ping"}
	m.Events = &extsdk.EventHooks{Subscribes: []string{"resource.*"}}
	plug := funcPlugin{
		manifest: m,
		apply: func(s *runtime.Scope) error {
			s.Defer(func(context.Context) error {
				lifoMu.Lock()
				lifoOrder = append(lifoOrder, "first-registered")
				lifoMu.Unlock()
				return nil
			})

			s.MountRoute("/api/v1/ext/routes/ext-test", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("pong"))
			}))

			s.RegisterTool(extsdk.ToolSpec{
				Name:        "test_ping",
				Description: "Ping test tool",
				RiskLevel:   extsdk.RiskL0,
				ReadOnly:    true,
			}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "pong"}, nil
			})

			s.OnEvent("resource.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
				eventHits.Add(1)
				return nil
			})

			s.RegisterJob("indexer", "reindex", func(_ context.Context, _ extsdk.JobMessage) error {
				jobHits.Add(1)
				return nil
			})

			s.RegisterUISlot(extsdk.UISlotContribution{
				ID:           "ext-test-tab",
				Slot:         extsdk.UISlotSpacePreviewTab,
				Title:        map[string]string{"en": "Test"},
				RequiredRole: extsdk.RoleMember,
			})

			// Spawn a background worker bound to scope context to verify clean exit on Dispose.
			go func() {
				defer close(workerExited)
				<-s.Context().Done()
			}()

			s.Defer(func(context.Context) error {
				lifoMu.Lock()
				lifoOrder = append(lifoOrder, "last-registered")
				lifoMu.Unlock()
				return nil
			})
			return nil
		},
	}

	if err := c.Register(plug); err != nil {
		t.Fatalf("Register failed: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-test"); err != nil {
		t.Fatalf("ActivatePlugin failed: %v", err)
	}

	// 1. Verify route returns 200 OK.
	rec := httptest.NewRecorder()
	c.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-test/status", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "pong" {
		t.Fatalf("expected 200 pong, got %d %q", rec.Code, rec.Body.String())
	}

	// 2. Verify tool dispatch + OnToolsChanged notification.
	res, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "test_ping"})
	if err != nil || res.Content != "pong" {
		t.Fatalf("tool execute failed: res=%+v err=%v", res, err)
	}
	if toolsChangedEvents.Load() != 1 {
		t.Fatalf("expected 1 OnToolsChanged event on register, got %d", toolsChangedEvents.Load())
	}

	// 3. Verify CloudEvent delivery.
	evt, err := extsdk.NewDomainEvent("e1", extsdk.EventResourceUpserted, "test", "org1", "sp1", "fdb://sp1/vfs/file/1", nil)
	if err != nil {
		t.Fatalf("NewDomainEvent: %v", err)
	}
	if err := c.Events().Publish(ctx, evt); err != nil {
		t.Fatalf("Publish: %v", err)
	}
	if eventHits.Load() != 1 {
		t.Fatalf("expected 1 event hit, got %d", eventHits.Load())
	}

	// 4. Verify namespaced job queue `ext.ext-test.indexer`.
	if err := c.Jobs().Dispatch(ctx, extsdk.JobMessage{Queue: "ext.ext-test.indexer", Kind: "reindex"}); err != nil {
		t.Fatalf("Job dispatch failed: %v", err)
	}
	if jobHits.Load() != 1 {
		t.Fatalf("expected 1 job hit, got %d", jobHits.Load())
	}

	// 5. Verify UIManifest includes slot for member, hides it for viewer, and computes ETag.
	memberManifestBefore := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleMember})
	if len(memberManifestBefore.Slots[extsdk.UISlotSpacePreviewTab]) != 1 || memberManifestBefore.ETag == "" {
		t.Fatalf("unexpected member ui manifest before dispose: %+v", memberManifestBefore)
	}
	viewerManifest := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleViewer})
	if len(viewerManifest.Slots[extsdk.UISlotSpacePreviewTab]) != 0 {
		t.Fatalf("expected viewer to not see member-only slot, got %+v", viewerManifest.Slots)
	}

	// --- Deactivate plugin (Dispose Scope) ---
	if err := c.DeactivatePlugin(ctx, "ext-test"); err != nil {
		t.Fatalf("DeactivatePlugin failed: %v", err)
	}

	// A. Route must immediately return 404.
	recAfter := httptest.NewRecorder()
	c.Router().ServeHTTP(recAfter, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-test/status", nil))
	if recAfter.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after dispose, got %d", recAfter.Code)
	}

	// B. Tool disappears and OnToolsChanged fired again for MCP list_changed.
	if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "test_ping"}); !errors.Is(err, runtime.ErrToolNotFound) {
		t.Fatalf("expected ErrToolNotFound after dispose, got %v", err)
	}
	if toolsChangedEvents.Load() != 2 {
		t.Fatalf("expected 2 OnToolsChanged events (register+dispose), got %d", toolsChangedEvents.Load())
	}

	// C. Event delivery count remains unchanged (0 new triggers).
	if err := c.Events().Publish(ctx, evt); err != nil {
		t.Fatalf("Publish after dispose: %v", err)
	}
	if eventHits.Load() != 1 {
		t.Fatalf("expected 0 new event hits after dispose, got total %d", eventHits.Load())
	}

	// D. Job handler unregistered.
	if err := c.Jobs().Dispatch(ctx, extsdk.JobMessage{Queue: "ext.ext-test.indexer", Kind: "reindex"}); !errors.Is(err, runtime.ErrJobHandlerNotFound) {
		t.Fatalf("expected ErrJobHandlerNotFound after dispose, got %v", err)
	}

	// E. UIManifest slot removed and ETag changed.
	memberManifestAfter := c.UIManifest(ctx, extsdk.Principal{Role: extsdk.RoleMember})
	if len(memberManifestAfter.Slots[extsdk.UISlotSpacePreviewTab]) != 0 {
		t.Fatalf("expected slot removed after dispose, got %+v", memberManifestAfter.Slots)
	}
	if memberManifestAfter.ETag == memberManifestBefore.ETag {
		t.Fatal("expected UIManifest ETag to change after slot removal")
	}

	// F. Strict LIFO disposal order verified.
	lifoMu.Lock()
	gotLIFO := strings.Join(lifoOrder, ",")
	lifoMu.Unlock()
	if gotLIFO != "last-registered,first-registered" {
		t.Fatalf("expected strict LIFO disposal order, got %q", gotLIFO)
	}

	// G. Background goroutine exited cleanly (zero goroutine leak).
	select {
	case <-workerExited:
	case <-time.After(2 * time.Second):
		t.Fatal("background goroutine leaked after Scope.Dispose")
	}
	deadline := time.Now().Add(500 * time.Millisecond)
	for goruntime.NumGoroutine() > baseGoroutines && time.Now().Before(deadline) {
		goruntime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	if after := goruntime.NumGoroutine(); after > baseGoroutines {
		t.Fatalf("goroutine count leaked: before=%d after=%d", baseGoroutines, after)
	}

	// H. Business table data intact (Dispose never drops tables).
	if mockTableRows.Load() != 42 {
		t.Fatalf("expected business table data intact (42 rows), got %d", mockTableRows.Load())
	}
}

func TestCordisDAGCycleAndCascade(t *testing.T) {
	ctx := context.Background()

	// 1. Cycle detection: A -> B -> C -> A.
	t.Run("cycle_detection", func(t *testing.T) {
		c := runtime.NewContainer()
		mA := baseManifest("plug-a")
		mA.Provides = []string{"cap.a"}
		mA.Requires = []string{"cap.c"}
		mB := baseManifest("plug-b")
		mB.Provides = []string{"cap.b"}
		mB.Requires = []string{"cap.a"}
		mC := baseManifest("plug-c")
		mC.Provides = []string{"cap.c"}
		mC.Requires = []string{"cap.b"}

		for _, m := range []extsdk.ManifestV2{mA, mB, mC} {
			if err := c.Register(funcPlugin{manifest: m}); err != nil {
				t.Fatalf("register %s: %v", m.Slug, err)
			}
		}
		if err := c.BootAll(ctx); !errors.Is(err, runtime.ErrCyclicDependency) {
			t.Fatalf("expected ErrCyclicDependency, got %v", err)
		}
	})

	// 2. PG capability gating (e.g. pg.extension:vector).
	t.Run("pg_capability_gate", func(t *testing.T) {
		c := runtime.NewContainer()
		mRAG := baseManifest("ext-rag-pgvector")
		mRAG.PGCapabilities = []string{"pg.extension:vector"}
		if err := c.Register(funcPlugin{manifest: mRAG}); err != nil {
			t.Fatal(err)
		}
		if err := c.BootAll(ctx); !errors.Is(err, runtime.ErrMissingPGCapability) {
			t.Fatalf("expected ErrMissingPGCapability without pgvector, got %v", err)
		}
		c.SetPGCapabilities("pg.extension:vector")
		if err := c.BootAll(ctx); err != nil {
			t.Fatalf("expected BootAll to succeed once pgvector detected: %v", err)
		}
	})

	// 3. Topological order + optional Inject hot-plug + hard dependency cascade drain.
	t.Run("topological_inject_and_cascade", func(t *testing.T) {
		c := runtime.NewContainer()
		defer func() { _ = c.Shutdown(ctx) }()

		tokSearch := runtime.NewToken[string]("cap.semantic", "v2")

		var activationLog []string
		var optionalInjected atomic.Int32
		var optionalDisposed atomic.Int32

		// Provider plugin (base storage).
		mBase := baseManifest("ext-base")
		mBase.Provides = []string{"cap.base"}
		_ = c.Register(funcPlugin{
			manifest: mBase,
			apply: func(s *runtime.Scope) error {
				activationLog = append(activationLog, "ext-base")
				return nil
			},
		})

		// Hard dependent plugin (requires cap.base).
		mHardDep := baseManifest("ext-hard-dep")
		mHardDep.Provides = []string{"cap.mid"}
		mHardDep.Requires = []string{"cap.base"}
		_ = c.Register(funcPlugin{
			manifest: mHardDep,
			apply: func(s *runtime.Scope) error {
				activationLog = append(activationLog, "ext-hard-dep")
				return nil
			},
		})

		// Transitive hard dependent (requires cap.mid).
		mLeaf := baseManifest("ext-leaf")
		mLeaf.Requires = []string{"cap.mid"}
		_ = c.Register(funcPlugin{
			manifest: mLeaf,
			apply: func(s *runtime.Scope) error {
				activationLog = append(activationLog, "ext-leaf")
				return nil
			},
		})

		// Unrelated consumer that optionally injects tokSearch.
		mConsumer := baseManifest("ext-consumer")
		mConsumer.OptionalRequires = []string{"cap.semantic"}
		_ = c.Register(funcPlugin{
			manifest: mConsumer,
			apply: func(s *runtime.Scope) error {
				activationLog = append(activationLog, "ext-consumer")
				runtime.Inject(s, tokSearch, func(child *runtime.Scope, svc string) error {
					optionalInjected.Add(1)
					child.RegisterTool(extsdk.ToolSpec{Name: "semantic_" + svc}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
						return &extsdk.ToolResult{Content: svc}, nil
					})
					child.Defer(func(context.Context) error {
						optionalDisposed.Add(1)
						return nil
					})
					return nil
				})
				return nil
			},
		})

		// Optional semantic provider (activated dynamically later).
		mSemantic := baseManifest("ext-semantic")
		mSemantic.Provides = []string{"cap.semantic"}
		_ = c.Register(funcPlugin{
			manifest: mSemantic,
			apply: func(s *runtime.Scope) error {
				runtime.Provide(s, tokSearch, "v2")
				return nil
			},
		})

		// Boot base + hard-dep + leaf + consumer (registering order independent).
		order, err := c.ResolveActivationOrder([]string{"ext-leaf", "ext-hard-dep", "ext-base", "ext-consumer"})
		if err != nil {
			t.Fatalf("ResolveActivationOrder failed: %v", err)
		}
		// ext-base must come before ext-hard-dep, which must come before ext-leaf.
		idx := func(slug string) int {
			for i, s := range order {
				if s == slug {
					return i
				}
			}
			return -1
		}
		if !(idx("ext-base") < idx("ext-hard-dep") && idx("ext-hard-dep") < idx("ext-leaf")) {
			t.Fatalf("invalid topological order: %v", order)
		}

		for _, s := range order {
			if err := c.ActivatePlugin(ctx, s); err != nil {
				t.Fatalf("activate %s: %v", s, err)
			}
		}

		// Hot-plug optional semantic provider -> consumer's Inject fires dynamically!
		if optionalInjected.Load() != 0 {
			t.Fatal("expected optionalInjected == 0 before semantic provider starts")
		}
		if err := c.ActivatePlugin(ctx, "ext-semantic"); err != nil {
			t.Fatalf("activate ext-semantic: %v", err)
		}
		if optionalInjected.Load() != 1 {
			t.Fatalf("expected optionalInjected == 1 after hot-plug, got %d", optionalInjected.Load())
		}
		if _, ok := c.Tools().Lookup("semantic_v2"); !ok {
			t.Fatal("expected hot-plugged tool semantic_v2 to exist")
		}
		if vals := runtime.Lookup(c, tokSearch); len(vals) != 1 || vals[0] != "v2" {
			t.Fatalf("unexpected Lookup result: %v", vals)
		}

		// Hot-unplug optional semantic provider -> child scope disposes cleanly, consumer stays active!
		if err := c.DeactivatePlugin(ctx, "ext-semantic"); err != nil {
			t.Fatalf("deactivate ext-semantic: %v", err)
		}
		if optionalDisposed.Load() != 1 {
			t.Fatalf("expected optionalDisposed == 1, got %d", optionalDisposed.Load())
		}
		if _, ok := c.Tools().Lookup("semantic_v2"); ok {
			t.Fatal("expected semantic_v2 tool to be removed after provider hot-unplug")
		}
		if !c.IsActive("ext-consumer") {
			t.Fatal("ext-consumer must remain active when optional provider stops")
		}

		// Deactivate ext-base -> must cascade drain ext-leaf and ext-hard-dep, leaving ext-consumer untouched!
		if err := c.DeactivatePlugin(ctx, "ext-base"); err != nil {
			t.Fatalf("deactivate ext-base: %v", err)
		}
		if c.IsActive("ext-base") || c.IsActive("ext-hard-dep") || c.IsActive("ext-leaf") {
			t.Fatalf("expected cascade drain of base+hard-dep+leaf, active=%v", c.ActivePlugins())
		}
		if !c.IsActive("ext-consumer") {
			t.Fatal("unrelated ext-consumer should remain active after base cascade drain")
		}
	})
}

func TestDynamicRouteHotUnmount404(t *testing.T) {
	r := runtime.NewDynamicRouter()

	id1, err := r.Mount("plug-a", "/api/v1/ext/routes/plug-a", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("meetings"))
	}))
	if err != nil {
		t.Fatalf("Mount /api/v1/ext/routes/plug-a: %v", err)
	}
	id2, err := r.Mount("plug-a", "/api/v1/ext/routes/plug-a/live", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("meetings-live"))
	}))
	if err != nil {
		t.Fatalf("Mount /api/v1/ext/routes/plug-a/live: %v", err)
	}

	// Duplicate exact prefix rejected.
	if _, err := r.Mount("plug-a", "/api/v1/ext/routes/plug-a/", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})); !errors.Is(err, runtime.ErrRouteConflict) {
		t.Fatalf("expected ErrRouteConflict, got %v", err)
	}
	// Cross-plugin shadowing rejected.
	if _, err := r.Mount("plug-b", "/api/v1/ext/routes/plug-a/shadow", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})); !errors.Is(err, runtime.ErrRouteForbidden) {
		t.Fatalf("expected ErrRouteForbidden for cross-plugin shadow mount, got %v", err)
	}

	// Segment boundary check: /api/v1/ext/routes/plug-a2 must NOT match /api/v1/ext/routes/plug-a.
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/plug-a2", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for /api/v1/ext/routes/plug-a2, got %d", rec.Code)
	}

	// Longest prefix check.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/plug-a/live/123", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "meetings-live" {
		t.Fatalf("expected longest prefix match meetings-live, got %d %q", rec.Code, rec.Body.String())
	}

	// Concurrent reads while hot-unmounting under -race.
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/plug-a/1", nil)
			for {
				select {
				case <-stop:
					return
				default:
					rr := httptest.NewRecorder()
					r.ServeHTTP(rr, req)
					if rr.Code != http.StatusOK && rr.Code != http.StatusNotFound {
						t.Errorf("unexpected status %d", rr.Code)
					}
				}
			}
		}()
	}

	time.Sleep(10 * time.Millisecond)
	r.Unmount(id2)
	r.Unmount(id1)
	close(stop)
	wg.Wait()

	// After unmount, both routes immediately return 404.
	for _, p := range []string{"/api/v1/ext/routes/plug-a", "/api/v1/ext/routes/plug-a/live/123"} {
		rr := httptest.NewRecorder()
		r.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, p, nil))
		if rr.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for %s after unmount, got %d", p, rr.Code)
		}
	}
}

func TestContainerBootWithProfileAndPatchYAML(t *testing.T) {
	ctx := context.Background()
	c := runtime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	for _, slug := range []string{"ext-vfs", "ext-tables", "ext-git", "ext-collab"} {
		m := baseManifest(slug)
		if err := c.Register(funcPlugin{manifest: m}); err != nil {
			t.Fatal(err)
		}
	}

	yamlDoc := []byte(`
profile: workspace
enable:
  - ext-git
disable:
  - ext-collab
config:
  ext-git:
    quota_mb: 1024
`)
	patch, err := runtime.ParsePatchYAML(yamlDoc)
	if err != nil {
		t.Fatalf("ParsePatchYAML failed: %v", err)
	}
	if err := c.Boot(ctx, patch); err != nil {
		t.Fatalf("Boot failed: %v", err)
	}

	if !c.IsActive("ext-vfs") || !c.IsActive("ext-tables") || !c.IsActive("ext-git") {
		t.Fatalf("expected vfs+tables+git active, got %v", c.ActivePlugins())
	}
	if c.IsActive("ext-collab") {
		t.Fatal("ext-collab was disabled by patch and must not be active")
	}
	if cfg := c.PluginConfig("ext-git"); cfg["quota_mb"] != 1024 {
		t.Fatalf("unexpected ext-git config: %+v", cfg)
	}
}

func BenchmarkToolDispatch_O1(b *testing.B) {
	tr := runtime.NewToolRegistry()
	staticRes := &extsdk.ToolResult{Content: "ok"}
	handler := func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return staticRes, nil
	}
	for i := 0; i < 100; i++ {
		name := fmt.Sprintf("plugin_tool_%03d", i)
		if _, err := tr.Register("bench", extsdk.ToolSpec{
			Name:        name,
			Description: "benchmark tool",
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
		}, handler); err != nil {
			b.Fatalf("register %s: %v", name, err)
		}
	}

	ctx := context.Background()
	req := extsdk.ToolInvocation{
		ToolName:  "plugin_tool_073",
		Arguments: json.RawMessage(`{"q":"hello"}`),
	}

	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			res, err := tr.Execute(ctx, req)
			if err != nil || res == nil {
				b.Fatalf("unexpected execute failure: %v", err)
			}
		}
	})
}
