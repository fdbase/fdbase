package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/bootstrap"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestControlPlaneRouter_MinimalProfileMountsComputeNodesWithoutDevStudio(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()

	router, _ := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
		Cfg:             config.Config{Profile: config.ProfileMinimal},
		ExtRegistry:     reg,
		CordisContainer: c,
		ComputeNodeHub:  bridge.NewComputeNodeWSHub(),
	})

	// Canonical compute_nodes routes MUST be mounted in minimal profile (never 404).
	mounted := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/compute-nodes", ""},
		{http.MethodPost, "/api/v1/compute-nodes/enroll", `{"slug":"min-node"}`},
		{http.MethodPost, "/api/v1/compute-nodes/heartbeat", `{"slug":"min-node","kind":"desktop_local"}`},
		{http.MethodDelete, "/api/v1/compute-nodes/min-node", ""},
	}
	for _, tc := range mounted {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code == http.StatusNotFound {
			t.Fatalf("minimal profile: expected compute_nodes route %s %s to be mounted, got 404 (%s)", tc.method, tc.path, rec.Body.String())
		}
	}

	// DevStudio-only routes MUST remain disabled (404) in minimal profile.
	disabled := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/apps"},
		{http.MethodGet, "/api/v1/skills"},
		{http.MethodGet, "/api/v1/mcp-servers"},
		{http.MethodGet, "/api/v1/erp-connectors"},
		{http.MethodGet, "/api/v1/devstudio/webhooks"},
		{http.MethodPost, "/api/v1/devstudio/compute-nodes/heartbeat"},
	}
	for _, tc := range disabled {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("minimal profile: expected 404 for disabled devstudio route %s %s, got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestMinimalProfile_ComputeNodesLifecycle_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 minimal-profile compute_nodes test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_min_compute_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	// Run ONLY core/auth migrations — deliberately DO NOT run devstudio.Migrate!
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("core storage.Migrate: %v", err)
	}
	if err := auth.EnsureAuthChallengesSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureAuthChallengesSchema: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema: %v", err)
	}

	eventBus := drivers.NewMemoryEventBus()
	defer func() { _ = eventBus.Close() }()

	authSvc := auth.NewService(pool, eventBus)
	store := storage.NewPostgresStore(pool)
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(context.Background()) }()
	reg := registry.New()

	nodeHub := bridge.NewComputeNodeWSHub()
	defer func() { _ = nodeHub.Close() }()

	// Boot router in minimal profile with devStudioSvc == nil.
	router, _ := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
		Cfg:             config.Config{Profile: config.ProfileMinimal, Port: "18080", DataDir: t.TempDir()},
		Pool:            pool,
		Store:           store,
		AuthSvc:         authSvc,
		ExtRegistry:     reg,
		CordisContainer: c,
		ComputeNodeHub:  nodeHub,
		EventBus:        eventBus,
	})
	ts := httptest.NewServer(router)
	defer ts.Close()

	doReq := func(method, path, bearer string, cookie *http.Cookie, body any) (*http.Response, []byte) {
		var rdr *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, ts.URL+path, rdr)
		if err != nil {
			t.Fatalf("new request %s %s: %v", method, path, err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if cookie != nil {
			req.AddCookie(cookie)
			req.Header.Set("Origin", ts.URL)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		defer res.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(res.Body)
		return res, buf.Bytes()
	}

	// 1. Bootstrap owner account (captures session cookie for pair-code & delete tests).
	res, raw := doReq(http.MethodPost, "/api/v1/setup/bootstrap", "", nil, map[string]any{
		"org_name": "Minimal Compute Org",
		"mode":     "enterprise",
		"username": "owner",
		"password": "StrongPassword123!",
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var ownerCookie *http.Cookie
	for _, ck := range res.Cookies() {
		if ck.Name == "fdbase_session" {
			ownerCookie = ck
			break
		}
	}
	if ownerCookie == nil {
		t.Fatalf("bootstrap did not set fdbase_session cookie")
	}
	var bootOut struct {
		Org  auth.Organization `json:"org"`
		User auth.User         `json:"user"`
	}
	_ = json.Unmarshal(raw, &bootOut)

	ownerPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}

	// 2. Registration: POST /api/v1/compute-nodes/enroll
	res, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/enroll", ownerPAT.RawToken, nil, map[string]any{
		"slug":  "minimal-macbook",
		"name":  "Minimal MacBook",
		"scope": "personal",
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("enroll in minimal profile expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var enrolled struct {
		Node struct {
			Slug string `json:"slug"`
		} `json:"node"`
		NodeToken string `json:"node_token"`
		WSPath    string `json:"ws_path"`
	}
	if err := json.Unmarshal(raw, &enrolled); err != nil {
		t.Fatalf("decode enroll response: %v", err)
	}
	if !strings.HasPrefix(enrolled.NodeToken, "fdbnode_") || enrolled.WSPath != "/api/v1/compute-nodes/minimal-macbook/ws" {
		t.Fatalf("unexpected enroll payload: %+v", enrolled)
	}

	// 3. Pairing: POST /api/v1/auth/pair-codes -> POST /api/v1/auth/pair-codes/redeem with enroll_node=true
	res, raw = doReq(http.MethodPost, "/api/v1/auth/pair-codes", "", ownerCookie, nil)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create pair code expected 201, got %d: %s", res.StatusCode, string(raw))
	}
	var pairCreated struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(raw, &pairCreated)
	res, raw = doReq(http.MethodPost, "/api/v1/auth/pair-codes/redeem", "", nil, map[string]any{
		"code":        pairCreated.Code,
		"device_name": "Paired Laptop",
		"device_id":   "lap01",
		"enroll_node": true,
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("redeem pair code expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	var pairRedeemed struct {
		Node      map[string]any `json:"node"`
		NodeToken string         `json:"node_token"`
	}
	_ = json.Unmarshal(raw, &pairRedeemed)
	if pairRedeemed.Node == nil || !strings.HasPrefix(pairRedeemed.NodeToken, "fdbnode_") {
		t.Fatalf("pair-code redeem in minimal profile did not enroll compute node: %s", string(raw))
	}

	// 4. Heartbeat: POST /api/v1/compute-nodes/heartbeat with Bearer node_token
	res, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/heartbeat", enrolled.NodeToken, nil, map[string]any{
		"slug":      "minimal-macbook",
		"transport": "reverse_ws",
		"status":    "online",
		"installed_agents": []map[string]any{
			{"id": "opencode", "available": true, "auth_ready": true, "version": "1.0.0"},
		},
		"local_models": []map[string]any{
			{"engine": "ollama", "status": "online", "models": []string{"qwen2.5:14b"}},
		},
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("heartbeat with node_token in minimal profile expected 200, got %d: %s", res.StatusCode, string(raw))
	}

	// 5. Listing: GET /api/v1/compute-nodes returns both enrolled & paired nodes
	res, raw = doReq(http.MethodGet, "/api/v1/compute-nodes", ownerPAT.RawToken, nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("list compute nodes in minimal profile expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	var listResp struct {
		Items []struct {
			Slug   string `json:"slug"`
			Status string `json:"status"`
		} `json:"items"`
	}
	_ = json.Unmarshal(raw, &listResp)
	if len(listResp.Items) < 2 {
		t.Fatalf("expected at least 2 compute nodes in minimal profile, got %d (%s)", len(listResp.Items), string(raw))
	}
	foundMinimal := false
	for _, item := range listResp.Items {
		if item.Slug == "minimal-macbook" && item.Status == "online" {
			foundMinimal = true
		}
	}
	if !foundMinimal {
		t.Fatalf("expected minimal-macbook online in list, got %+v", listResp.Items)
	}

	// 6. Reverse WS tunnel connects with node_token & DELETE /api/v1/compute-nodes/{slug} revokes it with 4401.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + enrolled.WSPath
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enrolled.NodeToken}},
	})
	if err != nil {
		t.Fatalf("WS dial in minimal profile failed: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "done")

	res, raw = doReq(http.MethodDelete, "/api/v1/compute-nodes/minimal-macbook", "", ownerCookie, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("delete compute node in minimal profile expected 200, got %d: %s", res.StatusCode, string(raw))
	}
	_, _, readErr := wsConn.Read(ctx)
	if websocket.CloseStatus(readErr) != bridge.StatusCodeAuthRevoked {
		t.Fatalf("expected WS close code %d after delete, got %d (err=%v)", bridge.StatusCodeAuthRevoked, websocket.CloseStatus(readErr), readErr)
	}

	// 7. DevStudio-only endpoints remain 404 in minimal profile.
	for _, p := range []string{"/api/v1/apps", "/api/v1/skills", "/api/v1/mcp-servers", "/api/v1/erp-connectors"} {
		res, raw = doReq(http.MethodGet, p, ownerPAT.RawToken, nil, nil)
		if res.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for disabled devstudio endpoint %s, got %d: %s", p, res.StatusCode, string(raw))
		}
	}
}

