package server_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformnetmesh "github.com/realchendahuang/fdbase/server/internal/platform/netmesh"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type p2TestEnv struct {
	pool         *pgxpool.Pool
	dataDir      string
	vault        *platformcrypto.Vault
	eventBus     *drivers.MemoryEventBus
	authSvc      *auth.Service
	oidcSvc      *auth.OIDCService
	devStudioSvc *devstudio.Service
	backupMgr    *coreops.BackupManager
	netMeshCtrl  *platformnetmesh.MeshController
	srv          *httptest.Server
	ownerCookie  string
	memberCookie string
	orgID        string
}

func setupP2TestEnv(t *testing.T) *p2TestEnv {
	t.Helper()

	baseDSN := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 P2 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_p2test_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	// LIFO cleanup: executed LAST after HTTP server, modules, and test pools have closed.
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect test pool: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate temp db: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, pool, time.Now().UTC()); err != nil {
		t.Fatalf("ensure monthly partitions: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("ensure oidc schema: %v", err)
	}

	dataDir := t.TempDir()
	appsDir := filepath.Join(dataDir, "apps")
	if err := os.MkdirAll(appsDir, 0o755); err != nil {
		t.Fatalf("mkdir apps dir: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DataDir:   dataDir,
	})
	if err != nil {
		t.Fatalf("init vault: %v", err)
	}

	evBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = evBus.Close() })

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, evBus)
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault)
	brandMgr := brand.NewManager(dataDir)

	logHub := devstudio.NewLogHub(devstudio.DefaultLogHubCapacity)
	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool:         pool,
		DirectPool:   pool,
		Vault:        vault,
		EventBus:     evBus,
		ArtifactsDir: appsDir,
		LogHub:       logHub,
	})
	if err != nil {
		t.Fatalf("construct devstudio module: %v", err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatalf("init devstudio module: %v", err)
	}
	if err := devMod.Start(ctx); err != nil {
		t.Fatalf("start devstudio module: %v", err)
	}
	t.Cleanup(func() { _ = devMod.Stop(context.Background()) })

	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		Pool:      pool,
		DirectDSN: testDSN,
	})
	if err != nil {
		t.Fatalf("init backup manager: %v", err)
	}

	netMeshCtrl := platformnetmesh.NewMeshController()
	t.Cleanup(func() { _ = netMeshCtrl.Stop(context.Background()) })

	cfg := config.Config{
		DataDir: dataDir,
		AppsDir: appsDir,
	}

	router, _ := server.NewRouter(server.Dependencies{
		Config:    cfg,
		Store:     pgStore,
		VFS:       spaces.NewVFS(dataDir),
		Auth:      authSvc,
		OIDC:      oidcSvc,
		Brand:     brandMgr,
		DevStudio: devMod.Service(),
		Backups:   backupMgr,
		NetMesh:   netMeshCtrl,
		EventBus:  evBus,
	})

	srv := httptest.NewServer(router)
	t.Cleanup(srv.Close)

	env := &p2TestEnv{
		pool:         pool,
		dataDir:      dataDir,
		vault:        vault,
		eventBus:     evBus,
		authSvc:      authSvc,
		oidcSvc:      oidcSvc,
		devStudioSvc: devMod.Service(),
		backupMgr:    backupMgr,
		netMeshCtrl:  netMeshCtrl,
		srv:          srv,
	}

	// Bootstrap owner account.
	bootResp := env.doJSON(t, http.MethodPost, "/api/v1/setup/bootstrap", "", map[string]any{
		"org_name":     "P2 Integration Corp",
		"mode":         "enterprise",
		"username":     "owner",
		"email":        "owner@p2.local",
		"display_name": "P2 Owner",
		"password":     "OwnerPass#2026!",
	})
	if bootResp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(bootResp.Body)
		_ = bootResp.Body.Close()
		t.Fatalf("bootstrap failed (%d): %s", bootResp.StatusCode, string(body))
	}
	var bootBody struct {
		Org struct {
			ID string `json:"id"`
		} `json:"org"`
	}
	if err := json.NewDecoder(bootResp.Body).Decode(&bootBody); err != nil {
		_ = bootResp.Body.Close()
		t.Fatalf("decode bootstrap: %v", err)
	}
	_ = bootResp.Body.Close()
	env.orgID = bootBody.Org.ID
	for _, c := range bootResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			env.ownerCookie = c.Name + "=" + c.Value
			break
		}
	}
	if env.ownerCookie == "" {
		t.Fatalf("missing session cookie from setup/bootstrap")
	}

	// Create a non-admin member user to verify RBAC enforcement.
	createUserResp := env.doJSON(t, http.MethodPost, "/api/v1/users", env.ownerCookie, map[string]any{
		"username":     "member1",
		"email":        "member1@p2.local",
		"display_name": "P2 Member",
		"password":     "MemberPass#2026!",
		"role":         "member",
	})
	if createUserResp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(createUserResp.Body)
		_ = createUserResp.Body.Close()
		t.Fatalf("create member user failed (%d): %s", createUserResp.StatusCode, string(body))
	}
	_ = createUserResp.Body.Close()

	loginResp := env.doJSON(t, http.MethodPost, "/api/v1/auth/login", "", map[string]any{
		"username": "member1",
		"password": "MemberPass#2026!",
	})
	if loginResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(loginResp.Body)
		_ = loginResp.Body.Close()
		t.Fatalf("member login failed (%d): %s", loginResp.StatusCode, string(body))
	}
	_ = loginResp.Body.Close()
	for _, c := range loginResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			env.memberCookie = c.Name + "=" + c.Value
			break
		}
	}
	if env.memberCookie == "" {
		t.Fatalf("missing member session cookie")
	}

	return env
}

