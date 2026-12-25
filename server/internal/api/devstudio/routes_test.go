package devstudio

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type devStudioTestEnv struct {
	tk      *testkernel.TestKernel
	svc     *moddevstudio.Service
	tables  *tables.Store
	vfs     *kb.VFSService
	wf      *modworkflows.Service
	handler *Handler
	server  *httptest.Server
}

func newDevStudioTestEnv(t *testing.T, withAuxModules bool) *devStudioTestEnv {
	t.Helper()
	tk := testkernel.NewTestKernel(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := moddevstudio.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("moddevstudio.Migrate: %v", err)
	}

	svc, err := moddevstudio.NewService(moddevstudio.ServiceConfig{
		Pool:                 tk.Pool,
		DirectPool:           tk.Pool,
		Vault:                tk.Vault,
		EventBus:             tk.EventBus,
		ArtifactsDir:         t.TempDir(),
		AllowSelfDBERP:       true,
		AllowPrivateWebhooks: true,
		Compute:              tk.Compute,
	})
	if err != nil {
		t.Fatalf("moddevstudio.NewService: %v", err)
	}

	var (
		tblStore *tables.Store
		vfsSvc   *kb.VFSService
		wfSvc    *modworkflows.Service
	)
	if withAuxModules {
		if err := tables.Migrate(ctx, tk.Pool); err != nil {
			t.Fatalf("tables.Migrate: %v", err)
		}
		if err := kb.Migrate(ctx, tk.Pool); err != nil {
			t.Fatalf("kb.Migrate: %v", err)
		}
		if err := modworkflows.Migrate(ctx, tk.Pool); err != nil {
			t.Fatalf("workflows.Migrate: %v", err)
		}
		tblStore = tables.NewStore(tk.Pool)
		vfsSvc, err = kb.NewVFSService(kb.VFSConfig{
			DataDir:   t.TempDir(),
			Pool:      tk.Pool,
			EventBus:  tk.EventBus,
			BlobStore: tk.BlobStore,
		})
		if err != nil {
			t.Fatalf("kb.NewVFSService: %v", err)
		}
		wfSvc = modworkflows.NewService(tk.Pool, nil, tk.EventBus)
	}

	h := &Handler{
		Auth:      tk.Auth,
		Store:     tk.Store,
		DevStudio: svc,
		Tables:    apibridge.NewTables(tblStore),
		KBVFS:     apibridge.NewKBVFS(vfsSvc),
		Workflows: apibridge.NewWorkflowExport(wfSvc),
	}

	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.With(auth.OptionalAuth(tk.Auth, "")).MethodFunc(method, pattern, fn)
	})
	r.Group(func(pr chi.Router) {
		optAuth := auth.OptionalAuth(tk.Auth, "")
		pr.Use(func(next http.Handler) http.Handler {
			authed := optAuth(next)
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if strings.HasPrefix(req.Header.Get("Authorization"), "Bearer "+moddevstudio.NodeTokenPrefix) {
					next.ServeHTTP(w, req)
					return
				}
				authed.ServeHTTP(w, req)
			})
		})
		api := humachi.New(pr, huma.DefaultConfig("DevStudio Test", "1.0.0"))
		h.RegisterHuma(api)
	})

	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	return &devStudioTestEnv{
		tk:      tk,
		svc:     svc,
		tables:  tblStore,
		vfs:     vfsSvc,
		wf:      wfSvc,
		handler: h,
		server:  srv,
	}
}

func (e *devStudioTestEnv) doJSON(t *testing.T, actor *testkernel.TestActor, method, path string, body any, extraHeaders map[string]string) (*http.Response, []byte) {
	t.Helper()
	var reqBody io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		reqBody = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.server.URL+path, reqBody)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, path, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if actor != nil && actor.Cookie != nil {
		req.AddCookie(actor.Cookie)
		if u, uErr := url.Parse(e.server.URL); uErr == nil {
			req.Header.Set("Origin", u.Scheme+"://"+u.Host)
		}
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HTTP %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp, raw
}

