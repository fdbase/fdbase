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
	"github.com/fdbase/fdbase/server/internal/core/auth"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type devStudioTestEnv struct {
	tk       *testkernel.TestKernel
	svc      *moddevstudio.Service
	webhooks *platformwebhooks.Service
	handler  *Handler
	server   *httptest.Server
}

func newDevStudioTestEnv(t *testing.T) *devStudioTestEnv {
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
		AllowPrivateWebhooks: true,
	})
	if err != nil {
		t.Fatalf("moddevstudio.NewService: %v", err)
	}

	whSvc := platformwebhooks.NewService(platformwebhooks.Config{
		Pool:                 tk.Pool,
		Vault:                tk.Vault,
		AllowPrivateWebhooks: true,
		AllowLoopback:        true,
	})

	h := &Handler{
		Auth:      tk.Auth,
		Store:     tk.Store,
		DevStudio: svc,
		Webhooks:  whSvc,
	}

	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.With(auth.OptionalAuth(tk.Auth, "")).MethodFunc(method, pattern, fn)
	})
	r.Group(func(pr chi.Router) {
		pr.Use(auth.OptionalAuth(tk.Auth, ""))
		api := humachi.New(pr, huma.DefaultConfig("DevStudio Test", "1.0.0"))
		h.RegisterHuma(api)
	})

	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	return &devStudioTestEnv{
		tk:       tk,
		svc:      svc,
		webhooks: whSvc,
		handler:  h,
		server:   srv,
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
		{"permission denied", fmt.Errorf("w: %w", moddevstudio.ErrPermissionDenied), http.StatusForbidden},
		{"not found", fmt.Errorf("w: %w", moddevstudio.ErrNotFound), http.StatusNotFound},
		{"release not found", fmt.Errorf("w: %w", moddevstudio.ErrReleaseNotFound), http.StatusNotFound},
		{"conflict", fmt.Errorf("w: %w", moddevstudio.ErrConflict), http.StatusConflict},
		{"release exists", fmt.Errorf("w: %w", moddevstudio.ErrReleaseExists), http.StatusConflict},
		{"invalid input", fmt.Errorf("w: %w", moddevstudio.ErrInvalidInput), http.StatusBadRequest},
		{"invalid tone blocks", fmt.Errorf("w: %w", moddevstudio.ErrInvalidToneBlocks), http.StatusBadRequest},
		{"malicious skill", fmt.Errorf("w: %w", moddevstudio.ErrMaliciousSkill), http.StatusBadRequest},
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

func TestNilServiceDegradedAndSkillScan(t *testing.T) {
	h := &Handler{}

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
		"/api/v1/devstudio/webhooks",
		"/api/v1/devstudio/webhook-deliveries",
	} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
			t.Fatalf("GET %s nil svc expected 200 items:[], got %d %s", path, rec.Code, rec.Body.String())
		}
	}

	// Mutating / action endpoints return 503 when DevStudio/Webhooks is nil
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
		{http.MethodPost, "/api/v1/skills", `{"slug":"s"}`},
		{http.MethodPatch, "/api/v1/skills/s", `{}`},
		{http.MethodDelete, "/api/v1/skills/s", ""},
		{http.MethodPost, "/api/v1/mcp-servers", `{"slug":"m","endpoint_url":"http://example.com"}`},
		{http.MethodPatch, "/api/v1/mcp-servers/m", `{}`},
		{http.MethodDelete, "/api/v1/mcp-servers/m", ""},
		{http.MethodPost, "/api/v1/mcp-servers/m/probe", ""},
		{http.MethodPost, "/api/v1/mcp-servers/m/tools/call", `{"tool_name":"t"}`},
		{http.MethodPost, "/api/v1/devstudio/webhooks", `{"url":"https://example.com/h"}`},
		{http.MethodPatch, "/api/v1/devstudio/webhooks/w", `{}`},
		{http.MethodDelete, "/api/v1/devstudio/webhooks/w", ""},
		{http.MethodPost, "/api/v1/devstudio/webhooks/w/rotate-secret", ""},
		{http.MethodPost, "/api/v1/devstudio/webhooks/w/test", `{}`},
		{http.MethodPost, "/api/v1/devstudio/webhook-deliveries/d/replay", ""},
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

func TestAppsLifecycleAndRBAC(t *testing.T) {
	env := newDevStudioTestEnv(t)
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

	// 4. Delete app + verify 404 on subsequent delete
	resp, raw = env.doJSON(t, owner, http.MethodDelete, "/api/v1/apps/"+created.ID, nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), created.ID) {
		t.Fatalf("delete app expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = env.doJSON(t, owner, http.MethodDelete, "/api/v1/apps/"+created.ID, nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second delete app expected 404, got %d", resp.StatusCode)
	}
}

func TestSkillsMCPAndWebhooksHTTP(t *testing.T) {
	env := newDevStudioTestEnv(t)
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
	var createdWH platformwebhooks.CreatedWebhookEndpoint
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
	var deliv platformwebhooks.WebhookDelivery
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
}