func (e *p2TestEnv) doJSON(t *testing.T, method, path, cookie string, payload any) *http.Response {
	t.Helper()
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.srv.URL+path, body)
	if err != nil {
		t.Fatalf("build request %s %s: %v", method, path, err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
		if method != http.MethodGet && method != http.MethodHead {
			req.Header.Set("Origin", e.srv.URL)
		}
	}
	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("do %s %s: %v", method, path, err)
	}
	return resp
}

func TestP2_L2BuildSandboxCSPRollbackAndTraversal(t *testing.T) {
	env := setupP2TestEnv(t)

	// 1. Register an L2 static microapp.
	createResp := env.doJSON(t, http.MethodPost, "/api/v1/apps", env.ownerCookie, map[string]any{
		"slug":           "quote-calc",
		"name":           "Quote Calculator",
		"kind":           devstudio.AppKindStaticMicroapp,
		"isolation_mode": devstudio.IsolationModeNone,
	})
	if createResp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(createResp.Body)
		_ = createResp.Body.Close()
		t.Fatalf("create app failed (%d): %s", createResp.StatusCode, string(b))
	}
	var app struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	if err := json.NewDecoder(createResp.Body).Decode(&app); err != nil {
		_ = createResp.Body.Close()
		t.Fatalf("decode app: %v", err)
	}
	_ = createResp.Body.Close()

	// 2. Build & publish L2 v1.0.0.
	buildV1Resp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/build-l2", env.ownerCookie, map[string]any{
		"version":    "v1.0.0",
		"entry_html": `<main id="root">Quote Calc V1</main>`,
		"script_js":  `console.log("quote-v1");`,
		"styles_css": `body { font-family: sans-serif; }`,
		"notes":      "initial v1",
	})
	if buildV1Resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(buildV1Resp.Body)
		_ = buildV1Resp.Body.Close()
		t.Fatalf("build-l2 v1 failed (%d): %s", buildV1Resp.StatusCode, string(b))
	}
	var buildV1 devstudio.L2BuildResult
	if err := json.NewDecoder(buildV1Resp.Body).Decode(&buildV1); err != nil {
		_ = buildV1Resp.Body.Close()
		t.Fatalf("decode build-l2 v1: %v", err)
	}
	_ = buildV1Resp.Body.Close()

	if buildV1.EntryURL != "/apps/quote-calc/" {
		t.Fatalf("expected entry_url /apps/quote-calc/, got %q", buildV1.EntryURL)
	}
	if buildV1.SHA256 == "" || buildV1.SizeBytes <= 0 {
		t.Fatalf("expected non-empty sha256 and size_bytes, got %+v", buildV1)
	}

	// 3. Unauthenticated access to /apps/{slug}/* MUST be rejected with 401;
	// authenticated access returns 200 with strict CSP (connect-src 'none' + sandbox) and scoped asset tokens.
	unauthResp := env.doJSON(t, http.MethodGet, "/apps/quote-calc/", "", nil)
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /apps/quote-calc/ without auth expected 401, got %d", unauthResp.StatusCode)
	}
	unauthJS := env.doJSON(t, http.MethodGet, "/apps/quote-calc/app.js", "", nil)
	_ = unauthJS.Body.Close()
	if unauthJS.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /apps/quote-calc/app.js without auth/token expected 401, got %d", unauthJS.StatusCode)
	}

	var firstHTMLBody string
	for _, assetPath := range []string{"/apps/quote-calc/", "/apps/quote-calc"} {
		resp := env.doJSON(t, http.MethodGet, assetPath, env.ownerCookie, nil)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d: %s", assetPath, resp.StatusCode, string(body))
		}
		if got := resp.Header.Get("Content-Security-Policy"); got != devstudio.L2SandboxCSP {
			t.Fatalf("GET %s CSP mismatch:\n got: %q\nwant: %q", assetPath, got, devstudio.L2SandboxCSP)
		}
		if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "connect-src 'none'") {
			t.Fatalf("GET %s CSP must contain connect-src 'none', got %q", assetPath, resp.Header.Get("Content-Security-Policy"))
		}
		if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("GET %s expected nosniff, got %q", assetPath, got)
		}
		if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
			t.Fatalf("GET %s expected no-referrer, got %q", assetPath, got)
		}
		if got := resp.Header.Get("X-FDBase-App-Version"); got != "v1.0.0" {
			t.Fatalf("GET %s expected X-FDBase-App-Version v1.0.0, got %q", assetPath, got)
		}
		if !strings.Contains(string(body), "Quote Calc V1") {
			t.Fatalf("GET %s body missing v1 content: %s", assetPath, string(body))
		}
		if firstHTMLBody == "" {
			firstHTMLBody = string(body)
		}
	}

	// Verify opaque-origin subresource loading via injected __fdbase_asset token (no cookie sent, CORS header present).
	tokMarker := "./app.js?__fdbase_asset="
	tokIdx := strings.Index(firstHTMLBody, tokMarker)
	if tokIdx < 0 {
		t.Fatalf("expected scoped __fdbase_asset token on ./app.js in HTML: %s", firstHTMLBody)
	}
	rest := firstHTMLBody[tokIdx+len(tokMarker):]
	endIdx := strings.IndexAny(rest, `"'&`)
	if endIdx <= 0 {
		t.Fatalf("failed to parse asset token from HTML: %s", firstHTMLBody)
	}
	assetTok := rest[:endIdx]
	jsResp := env.doJSON(t, http.MethodGet, "/apps/quote-calc/app.js?__fdbase_asset="+url.QueryEscape(assetTok), "", nil)
	jsBody, _ := io.ReadAll(jsResp.Body)
	_ = jsResp.Body.Close()
	if jsResp.StatusCode != http.StatusOK || !strings.Contains(string(jsBody), "quote-v1") {
		t.Fatalf("expected 200 for token-authenticated subresource app.js, got %d: %s", jsResp.StatusCode, string(jsBody))
	}
	if jsResp.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("expected Access-Control-Allow-Origin: * on subresource, got %q", jsResp.Header.Get("Access-Control-Allow-Origin"))
	}
	// Asset token must NOT grant access to HTML entry page directly without session auth.
	tokHTMLResp := env.doJSON(t, http.MethodGet, "/apps/quote-calc/?__fdbase_asset="+url.QueryEscape(assetTok), "", nil)
	_ = tokHTMLResp.Body.Close()
	if tokHTMLResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 rejecting asset token on HTML entry, got %d", tokHTMLResp.StatusCode)
	}

	// 4. Reject external CDN script injection and path traversal.
	evilResp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/build-l2", env.ownerCookie, map[string]any{
		"version":    "v1.0.1-evil",
		"entry_html": `<script src="https://evil.cdn.example/payload.js"></script>`,
	})
	_ = evilResp.Body.Close()
	if evilResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for external CDN script injection, got %d", evilResp.StatusCode)
	}

	travResp := env.doJSON(t, http.MethodGet, "/apps/quote-calc/..%2F..%2Fetc%2Fpasswd", env.ownerCookie, nil)
	_ = travResp.Body.Close()
	if travResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for path traversal, got %d", travResp.StatusCode)
	}

	// 5. Build v2.0.0, verify live switch, then rollback to v1.0.0 and verify immediate switch back.
	buildV2Resp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/build-l2", env.ownerCookie, map[string]any{
		"version":    "v2.0.0",
		"entry_html": `<main id="root">Quote Calc V2</main>`,
		"script_js":  `console.log("quote-v2");`,
	})
	if buildV2Resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(buildV2Resp.Body)
		_ = buildV2Resp.Body.Close()
		t.Fatalf("build-l2 v2 failed (%d): %s", buildV2Resp.StatusCode, string(b))
	}
	_ = buildV2Resp.Body.Close()

	// Stale v1.0.0 asset token must be rejected after switching to v2.0.0.
	staleJS := env.doJSON(t, http.MethodGet, "/apps/quote-calc/app.js?__fdbase_asset="+url.QueryEscape(assetTok), "", nil)
	_ = staleJS.Body.Close()
	if staleJS.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 rejecting stale v1 asset token on v2 release, got %d", staleJS.StatusCode)
	}

	v2Get := env.doJSON(t, http.MethodGet, "/apps/quote-calc/", env.ownerCookie, nil)
	v2Body, _ := io.ReadAll(v2Get.Body)
	_ = v2Get.Body.Close()
	if v2Get.Header.Get("X-FDBase-App-Version") != "v2.0.0" || !strings.Contains(string(v2Body), "Quote Calc V2") {
		t.Fatalf("expected v2.0.0 active, got version=%q body=%s", v2Get.Header.Get("X-FDBase-App-Version"), string(v2Body))
	}

	rbResp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/rollback", env.ownerCookie, map[string]any{
		"target_version": "v1.0.0",
	})
	if rbResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(rbResp.Body)
		_ = rbResp.Body.Close()
		t.Fatalf("rollback failed (%d): %s", rbResp.StatusCode, string(b))
	}
	_ = rbResp.Body.Close()

	afterRB := env.doJSON(t, http.MethodGet, "/apps/quote-calc/", env.ownerCookie, nil)
	afterRBBody, _ := io.ReadAll(afterRB.Body)
	_ = afterRB.Body.Close()
	if afterRB.Header.Get("X-FDBase-App-Version") != "v1.0.0" || !strings.Contains(string(afterRBBody), "Quote Calc V1") {
		t.Fatalf("expected immediate rollback to v1.0.0, got version=%q body=%s", afterRB.Header.Get("X-FDBase-App-Version"), string(afterRBBody))
	}
}

