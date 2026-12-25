package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type covTestPlugin struct{ slug string }

func (p *covTestPlugin) Manifest() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + p.slug,
		Slug:          p.slug,
		Version:       "2.0.0",
		Name:          map[string]string{"en": p.slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}
func (p *covTestPlugin) Apply(*extruntime.Scope) error { return nil }

type covRegExt struct{ slug string }

func (e *covRegExt) Manifest() *extsdk.ManifestV2 {
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + e.slug,
		Slug:          e.slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": e.slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}
func (e *covRegExt) Init(context.Context, map[string]any) error { return nil }
func (e *covRegExt) Start(context.Context) error                { return nil }
func (e *covRegExt) Stop(context.Context) error                 { return nil }
func (e *covRegExt) Health(context.Context) extsdk.HealthStatus {
	return extsdk.HealthStatus{Healthy: true, State: "ready"}
}

type covPublicRegistrar struct{}

func (covPublicRegistrar) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "cov-public-ping",
		Method:      http.MethodGet,
		Path:        "/api/v1/plugin/public-ping",
	}, func(context.Context, *struct{}) (*struct{ Body map[string]bool }, error) {
		return &struct{ Body map[string]bool }{Body: map[string]bool{"ok": true}}, nil
	})
	huma.Register(api, huma.Operation{
		OperationID: "cov-node-hook",
		Method:      http.MethodPost,
		Path:        "/api/v1/plugin/node-hook",
	}, func(context.Context, *struct{}) (*struct{ Body map[string]bool }, error) {
		return &struct{ Body map[string]bool }{Body: map[string]bool{"node": true}}, nil
	})
	huma.Register(api, huma.Operation{
		OperationID: "cov-logout",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/logout",
	}, func(context.Context, *struct{}) (*struct{ Body map[string]bool }, error) {
		return &struct{ Body map[string]bool }{Body: map[string]bool{"ok": true}}, nil
	})
	huma.Register(api, huma.Operation{
		OperationID: "cov-runtimes",
		Method:      http.MethodGet,
		Path:        "/api/v1/runtimes",
	}, func(context.Context, *struct{}) (*struct{ Body map[string]bool }, error) {
		return &struct{ Body map[string]bool }{Body: map[string]bool{"ok": true}}, nil
	})
}
func (covPublicRegistrar) RegisterRaw(chi.Router, httpx.StreamingMounter) {}
func (covPublicRegistrar) PublicRoutes() []httpx.PublicRoute {
	return []httpx.PublicRoute{
		{Method: http.MethodGet, Path: "/api/v1/plugin/public-ping"},
		{Method: http.MethodPost, Path: "/api/v1/plugin/node-hook", RequireNodeToken: true},
	}
}

