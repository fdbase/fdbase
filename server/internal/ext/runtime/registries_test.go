package runtime_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	goruntime "runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubSearchProvider struct {
	name string
	fn   func(ctx context.Context, p extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error)
}

func (s stubSearchProvider) SearchProviderName() string { return s.name }
func (s stubSearchProvider) Search(ctx context.Context, p extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return s.fn(ctx, p, q)
}

type stubResolver struct {
	can func(uri extsdk.ResourceURI) bool
	fn  func(ctx context.Context, p extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error)
}

func (s stubResolver) CanResolve(uri extsdk.ResourceURI) bool {
	if s.can == nil {
		return true
	}
	return s.can(uri)
}

func (s stubResolver) ResolveResource(ctx context.Context, p extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return s.fn(ctx, p, uri)
}

func TestRegistries_HotUnmountLIFOAndZeroGoroutineLeak(t *testing.T) {
	c := runtime.NewContainer()
	var ticks atomic.Int64
	var order []string

	m := baseManifest("ext-full")
	m.Provides = []string{"cap.full"}
	plugin := funcPlugin{
		manifest: m,
		apply: func(s *runtime.Scope) error {
			s.Defer(func(context.Context) error {
				order = append(order, "first-defer")
				return nil
			})
			s.MountRoute("/api/v1/ext/routes/ext-full", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("ok"))
			}))
			s.RegisterTool(extsdk.ToolSpec{
				Name:        "ext_full_ping",
				Description: "ping",
				RiskLevel:   extsdk.RiskL0,
			}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "pong"}, nil
			})
			s.RegisterSearchProvider(stubSearchProvider{
				name: "ext-full-search",
				fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
					return &extsdk.SearchResponse{
						Hits: []extsdk.SearchHit{{URI: "fdb://s/full/item/1", Title: "Hit1", Kind: "full", Provider: "full"}},
					}, nil
				},
			}, runtime.WithSearchKinds("full"), runtime.WithSearchPriority(10))
			s.RegisterResolver([]string{"full"}, stubResolver{
				fn: func(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
					return &extsdk.ResolvedResource{URI: uri.Format(), Title: "Item1", Kind: uri.Kind, Provider: uri.Provider}, nil
				},
			})
			s.RegisterMetricProvider(runtime.MetricProviderFunc{
				Name: "ext-full-metrics",
				Fn: func(_ context.Context, _, _ string) (runtime.MetricSnapshot, error) {
					return runtime.MetricSnapshot{"full_count": 42}, nil
				},
			})
			s.RegisterScheduler(runtime.ScheduledJobSpec{
				Name:           "ext-full.sweep",
				Interval:       5 * time.Millisecond,
				RunImmediately: true,
			}, func(_ context.Context) {
				ticks.Add(1)
			})
			s.Defer(func(context.Context) error {
				order = append(order, "last-defer")
				return nil
			})
			return nil
		},
	}

	if err := c.Register(plugin); err != nil {
		t.Fatalf("Register: %v", err)
	}
	baseGoroutines := goruntime.NumGoroutine()
	if err := c.ActivatePlugin(context.Background(), "ext-full"); err != nil {
		t.Fatalf("ActivatePlugin: %v", err)
	}

	// Verify all 6 registries are live while active.
	rec := httptest.NewRecorder()
	c.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-full/ping", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on mounted route, got %d", rec.Code)
	}
	if _, ok := c.Tools().Lookup("ext_full_ping"); !ok {
		t.Fatalf("expected tool registered")
	}
	if !c.Search().Has("ext-full-search") {
		t.Fatalf("expected search provider registered")
	}
	sRes, err := c.Search().Search(context.Background(), extsdk.Principal{}, extsdk.SearchQuery{Query: "test", Kinds: []string{"full"}})
	if err != nil || len(sRes.Hits) != 1 {
		t.Fatalf("expected 1 search hit, got %+v err=%v", sRes, err)
	}
	rRes, err := c.Resolvers().Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "full", Kind: "item", ResourceID: "1"})
	if err != nil || rRes.Title != "Item1" {
		t.Fatalf("expected resolved resource Item1, got %+v err=%v", rRes, err)
	}
	mRes := c.Metrics().Collect(context.Background(), "org1", "")
	if mRes.Flat["full_count"] != 42 {
		t.Fatalf("expected full_count=42, got %+v", mRes.Flat)
	}
	if !c.Schedulers().Has("ext-full.sweep") {
		t.Fatalf("expected scheduler registered")
	}
	// Wait briefly for at least 1 tick.
	deadline := time.Now().Add(200 * time.Millisecond)
	for ticks.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	if ticks.Load() == 0 {
		t.Fatalf("expected scheduler to run at least once")
	}

	// Hot-unmount via DeactivatePlugin -> atomic LIFO cleanup across all 6 registries!
	if err := c.DeactivatePlugin(context.Background(), "ext-full"); err != nil {
		t.Fatalf("DeactivatePlugin: %v", err)
	}
	ticksAfterDispose := ticks.Load()
	time.Sleep(20 * time.Millisecond)
	if ticks.Load() != ticksAfterDispose {
		t.Fatalf("scheduler kept ticking after Scope.Dispose: before=%d after=%d", ticksAfterDispose, ticks.Load())
	}
	if len(order) != 2 || order[0] != "last-defer" || order[1] != "first-defer" {
		t.Fatalf("expected strict LIFO defer order [last-defer first-defer], got %v", order)
	}

	// Verify route immediately returns 404.
	rec2 := httptest.NewRecorder()
	c.Router().ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-full/ping", nil))
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after unmount, got %d", rec2.Code)
	}
	if _, ok := c.Tools().Lookup("ext_full_ping"); ok {
		t.Fatalf("expected tool unregistered")
	}
	if c.Search().Has("ext-full-search") {
		t.Fatalf("expected search provider unregistered")
	}
	if _, err := c.Resolvers().Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "full", Kind: "item", ResourceID: "1"}); !errors.Is(err, runtime.ErrResolverNotFound) {
		t.Fatalf("expected ErrResolverNotFound after unmount, got %v", err)
	}
	if c.Schedulers().Has("ext-full.sweep") {
		t.Fatalf("expected scheduler unregistered")
	}
	if len(c.Metrics().Names()) != 0 {
		t.Fatalf("expected 0 metric providers after unmount, got %v", c.Metrics().Names())
	}

	// Verify zero goroutine leak (allow tiny runtime variance).
	goruntime.GC()
	if got := goruntime.NumGoroutine(); got > baseGoroutines+2 {
		t.Fatalf("possible goroutine leak: base=%d after=%d", baseGoroutines, got)
	}
}