func TestP2_L3BlueGreenDeployAndLogsSSE(t *testing.T) {
	env := setupP2TestEnv(t)

	var healthy atomic.Bool
	healthy.Store(true)
	stagingSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" && healthy.Load() {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"ok":false}`))
	}))
	defer stagingSrv.Close()

	createResp := env.doJSON(t, http.MethodPost, "/api/v1/apps", env.ownerCookie, map[string]any{
		"slug":           "billing-svc",
		"name":           "Billing Service",
		"kind":           devstudio.AppKindContainer,
		"isolation_mode": devstudio.IsolationModeNone,
		"upstream_url":   stagingSrv.URL,
	})
	if createResp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(createResp.Body)
		_ = createResp.Body.Close()
		t.Fatalf("create L3 app failed (%d): %s", createResp.StatusCode, string(b))
	}
	var app struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(createResp.Body).Decode(&app)
	_ = createResp.Body.Close()

	// Deploy v1 -> blue slot active.
	d1Resp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/deploy-l3", env.ownerCookie, map[string]any{
		"version":          "v1.0.0",
		"image":            "ghcr.io/fdbase/billing:v1.0.0",
		"healthcheck_path": "/healthz",
		"staging_url":      stagingSrv.URL,
	})
	if d1Resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(d1Resp.Body)
		_ = d1Resp.Body.Close()
		t.Fatalf("deploy-l3 v1 failed (%d): %s", d1Resp.StatusCode, string(b))
	}
	var d1 struct {
		Slot          string `json:"slot"`
		Stage         string `json:"stage"`
		Status        string `json:"status"`
		Healthy       bool   `json:"healthy"`
		ActiveVersion string `json:"active_version"`
	}
	_ = json.NewDecoder(d1Resp.Body).Decode(&d1)
	_ = d1Resp.Body.Close()
	if d1.Slot != "blue" || d1.Status != "active" || !d1.Healthy || d1.ActiveVersion != "v1.0.0" {
		t.Fatalf("unexpected L3 v1 result: %+v", d1)
	}

	// Deploy v2 -> flips to green slot with previous_active_version=v1.0.0.
	d2Resp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/deploy-l3", env.ownerCookie, map[string]any{
		"version":          "v2.0.0",
		"image":            "ghcr.io/fdbase/billing:v2.0.0",
		"healthcheck_path": "/healthz",
		"staging_url":      stagingSrv.URL,
	})
	if d2Resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(d2Resp.Body)
		_ = d2Resp.Body.Close()
		t.Fatalf("deploy-l3 v2 failed (%d): %s", d2Resp.StatusCode, string(b))
	}
	var d2 struct {
		Slot                  string `json:"slot"`
		PreviousActiveVersion string `json:"previous_active_version"`
		ActiveVersion         string `json:"active_version"`
	}
	_ = json.NewDecoder(d2Resp.Body).Decode(&d2)
	_ = d2Resp.Body.Close()
	if d2.Slot != "green" || d2.PreviousActiveVersion != "v1.0.0" || d2.ActiveVersion != "v2.0.0" {
		t.Fatalf("unexpected L3 v2 blue-green flip: %+v", d2)
	}

	// Fail health probe on v3 -> 502 and active version remains v2.0.0 (zero downtime).
	healthy.Store(false)
	d3Resp := env.doJSON(t, http.MethodPost, "/api/v1/apps/"+app.ID+"/deploy-l3", env.ownerCookie, map[string]any{
		"version":          "v3.0.0-bad",
		"image":            "ghcr.io/fdbase/billing:v3.0.0-bad",
		"healthcheck_path": "/healthz",
		"staging_url":      stagingSrv.URL,
	})
	_ = d3Resp.Body.Close()
	if d3Resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 on failed L3 health probe, got %d", d3Resp.StatusCode)
	}

	currentApp, err := env.devStudioSvc.GetApp(context.Background(), "", app.ID)
	if err != nil {
		t.Fatalf("get app after failed deploy: %v", err)
	}
	if currentApp.ActiveReleaseVersion != "v2.0.0" {
		t.Fatalf("expected active release preserved at v2.0.0, got %q", currentApp.ActiveReleaseVersion)
	}

	// JSON log history endpoint.
	logsResp := env.doJSON(t, http.MethodGet, "/api/v1/apps/"+app.ID+"/logs", env.ownerCookie, nil)
	if logsResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(logsResp.Body)
		_ = logsResp.Body.Close()
		t.Fatalf("GET logs JSON failed (%d): %s", logsResp.StatusCode, string(b))
	}
	var logsBody struct {
		Items []devstudio.DeployLogEntry `json:"items"`
	}
	if err := json.NewDecoder(logsResp.Body).Decode(&logsBody); err != nil {
		_ = logsResp.Body.Close()
		t.Fatalf("decode logs JSON: %v", err)
	}
	_ = logsResp.Body.Close()
	if len(logsBody.Items) < 4 {
		t.Fatalf("expected >=4 deploy log entries, got %d", len(logsBody.Items))
	}

	// SSE live log streaming endpoint (?stream=1).
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, env.srv.URL+"/api/v1/apps/"+app.ID+"/logs?stream=1", nil)
	if err != nil {
		t.Fatalf("build SSE request: %v", err)
	}
	sseReq.Header.Set("Cookie", env.ownerCookie)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE stream: %v", err)
	}
	defer sseResp.Body.Close()
	if !strings.Contains(sseResp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected text/event-stream content-type, got %q", sseResp.Header.Get("Content-Type"))
	}

	// Append a live log line and verify the SSE client receives it.
	go func() {
		time.Sleep(80 * time.Millisecond)
		env.devStudioSvc.LogHub().Append(app.ID, "info", "live_probe", "live-sse-sentinel-line")
	}()

	scanner := bufio.NewScanner(sseResp.Body)
	foundLive := false
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "data:") && strings.Contains(line, "live-sse-sentinel-line") {
			foundLive = true
			sseCancel()
			break
		}
	}
	if !foundLive {
		t.Fatalf("did not receive live SSE log entry before timeout")
	}
}