func TestDevStudioErrorMapperParity(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
	}{
		{"invalid node token", fmt.Errorf("w: %w", moddevstudio.ErrInvalidNodeToken), http.StatusUnauthorized},
		{"table not allowed", fmt.Errorf("w: %w", moddevstudio.ErrTableNotAllowed), http.StatusForbidden},
		{"permission denied", fmt.Errorf("w: %w", moddevstudio.ErrPermissionDenied), http.StatusForbidden},
		{"not found", fmt.Errorf("w: %w", moddevstudio.ErrNotFound), http.StatusNotFound},
		{"release not found", fmt.Errorf("w: %w", moddevstudio.ErrReleaseNotFound), http.StatusNotFound},
		{"conflict", fmt.Errorf("w: %w", moddevstudio.ErrConflict), http.StatusConflict},
		{"release exists", fmt.Errorf("w: %w", moddevstudio.ErrReleaseExists), http.StatusConflict},
		{"invalid input", fmt.Errorf("w: %w", moddevstudio.ErrInvalidInput), http.StatusBadRequest},
		{"invalid tone blocks", fmt.Errorf("w: %w", moddevstudio.ErrInvalidToneBlocks), http.StatusBadRequest},
		{"malicious skill", fmt.Errorf("w: %w", moddevstudio.ErrMaliciousSkill), http.StatusBadRequest},
		{"unsafe sql", fmt.Errorf("w: %w", moddevstudio.ErrUnsafeSQL), http.StatusBadRequest},
		{"unsupported driver", fmt.Errorf("w: %w", moddevstudio.ErrUnsupportedDriver), http.StatusBadRequest},
		{"unsafe sqpkg", fmt.Errorf("w: %w", moddevstudio.ErrUnsafeSQPKG), http.StatusBadRequest},
		{"unsafe artifact", fmt.Errorf("w: %w", moddevstudio.ErrUnsafeArtifact), http.StatusBadRequest},
		{"health check failed", fmt.Errorf("w: %w", moddevstudio.ErrHealthCheckFailed), http.StatusBadGateway},
		{"database required", fmt.Errorf("w: %w", moddevstudio.ErrDatabaseRequired), http.StatusServiceUnavailable},
		{"vault required", fmt.Errorf("w: %w", moddevstudio.ErrVaultRequired), http.StatusServiceUnavailable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := httpx.MapErr(tc.err)
			se, ok := mapped.(huma.StatusError)
			if !ok {
				t.Fatalf("expected huma.StatusError, got %T (%v)", mapped, mapped)
			}
			if se.GetStatus() != tc.status {
				t.Fatalf("httpx.MapErr(%v) status = %d, want %d", tc.err, se.GetStatus(), tc.status)
			}
		})
	}
}

