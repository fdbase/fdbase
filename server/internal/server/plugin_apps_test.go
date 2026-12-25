package server_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestRouter_PluginStaticAssets_ReadOnlyCSPAndSameOrigin(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })

	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: container})
	t.Cleanup(func() { _ = hub.Close() })

	sockDir, err := os.MkdirTemp("/tmp", "fdb-app-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "w.sock")
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			if method != extwire.MethodHTTPInvoke {
				return nil, nil, &extwire.RPCError{Code: extwire.CodeMethodNotFound, Message: "unsupported"}
			}
			var req extwire.HTTPInvokeParams
			_ = json.Unmarshal(params, &req)
			var res extwire.HTTPInvokeResult
			switch req.Path {
			case "/apps/ext-widget/index.html":
				res = extwire.HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "text/html; charset=utf-8", "Set-Cookie": "bad=1"},
					BodyText:   `<!doctype html><html><body>Widget</body></html>`,
				}
			case "/apps/ext-widget/main.js":
				res = extwire.HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "application/javascript"},
					BodyText:   `console.log("widget");`,
				}
			default:
				res = extwire.HTTPInvokeResult{StatusCode: http.StatusNotFound}
			}
			raw, _ := json.Marshal(res)
			return raw, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	t.Cleanup(func() { _ = peer.Close() })

	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug:   "ext-widget",
		Version:      "1.0.0",
		Capabilities: []string{extwire.MethodHTTPInvoke, extwire.CapabilityHTTPAssets},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-widget",
			Slug:          "ext-widget",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Widget"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{extwire.MethodHTTPInvoke, extwire.CapabilityHTTPAssets},
			UISlots: []extsdk.UISlotContribution{
				{ID: "widget-route", Slot: extsdk.UISlotViewRoute, Title: map[string]string{"en": "Widget"}, Entry: "/apps/ext-widget/index.html"},
			},
		},
	})
	if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	router, _ := server.NewRouter(server.ShellConfig{
		Config:    config.Config{DataDir: t.TempDir()},
		Container: container,
	})

	// 1. GET /apps/ext-widget/index.html succeeds with strict CSP, SAMEORIGIN, nosniff, and stripped Set-Cookie.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/apps/ext-widget/index.html", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /apps/ext-widget/index.html status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("X-Frame-Options = %q, want SAMEORIGIN", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	gotCSP := rec.Header().Get("Content-Security-Policy")
	if gotCSP != extwire.PluginStaticAssetsCSP {
		t.Fatalf("CSP = %q, want %q", gotCSP, extwire.PluginStaticAssetsCSP)
	}
	for _, required := range []string{"sandbox allow-scripts allow-forms", "form-action 'none'", "connect-src 'none'"} {
		if !strings.Contains(gotCSP, required) {
			t.Fatalf("CSP missing required directive %q: %q", required, gotCSP)
		}
	}
	for _, forbidden := range []string{"allow-same-origin", "allow-top-navigation"} {
		if strings.Contains(gotCSP, forbidden) {
			t.Fatalf("CSP must never include %q: %q", forbidden, gotCSP)
		}
	}
	if got := rec.Header().Get("Set-Cookie"); got != "" {
		t.Fatalf("Set-Cookie leaked: %q", got)
	}

	// 2. HEAD /apps/ext-widget/main.js succeeds with empty body.
	recHead := httptest.NewRecorder()
	router.ServeHTTP(recHead, httptest.NewRequest(http.MethodHead, "/apps/ext-widget/main.js", nil))
	if recHead.Code != http.StatusOK || recHead.Body.Len() != 0 {
		t.Fatalf("HEAD main.js expected 200 empty body, got %d len=%d", recHead.Code, recHead.Body.Len())
	}

	// 3. POST /apps/ext-widget/index.html rejected with 405 Method Not Allowed.
	recPost := httptest.NewRecorder()
	router.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/apps/ext-widget/index.html", strings.NewReader("{}")))
	if recPost.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /apps/ext-widget/index.html expected 405, got %d", recPost.Code)
	}
	if got := recPost.Header().Get("Allow"); got != "GET, HEAD" {
		t.Fatalf("Allow = %q, want GET, HEAD", got)
	}

	// 4. Single- and double-encoded traversal under mounted /apps/ext-widget/ rejected with 400.
	for _, bad := range []string{
		"/apps/ext-widget/%2e%2e/secret",
		"/apps/ext-widget/%252e%252e/secret",
		"/apps/ext-widget/%252fsecret",
		"/apps/ext-widget/%255csecret",
	} {
		recTrav := httptest.NewRecorder()
		router.ServeHTTP(recTrav, httptest.NewRequest(http.MethodGet, bad, nil))
		if recTrav.Code != http.StatusBadRequest {
			t.Fatalf("encoded traversal %s expected 400, got %d", bad, recTrav.Code)
		}
	}

	// 5. Unmounted /apps/other/index.html falls through cleanly to 404.
	recMiss := httptest.NewRecorder()
	router.ServeHTTP(recMiss, httptest.NewRequest(http.MethodGet, "/apps/other/index.html", nil))
	if recMiss.Code != http.StatusNotFound {
		t.Fatalf("unmounted /apps/other/index.html expected 404, got %d", recMiss.Code)
	}
}