func TestSearchRegistry_IsolationPriorityAndBoundedParallel(t *testing.T) {
	sr := runtime.NewSearchRegistry()

	var maxInFlight, curInFlight atomic.Int32
	for i := 0; i < 6; i++ {
		name := "fast-" + string(rune('a'+i))
		prio := 100 - i
		_, err := sr.Register("test", stubSearchProvider{
			name: name,
			fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
				cur := curInFlight.Add(1)
				for {
					prev := maxInFlight.Load()
					if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(5 * time.Millisecond)
				curInFlight.Add(-1)
				return &extsdk.SearchResponse{
					Hits: []extsdk.SearchHit{{URI: "fdb://s/" + name + "/x/1", Title: name}},
				}, nil
			},
		}, runtime.WithSearchKinds("docs"), runtime.WithSearchPriority(prio))
		if err != nil {
			t.Fatalf("register %s: %v", name, err)
		}
	}

	// Add a slow provider that times out + a panicking provider.
	_, _ = sr.Register("slow", stubSearchProvider{
		name: "slow-timeout",
		fn: func(ctx context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		},
	}, runtime.WithSearchKinds("docs"), runtime.WithSearchTimeout(15*time.Millisecond))

	_, _ = sr.Register("panic", stubSearchProvider{
		name: "panic-prov",
		fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			panic("boom")
		},
	}, runtime.WithSearchKinds("docs"))

	// Add a provider for a different kind that should be skipped.
	var skippedCalled atomic.Bool
	_, _ = sr.Register("other", stubSearchProvider{
		name: "other-kind",
		fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			skippedCalled.Store(true)
			return nil, nil
		},
	}, runtime.WithSearchKinds("meetings"))

	res, err := sr.Search(
		context.Background(),
		extsdk.Principal{},
		extsdk.SearchQuery{Query: "q", Kinds: []string{"docs"}},
		runtime.WithSearchMaxConcurrency(3),
	)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if skippedCalled.Load() {
		t.Fatalf("expected non-matching kind provider to be skipped")
	}
	if len(res.Hits) != 6 {
		t.Fatalf("expected 6 hits from fast providers, got %d", len(res.Hits))
	}
	if res.Hits[0].Title != "fast-a" || res.Hits[5].Title != "fast-f" {
		t.Fatalf("expected deterministic descending priority order, got first=%q last=%q", res.Hits[0].Title, res.Hits[5].Title)
	}
	if maxInFlight.Load() > 3 {
		t.Fatalf("bounded concurrency violated: maxInFlight=%d > 3", maxInFlight.Load())
	}
	if _, ok := res.ProviderErrors["slow-timeout"]; !ok {
		t.Fatalf("expected slow-timeout error recorded")
	}
	if _, ok := res.ProviderErrors["panic-prov"]; !ok {
		t.Fatalf("expected panic-prov error recorded")
	}
}