func TestPublicRoutes_NilServiceDegradedAndSkillScan(t *testing.T) {
	h := &Handler{}
	pub := h.PublicRoutes()
	if len(pub) != 1 || pub[0].Method != http.MethodPost || pub[0].Path != "/api/v1/devstudio/compute-nodes/heartbeat" || !pub[0].RequireNodeToken {
		t.Fatalf("unexpected PublicRoutes: %+v", pub)
	}

	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})
	api := humachi.New(r, huma.DefaultConfig("Nil DevStudio Test", "1.0.0"))
	h.RegisterHuma(api)

	// GET list endpoints degrade gracefully to 200 with empty items
	for _, path := range []string{
		"/api/v1/apps",
		"/api/v1/skills",
		"/api/v1/mcp-servers",
		"/api/v1/erp-connectors",
		"/api/v1/devstudio/webhooks",
		"/api/v1/devstudio/webhook-deliveries",
	} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
			t.Fatalf("GET %s nil svc expected 200 items:[], got %d %s", path, rec.Code, rec.Body.String())
		}
	}

	// Mutating / action / raw endpoints return 503 when DevStudio is nil
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/apps", `{"slug":"a"}`},
		{http.MethodPost, "/api/v1/apps/a/publish", `{"version":"v1"}`},
		{http.MethodPost, "/api/v1/apps/a/rollback", `{}`},
		{http.MethodDelete, "/api/v1/apps/a", ""},
		{http.MethodGet, "/api/v1/apps/a/releases", ""},
		{http.MethodPost, "/api/v1/apps/a/build-l2", `{}`},
		{http.MethodPost, "/api/v1/apps/a/deploy-l3", `{"version":"v1"}`},
		{http.MethodPost, "/api/v1/apps/a/probe-l3", `{}`},
		{http.MethodPost, "/api/v1/skills", `{"slug":"s"}`},
		{http.MethodPatch, "/api/v1/skills/s", `{}`},
		{http.MethodDelete, "/api/v1/skills/s", ""},
		{http.MethodPost, "/api/v1/mcp-servers", `{"slug":"m","endpoint_url":"http://example.com"}`},
		{http.MethodPatch, "/api/v1/mcp-servers/m", `{}`},
		{http.MethodDelete, "/api/v1/mcp-servers/m", ""},
		{http.MethodPost, "/api/v1/mcp-servers/m/probe", ""},
		{http.MethodPost, "/api/v1/mcp-servers/m/tools/call", `{"tool_name":"t"}`},
		{http.MethodPost, "/api/v1/erp-connectors", `{"slug":"e","dsn":"postgres://u@h/db","allowed_tables":["t"]}`},
		{http.MethodPost, "/api/v1/erp-connectors/e/query", `{"sql":"SELECT 1"}`},
		{http.MethodPatch, "/api/v1/erp-connectors/e", `{}`},
		{http.MethodDelete, "/api/v1/erp-connectors/e", ""},
		{http.MethodPost, "/api/v1/erp-connectors/e/test", ""},
		{http.MethodGet, "/api/v1/erp-connectors/e/schema", ""},
		{http.MethodPost, "/api/v1/devstudio/webhooks", `{"url":"https://example.com/h"}`},
		{http.MethodPatch, "/api/v1/devstudio/webhooks/w", `{}`},
		{http.MethodDelete, "/api/v1/devstudio/webhooks/w", ""},
		{http.MethodPost, "/api/v1/devstudio/webhooks/w/rotate-secret", ""},
		{http.MethodPost, "/api/v1/devstudio/webhooks/w/test", `{}`},
		{http.MethodPost, "/api/v1/devstudio/webhook-deliveries/d/replay", ""},
		{http.MethodPost, "/api/v1/spaces/sp/sqpkg/inspect", `{"archive_base64":"QQ=="}`},
		{http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", `{"slug":"n"}`},
		{http.MethodPost, "/api/v1/spaces/sp/sqpkg/export", ""},
		{http.MethodPost, "/api/v1/spaces/sp/sqpkg/import", ""},
		{http.MethodGet, "/api/v1/apps/a/logs", ""},
		{http.MethodGet, "/apps/a", ""},
	} {
		var bodyReader io.Reader
		if tc.body != "" {
			bodyReader = strings.NewReader(tc.body)
		}
		req := httptest.NewRequest(tc.method, tc.path, bodyReader)
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Dry-run skill scan works without DevStudio service
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/skills/scan", strings.NewReader(`{"content_md":"---\nname: Clean\n---\n# Clean\nSafe guide."}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"safe":true`) {
		t.Fatalf("POST /skills/scan clean failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/skills/scan", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /skills/scan empty expected 400, got %d", rec.Code)
	}
}