type mockOIDCIdP struct {
	srv         *httptest.Server
	privKey     *rsa.PrivateKey
	kid         string
	expectedSec string
	mu          sync.Mutex
	authCodes   map[string]mockOIDCCodeGrant
}

type mockOIDCCodeGrant struct {
	clientID      string
	redirectURI   string
	nonce         string
	codeChallenge string
	sub           string
	email         string
	username      string
	name          string
}

func startMockOIDCIdP(t *testing.T, expectedSecret string) *mockOIDCIdP {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	idp := &mockOIDCIdP{
		privKey:     priv,
		kid:         "p2-rsa-key-1",
		expectedSec: expectedSecret,
		authCodes:   make(map[string]mockOIDCCodeGrant),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                 idp.srv.URL,
			"authorization_endpoint": idp.srv.URL + "/authorize",
			"token_endpoint":         idp.srv.URL + "/token",
			"jwks_uri":               idp.srv.URL + "/jwks.json",
		})
	})
	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		nEnc := base64.RawURLEncoding.EncodeToString(priv.PublicKey.N.Bytes())
		eEnc := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.PublicKey.E)).Bytes())
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "RSA",
				"use": "sig",
				"alg": "RS256",
				"kid": idp.kid,
				"n":   nEnc,
				"e":   eEnc,
			}},
		})
	})
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" {
			http.Error(w, "missing PKCE S256", http.StatusBadRequest)
			return
		}
		code := "authcode-" + q.Get("state")[:8]
		idp.mu.Lock()
		idp.authCodes[code] = mockOIDCCodeGrant{
			clientID:      q.Get("client_id"),
			redirectURI:   q.Get("redirect_uri"),
			nonce:         q.Get("nonce"),
			codeChallenge: q.Get("code_challenge"),
			sub:           "oidc-sub-alice-001",
			email:         "alice.sso@corp.example",
			username:      "alice_sso",
			name:          "Alice SSO",
		}
		idp.mu.Unlock()
		cbURL, _ := url.Parse(q.Get("redirect_uri"))
		cbQ := cbURL.Query()
		cbQ.Set("code", code)
		cbQ.Set("state", q.Get("state"))
		cbURL.RawQuery = cbQ.Encode()
		http.Redirect(w, r, cbURL.String(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		code := r.FormValue("code")
		verifier := r.FormValue("code_verifier")
		secret := r.FormValue("client_secret")
		if secret == "" {
			_, basicSecret, ok := r.BasicAuth()
			if ok {
				secret = basicSecret
			}
		}
		if secret != idp.expectedSec {
			http.Error(w, "invalid client_secret", http.StatusUnauthorized)
			return
		}

		idp.mu.Lock()
		grant, ok := idp.authCodes[code]
		delete(idp.authCodes, code)
		idp.mu.Unlock()
		if !ok {
			http.Error(w, "unknown code", http.StatusBadRequest)
			return
		}

		sum := sha256.Sum256([]byte(verifier))
		if base64.RawURLEncoding.EncodeToString(sum[:]) != grant.codeChallenge {
			http.Error(w, "PKCE verifier mismatch", http.StatusUnauthorized)
			return
		}

		idToken := idp.signRS256(t, map[string]any{
			"iss":                idp.srv.URL,
			"sub":                grant.sub,
			"aud":                grant.clientID,
			"exp":                time.Now().Add(5 * time.Minute).Unix(),
			"iat":                time.Now().Unix(),
			"nonce":              grant.nonce,
			"email":              grant.email,
			"preferred_username": grant.username,
			"name":               grant.name,
		})
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "mock-access-token",
			"token_type":   "Bearer",
			"id_token":     idToken,
		})
	})

	idp.srv = httptest.NewServer(mux)
	t.Cleanup(idp.srv.Close)
	return idp
}

