package extensions

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubRegExtension struct {
	slug    string
	healthy bool
}

func (e *stubRegExtension) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase." + e.slug,
		Slug:          e.slug,
		Version:       "1.2.3",
		Name:          map[string]string{"en": "Stub Module", "zh-CN": "测试模块"},
		Description:   map[string]string{"en": "Stub desc", "zh-CN": "测试描述"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Permissions:   extsdk.Permissions{Scopes: []string{"space:read"}},
	}
}
func (e *stubRegExtension) Init(context.Context, map[string]any) error { return nil }
func (e *stubRegExtension) Start(context.Context) error                { return nil }
func (e *stubRegExtension) Stop(context.Context) error                 { return nil }
func (e *stubRegExtension) Health(context.Context) extsdk.HealthStatus {
	st := "ready"
	if !e.healthy {
		st = "degraded"
	}
	return extsdk.HealthStatus{Healthy: e.healthy, State: st}
}

func mountExtensionsRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	api := humachi.New(r, huma.DefaultConfig("Extensions Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestExtensionsHandler_HTTPAllEndpointsAndEdgeCases(t *testing.T) {
	ctx := context.Background()
	reg := registry.New()
	if err := reg.Register(&stubRegExtension{slug: "mod-demo", healthy: true}); err != nil {
		t.Fatalf("reg.Register: %v", err)
	}
	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()
	hub := extwire.NewHub(extwire.HubOptions{})

	// Test nil ExtRegistry path for GET /api/v1/extensions first
	nilRouter := mountExtensionsRouter(&Handler{Profile: "minimal"})
	rec := httptest.NewRecorder()
	nilRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET /extensions nil registry: code=%d body=%s", rec.Code, rec.Body.String())
	}

	h := &Handler{
		ExtRegistry:     reg,
		Container:       container,
		WireHub:         hub,
		Profile:         "enterprise",
		HasPGVector:     true,
		RefineryEnabled: true,
		ListChannels: func(_ context.Context, _ string) ([]ChannelCatalogEntry, error) {
			return []ChannelCatalogEntry{
				{
					Slug:         "channel-feishu",
					Enabled:      true,
					Connected:    true,
					ManifestJSON: []byte(`{"provider":"feishu"}`),
				},
				{
					Slug:         "channel-slack-corp",
					Enabled:      true,
					Connected:    false,
					ManifestJSON: []byte(`{"provider":"slack"}`),
				},
			}, nil
		},
		ListDevStudio: func(_ context.Context, _ string) (DevStudioCatalogSnapshot, error) {
			return DevStudioCatalogSnapshot{
				SkillsCount:   2,
				SkillsEnabled: 1,
				MCPCount:      1,
				MCPEnabled:    1,
				AppsCount:     1,
				Items: []ExtensionCatalogItem{
					{Slug: "skill-custom", Name: "Custom Skill", Category: "skill", Slots: []string{}, Permissions: []string{}, SecretFields: []string{}},
				},
			}, nil
		},
	}
	router := mountExtensionsRouter(h)

	// 1. GET /api/v1/extensions/ui-manifest -> 200 with ETag, then 304 on If-None-Match
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /ui-manifest status=%d body=%s", rec.Code, rec.Body.String())
	}
	etag := rec.Header().Get("ETag")
	if etag == "" || !strings.Contains(rec.Body.String(), `"mod-demo"`) {
		t.Fatalf("expected ETag and mod-demo in ui-manifest: etag=%q body=%s", etag, rec.Body.String())
	}
	req304 := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	req304.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on matching ETag, got %d", rec.Code)
	}

	// 2. GET /api/v1/extensions -> lists registered module
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mod-demo"`) {
		t.Fatalf("GET /extensions status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. POST /api/v1/extensions/scaffold across all templates (with default slugs)
	for _, tpl := range []string{"", "wire_sidecar", "declarative_pack", "mcp_bridge", "channel_sidecar"} {
		body := fmt.Sprintf(`{"template":%q}`, tpl)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/scaffold", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /scaffold template=%q status=%d body=%s", tpl, rec.Code, rec.Body.String())
		}
		var out struct {
			Template   string                          `json:"template"`
			Validation ValidateExtensionManifestResult `json:"validation"`
			Checklist  []string                        `json:"checklist"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || !out.Validation.Valid || len(out.Checklist) == 0 {
			t.Fatalf("scaffold template=%q invalid output: err=%v out=%+v", tpl, err, out)
		}
	}

	// 4. POST /api/v1/extensions/validate-manifest edge cases
	// Empty payload -> Valid:false
	req := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"valid":false`) {
		t.Fatalf("validate empty expected valid:false, got %d %s", rec.Code, rec.Body.String())
	}

	// Malformed manifest_json -> Valid:false
	req = httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", strings.NewReader(`{"manifest_json":"{bad"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `invalid JSON`) {
		t.Fatalf("validate malformed json: %d %s", rec.Code, rec.Body.String())
	}

	// Valid v2 object map with zero configSchema -> Valid:true + warning
	v2Obj := map[string]any{
		"manifest": map[string]any{
			"schemaVersion": extsdk.SchemaVersionV2,
			"id":            "custom.ext-zero-cfg",
			"slug":          "ext-zero-cfg",
			"version":       "1.0.0",
			"name":          map[string]string{"zh-CN": "零配置插件"},
			"license":       "Apache-2.0",
			"runtime":       map[string]any{"tier": "sidecar", "transport": "reverse_ws"},
		},
	}
	rawV2Req, _ := json.Marshal(v2Obj)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", strings.NewReader(string(rawV2Req)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"valid":true`) || !strings.Contains(rec.Body.String(), `zero-config`) {
		t.Fatalf("validate v2 zero-config: %d %s", rec.Code, rec.Body.String())
	}

	// Invalid v2 secret field type (integer instead of string) -> Valid:false
	v2BadSecret := map[string]any{
		"manifest": map[string]any{
			"schemaVersion": extsdk.SchemaVersionV2,
			"id":            "custom.ext-bad-sec",
			"slug":          "ext-bad-sec",
			"version":       "1.0.0",
			"name":          map[string]string{"en": "Bad Sec"},
			"license":       "Apache-2.0",
			"runtime":       map[string]any{"tier": "sidecar", "transport": "reverse_ws"},
			"configSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pin": map[string]any{"type": "integer", "x-secret": true},
				},
			},
		},
	}
	rawBadSec, _ := json.Marshal(v2BadSecret)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", strings.NewReader(string(rawBadSec)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `must have type string`) {
		t.Fatalf("validate bad secret field: %d %s", rec.Code, rec.Body.String())
	}

	// Invalid v1 manifest -> Valid:false
	req = httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", strings.NewReader(`{"manifest_json":"{\"schemaVersion\":\"fdbase.ext/v1\"}"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"valid":false`) {
		t.Fatalf("validate invalid v1: %d %s", rec.Code, rec.Body.String())
	}

	// 5. GET /api/v1/extensions/catalog aggregates modules + channels + packs + sidecars + devstudio
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /catalog status=%d body=%s", rec.Code, rec.Body.String())
	}
	var catResp struct {
		Items    []ExtensionCatalogItem  `json:"items"`
		Modules  []ExtensionCatalogItem  `json:"modules"`
		Channels []ExtensionCatalogItem  `json:"channels"`
		Packs    []ExtensionCatalogItem  `json:"packs"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &catResp); err != nil {
		t.Fatalf("unmarshal catalog: %v", err)
	}
	if catResp.Summary.ModulesCount != 1 || catResp.Summary.ChannelsCount != 7 || catResp.Summary.ChannelsConfigured != 2 || catResp.Summary.ChannelsConnected != 1 || catResp.Summary.SkillsCount != 2 || catResp.Summary.AppsCount != 1 {
		t.Fatalf("unexpected catalog summary: %+v", catResp.Summary)
	}

	// 6. Helper unit coverage: catalog_loader + manifestSlotsStrings + firstNonEmptyExtString + deriveChannelCardTierAndBadge
	if len(manifestSlotsStrings(nil)) != 0 {
		t.Fatal("nil manifest should produce empty slots")
	}
	if firstNonEmptyExtString("", "  ") != "" {
		t.Fatal("blank strings should return empty")
	}
	if ct, _ := deriveChannelCardTierAndBadge(extsdk.ChannelContribution{SupportsButtons: true}); ct != "inline" {
		t.Fatalf("expected inline cardTier, got %q", ct)
	}
	if ct, _ := deriveChannelCardTierAndBadge(extsdk.ChannelContribution{}); ct != "degraded" {
		t.Fatalf("expected degraded cardTier, got %q", ct)
	}
	if empty := scanPluginsCatalog(""); len(empty.channels) != 0 || len(empty.packs) != 0 {
		t.Fatalf("empty dir scan should be empty: %+v", empty)
	}
	if _, err := parseAnyManifestV1Projection([]byte("{invalid")); err == nil {
		t.Fatal("expected parse error for invalid JSON")
	}
	if _, err := parseAnyManifestV1Projection([]byte(`{"schemaVersion":"fdbase.ext/v2"}`)); err == nil {
		t.Fatal("expected parse error for incomplete v2 manifest")
	}
	if v2m, err := parseAnyManifestV1Projection([]byte(`{"schemaVersion":"fdbase.ext/v2","id":"x.y","slug":"x-y","version":"1.0.0","name":{"en":"XY"},"license":"MIT","runtime":{"tier":"sidecar","transport":"reverse_ws"}}`)); err != nil || v2m.Slug != "x-y" {
		t.Fatalf("expected valid v2 projection, got (%+v,%v)", v2m, err)
	}
	_ = loadOfficialSidecarCatalog()
}