func TestAppsLifecycleBuildL2DeployL3ProbeAndRBAC(t *testing.T) {
	env := newDevStudioTestEnv(t, false)
	owner := &env.tk.Owner
	member := env.tk.CreateUser(t, "devmember", "devmember@testkernel.local", "MemberPass!2026", auth.RoleMember)

	// Member cannot create app -> 403
	resp, raw := env.doJSON(t, &member, http.MethodPost, "/api/v1/apps", map[string]any{
		"slug": "denied-app",
		"name": "Denied",
	}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member create app expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 1. Owner creates L1/L2 app with manifest_json + version
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps", map[string]any{
		"slug":          "orders-portal",
		"name":          "Orders Portal",
		"kind":          moddevstudio.AppKindStaticMicroapp,
		"manifest_json": map[string]any{"theme": "tone"},
		"version":       "v0.1.0",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create app expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var created DevAppView
	if err := json.Unmarshal(raw, &created); err != nil || created.Slug != "orders-portal" || created.ManifestJSON["initial_version"] != "v0.1.0" {
		t.Fatalf("unexpected created app: %+v err=%v", created, err)
	}

	// 2. List apps returns created app
	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/apps", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("list apps failed: %d %s", resp.StatusCode, raw)
	}

	// 3. Publish v1.0.0 and v1.1.0, check releases ordering and rollback
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+created.ID+"/publish", map[string]any{
		"version":       "v1.0.0",
		"notes":         "initial",
		"manifest_json": map[string]any{"rev": 1},
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("publish v1.0.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+created.ID+"/publish", map[string]any{
		"version": "v1.1.0",
		"notes":   "second",
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("publish v1.1.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var pubView DevAppView
	_ = json.Unmarshal(raw, &pubView)
	if pubView.ActiveReleaseVersion != "v1.1.0" || pubView.PreviousVersion != "v1.0.0" {
		t.Fatalf("unexpected published view: %+v", pubView)
	}

	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/apps/"+created.ID+"/releases", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list releases expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var relOut struct {
		AppID         string                    `json:"app_id"`
		ActiveVersion string                    `json:"active_version"`
		Items         []moddevstudio.AppRelease `json:"items"`
	}
	_ = json.Unmarshal(raw, &relOut)
	if relOut.ActiveVersion != "v1.1.0" || len(relOut.Items) != 2 || relOut.Items[0].Version != "v1.1.0" {
		t.Fatalf("unexpected releases list: %+v", relOut)
	}

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+created.ID+"/rollback", map[string]any{
		"target_version": "v1.0.0",
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rollback expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var rbView DevAppView
	_ = json.Unmarshal(raw, &rbView)
	if rbView.ActiveReleaseVersion != "v1.0.0" {
		t.Fatalf("expected active v1.0.0 after rollback, got %+v", rbView)
	}

	// 4. Build L2 app (with omitted version so auto-version is exercised)
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+created.ID+"/build-l2", map[string]any{
		"entry_html": "<html><body><h1>Orders</h1><script src=\"./app.js\"></script></body></html>",
		"script_js":  "console.log('orders');",
		"styles_css": "body{margin:0}",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"version":"v0.1.`) {
		t.Fatalf("build-l2 expected 200 with auto version, got %d: %s", resp.StatusCode, raw)
	}

	// 5. L3 container app deploy + probe
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer upstream.Close()

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps", map[string]any{
		"slug":         "billing-svc",
		"name":         "Billing Service",
		"kind":         moddevstudio.AppKindContainer,
		"upstream_url": upstream.URL,
		"manifest":     map[string]any{"port": 8080},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create L3 app expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var l3App DevAppView
	_ = json.Unmarshal(raw, &l3App)

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+l3App.ID+"/deploy-l3", map[string]any{
		"version":          "v1.0.0",
		"healthcheck_path": "/healthz",
		"staging_url":      upstream.URL,
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("deploy-l3 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var deployView L3DeployView
	_ = json.Unmarshal(raw, &deployView)
	if !deployView.Healthy || deployView.HealthStatus != "healthy" || deployView.ActiveVersion != "v1.0.0" {
		t.Fatalf("unexpected L3DeployView: %+v", deployView)
	}

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/apps/"+l3App.ID+"/probe-l3", map[string]any{
		"staging_url":      upstream.URL,
		"healthcheck_path": "/healthz",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"healthy":true`) {
		t.Fatalf("probe-l3 expected 200 healthy, got %d: %s", resp.StatusCode, raw)
	}

	// 6. Delete app + verify 404 on subsequent delete
	resp, raw = env.doJSON(t, owner, http.MethodDelete, "/api/v1/apps/"+created.ID, nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("delete app expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/apps/"+created.ID, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second delete app expected 404, got %d", resp.StatusCode)
	}
}

func TestSkillsMCPERPWebhooksAndComputeHeartbeatHTTP(t *testing.T) {
	env := newDevStudioTestEnv(t, false)
	owner := &env.tk.Owner
	member := env.tk.CreateUser(t, "api_member", "api_member@testkernel.local", "MemberPass!2026", auth.RoleMember)
	readonlyMember := env.tk.CreateUser(t, "api_ro", "api_ro@testkernel.local", "ReadOnlyPass!2026", auth.RoleMember)
	sp := env.tk.CreateSpace(t, "eng-hub", "Engineering Hub")
	env.tk.GrantSpaceAccess(t, sp.Slug, member.User.ID, auth.PermWrite)

	// --- Skills CRUD ---
	resp, raw := env.doJSON(t, owner, http.MethodPost, "/api/v1/skills", map[string]any{
		"space_id":   sp.ID,
		"slug":       "pr-reviewer",
		"name":       "PR Reviewer",
		"content_md": "---\nname: PR Reviewer\n---\n# PR Reviewer\nCheck test coverage and error handling.",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create skill expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var sk moddevstudio.Skill
	_ = json.Unmarshal(raw, &sk)

	// List skills resolving space slug -> space ID (and 404 on unknown space slug)
	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/skills?space_id="+sp.Slug+"&enabled_only=true", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), sk.ID) {
		t.Fatalf("list skills failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, owner, http.MethodGet, "/api/v1/skills?space_id=no-such-space-slug", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("list skills unknown space slug expected 404, got %d", resp.StatusCode)
	}

	resp, raw = env.doJSON(t, owner, http.MethodPatch, "/api/v1/skills/"+sk.ID, map[string]any{
		"name": "PR Reviewer V2",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "PR Reviewer V2") {
		t.Fatalf("patch skill failed: %d %s", resp.StatusCode, raw)
	}

	// Member cannot delete skill -> 403
	resp, _ = env.doJSON(t, &member, http.MethodDelete, "/api/v1/skills/"+sk.ID, nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member delete skill expected 403, got %d", resp.StatusCode)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/skills/"+sk.ID, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner delete skill expected 200, got %d", resp.StatusCode)
	}

	// --- MCP Servers CRUD + Probe + Tool Call ---
	mcpMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"http-mcp","version":"1.0"}}}`))
		case "tools/list":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"echo_tool","description":"Echo"}]}}`))
		case "tools/call":
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"echoed ok"}]}}`))
		}
	}))
	defer mcpMock.Close()

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/mcp-servers", map[string]any{
		"slug":         "mock-mcp",
		"name":         "Mock MCP",
		"transport":    moddevstudio.MCPTransportStreamableHTTP,
		"endpoint_url": mcpMock.URL,
		"auth_token":   "tok-123",
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create mcp server expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var mcpSrv moddevstudio.MCPServer
	_ = json.Unmarshal(raw, &mcpSrv)

	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/mcp-servers", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), mcpSrv.ID) {
		t.Fatalf("list mcp servers failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPatch, "/api/v1/mcp-servers/"+mcpSrv.ID, map[string]any{
		"name": "Mock MCP V2",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Mock MCP V2") {
		t.Fatalf("patch mcp server failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/mcp-servers/"+mcpSrv.ID+"/probe", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("probe mcp server failed: %d %s", resp.StatusCode, raw)
	}
	// Member can call MCP tool; viewer cannot -> 403
	resp, raw = env.doJSON(t, &member, http.MethodPost, "/api/v1/mcp-servers/"+mcpSrv.ID+"/tools/call", map[string]any{
		"tool_name": "echo_tool",
		"arguments": map[string]any{"msg": "hi"},
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "echoed ok") {
		t.Fatalf("member call mcp tool failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, &readonlyMember, http.MethodPost, "/api/v1/mcp-servers/"+mcpSrv.ID+"/tools/call", map[string]any{
		"tool_name": "echo_tool",
	}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("readonly member call mcp tool expected 403, got %d", resp.StatusCode)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/mcp-servers/"+mcpSrv.ID, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete mcp server expected 200, got %d", resp.StatusCode)
	}

	// --- ERP Connectors CRUD + Test + Schema + Query ---
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/erp-connectors", map[string]any{
		"slug":           "erp-pg",
		"name":           "ERP PG",
		"driver":         moddevstudio.ERPDriverPostgres,
		"dsn":            env.tk.DSN,
		"allowed_tables": []string{"spaces"},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create erp connector expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var erpConn moddevstudio.ERPConnector
	_ = json.Unmarshal(raw, &erpConn)

	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/erp-connectors", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), erpConn.ID) {
		t.Fatalf("list erp connectors failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/erp-connectors/"+erpConn.ID+"/test", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("test erp connector failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, &member, http.MethodGet, "/api/v1/erp-connectors/"+erpConn.ID+"/schema", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"spaces"`) {
		t.Fatalf("inspect erp schema failed: %d %s", resp.StatusCode, raw)
	}
	// Query by slug, missing connector -> 404, non-whitelisted table -> 403
	resp, raw = env.doJSON(t, &member, http.MethodPost, "/api/v1/erp-connectors/"+erpConn.Slug+"/query", map[string]any{
		"sql": "SELECT slug FROM spaces",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "eng-hub") {
		t.Fatalf("query erp connector failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, &member, http.MethodPost, "/api/v1/erp-connectors/does-not-exist/query", map[string]any{
		"sql": "SELECT slug FROM spaces",
	}, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing erp connector query expected 404, got %d", resp.StatusCode)
	}
	resp, _ = env.doJSON(t, &member, http.MethodPost, "/api/v1/erp-connectors/"+erpConn.ID+"/query", map[string]any{
		"sql": "SELECT username FROM users",
	}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("disallowed table erp query expected 403, got %d", resp.StatusCode)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPatch, "/api/v1/erp-connectors/"+erpConn.ID, map[string]any{
		"name": "ERP PG Updated",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ERP PG Updated") {
		t.Fatalf("patch erp connector failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/erp-connectors/"+erpConn.ID, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete erp connector expected 200, got %d", resp.StatusCode)
	}

	// --- Webhooks CRUD + Rotate + Test + Deliveries + Replay ---
	whSink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"received":true}`))
	}))
	defer whSink.Close()

	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/devstudio/webhooks", map[string]any{
		"name":   "CI Hook",
		"url":    whSink.URL + "/events",
		"events": []string{"fdbase.webhook.ping"},
	}, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create webhook expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var createdWH moddevstudio.CreatedWebhookEndpoint
	_ = json.Unmarshal(raw, &createdWH)

	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/devstudio/webhooks", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), createdWH.ID) {
		t.Fatalf("list webhooks failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPatch, "/api/v1/devstudio/webhooks/"+createdWH.ID, map[string]any{
		"name": "CI Hook V2",
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "CI Hook V2") {
		t.Fatalf("patch webhook failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/devstudio/webhooks/"+createdWH.ID+"/rotate-secret", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "whsec_") {
		t.Fatalf("rotate webhook secret failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/devstudio/webhooks/"+createdWH.ID+"/test", map[string]any{
		"payload": map[string]any{"k": "v"},
	}, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("test webhook expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var deliv moddevstudio.WebhookDelivery
	_ = json.Unmarshal(raw, &deliv)
	if deliv.Status != "succeeded" {
		t.Fatalf("unexpected webhook test delivery: %+v", deliv)
	}
	resp, raw = env.doJSON(t, owner, http.MethodGet, "/api/v1/devstudio/webhook-deliveries?endpoint_id="+createdWH.ID, nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), deliv.ID) {
		t.Fatalf("list webhook deliveries failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/devstudio/webhook-deliveries/"+deliv.ID+"/replay", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), deliv.ID) {
		t.Fatalf("replay webhook delivery failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/devstudio/webhooks/"+createdWH.ID, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete webhook expected 200, got %d", resp.StatusCode)
	}

	// --- Compute Node Heartbeat Alias (session + node token + unauthorized) ---
	resp, raw = env.doJSON(t, owner, http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", map[string]any{
		"slug":          "gpu-node-1",
		"name":          "GPU Node 1",
		"kind":          moddevstudio.NodeKindRemoteGPU,
		"runtime_driver": moddevstudio.RuntimeDriverProcess,
		"max_slots":     2,
		"lease_ttl_sec": 60,
	}, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "gpu-node-1") {
		t.Fatalf("owner compute heartbeat failed: %d %s", resp.StatusCode, raw)
	}

	enrolled, err := env.svc.EnrollComputeNode(context.Background(), moddevstudio.EnrollComputeNodeInput{
		OrgID:       env.tk.Org.ID,
		ActorUserID: env.tk.Owner.User.ID,
		ActorRole:   auth.RoleOwner,
		Scope:       moddevstudio.NodeScopeOrg,
		Slug:        "tok-node-1",
		Name:        "Token Node 1",
		Kind:        moddevstudio.NodeKindServer,
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode: %v", err)
	}
	resp, raw = env.doJSON(t, nil, http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", map[string]any{
		"slug":          "tok-node-1",
		"max_slots":     8,
		"lease_ttl_sec": 60,
	}, map[string]string{"Authorization": "Bearer " + enrolled.NodeToken})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"max_slots":8`) {
		t.Fatalf("node-token heartbeat failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, nil, http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", map[string]any{
		"slug": "tok-node-1",
	}, map[string]string{"Authorization": "Bearer " + moddevstudio.NodeTokenPrefix + "invalid"})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid node-token heartbeat expected 401, got %d", resp.StatusCode)
	}
	resp, _ = env.doJSON(t, &member, http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat", map[string]any{
		"slug": "gpu-node-1",
	}, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member heartbeat expected 403, got %d", resp.StatusCode)
	}
}