func (m *mockOIDCIdP) signRS256(t *testing.T, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": m.kid})
	claimBytes, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(claimBytes)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, m.privKey, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("sign RS256: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestP2_OIDCSSOEndToEndAndSecretRedaction(t *testing.T) {
	env := setupP2TestEnv(t)
	const secretPlain = "oidc-super-secret-value-98765"
	idp := startMockOIDCIdP(t, secretPlain)

	// 1. Member RBAC blocked on provider upsert and ?all=1 listing.
	memberUpsert := env.doJSON(t, http.MethodPost, "/api/v1/auth/oidc/providers", env.memberCookie, map[string]any{
		"slug":       "blocked",
		"issuer_url": idp.srv.URL,
		"client_id":  "cid",
	})
	_ = memberUpsert.Body.Close()
	if memberUpsert.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member OIDC upsert, got %d", memberUpsert.StatusCode)
	}

	unauthAll := env.doJSON(t, http.MethodGet, "/api/v1/auth/oidc/providers?all=1", "", nil)
	_ = unauthAll.Body.Close()
	if unauthAll.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated ?all=1, got %d", unauthAll.StatusCode)
	}

	memberAll := env.doJSON(t, http.MethodGet, "/api/v1/auth/oidc/providers?all=1", env.memberCookie, nil)
	_ = memberAll.Body.Close()
	if memberAll.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member ?all=1, got %d", memberAll.StatusCode)
	}

	// 2. Owner creates one enabled provider and one disabled provider.
	enabledTrue := true
	enabledFalse := false
	upsertEnabled := env.doJSON(t, http.MethodPost, "/api/v1/auth/oidc/providers", env.ownerCookie, map[string]any{
		"slug":           "corp-okta",
		"display_name":   "Corporate Okta",
		"issuer_url":     idp.srv.URL,
		"client_id":      "fdbase-web-client",
		"client_secret":  secretPlain,
		"auto_provision": true,
		"default_role":   "member",
		"enabled":        enabledTrue,
	})
	upsertRaw, _ := io.ReadAll(upsertEnabled.Body)
	_ = upsertEnabled.Body.Close()
	if upsertEnabled.StatusCode != http.StatusOK {
		t.Fatalf("upsert enabled OIDC provider failed (%d): %s", upsertEnabled.StatusCode, string(upsertRaw))
	}
	if strings.Contains(string(upsertRaw), secretPlain) {
		t.Fatalf("CRITICAL: OIDC upsert response leaked client_secret plaintext!")
	}
	if !strings.Contains(string(upsertRaw), `"has_client_secret":true`) {
		t.Fatalf("expected has_client_secret:true in upsert response: %s", string(upsertRaw))
	}

	upsertDisabled := env.doJSON(t, http.MethodPost, "/api/v1/auth/oidc/providers", env.ownerCookie, map[string]any{
		"slug":         "legacy-idp",
		"display_name": "Legacy IdP",
		"issuer_url":   idp.srv.URL,
		"client_id":    "legacy-client",
		"enabled":      enabledFalse,
	})
	_ = upsertDisabled.Body.Close()
	if upsertDisabled.StatusCode != http.StatusOK {
		t.Fatalf("upsert disabled OIDC provider failed (%d)", upsertDisabled.StatusCode)
	}

	// 3. Public listing returns ONLY enabled providers, sanitized.
	pubResp := env.doJSON(t, http.MethodGet, "/api/v1/auth/oidc/providers", "", nil)
	pubRaw, _ := io.ReadAll(pubResp.Body)
	_ = pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK {
		t.Fatalf("public list providers failed (%d): %s", pubResp.StatusCode, string(pubRaw))
	}
	if strings.Contains(string(pubRaw), secretPlain) || strings.Contains(string(pubRaw), "fdbase-web-client") {
		t.Fatalf("public OIDC list leaked sensitive config fields: %s", string(pubRaw))
	}
	var pubList struct {
		Items []struct {
			Slug        string `json:"slug"`
			DisplayName string `json:"display_name"`
			LoginURL    string `json:"login_url"`
		} `json:"items"`
	}
	_ = json.Unmarshal(pubRaw, &pubList)
	if len(pubList.Items) != 1 || pubList.Items[0].Slug != "corp-okta" {
		t.Fatalf("expected only corp-okta in public list, got %+v", pubList.Items)
	}

	// 4. Admin ?all=1 listing returns both providers without client_secret.
	adminAllResp := env.doJSON(t, http.MethodGet, "/api/v1/auth/oidc/providers?all=1", env.ownerCookie, nil)
	adminAllRaw, _ := io.ReadAll(adminAllResp.Body)
	_ = adminAllResp.Body.Close()
	if adminAllResp.StatusCode != http.StatusOK {
		t.Fatalf("admin ?all=1 failed (%d): %s", adminAllResp.StatusCode, string(adminAllRaw))
	}
	if strings.Contains(string(adminAllRaw), secretPlain) {
		t.Fatalf("CRITICAL: admin ?all=1 leaked client_secret!")
	}
	var adminList struct {
		Items []map[string]any `json:"items"`
	}
	_ = json.Unmarshal(adminAllRaw, &adminList)
	if len(adminList.Items) != 2 {
		t.Fatalf("expected 2 providers in admin ?all=1 list, got %d", len(adminList.Items))
	}

	// 5. Execute full OIDC Login -> Mock IdP -> Callback -> Session Cookie -> /api/v1/auth/me.
	loginStartResp := env.doJSON(t, http.MethodGet, "/api/v1/auth/oidc/corp-okta/login", "", nil)
	_ = loginStartResp.Body.Close()
	if loginStartResp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 from OIDC login, got %d", loginStartResp.StatusCode)
	}
	authzURL := loginStartResp.Header.Get("Location")
	if !strings.HasPrefix(authzURL, idp.srv.URL+"/authorize") {
		t.Fatalf("unexpected OIDC authorization redirect: %q", authzURL)
	}

	noRedirectClient := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	idpAuthResp, err := noRedirectClient.Get(authzURL)
	if err != nil {
		t.Fatalf("hit mock IdP authorize: %v", err)
	}
	_ = idpAuthResp.Body.Close()
	if idpAuthResp.StatusCode != http.StatusFound {
		t.Fatalf("mock IdP authorize expected 302, got %d", idpAuthResp.StatusCode)
	}
	callbackURL := idpAuthResp.Header.Get("Location")

	cbResp, err := noRedirectClient.Get(callbackURL)
	if err != nil {
		t.Fatalf("hit OIDC callback: %v", err)
	}
	cbBody, _ := io.ReadAll(cbResp.Body)
	_ = cbResp.Body.Close()
	if cbResp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 from OIDC callback, got %d: %s", cbResp.StatusCode, string(cbBody))
	}

	var oidcCookie string
	for _, c := range cbResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			oidcCookie = c.Name + "=" + c.Value
			break
		}
	}
	if oidcCookie == "" {
		t.Fatalf("expected %s cookie to be issued by OIDC callback", auth.SessionCookieName)
	}

	// Verify session cookie authenticates as the JIT-provisioned OIDC user.
	meResp := env.doJSON(t, http.MethodGet, "/api/v1/auth/me", oidcCookie, nil)
	meRaw, _ := io.ReadAll(meResp.Body)
	_ = meResp.Body.Close()
	if meResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/auth/me with OIDC cookie failed (%d): %s", meResp.StatusCode, string(meRaw))
	}
	var meBody struct {
		User struct {
			Email string `json:"email"`
			Role  string `json:"role"`
		} `json:"user"`
	}
	_ = json.Unmarshal(meRaw, &meBody)
	if meBody.User.Email != "alice.sso@corp.example" || meBody.User.Role != "member" {
		t.Fatalf("unexpected JIT OIDC user from /auth/me: %+v", meBody.User)
	}

	// Replaying the same callback state must be rejected.
	replayResp, err := noRedirectClient.Get(callbackURL)
	if err != nil {
		t.Fatalf("replay callback request: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on replayed OIDC state, got %d", replayResp.StatusCode)
	}

	// Delete disabled provider.
	delResp := env.doJSON(t, http.MethodDelete, "/api/v1/auth/oidc/providers/legacy-idp", env.ownerCookie, nil)
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("delete OIDC provider failed (%d)", delResp.StatusCode)
	}
}