func TestResolverRegistry_PropagatesAuthErrorsAndWildcardFallback(t *testing.T) {
	rr := runtime.NewResolverRegistry()
	errForbidden := errors.New("forbidden")

	_, _ = rr.Register("projects", []string{"projects", "ext:projects"}, stubResolver{
		fn: func(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
			if uri.ResourceID == "secret" {
				return nil, errForbidden
			}
			return &extsdk.ResolvedResource{URI: uri.Format(), Title: "Proj"}, nil
		},
	})
	_, _ = rr.Register("fallback", nil, stubResolver{
		fn: func(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
			return &extsdk.ResolvedResource{URI: uri.Format(), Title: "Wildcard"}, nil
		},
	})

	// Explicit provider hit.
	res, err := rr.Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "ext:projects", Kind: "project", ResourceID: "pub"})
	if err != nil || res.Title != "Proj" {
		t.Fatalf("expected Proj, got %+v err=%v", res, err)
	}
	// Auth error propagated without falling through to wildcard.
	_, err = rr.Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "projects", Kind: "project", ResourceID: "secret"})
	if !errors.Is(err, errForbidden) {
		t.Fatalf("expected errForbidden propagated, got %v", err)
	}
	// Unknown provider falls back to wildcard.
	res, err = rr.Resolve(context.Background(), extsdk.Principal{}, extsdk.ResourceURI{Space: "s", Provider: "custom", Kind: "doc", ResourceID: "1"})
	if err != nil || res.Title != "Wildcard" {
		t.Fatalf("expected Wildcard fallback, got %+v err=%v", res, err)
	}
}

// --- Benchmarks (sub-microsecond lock-free dispatch verification) ---

func BenchmarkDynamicRouter_Hit(b *testing.B) {
	r := runtime.NewDynamicRouter()
	noop := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {})
	for _, p := range []string{"/api/v1/ext/routes/a", "/api/v1/ext/routes/b", "/api/v1/ext/routes/c", "/api/v1/ext/routes/d"} {
		_, _ = r.Mount("test", p, noop)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/c/items", nil)
	w := httptest.NewRecorder()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		r.ServeHTTP(w, req)
	}
}

func BenchmarkToolRegistry_Execute(b *testing.B) {
	tr := runtime.NewToolRegistry()
	res := &extsdk.ToolResult{Content: "ok"}
	_, _ = tr.Register("bench", extsdk.ToolSpec{Name: "bench_tool", Description: "bench", RiskLevel: extsdk.RiskL0}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return res, nil
	})
	ctx := context.Background()
	inv := extsdk.ToolInvocation{ToolName: "bench_tool"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := tr.Execute(ctx, inv); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkResolverRegistry_Resolve(b *testing.B) {
	rr := runtime.NewResolverRegistry()
	resolved := &extsdk.ResolvedResource{URI: "fdb://s/tables/table/1", Title: "T"}
	_, _ = rr.Register("tables", []string{"tables"}, stubResolver{
		fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
			return resolved, nil
		},
	})
	ctx := context.Background()
	uri := extsdk.ResourceURI{Space: "s", Provider: "tables", Kind: "table", ResourceID: "1"}
	p := extsdk.Principal{}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := rr.Resolve(ctx, p, uri); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSearchRegistry_SingleProvider(b *testing.B) {
	sr := runtime.NewSearchRegistry()
	resp := &extsdk.SearchResponse{Hits: []extsdk.SearchHit{{URI: "fdb://s/tables/table/1", Title: "T"}}}
	_, _ = sr.Register("tables", stubSearchProvider{
		name: "tables",
		fn: func(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			return resp, nil
		},
	}, runtime.WithSearchKinds("tables"))
	ctx := context.Background()
	q := extsdk.SearchQuery{Query: "test", Kinds: []string{"tables"}}
	p := extsdk.Principal{}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := sr.Search(ctx, p, q); err != nil {
			b.Fatal(err)
		}
	}
}
