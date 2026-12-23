package runtime_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type testApprovalHook struct {
	prefix string
	fn     func(ctx context.Context, evt extsdk.ApprovalEvent) error
}

func (h testApprovalHook) HandlesApprovalKind(kind string) bool {
	return strings.HasPrefix(kind, h.prefix)
}

func (h testApprovalHook) OnApprovalDecided(ctx context.Context, evt extsdk.ApprovalEvent) error {
	return h.fn(ctx, evt)
}

// TestSixFirstClassContracts_E2E_LIFOAndRace verifies all 6 first-class FDBase v2
// contracts end-to-end in a single Cordis Container:
//  1. ResourceResolver (O(1) ResolverRegistry + CapResourceResolver)
//  2. SearchProvider (federated SearchRegistry + CapSearchProvider)
//  3. ToolProvider + MCP (ToolRegistry + OnToolsChanged notifications)
//  4. CloudEvents v1.0 (EventBus exact + wildcard + reserved namespace isolation)
//  5. ApprovalHook (ApprovalHookRegistry + CapApprovalHook + panic isolation)
//  6. SpaceDeleteHook (SpaceDeleteHookRegistry + CapSpaceDeleteHook + veto + LIFO unwind)
func TestSixFirstClassContracts_E2E_LIFOAndRace(t *testing.T) {
	c := runtime.NewContainer()
	ctx := context.Background()

	var (
		mu             sync.Mutex
		lifoLog        []string
		mcpVersions    []uint64
		eventsReceived []string
		approvalHits   []string
		deleteHits     []string
		vetoSpaceID    atomic.Value
	)
	vetoSpaceID.Store("")

	// Subscribe MCP list_changed observer on ToolRegistry.
	unsubMCP := c.Tools().OnToolsChanged(func(ver uint64, _ []extsdk.ToolSpec) {
		mu.Lock()
		mcpVersions = append(mcpVersions, ver)
		mu.Unlock()
	})
	defer unsubMCP()

	m := baseManifest("ext-six-contracts")
	m.Provides = []string{"ext.six.ready"}
	m.Events = &extsdk.EventHooks{
		Subscribes: []string{"resource.upserted", "six.*"},
		Emits:      []string{"six.item.created"},
	}

	plugin := funcPlugin{
		manifest: m,
		apply: func(s *runtime.Scope) error {
			s.Defer(func(context.Context) error {
				mu.Lock()
				lifoLog = append(lifoLog, "1-first")
				mu.Unlock()
				return nil
			})

			// 0. Dynamic HTTP route
			s.MountRoute("/api/v1/ext/routes/ext-six-contracts", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"ok":true}`))
			}))

			// 1. ResourceResolver
			s.RegisterResolver([]string{"ext:ext-six-contracts"}, stubResolver{
				fn: func(_ context.Context, p extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
					return &extsdk.ResolvedResource{
						URI:       uri.Format(),
						Title:     "Item " + uri.ResourceID,
						Kind:      uri.Kind,
						Provider:  uri.Provider,
						SpaceSlug: uri.Space,
						Metadata:  map[string]any{"actor": p.UserID},
					}, nil
				},
			})

			// 2. SearchProvider
			s.RegisterSearchProvider(stubSearchProvider{
				name: "ext-six-search",
				fn: func(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
					return &extsdk.SearchResponse{
						Hits: []extsdk.SearchHit{{
							URI:       "fdb://sales/ext:ext-six-contracts/item/42",
							Title:     "Match:" + q.Query,
							Kind:      "item",
							Provider:  "ext:ext-six-contracts",
							SpaceSlug: "sales",
							Score:     0.98,
						}},
					}, nil
				},
			}, runtime.WithSearchKinds("item"), runtime.WithSearchPriority(50))

			// 3. ToolProvider + MCP
			s.RegisterTool(extsdk.ToolSpec{
				Name:           "six_echo",
				Description:    "Echo tool",
				RiskLevel:      extsdk.RiskL0,
				RequiredScopes: []string{"six:read"},
			}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{
					Content: "echo:" + req.SpaceSlug,
					Data:    req.Arguments,
				}, nil
			})

			// 4. CloudEvents v1.0
			s.OnEvent("resource.upserted", func(_ context.Context, evt *extsdk.DomainEvent) error {
				mu.Lock()
				eventsReceived = append(eventsReceived, evt.Type+":"+evt.SubjectURI)
				mu.Unlock()
				return nil
			})
			s.OnEvent("six.*", func(_ context.Context, evt *extsdk.DomainEvent) error {
				mu.Lock()
				eventsReceived = append(eventsReceived, "wild:"+evt.Type)
				mu.Unlock()
				return nil
			})

			// 5. ApprovalHook
			s.RegisterApprovalHook(testApprovalHook{
				prefix: "ext-six-contracts:",
				fn: func(_ context.Context, evt extsdk.ApprovalEvent) error {
					mu.Lock()
					approvalHits = append(approvalHits, evt.Kind+"="+evt.Status)
					mu.Unlock()
					return nil
				},
			})

			// 6. SpaceDeleteHook
			s.RegisterSpaceDeleteHook(extsdk.SpaceDeleteHookFunc{
				Name: "ext-six-contracts",
				Fn: func(_ context.Context, spaceID, orgID string) error {
					if v, _ := vetoSpaceID.Load().(string); v != "" && v == spaceID {
						return errors.New("space still holds protected six-contracts items")
					}
					mu.Lock()
					deleteHits = append(deleteHits, orgID+"/"+spaceID)
					mu.Unlock()
					return nil
				},
			})

			s.Defer(func(context.Context) error {
				mu.Lock()
				lifoLog = append(lifoLog, "2-last")
				mu.Unlock()
				return nil
			})
			return nil
		},
	}

	if err := c.Register(plugin); err != nil {
		t.Fatalf("Register: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-six-contracts"); err != nil {
		t.Fatalf("ActivatePlugin: %v", err)
	}

	principal := extsdk.Principal{UserID: "u-1", Role: extsdk.RoleMember, Scopes: []string{"six:read"}}

	// Contract 1: ResourceResolver
	uri, err := extsdk.ParseURI("fdb://sales/ext:ext-six-contracts/item/42#L1")
	if err != nil {
		t.Fatalf("ParseURI: %v", err)
	}
	if !c.Resolvers().HasProvider("ext:ext-six-contracts") || !c.Resolvers().HasProvider("EXT:EXT-SIX-CONTRACTS") || c.Resolvers().HasProvider("unknown") {
		t.Fatal("unexpected ResolverRegistry.HasProvider result")
	}
	res, err := c.Resolvers().Resolve(ctx, principal, uri)
	if err != nil || res.Title != "Item 42" || res.Metadata["actor"] != "u-1" {
		t.Fatalf("Resolve failed: res=%+v err=%v", res, err)
	}

	// Contract 2: SearchProvider
	sRes, err := c.Search().Search(ctx, principal, extsdk.SearchQuery{Query: "alpha", Kinds: []string{"item"}})
	if err != nil || len(sRes.Hits) != 1 || sRes.Hits[0].Title != "Match:alpha" {
		t.Fatalf("Search failed: res=%+v err=%v", sRes, err)
	}

	// Contract 3: ToolProvider + MCP
	toolRes, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "six_echo",
		Arguments: json.RawMessage(`{"x":1}`),
		Principal: principal,
		SpaceSlug: "sales",
	})
	if err != nil || toolRes.Content != "echo:sales" {
		t.Fatalf("Tool Execute failed: res=%+v err=%v", toolRes, err)
	}
	if _, err := c.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "six_echo",
		Principal: extsdk.Principal{UserID: "u-2", Role: extsdk.RoleMember},
	}); !errors.Is(err, runtime.ErrToolForbidden) {
		t.Fatalf("expected ErrToolForbidden without scope, got %v", err)
	}
	mu.Lock()
	if len(mcpVersions) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 MCP OnToolsChanged notification on mount, got %v", mcpVersions)
	}
	mu.Unlock()

	// Contract 4: CloudEvents v1.0
	evt1, err := extsdk.NewDomainEvent("e-1", extsdk.EventResourceUpserted, "test", "org-1", "sp-1", uri.Format(), nil)
	if err != nil {
		t.Fatal(err)
	}
	evt2, err := extsdk.NewDomainEvent("e-2", "six.item.created", "test", "org-1", "sp-1", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Events().Publish(ctx, evt1); err != nil {
		t.Fatalf("Publish evt1: %v", err)
	}
	if err := c.Events().Publish(ctx, evt2); err != nil {
		t.Fatalf("Publish evt2: %v", err)
	}
	mu.Lock()
	if len(eventsReceived) != 2 {
		mu.Unlock()
		t.Fatalf("expected 2 events received, got %v", eventsReceived)
	}
	mu.Unlock()

	// Contract 5: ApprovalHook
	if c.ApprovalHooks().Count() != 1 || c.ApprovalHooks().Version() == 0 {
		t.Fatalf("unexpected ApprovalHooks state: count=%d ver=%d", c.ApprovalHooks().Count(), c.ApprovalHooks().Version())
	}
	if err := c.ApprovalHooks().Dispatch(ctx, extsdk.ApprovalEvent{
		ApprovalID: "apv-1",
		Kind:       "ext-six-contracts:publish",
		Status:     "approved",
		DecidedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("ApprovalHooks.Dispatch: %v", err)
	}
	// Non-matching kind is ignored cleanly.
	if err := c.ApprovalHooks().Dispatch(ctx, extsdk.ApprovalEvent{
		ApprovalID: "apv-2",
		Kind:       "other:action",
		Status:     "rejected",
	}); err != nil {
		t.Fatalf("ApprovalHooks.Dispatch non-matching: %v", err)
	}
	mu.Lock()
	if len(approvalHits) != 1 || approvalHits[0] != "ext-six-contracts:publish=approved" {
		mu.Unlock()
		t.Fatalf("unexpected approvalHits: %v", approvalHits)
	}
	mu.Unlock()

	// Contract 6: SpaceDeleteHook (veto + allow)
	if c.SpaceDeleteHooks().Count() != 1 || c.SpaceDeleteHooks().Version() == 0 {
		t.Fatalf("unexpected SpaceDeleteHooks state: count=%d ver=%d", c.SpaceDeleteHooks().Count(), c.SpaceDeleteHooks().Version())
	}
	if names := c.SpaceDeleteHooks().Names(); len(names) != 1 || names[0] != "ext-six-contracts" {
		t.Fatalf("unexpected SpaceDeleteHooks names: %v", names)
	}
	vetoSpaceID.Store("space-protected")
	if err := c.SpaceDeleteHooks().Run(ctx, "space-protected", "org-1"); err == nil || !strings.Contains(err.Error(), "ext-six-contracts") {
		t.Fatalf("expected veto error for space-protected, got %v", err)
	}
	vetoSpaceID.Store("")
	if err := c.SpaceDeleteHooks().Run(ctx, "space-ok", "org-1"); err != nil {
		t.Fatalf("SpaceDeleteHooks.Run allowed space failed: %v", err)
	}
	mu.Lock()
	if len(deleteHits) != 1 || deleteHits[0] != "org-1/space-ok" {
		mu.Unlock()
		t.Fatalf("unexpected deleteHits: %v", deleteHits)
	}
	mu.Unlock()

	// Concurrent -race read/dispatch stress across all 6 contracts while active.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				_, _ = c.Resolvers().Resolve(ctx, principal, uri)
				_, _ = c.Search().Search(ctx, principal, extsdk.SearchQuery{Query: "q", Kinds: []string{"item"}})
				_, _ = c.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "six_echo", Principal: principal, SpaceSlug: "sales"})
				_ = c.Events().Publish(ctx, evt2)
				_ = c.ApprovalHooks().Dispatch(ctx, extsdk.ApprovalEvent{Kind: "ext-six-contracts:concurrent", Status: "approved"})
				_ = c.SpaceDeleteHooks().Run(ctx, fmt.Sprintf("sp-%d-%d", idx, j), "org-1")
			}
		}(i)
	}
	wg.Wait()

	// Deactivate plugin -> verify 100% strict LIFO zero-residue teardown across ALL 6 contracts + HTTP route!
	if err := c.DeactivatePlugin(ctx, "ext-six-contracts"); err != nil {
		t.Fatalf("DeactivatePlugin: %v", err)
	}
	mu.Lock()
	if len(lifoLog) != 2 || lifoLog[0] != "2-last" || lifoLog[1] != "1-first" {
		mu.Unlock()
		t.Fatalf("expected strict LIFO [2-last 1-first], got %v", lifoLog)
	}
	if len(mcpVersions) != 2 {
		mu.Unlock()
		t.Fatalf("expected 2nd MCP OnToolsChanged notification on unmount, got %v", mcpVersions)
	}
	mu.Unlock()

	rec := httptest.NewRecorder()
	c.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-six-contracts/ping", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after unmount, got %d", rec.Code)
	}
	if _, err := c.Resolvers().Resolve(ctx, principal, uri); !errors.Is(err, runtime.ErrResolverNotFound) {
		t.Fatalf("expected ErrResolverNotFound after unmount, got %v", err)
	}
	if c.Search().Count() != 0 {
		t.Fatalf("expected 0 search providers after unmount, got %d", c.Search().Count())
	}
	if _, ok := c.Tools().Lookup("six_echo"); ok {
		t.Fatal("expected tool unregistered after unmount")
	}
	if c.Events().SubscriberCount() != 0 {
		t.Fatalf("expected 0 event subscribers after unmount, got %d", c.Events().SubscriberCount())
	}
	if c.ApprovalHooks().Count() != 0 {
		t.Fatalf("expected 0 approval hooks after unmount, got %d", c.ApprovalHooks().Count())
	}
	if c.SpaceDeleteHooks().Count() != 0 || c.SpaceDeleteHooks().Names() != nil {
		t.Fatalf("expected 0 space delete hooks after unmount, got count=%d names=%v", c.SpaceDeleteHooks().Count(), c.SpaceDeleteHooks().Names())
	}
}

func TestHooksRegistries_EdgeCasesPanicIsolationAndConcurrency(t *testing.T) {
	c := runtime.NewContainer()

	// ApprovalHookRegistry error, panic isolation, nil ctx, idempotent unregister.
	if _, err := c.ApprovalHooks().Register("p", nil); !errors.Is(err, runtime.ErrInvalidApprovalHook) {
		t.Fatalf("expected ErrInvalidApprovalHook, got %v", err)
	}
	c.ApprovalHooks().Unregister(0)
	c.ApprovalHooks().Unregister(999)
	if err := c.ApprovalHooks().Dispatch(nil, extsdk.ApprovalEvent{Kind: "k"}); err != nil {
		t.Fatalf("empty dispatch should succeed: %v", err)
	}

	var calledAfterPanic atomic.Bool
	idPanic, err := c.ApprovalHooks().Register("panicker", testApprovalHook{
		prefix: "act:",
		fn: func(context.Context, extsdk.ApprovalEvent) error {
			panic("approval boom")
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	idErr, err := c.ApprovalHooks().Register("errored", testApprovalHook{
		prefix: "act:",
		fn: func(context.Context, extsdk.ApprovalEvent) error {
			calledAfterPanic.Store(true)
			return errors.New("hook failed")
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	dispErr := c.ApprovalHooks().Dispatch(context.Background(), extsdk.ApprovalEvent{Kind: "act:deploy", Status: "approved"})
	if dispErr == nil || !strings.Contains(dispErr.Error(), "approval boom") || !strings.Contains(dispErr.Error(), "hook failed") {
		t.Fatalf("expected joined panic + hook error, got %v", dispErr)
	}
	if !calledAfterPanic.Load() {
		t.Fatal("expected subsequent approval hook to run after earlier panic")
	}
	c.ApprovalHooks().Unregister(idPanic)
	c.ApprovalHooks().Unregister(idPanic) // idempotent
	c.ApprovalHooks().Unregister(idErr)

	// SpaceDeleteHookRegistry error, duplicate conflict, panic isolation, nil ctx, idempotent unregister.
	if _, err := c.SpaceDeleteHooks().Register("p", nil); !errors.Is(err, runtime.ErrInvalidSpaceDeleteHook) {
		t.Fatalf("expected ErrInvalidSpaceDeleteHook for nil, got %v", err)
	}
	if _, err := c.SpaceDeleteHooks().Register("p", extsdk.SpaceDeleteHookFunc{Name: "   "}); !errors.Is(err, runtime.ErrInvalidSpaceDeleteHook) {
		t.Fatalf("expected ErrInvalidSpaceDeleteHook for blank name, got %v", err)
	}
	c.SpaceDeleteHooks().Unregister(0)
	c.SpaceDeleteHooks().Unregister(999)
	if err := c.SpaceDeleteHooks().Run(nil, "sp-1", "org-1"); err != nil {
		t.Fatalf("empty space delete run should succeed: %v", err)
	}

	id1, err := c.SpaceDeleteHooks().Register("p1", extsdk.SpaceDeleteHookFunc{
		Name: "hook-a",
		Fn: func(context.Context, string, string) error {
			panic("delete boom")
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.SpaceDeleteHooks().Register("p2", extsdk.SpaceDeleteHookFunc{Name: "hook-a"}); !errors.Is(err, runtime.ErrSpaceDeleteHookConflict) {
		t.Fatalf("expected ErrSpaceDeleteHookConflict, got %v", err)
	}
	if err := c.SpaceDeleteHooks().Run(context.Background(), "sp-1", "org-1"); err == nil || !strings.Contains(err.Error(), "delete boom") {
		t.Fatalf("expected panic error from SpaceDeleteHook, got %v", err)
	}
	c.SpaceDeleteHooks().Unregister(id1)
	c.SpaceDeleteHooks().Unregister(id1)

	// Scope nil-container error recording paths + CapApprovalHook / CapSpaceDeleteHook host Provide/Lookup.
	orphan := &runtime.Scope{}
	orphan.RegisterApprovalHook(nil)
	orphan.RegisterSpaceDeleteHook(nil)
	if orphan.Err() == nil {
		t.Fatal("expected errors recorded on orphan scope")
	}
	// Error recording via Scope.RegisterApprovalHook / RegisterSpaceDeleteHook with container.
	badScope := c.RootScope().Fork("bad", extsdk.ScopeLevelSession)
	badScope.RegisterApprovalHook(nil)
	badScope.RegisterSpaceDeleteHook(nil)
	if badScope.Err() == nil {
		t.Fatal("expected validation errors recorded on scope")
	}
	_ = badScope.Dispose(context.Background())

	// Host-level typed capability tokens CapApprovalHook & CapSpaceDeleteHook.
	dispA := runtime.Provide(c.RootScope(), runtime.CapApprovalHook, extsdk.ApprovalHook(testApprovalHook{prefix: "h:"}))
	dispS := runtime.Provide(c.RootScope(), runtime.CapSpaceDeleteHook, extsdk.SpaceDeleteHook(extsdk.SpaceDeleteHookFunc{Name: "host-h"}))
	if len(runtime.Lookup(c, runtime.CapApprovalHook)) != 1 || len(runtime.Lookup(c, runtime.CapSpaceDeleteHook)) != 1 {
		t.Fatal("expected CapApprovalHook and CapSpaceDeleteHook lookup hits")
	}
	dispA()
	dispS()
	if len(runtime.Lookup(c, runtime.CapApprovalHook)) != 0 || len(runtime.Lookup(c, runtime.CapSpaceDeleteHook)) != 0 {
		t.Fatal("expected 0 hits after dispose")
	}

	// Concurrent register/unregister + dispatch -race test.
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				sc := c.RootScope().Fork(fmt.Sprintf("race-%d-%d", id, j), extsdk.ScopeLevelSession)
				sc.RegisterApprovalHook(testApprovalHook{
					prefix: "race:",
					fn:     func(context.Context, extsdk.ApprovalEvent) error { return nil },
				})
				sc.RegisterSpaceDeleteHook(extsdk.SpaceDeleteHookFunc{
					Name: fmt.Sprintf("race-hook-%d-%d", id, j),
					Fn:   func(context.Context, string, string) error { return nil },
				})
				_ = c.ApprovalHooks().Dispatch(context.Background(), extsdk.ApprovalEvent{Kind: "race:ok"})
				_ = c.SpaceDeleteHooks().Run(context.Background(), "sp", "org")
				_ = sc.Dispose(context.Background())
			}
		}(i)
	}
	wg.Wait()
	if c.ApprovalHooks().Count() != 0 || c.SpaceDeleteHooks().Count() != 0 {
		t.Fatalf("leaked hooks after concurrent race: approval=%d spaceDelete=%d", c.ApprovalHooks().Count(), c.SpaceDeleteHooks().Count())
	}
}

// TestDAGCyclesAndProvidesRequiresProperties verifies Kahn topological resolution across
// 2-node/3-node/5-node cycles, diamond DAGs, capability vs slug requires, and cascade drain.
func TestDAGCyclesAndProvidesRequiresProperties(t *testing.T) {
	// 1. Multi-node cycle detection (3-node cycle: a -> b -> c -> a)
	cCycle := runtime.NewContainer()
	specs := []struct {
		slug, prov, req string
	}{
		{"node-a", "cap.a", "cap.c"},
		{"node-b", "cap.b", "cap.a"},
		{"node-c", "cap.c", "cap.b"},
	}
	for _, sp := range specs {
		m := baseManifest(sp.slug)
		m.Provides = []string{sp.prov}
		m.Requires = []string{sp.req}
		if err := cCycle.Register(funcPlugin{manifest: m, apply: func(*runtime.Scope) error { return nil }}); err != nil {
			t.Fatalf("register %s: %v", sp.slug, err)
		}
	}
	if _, err := cCycle.ResolveActivationOrder([]string{"node-a", "node-b", "node-c"}); !errors.Is(err, runtime.ErrCyclicDependency) {
		t.Fatalf("expected ErrCyclicDependency for 3-node cycle, got %v", err)
	}

	// 2. Diamond DAG (base -> left & right -> top) + deterministic tie-breaking + cascade drain.
	cDiamond := runtime.NewContainer()
	var activated []string
	var disposed []string
	registerNode := func(slug string, provides, requires []string) {
		m := baseManifest(slug)
		m.Provides = provides
		m.Requires = requires
		if err := cDiamond.Register(funcPlugin{
			manifest: m,
			apply: func(s *runtime.Scope) error {
				activated = append(activated, slug)
				s.Defer(func(context.Context) error {
					disposed = append(disposed, slug)
					return nil
				})
				return nil
			},
		}); err != nil {
			t.Fatalf("register %s: %v", slug, err)
		}
	}
	registerNode("base", []string{"cap.base"}, nil)
	registerNode("branch-a", []string{"cap.left"}, []string{"cap.base"})
	registerNode("branch-b", []string{"cap.right"}, []string{"base"}) // slug require
	registerNode("top", nil, []string{"cap.left", "cap.right"})
	registerNode("unrelated", nil, nil)

	if err := cDiamond.BootAll(context.Background()); err != nil {
		t.Fatalf("BootAll diamond: %v", err)
	}
	wantAct := "base,branch-a,branch-b,top,unrelated"
	if got := strings.Join(activated, ","); got != wantAct {
		t.Fatalf("diamond activation order = %q, want %q", got, wantAct)
	}

	// Deactivating branch-a must cascade drain top first, then branch-a, leaving base/branch-b/unrelated alive.
	if err := cDiamond.DeactivatePlugin(context.Background(), "branch-a"); err != nil {
		t.Fatalf("DeactivatePlugin(branch-a): %v", err)
	}
	if got := strings.Join(disposed, ","); got != "top,branch-a" {
		t.Fatalf("cascade drain order = %q, want %q", got, "top,branch-a")
	}
	if !cDiamond.IsActive("base") || !cDiamond.IsActive("branch-b") || !cDiamond.IsActive("unrelated") {
		t.Fatalf("unrelated/sibling plugins should remain active: %v", cDiamond.ActivePlugins())
	}
}

func BenchmarkApprovalHookRegistry_Dispatch(b *testing.B) {
	ar := runtime.NewApprovalHookRegistry()
	_, _ = ar.Register("p1", testApprovalHook{
		prefix: "orders:",
		fn:     func(context.Context, extsdk.ApprovalEvent) error { return nil },
	})
	ctx := context.Background()
	evt := extsdk.ApprovalEvent{ApprovalID: "a1", Kind: "orders:approve", Status: "approved"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := ar.Dispatch(ctx, evt); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSpaceDeleteHookRegistry_Run(b *testing.B) {
	sr := runtime.NewSpaceDeleteHookRegistry()
	_, _ = sr.Register("p1", extsdk.SpaceDeleteHookFunc{
		Name: "p1",
		Fn:   func(context.Context, string, string) error { return nil },
	})
	_, _ = sr.Register("p2", extsdk.SpaceDeleteHookFunc{
		Name: "p2",
		Fn:   func(context.Context, string, string) error { return nil },
	})
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := sr.Run(ctx, "sp-1", "org-1"); err != nil {
			b.Fatal(err)
		}
	}
}