func TestRouterEdgeCases_SPA_Icons_DesktopReleases_SystemModules_AndAuthGate(t *testing.T) {
	// 1. chiRoutePattern(nil) + ProbePiRuntime missing binary
	if chiRoutePattern(nil) != "" {
		t.Fatal("chiRoutePattern(nil) should return empty")
	}
	if st := ProbePiRuntime(context.Background(), "definitely-nonexistent-pi-bin-xyz"); st.Available || st.Error == "" {
		t.Fatalf("expected unavailable probe for missing bin, got %+v", st)
	}

	// 2. validateDesktopReleaseFilename edge cases
	for _, bad := range []string{"", strings.Repeat("a", 256), "../secret.yml", "sub/file.yml", "a\\b.yml", "bad\x00.yml", ".hidden"} {
		if validateDesktopReleaseFilename(bad) {
			t.Fatalf("expected validateDesktopReleaseFilename(%q) == false", bad)
		}
	}
	if !validateDesktopReleaseFilename("latest-mac.yml") {
		t.Fatal("expected latest-mac.yml to be valid")
	}

	// 3. Setup temp DataDir with cached desktop releases (regular file + symlink) and WebDistDir (SPA + provider-icons + symlink)
	dataDir := t.TempDir()
	desktopDir := filepath.Join(dataDir, "cache", "updates", "desktop")
	if err := os.MkdirAll(desktopDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(desktopDir, "latest-mac.yml"), []byte("version: 0.5.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(desktopDir, "fdbase-0.5.0.dmg"), []byte("DMGDATA"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(dataDir, "outside.secret")
	_ = os.WriteFile(outsideFile, []byte("SECRET"), 0o600)
	_ = os.Symlink(outsideFile, filepath.Join(desktopDir, "evil.yml"))

	webDist := t.TempDir()
	indexPath := filepath.Join(webDist, "index.html")
	if err := os.WriteFile(indexPath, []byte(`<!doctype html><html><head><title>FDBase</title></head><body><div id="root"></div></body></html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(webDist, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(webDist, "assets", "app.js"), []byte("console.log('ok');"), 0o644)
	_ = os.WriteFile(filepath.Join(webDist, "robots.txt"), []byte("User-agent: *\n"), 0o644)

	iconDir := filepath.Join(webDist, "provider-icons")
	if err := os.MkdirAll(iconDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(iconDir, "openai.svg"), []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), 0o644)
	_ = os.Symlink(outsideFile, filepath.Join(iconDir, "evil.svg"))

	// Container + ExtRegistry for activeSystemModules
	ctx := context.Background()
	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()
	_ = container.Register(&covTestPlugin{slug: "ext-alpha"})
	_ = container.ActivatePlugin(ctx, "ext-alpha")
	reg := registry.New()
	_ = reg.Register(&covRegExt{slug: "ext-beta"})
	_ = reg.Register(&covRegExt{slug: "ext-alpha"}) // duplicate should be deduped

	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:        dataDir,
		CurrentVersion: "0.3.0",
		DeployMode:     "docker",
		OfflineMode:    true,
	})
	if err != nil {
		t.Fatal(err)
	}

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{
			DataDir:    dataDir,
			WebDistDir: webDist,
			PublicURL:  "https://box.example.com",
			Profile:    "enterprise",
		},
		Brand:       brand.NewManager(dataDir),
		Container:   container,
		ExtRegistry: reg,
		Updates:     updateSvc,
		CountPendingApprovals: func(context.Context, string, []string, bool) (int64, error) {
			return 7, nil
		},
	}, covPublicRegistrar{})

	// System info includes sorted deduplicated activeSystemModules
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/info", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ext-alpha"`) || !strings.Contains(rec.Body.String(), `"ext-beta"`) {
		t.Fatalf("GET /system/info: %d %s", rec.Code, rec.Body.String())
	}

	// Capabilities exposes desktop_update_feed_url because cached desktop release exists
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/capabilities", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "https://box.example.com/api/v1/desktop/releases") {
		t.Fatalf("GET /capabilities missing desktop_update_feed_url: %d %s", rec.Code, rec.Body.String())
	}

	// Desktop release proxy: .yml (300s), .dmg (86400s), symlink (404), invalid name (400), missing (404)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/latest-mac.yml", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "max-age=300") {
		t.Fatalf("GET desktop .yml: %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/fdbase-0.5.0.dmg", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "max-age=86400") {
		t.Fatalf("GET desktop .dmg: %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/evil.yml", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("symlink desktop release must return 404, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/.bad", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid desktop filename must return 400, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/missing.dmg", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing desktop release must return 404, got %d", rec.Code)
	}

	// Provider icons: valid svg -> 200 immutable; symlink -> 404; traversal -> 404
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/provider-icons/openai.svg", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("GET /provider-icons/openai.svg: %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/provider-icons/evil.svg", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("symlink provider icon must return 404, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/provider-icons/sub/icon.svg", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("nested provider icon must return 404, got %d", rec.Code)
	}

	// SPA hosting: /, /index.html, SPA route fallback with CSP nonce + cache hit + mtime reload, /assets/ immutable, /robots.txt 3600s, /api/nonexistent -> 404
	reqSPA := httptest.NewRequest(http.MethodGet, "/?locale=zh-CN", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqSPA)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Security-Policy"), "'nonce-") || rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("GET / SPA failed: %d csp=%q", rec.Code, rec.Header().Get("Content-Security-Policy"))
	}
	// Second request hits cachedHTML, Accept-Language path
	reqSPA2 := httptest.NewRequest(http.MethodGet, "/workspace/settings", nil)
	reqSPA2.Header.Set("Accept-Language", "en-US,en;q=0.9")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqSPA2)
	if rec.Code != http.StatusOK {
		t.Fatalf("SPA fallback route expected 200, got %d", rec.Code)
	}
	// Static /assets/ immutable & /robots.txt max-age=3600
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/assets/app.js", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("GET /assets/app.js: %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/robots.txt", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "max-age=3600") {
		t.Fatalf("GET /robots.txt: %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	// API/Gateway/Apps/missing hashed static /assets/* paths must NOT fall back to index.html (404)
	for _, p := range []string{"/api/v1/does-not-exist", "/gateway/v1/missing", "/apps/missing", "/assets/stale-chunk-deadbeef.js", "/assets/missing-style.css"} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 (no SPA fallback) for %s, got %d (content-type=%q)", p, rec.Code, rec.Header().Get("Content-Type"))
		}
	}

	// Shell bootstrap: 200 with ETag + pending_approvals_count=7 + update_status, then 304 on If-None-Match
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /shell/bootstrap: %d %s", rec.Code, rec.Body.String())
	}
	var bootBody ShellBootstrapResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &bootBody); err != nil || bootBody.PendingApprovalsCount != 7 || bootBody.UpdateStatus == nil {
		t.Fatalf("unexpected shell bootstrap: err=%v body=%+v", err, bootBody)
	}
	etag := rec.Header().Get("ETag")
	req304 := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	req304.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GET /shell/bootstrap matching ETag expected 304, got %d", rec.Code)
	}

	// PublicRouteDeclarer + node-token route helper checks
	pubReq := httptest.NewRequest(http.MethodGet, "/api/v1/plugin/public-ping", nil)
	if !isPublicAPIRequest(pubReq, covPublicRegistrar{}.PublicRoutes()) {
		t.Fatal("expected plugin public route recognized")
	}
	nodeReq := httptest.NewRequest(http.MethodPost, "/api/v1/plugin/node-hook", nil)
	nodeReq.Header.Set("Authorization", "Bearer "+compute.NodeTokenPrefix+"abc")
	if !isComputeNodeTokenHeartbeatRequest(nodeReq, covPublicRegistrar{}.PublicRoutes()) {
		t.Fatal("expected plugin RequireNodeToken route recognized")
	}
}

