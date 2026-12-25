package extensions

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

// SetCatalogNetsecPolicyForTest overrides catalogNetsecPolicy during tests and returns a restore callback.
func SetCatalogNetsecPolicyForTest(p netsec.Policy) func() {
	catalogCacheMu.Lock()
	prev := catalogNetsecPolicy
	catalogNetsecPolicy = p
	catalogCacheMu.Unlock()
	ResetCatalogCacheForTest()
	return func() {
		catalogCacheMu.Lock()
		catalogNetsecPolicy = prev
		catalogCacheMu.Unlock()
		ResetCatalogCacheForTest()
	}
}

// DownloadVerifiedRegistryArtifactForTest exposes downloadVerifiedRegistryArtifact to external tests.
func DownloadVerifiedRegistryArtifactForTest(
	ctx context.Context,
	artifact *RegistryArtifactFile,
	maxBytes int64,
	policy netsec.Policy,
) ([]byte, string, error) {
	return downloadVerifiedRegistryArtifact(ctx, artifact, maxBytes, policy)
}

func TestResolveRegistryInstallOrder_KahnDAGCyclesAndMissing(t *testing.T) {
	// 1. Diamond DAG: app -> [b, c], b -> a, c -> a => deterministic [a, b, c, app]
	diamond := map[string]catalogEntryRecord{
		"a":   {Slug: "a", Species: "plugin"},
		"b":   {Slug: "b", Species: "plugin", RequiresPlugins: []string{"a"}},
		"c":   {Slug: "c", Species: "plugin", RequiresPlugins: []string{"a"}},
		"app": {Slug: "app", Species: "template", RequiresPlugins: []string{"c", "b"}},
	}
	order, missing, err := resolveRegistryInstallOrder([]string{"app"}, diamond, nil, false)
	if err != nil {
		t.Fatalf("diamond DAG failed: %v", err)
	}
	if len(missing) != 0 {
		t.Fatalf("expected 0 missing, got %v", missing)
	}
	want := "a,b,c,app"
	if strings.Join(order, ",") != want {
		t.Fatalf("expected deterministic order %s, got %v", want, order)
	}

	// 2. 3-node cycle: x -> y -> z -> x
	cyclic := map[string]catalogEntryRecord{
		"x": {Slug: "x", RequiresPlugins: []string{"y"}},
		"y": {Slug: "y", RequiresPlugins: []string{"z"}},
		"z": {Slug: "z", RequiresPlugins: []string{"x"}},
	}
	if _, _, err := resolveRegistryInstallOrder([]string{"x"}, cyclic, nil, false); !errors.Is(err, ErrCyclicRegistryDependency) {
		t.Fatalf("expected ErrCyclicRegistryDependency for 3-node cycle, got %v", err)
	}

	// 3. Self-dependency: s -> s
	selfDep := map[string]catalogEntryRecord{
		"s": {Slug: "s", RequiresPlugins: []string{"s"}},
	}
	if _, _, err := resolveRegistryInstallOrder([]string{"s"}, selfDep, nil, false); !errors.Is(err, ErrCyclicRegistryDependency) {
		t.Fatalf("expected ErrCyclicRegistryDependency for self-dependency, got %v", err)
	}

	// 4. Missing dependency fails closed when allowMissing=false, reports missing when allowMissing=true
	incomplete := map[string]catalogEntryRecord{
		"tpl": {Slug: "tpl", Species: "template", RequiresPlugins: []string{"ext-missing"}},
	}
	if _, _, err := resolveRegistryInstallOrder([]string{"tpl"}, incomplete, nil, false); !errors.Is(err, ErrMissingRegistryDependency) {
		t.Fatalf("expected ErrMissingRegistryDependency, got %v", err)
	}
	orderPartial, missingList, err := resolveRegistryInstallOrder([]string{"tpl"}, incomplete, nil, true)
	if err != nil {
		t.Fatalf("allowMissing=true unexpected err: %v", err)
	}
	if len(missingList) != 1 || missingList[0] != "ext-missing" || len(orderPartial) != 1 || orderPartial[0] != "tpl" {
		t.Fatalf("unexpected partial resolution: order=%v missing=%v", orderPartial, missingList)
	}
}

func TestDownloadVerifiedRegistryArtifact_SizeCapAndRedirectSSRF(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oversized.fdbpkg":
			_, _ = w.Write(make([]byte, 2048))
		case "/redirect-ssrf":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	policy := netsec.Policy{AllowLoopback: true, DisableProxy: true}

	// 1. Oversized payload exceeds cap -> ErrBodyTooLarge.
	if _, _, err := downloadVerifiedRegistryArtifact(
		context.Background(),
		&RegistryArtifactFile{URL: srv.URL + "/oversized.fdbpkg"},
		1024,
		policy,
	); !errors.Is(err, netsec.ErrBodyTooLarge) {
		t.Fatalf("expected ErrBodyTooLarge for oversized payload, got %v", err)
	}

	// 2. Redirect to cloud metadata IP -> ErrSSRFBlocked.
	if _, _, err := downloadVerifiedRegistryArtifact(
		context.Background(),
		&RegistryArtifactFile{URL: srv.URL + "/redirect-ssrf"},
		1024*1024,
		policy,
	); !errors.Is(err, netsec.ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for redirect to metadata IP, got %v", err)
	}
}

func TestParseRegistryIndexBytes_PresetsAndRequiresPlugins(t *testing.T) {
	raw := []byte(`{
		"schemaVersion": "fdbase.registry.index/v1",
		"plugins": [
			{
				"slug": "ext-pm",
				"id": "fdbase.ext-pm",
				"species": "plugin",
				"category": "tool",
				"tier": "tier2",
				"version": "1.0.0",
				"name": {"en": "PM", "zh-CN": "项目管理"}
			}
		],
		"templates": [
			{
				"slug": "project-delivery-starter",
				"id": "fdbase.project-delivery-starter",
				"species": "template",
				"tier": "tier1",
				"version": "1.0.0",
				"requiresPlugins": ["ext-pm"],
				"name": {"en": "Project Delivery", "zh-CN": "项目交付"}
			}
		],
		"presets": [
			{
				"schemaVersion": "fdbase.registry.preset/v1",
				"id": "personal-ai-starter",
				"version": "1.0.0",
				"mode": "opc",
				"name": {"en": "Personal AI", "zh-CN": "个人AI"},
				"description": {"en": "Quiet solo", "zh-CN": "极简单人"},
				"builtin_modules": {"enable": ["kb", "tables"], "disable": ["meetings"]},
				"plugins": [],
				"templates": [],
				"theme": "tone-light"
			}
		]
	}`)
	cat, err := parseRegistryIndexBytes(raw)
	if err != nil {
		t.Fatalf("parseRegistryIndexBytes: %v", err)
	}
	if len(cat.packs) != 1 || len(cat.packs[0].Meta.RequiresPlugins) != 1 || cat.packs[0].Meta.RequiresPlugins[0] != "ext-pm" {
		t.Fatalf("expected pack requiresPlugins=[ext-pm], got %+v", cat.packs)
	}
	if len(cat.presets) != 1 || cat.presets[0].ID != "personal-ai-starter" || cat.presets[0].Mode != "opc" || cat.presets[0].Source != "registry" {
		t.Fatalf("unexpected parsed presets: %+v", cat.presets)
	}
	if len(cat.presets[0].BuiltinModules.Enable) != 2 || len(cat.presets[0].BuiltinModules.Disable) != 1 {
		t.Fatalf("unexpected preset builtin_modules: %+v", cat.presets[0].BuiltinModules)
	}
}