func TestComputeNodesMigration_IdempotentUpgradeWithDevStudio_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 migration upgrade test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_mig_compute_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	// 1. Fresh DB: core storage.Migrate (includes 0004_compute_nodes.sql) followed by devstudio.Migrate.
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("fresh storage.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, pool); err != nil {
		t.Fatalf("devstudio.Migrate after core 0004_compute_nodes.sql: %v", err)
	}

	// 2. Simulate legacy upgrade: remove 0004_compute_nodes.sql record while keeping compute_nodes table & rows
	//    created by devstudio migrations, then re-run storage.Migrate.
	var orgID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
		t.Fatalf("lookup default org: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO compute_nodes (org_id, slug, name, kind, transport)
		VALUES ($1::uuid, 'legacy-gpu-1', 'Legacy GPU', 'remote_gpu', 'heartbeat_only')
	`, orgID); err != nil {
		t.Fatalf("seed legacy compute_node: %v", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM schema_migrations WHERE version = '0004_compute_nodes.sql'`); err != nil {
		t.Fatalf("clear 0004 migration record: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("re-applying 0004_compute_nodes.sql on legacy DB with existing compute_nodes failed: %v", err)
	}

	var preserved string
	if err := pool.QueryRow(ctx, `SELECT name FROM compute_nodes WHERE slug = 'legacy-gpu-1'`).Scan(&preserved); err != nil || preserved != "Legacy GPU" {
		t.Fatalf("expected legacy compute_node row preserved, got name=%q err=%v", preserved, err)
	}
}