type fakeEventBus struct {
	mu     sync.Mutex
	events []drivers.Event
}

func (b *fakeEventBus) Publish(_ context.Context, ev drivers.Event) error {
	b.mu.Lock()
	b.events = append(b.events, ev)
	b.mu.Unlock()
	return nil
}
func (b *fakeEventBus) Name() string { return "fake" }
func (b *fakeEventBus) Subscribe(string, drivers.EventHandler) (drivers.Subscription, error) {
	return nil, nil
}
func (b *fakeEventBus) Close() error { return nil }

func openIsolatedServerCovPG(t *testing.T) *db.Manager {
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
		t.Skip("PG17 unreachable; skipping PG-backed server HA/auth-gate coverage test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_srvcov_" + hex.EncodeToString(rnd[:])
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
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 8})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return testMgr
}

func TestRouter_PG17_HAControlBusDispatch_LogoutCSRF_AndShellBootstrapApprovals(t *testing.T) {
	mgr := openIsolatedServerCovPG(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	authSvc := auth.NewService(mgr.Pooled(), nil)
	pgStore := storage.NewPostgresStore(mgr.Pooled())
	apprvSvc := approvals.NewService(mgr.Pooled(), nil)
	brandMgr := brand.NewManager(t.TempDir())
	evBus := &fakeEventBus{}

	channelName := "fdbase_ha_cov_test"
	subBus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool: mgr.Direct(),
		NodeID:     "node-sub",
		Channel:    channelName,
	})
	if err != nil {
		t.Fatalf("subBus: %v", err)
	}
	pubBus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool: mgr.Direct(),
		NodeID:     "node-pub",
		Channel:    channelName,
	})
	if err != nil {
		t.Fatalf("pubBus: %v", err)
	}

	var mu sync.Mutex
	var gotAuth, gotNode, gotRun, gotCancel, gotKill int

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{
			DataDir:    t.TempDir(),
			PublicURL:  "https://box.example.com",
			SetupToken: "sec-tok",
		},
		Store:     pgStore,
		Auth:      authSvc,
		Brand:     brandMgr,
		Approvals: apprvSvc,
		HA:        subBus,
		EventBus:  evBus,
		HACallbacks: HACallbacks{
			OnAuthRevoked: func(ha.ControlSignal) { mu.Lock(); gotAuth++; mu.Unlock() },
			OnNodeRevoked: func(ha.ControlSignal) { mu.Lock(); gotNode++; mu.Unlock() },
			OnRunRevoked:  func(ha.ControlSignal) { mu.Lock(); gotRun++; mu.Unlock() },
			OnRunCancel:   func(ha.ControlSignal) { mu.Lock(); gotCancel++; mu.Unlock() },
			OnKillSwitch:  func(ha.ControlSignal) { mu.Lock(); gotKill++; mu.Unlock() },
		},
	}, covPublicRegistrar{})

	// Start listener bus and publish all 7 HA signals from peer node-pub!
	if err := subBus.Start(ctx); err != nil {
		t.Fatalf("subBus.Start: %v", err)
	}
	defer func() { _ = subBus.Close() }()
	waitCtx, waitCancel := context.WithTimeout(ctx, 5*time.Second)
	defer waitCancel()
	if err := subBus.WaitReady(waitCtx); err != nil {
		t.Fatalf("subBus.WaitReady: %v", err)
	}

	for _, sig := range []ha.ControlSignal{
		{Type: ha.EventAuthRevoked, UserID: "u-1"},
		{Type: ha.EventNodeRevoked, NodeSlug: "gpu-1"},
		{Type: ha.EventRunRevoked, RunID: "run-1"},
		{Type: ha.EventRunCancel, ConvID: "conv-1", TargetNode: "node-other"}, // filtered out
		{Type: ha.EventRunCancel, ConvID: "conv-1", TargetNode: "node-sub"},   // delivered
		{Type: ha.EventKillSwitch, Reason: "emergency"},
		{Type: ha.EventApprovalDecided, OrgID: httpx.DefaultOrgID, ApprovalID: "ap-1", Decision: "approved"},
		{Type: ha.EventBrandReloaded, OrgID: httpx.DefaultOrgID},
	} {
		if err := pubBus.Publish(ctx, sig); err != nil {
			t.Fatalf("publish %s: %v", sig.Type, err)
		}
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		done := gotAuth >= 1 && gotNode >= 1 && gotRun >= 1 && gotCancel == 1 && gotKill >= 1
		mu.Unlock()
		evBus.mu.Lock()
		evCount := len(evBus.events)
		evBus.mu.Unlock()
		if done && evCount >= 1 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	mu.Lock()
	if gotAuth < 1 || gotNode < 1 || gotRun < 1 || gotCancel != 1 || gotKill < 1 {
		t.Fatalf("HA callbacks missing: auth=%d node=%d run=%d cancel=%d kill=%d", gotAuth, gotNode, gotRun, gotCancel, gotKill)
	}
	mu.Unlock()

	// Cross-origin CSRF rejection on POST /api/v1/auth/logout with session cookie
	logoutCSRF := httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil)
	logoutCSRF.Header.Set("Origin", "https://evil.example.com")
	logoutCSRF.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "some-cookie"})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, logoutCSRF)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "csrf_forbidden") {
		t.Fatalf("cross-origin cookie logout expected 403 csrf_forbidden, got %d %s", rec.Code, rec.Body.String())
	}

	// Uninitialized allowed request with wrong setup token -> 403
	req := httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("uninitialized /runtimes without setup token expected 403, got %d", rec.Code)
	}

	// Bootstrap user and verify shellBootstrapHandler with real Approvals fallback + /api/v1/brand/reload + /api/v1/system/cluster with HA
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Srv Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	bootReq := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	bootReq.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: boot.SessionToken})
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, bootReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"owner1"`) {
		t.Fatalf("authed /shell/bootstrap: %d %s", rec.Code, rec.Body.String())
	}

	// /api/v1/brand/reload + /api/v1/system/cluster with HA enabled
	relReq := httptest.NewRequest(http.MethodPost, "/api/v1/brand/reload", nil)
	relReq.Header.Set("Origin", "https://box.example.com")
	relReq.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: boot.SessionToken})
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, relReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"reloaded":true`) {
		t.Fatalf("POST /brand/reload: %d %s", rec.Code, rec.Body.String())
	}

	clReq := httptest.NewRequest(http.MethodGet, "/api/v1/system/cluster", nil)
	clReq.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: boot.SessionToken})
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, clReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ha_enabled":true`) {
		t.Fatalf("GET /system/cluster with HA: %d %s", rec.Code, rec.Body.String())
	}
}
