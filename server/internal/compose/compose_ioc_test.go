package compose

import (
	"context"
	"testing"

	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubMemStore struct {
	spaces []storage.Space
}

func (s *stubMemStore) BackendName() string { return "memory-stub" }
func (s *stubMemStore) ListSpaces(_ context.Context) ([]storage.Space, error) {
	return s.spaces, nil
}
func (s *stubMemStore) GetSpaceBySlug(_ context.Context, orgID, slug string) (storage.Space, error) {
	for _, sp := range s.spaces {
		if sp.Slug == slug && (orgID == "" || sp.OrgID == "" || sp.OrgID == orgID) {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}
func (s *stubMemStore) CreateSpace(_ context.Context, in storage.CreateSpaceInput) (storage.Space, error) {
	return storage.Space{ID: "sp-new", Slug: in.Slug, Name: in.Name}, nil
}

type mockSearchProvider struct {
	name string
	hits []extsdk.SearchHit
}

func (m mockSearchProvider) SearchProviderName() string { return m.name }
func (m mockSearchProvider) Search(_ context.Context, _ extsdk.Principal, _ extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	return &extsdk.SearchResponse{Hits: m.hits}, nil
}

type mockResourceResolver struct {
	title string
}

func (m mockResourceResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "custom-ext"
}
func (m mockResourceResolver) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     m.title,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: uri.Space,
		Summary:   "resolved via Cordis ResolverRegistry",
	}, nil
}

func TestSearchService_DynamicScopeAddAndDispose(t *testing.T) {
	c := extruntime.NewContainer()
	store := &stubMemStore{
		spaces: []storage.Space{{ID: "sp-1", Slug: "org-all", Name: "Org All"}},
	}
	svc := &SearchService{
		Store:     store,
		Container: c,
	}

	pluginScope := c.RootScope().Fork("plugin:custom-ext", extsdk.ScopeLevelHost)
	pluginScope.RegisterSearchProvider(mockSearchProvider{
		name: "custom-ext",
		hits: []extsdk.SearchHit{{
			URI:       "fdb://org-all/custom-ext/widget/42",
			Title:     "Widget 42",
			Snippet:   "dynamic widget",
			Kind:      "widget",
			Provider:  "custom-ext",
			SpaceSlug: "org-all",
			Score:     0.95,
		}},
	})
	pluginScope.RegisterResolver([]string{"custom-ext"}, mockResourceResolver{title: "Widget 42"})

	// Active: search and resolve both succeed.
	res, err := svc.Search(context.Background(), "widget", "", "", 10)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if res.Total != 1 || res.Counts["extensions"] != 1 || res.Items[0].Title != "Widget 42" {
		t.Fatalf("expected 1 dynamic hit, got %+v", res)
	}
	resolved, err := svc.Resolve(context.Background(), "fdb://org-all/custom-ext/widget/42")
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !resolved.Found || resolved.Title != "Widget 42" {
		t.Fatalf("expected resolved Widget 42, got %+v", resolved)
	}

	// Dispose scope -> search provider & resolver vanish immediately.
	if err := pluginScope.Dispose(context.Background()); err != nil {
		t.Fatalf("Dispose: %v", err)
	}
	res2, err := svc.Search(context.Background(), "widget", "", "", 10)
	if err != nil {
		t.Fatalf("Search after dispose: %v", err)
	}
	if res2.Total != 0 {
		t.Fatalf("expected 0 hits after dispose, got %+v", res2)
	}
	resolved2, err := svc.Resolve(context.Background(), "fdb://org-all/custom-ext/widget/42")
	if err != nil {
		t.Fatalf("Resolve after dispose: %v", err)
	}
	if resolved2.Found {
		t.Fatalf("expected Found=false after dispose, got %+v", resolved2)
	}
}

func TestMCPService_BuildCatalogProjectsFromToolRegistry(t *testing.T) {
	c := extruntime.NewContainer()
	svc := NewMCPService(MCPService{
		Container: c,
	})
	defer svc.Close()

	cat1 := svc.BuildCatalog(context.Background(), "http://127.0.0.1:8080")
	if len(cat1.Tools) != 8 {
		t.Fatalf("expected 8 builtin MCP tools, got %d", len(cat1.Tools))
	}

	pluginScope := c.RootScope().Fork("plugin:extra", extsdk.ScopeLevelHost)
	pluginScope.RegisterTool(extsdk.ToolSpec{
		Name:        "extra_status",
		Description: "Plugin status",
		RiskLevel:   extsdk.RiskL0,
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "ok"}, nil
	})

	cat2 := svc.BuildCatalog(context.Background(), "http://127.0.0.1:8080")
	if len(cat2.Tools) != 9 {
		t.Fatalf("expected 9 tools after dynamic plugin tool registration, got %d", len(cat2.Tools))
	}

	_ = pluginScope.Dispose(context.Background())
	cat3 := svc.BuildCatalog(context.Background(), "http://127.0.0.1:8080")
	if len(cat3.Tools) != 8 {
		t.Fatalf("expected 8 tools after scope dispose, got %d", len(cat3.Tools))
	}
}

func TestDashboardService_DynamicMetricProvider(t *testing.T) {
	c := extruntime.NewContainer()
	svc := &DashboardService{Container: c}

	wfScope := c.RootScope().Fork("plugin:workflows", extsdk.ScopeLevelHost)
	wfScope.RegisterMetricProvider(extruntime.MetricProviderFunc{
		Name: "workflows",
		Fn: func(_ context.Context, _, _ string) (extruntime.MetricSnapshot, error) {
			return extruntime.MetricSnapshot{"failed_workflow_runs_24h": int64(3)}, nil
		},
	})

	gov := svc.CollectGovernanceHealth(context.Background(), "org1", coreops.DualLedgerReport{})
	if gov.FailedWorkflowRuns24h != 3 || gov.Status != "critical" {
		t.Fatalf("expected failed_workflow_runs_24h=3 status=critical, got %+v", gov)
	}

	_ = wfScope.Dispose(context.Background())
	gov2 := svc.CollectGovernanceHealth(context.Background(), "org1", coreops.DualLedgerReport{})
	if gov2.FailedWorkflowRuns24h != 0 {
		t.Fatalf("expected failed_workflow_runs_24h=0 after dispose, got %+v", gov2)
	}
}

func BenchmarkSearchService_ResolveDynamic(b *testing.B) {
	c := extruntime.NewContainer()
	store := &stubMemStore{
		spaces: []storage.Space{{ID: "sp-1", Slug: "org-all", Name: "Org All"}},
	}
	c.RootScope().RegisterResolver([]string{"custom-ext"}, mockResourceResolver{title: "Widget 42"})
	svc := &SearchService{
		Store:     store,
		Container: c,
	}
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := svc.Resolve(ctx, "fdb://org-all/custom-ext/widget/42")
		if err != nil || !res.Found {
			b.Fatalf("resolve failed: res=%+v err=%v", res, err)
		}
	}
}