func TestP2_PG17BackupsVerifyAndDryRunRestore(t *testing.T) {
	env := setupP2TestEnv(t)

	// Member RBAC blocked.
	memberList := env.doJSON(t, http.MethodGet, "/api/v1/ops/backups", env.memberCookie, nil)
	_ = memberList.Body.Close()
	if memberList.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member backup list, got %d", memberList.StatusCode)
	}

	// Empty list initially.
	list0 := env.doJSON(t, http.MethodGet, "/api/v1/ops/backups", env.ownerCookie, nil)
	var list0Body struct {
		Items []coreops.BackupRecord `json:"items"`
	}
	_ = json.NewDecoder(list0.Body).Decode(&list0Body)
	_ = list0.Body.Close()
	if list0.StatusCode != http.StatusOK || list0Body.Items == nil || len(list0Body.Items) != 0 {
		t.Fatalf("expected empty non-nil backup list, status=%d items=%+v", list0.StatusCode, list0Body.Items)
	}

	// Create backup.
	createResp := env.doJSON(t, http.MethodPost, "/api/v1/ops/backups", env.ownerCookie, map[string]any{
		"label":       "p2-integration-snap",
		"keep_last_n": 3,
	})
	createRaw, _ := io.ReadAll(createResp.Body)
	_ = createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create backup failed (%d): %s", createResp.StatusCode, string(createRaw))
	}
	var rec coreops.BackupRecord
	if err := json.Unmarshal(createRaw, &rec); err != nil {
		t.Fatalf("decode backup record: %v", err)
	}
	if rec.ID == "" || len(rec.SHA256) != 64 || rec.SizeBytes <= 0 || rec.TableCount <= 0 {
		t.Fatalf("unexpected backup record metadata: %+v", rec)
	}

	// Verify backup SHA-256 & gzip/tar integrity.
	verifyResp := env.doJSON(t, http.MethodPost, "/api/v1/ops/backups/"+rec.ID+"/verify", env.ownerCookie, map[string]any{})
	verifyRaw, _ := io.ReadAll(verifyResp.Body)
	_ = verifyResp.Body.Close()
	if verifyResp.StatusCode != http.StatusOK {
		t.Fatalf("verify backup failed (%d): %s", verifyResp.StatusCode, string(verifyRaw))
	}
	var ver coreops.BackupVerifyResult
	_ = json.Unmarshal(verifyRaw, &ver)
	if !ver.Valid || !ver.SHA256Match || ver.SizeBytes != rec.SizeBytes {
		t.Fatalf("expected valid SHA-256 verification, got %+v", ver)
	}

	// Dry-run restore preflight check (non-destructive).
	dryResp := env.doJSON(t, http.MethodPost, "/api/v1/ops/backups/"+rec.ID+"/dry-run-restore", env.ownerCookie, map[string]any{})
	dryRaw, _ := io.ReadAll(dryResp.Body)
	_ = dryResp.Body.Close()
	if dryResp.StatusCode != http.StatusOK {
		t.Fatalf("dry-run restore failed (%d): %s", dryResp.StatusCode, string(dryRaw))
	}
	var dry struct {
		ID              string   `json:"id"`
		Valid           bool     `json:"valid"`
		Compatible      bool     `json:"compatible"`
		Tables          []string `json:"tables"`
		TablesToRestore []string `json:"tables_to_restore"`
		BackupPGMajor   int      `json:"backup_pg_major"`
		MasterKeyNotice string   `json:"master_key_notice"`
	}
	_ = json.Unmarshal(dryRaw, &dry)
	if !dry.Valid || !dry.Compatible || len(dry.Tables) == 0 || len(dry.TablesToRestore) == 0 || dry.BackupPGMajor < 17 {
		t.Fatalf("unexpected dry-run restore report: %+v", dry)
	}
	if dry.MasterKeyNotice == "" {
		t.Fatalf("expected master_key_notice in dry-run restore report")
	}

	// List reflects created backup.
	list1 := env.doJSON(t, http.MethodGet, "/api/v1/ops/backups", env.ownerCookie, nil)
	var list1Body struct {
		Items []coreops.BackupRecord `json:"items"`
	}
	_ = json.NewDecoder(list1.Body).Decode(&list1Body)
	_ = list1.Body.Close()
	if len(list1Body.Items) != 1 || list1Body.Items[0].ID != rec.ID {
		t.Fatalf("expected backup %q in list, got %+v", rec.ID, list1Body.Items)
	}
}

