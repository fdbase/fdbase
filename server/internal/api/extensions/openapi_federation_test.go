package extensions

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestBuildFederatedOpenAPI_MergesNamespacesSanitizesAndSynthesizes(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })

	reg := registry.New()
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: container, Registry: reg})
	t.Cleanup(func() { _ = hub.Close() })

	sockDir, err := os.MkdirTemp("/tmp", "fdb-fed-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "f.sock")
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	// Plugin A provides an inline OpenAPI 3.1 spec with valid paths, a traversal path,
	// a cross-plugin path attempt, and an external $ref that must be stripped.
	inlineSpecA := `{
		"openapi": "3.1.0",
		"paths": {
			"/records": {
				"get": {
					"operationId": "listRecords",
					"summary": "List records",
					"servers": [{"url": "https://evil.example"}],
					"responses": {
						"200": {
							"description": "OK",
							"content": {
								"application/json": {
									"schema": {"$ref": "#/components/schemas/Record"}
								}
							}
						}
					}
				}
			},
			"/../admin/users": {
				"get": {"summary": "Traversal attempt"}
			},
			"/api/v1/ext/routes/ext-other/hijack": {
				"get": {"summary": "Cross-plugin attempt"}
			}
		},
		"components": {
			"schemas": {
				"Record": {
					"type": "object",
					"properties": {
						"id": {"type": "string"},
						"ext": {"$ref": "https://evil.example/ssrf.json"}
					}
				}
			}
		}
	}`

	peerA, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS A: %v", err)
	}
	t.Cleanup(func() { _ = peerA.Close() })

	regA, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug:   "ext-alpha",
		Version:      "1.2.0",
		Capabilities: []string{extwire.MethodHTTPInvoke, extwire.CapabilityHTTPAssets},
		Metadata:     map[string]string{"openapi_json": inlineSpecA},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-alpha",
			Slug:          "ext-alpha",
			Version:       "1.2.0",
			Name:          map[string]string{"en": "Alpha App"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{extwire.MethodHTTPInvoke, extwire.CapabilityHTTPAssets},
			UISlots: []extsdk.UISlotContribution{
				{ID: "alpha-view", Slot: extsdk.UISlotViewRoute, Title: map[string]string{"en": "Alpha"}, Entry: "/apps/ext-alpha/index.html"},
			},
		},
	})
	if _, _, err := peerA.Call(ctx, extwire.MethodPluginRegister, regA); err != nil {
		t.Fatalf("register ext-alpha: %v", err)
	}

	// Plugin B exposes http.invoke without inline OpenAPI spec -> synthesized discovery stub.
	peerB, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS B: %v", err)
	}
	t.Cleanup(func() { _ = peerB.Close() })

	regB, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug:   "ext-beta",
		Version:      "0.9.0",
		Capabilities: []string{extwire.MethodHTTPInvoke},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-beta",
			Slug:          "ext-beta",
			Version:       "0.9.0",
			Name:          map[string]string{"en": "Beta Service"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{extwire.MethodHTTPInvoke},
		},
	})
	if _, _, err := peerB.Call(ctx, extwire.MethodPluginRegister, regB); err != nil {
		t.Fatalf("register ext-beta: %v", err)
	}

	// Mount HTTP route and verify via GET /api/v1/extensions/openapi.json.
	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Test", "1.0.0"))
	h := &Handler{ExtRegistry: reg, Container: container, WireHub: hub}
	h.RegisterHuma(api)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/openapi.json", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/openapi.json status=%d body=%s", rec.Code, rec.Body.String())
	}

	var doc FederatedOpenAPIDocument
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("decode federated openapi: %v", err)
	}
	if doc.OpenAPI != "3.1.0" {
		t.Fatalf("openapi version = %q, want 3.1.0", doc.OpenAPI)
	}
	if len(doc.Plugins) != 2 {
		t.Fatalf("expected 2 federated plugins, got %d: %+v", len(doc.Plugins), doc.Plugins)
	}
	if doc.Plugins[0].Slug != "ext-alpha" || doc.Plugins[0].SpecSource != "inline" || doc.Plugins[0].AssetsPath != "/apps/ext-alpha/" {
		t.Fatalf("unexpected ext-alpha summary: %+v", doc.Plugins[0])
	}
	if doc.Plugins[1].Slug != "ext-beta" || doc.Plugins[1].SpecSource != "synthesized" {
		t.Fatalf("unexpected ext-beta summary: %+v", doc.Plugins[1])
	}

	// Valid namespaced path exists; traversal and cross-plugin paths were rejected.
	itemA, ok := doc.Paths["/api/v1/ext/routes/ext-alpha/records"]
	if !ok {
		t.Fatalf("missing namespaced path /api/v1/ext/routes/ext-alpha/records in %+v", doc.Paths)
	}
	getOp, _ := itemA["get"].(map[string]any)
	if getOp["operationId"] != "ext-alpha__listRecords" {
		t.Fatalf("expected namespaced operationId ext-alpha__listRecords, got %v", getOp["operationId"])
	}
	if _, leakedServers := getOp["servers"]; leakedServers {
		t.Fatal("plugin-injected servers field must be stripped")
	}
	for p := range doc.Paths {
		if p == "/api/v1/ext/routes/ext-alpha/../admin/users" || p == "/api/v1/ext/routes/ext-other/hijack" {
			t.Fatalf("SECURITY VIOLATION: unsafe path %q survived federation", p)
		}
	}

	// Schema ref rewritten to ext-alpha.Record and external $ref stripped.
	rawJSON := rec.Body.String()
	if !containsAll(rawJSON, `"#/components/schemas/ext-alpha.Record"`, `"/api/v1/ext/routes/ext-beta/{path}"`) {
		t.Fatalf("expected rewritten schema ref and synthesized beta path in %s", rawJSON)
	}
	if containsAny(rawJSON, "https://evil.example/ssrf.json", "evil.example") {
		t.Fatalf("SECURITY VIOLATION: external $ref or server URL leaked into federated OpenAPI: %s", rawJSON)
	}

	// Query filter ?slug=ext-alpha narrows output cleanly.
	recFilter := httptest.NewRecorder()
	r.ServeHTTP(recFilter, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/openapi.json?slug=ext-alpha", nil))
	if recFilter.Code != http.StatusOK {
		t.Fatalf("filtered openapi status=%d", recFilter.Code)
	}
	var filtered FederatedOpenAPIDocument
	_ = json.Unmarshal(recFilter.Body.Bytes(), &filtered)
	if len(filtered.Plugins) != 1 || filtered.Plugins[0].Slug != "ext-alpha" {
		t.Fatalf("expected only ext-alpha when filtered, got %+v", filtered.Plugins)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !containsAny(s, sub) {
			return false
		}
	}
	return true
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if len(sub) > 0 && indexString(s, sub) >= 0 {
			return true
		}
	}
	return false
}

func indexString(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