func openIsolatedExtensionsAuthPG(t *testing.T) *coreauth.Service {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping PG-backed authenticateWireWS test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_ext_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 6})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return coreauth.NewService(testMgr.Pooled(), nil)
}

func TestAuthenticateWireWS_AllPathsAndPG17TokenAuth(t *testing.T) {
	// 1. Nil auth allows valid slug from query or header, rejects traversal slug
	hNoAuth := &Handler{}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws?slug=ext-demo", nil)
	if slug, err := hNoAuth.authenticateWireWS(req); err != nil || slug != "ext-demo" {
		t.Fatalf("nil auth query slug = (%q,%v)", slug, err)
	}
	reqHdr := httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws", nil)
	reqHdr.Header.Set("X-FDBase-Plugin-Slug", "ext-hdr")
	if slug, err := hNoAuth.authenticateWireWS(reqHdr); err != nil || slug != "ext-hdr" {
		t.Fatalf("nil auth header slug = (%q,%v)", slug, err)
	}
	reqBadSlug := httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws?slug=../etc", nil)
	if _, err := hNoAuth.authenticateWireWS(reqBadSlug); !errors.Is(err, extwire.ErrForbidden) {
		t.Fatalf("traversal slug expected ErrForbidden, got %v", err)
	}

	// Multi-bound token without slug returns ErrForbidden
	multiP := coreauth.Principal{
		User:   coreauth.User{Role: coreauth.RoleAdmin, Status: coreauth.StatusActive},
		Scopes: []string{"ext:manage:ext-a", "ext:manage:ext-b"},
	}
	if _, err := authorizeWireWSPrincipal(multiP, ""); !errors.Is(err, extwire.ErrForbidden) {
		t.Fatalf("multi-bound token with empty slug expected ErrForbidden, got %v", err)
	}
	if got, err := authorizeWireWSPrincipal(multiP, "ext-b"); err != nil || got != "ext-b" {
		t.Fatalf("multi-bound token matching slug expected ok, got (%q,%v)", got, err)
	}

	// 2. Real PG17 authService paths
	authSvc := openIsolatedExtensionsAuthPG(t)
	ctx := context.Background()
	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:     "Ext Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	tok, err := authSvc.CreateAPIToken(ctx, boot.User, "wire-bot", []string{"ext:manage:ext-alpha"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}

	hAuth := &Handler{Auth: authSvc}
	// Missing token -> ErrUnauthorized
	if _, err := hAuth.authenticateWireWS(httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws", nil)); !errors.Is(err, extwire.ErrUnauthorized) {
		t.Fatalf("missing token expected ErrUnauthorized, got %v", err)
	}
	// Invalid token -> ErrUnauthorized
	reqBadTok := httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws", nil)
	reqBadTok.Header.Set("Authorization", "Bearer bad-tok")
	if _, err := hAuth.authenticateWireWS(reqBadTok); !errors.Is(err, extwire.ErrUnauthorized) {
		t.Fatalf("invalid token expected ErrUnauthorized, got %v", err)
	}
	// Valid Bearer token -> pinned to ext-alpha
	reqGoodTok := httptest.NewRequest(http.MethodGet, "/api/v1/ext/wire/ws", nil)
	reqGoodTok.Header.Set("Authorization", "Bearer "+tok.RawToken)
	if slug, err := hAuth.authenticateWireWS(reqGoodTok); err != nil || slug != "ext-alpha" {
		t.Fatalf("valid bearer token expected ext-alpha, got (%q,%v)", slug, err)
	}
}