func TestP2_LazyNetMeshDefaultDisabledAndToggle(t *testing.T) {
	env := setupP2TestEnv(t)

	// Member RBAC blocked.
	memberMesh := env.doJSON(t, http.MethodGet, "/api/v1/ops/netmesh", env.memberCookie, nil)
	_ = memberMesh.Body.Close()
	if memberMesh.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for member netmesh status, got %d", memberMesh.StatusCode)
	}

	// Default disabled with zero overhead.
	st0Resp := env.doJSON(t, http.MethodGet, "/api/v1/ops/netmesh", env.ownerCookie, nil)
	st0Raw, _ := io.ReadAll(st0Resp.Body)
	_ = st0Resp.Body.Close()
	if st0Resp.StatusCode != http.StatusOK {
		t.Fatalf("GET netmesh failed (%d): %s", st0Resp.StatusCode, string(st0Raw))
	}
	var st0 struct {
		Enabled      bool   `json:"enabled"`
		Status       string `json:"status"`
		State        string `json:"state"`
		HasAuthKey   bool   `json:"has_auth_key"`
		ZeroOverhead bool   `json:"zero_overhead"`
	}
	_ = json.Unmarshal(st0Raw, &st0)
	if st0.Enabled || st0.Status != "disabled" || st0.State != "disabled" || st0.HasAuthKey || !st0.ZeroOverhead {
		t.Fatalf("expected default disabled zero-overhead netmesh, got %+v", st0)
	}

	// Enable NetMesh with auth_key and verify auth_key is NEVER echoed back.
	const authKeySecret = "tskey-auth-k9X2p-secret-never-echo"
	enResp := env.doJSON(t, http.MethodPut, "/api/v1/ops/netmesh", env.ownerCookie, map[string]any{
		"enabled":        true,
		"control_url":    "https://headscale.corp.example",
		"hostname":       "fdbase-hq",
		"auth_key":       authKeySecret,
		"advertise_port": 8080,
	})
	enRaw, _ := io.ReadAll(enResp.Body)
	_ = enResp.Body.Close()
	if enResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT netmesh enable failed (%d): %s", enResp.StatusCode, string(enRaw))
	}
	if strings.Contains(string(enRaw), authKeySecret) {
		t.Fatalf("CRITICAL: PUT /api/v1/ops/netmesh echoed auth_key plaintext!")
	}
	var st1 struct {
		Enabled      bool     `json:"enabled"`
		Status       string   `json:"status"`
		State        string   `json:"state"`
		MagicDNS     string   `json:"magic_dns"`
		TailscaleIP  string   `json:"tailscale_ip"`
		TailnetIPs   []string `json:"tailnet_ips"`
		HasAuthKey   bool     `json:"has_auth_key"`
		ZeroOverhead bool     `json:"zero_overhead"`
	}
	_ = json.Unmarshal(enRaw, &st1)
	if !st1.Enabled || st1.Status != "connected" || st1.State != "connected" || !st1.HasAuthKey || st1.MagicDNS == "" || st1.ZeroOverhead {
		t.Fatalf("unexpected enabled netmesh status: %+v", st1)
	}

	// Disable NetMesh and verify resources + in-memory auth_key released.
	disResp := env.doJSON(t, http.MethodPut, "/api/v1/ops/netmesh", env.ownerCookie, map[string]any{
		"enabled": false,
	})
	disRaw, _ := io.ReadAll(disResp.Body)
	_ = disResp.Body.Close()
	if disResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT netmesh disable failed (%d): %s", disResp.StatusCode, string(disRaw))
	}
	var st2 struct {
		Enabled      bool   `json:"enabled"`
		Status       string `json:"status"`
		HasAuthKey   bool   `json:"has_auth_key"`
		ZeroOverhead bool   `json:"zero_overhead"`
	}
	_ = json.Unmarshal(disRaw, &st2)
	if st2.Enabled || st2.Status != "disabled" || st2.HasAuthKey || !st2.ZeroOverhead {
		t.Fatalf("expected netmesh fully disabled after toggle off, got %+v", st2)
	}
}
