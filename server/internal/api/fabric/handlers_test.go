package fabric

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
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type fakeRuntimeLister struct {
	items []drivers.RuntimeInfo
}

func (f *fakeRuntimeLister) ListRuntimes(_ context.Context, _ string) []drivers.RuntimeInfo {
	return append([]drivers.RuntimeInfo(nil), f.items...)
}

func mountFabricRouter(h *Handler, principal *auth.Principal) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Fabric Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestFabricHandler_NilDegradedPathsAndLocalProbes(t *testing.T) {
	// 1. Parse local probe models across Ollama, OpenAI, and generic formats + dedup
	ollamaJSON := []byte(`{"models":[{"name":"llama3.2:latest"},{"model":"qwen2.5:7b"},{"name":"llama3.2:latest"},{"name":""}]}`)
	got := parseLocalProbeModels(ollamaJSON, true)
	if len(got) != 2 || got[0] != "llama3.2:latest" || got[1] != "qwen2.5:7b" {
		t.Fatalf("ollama parse = %v", got)
	}
	openAIJSON := []byte(`{"data":[{"id":"gpt-local-1"},{"id":"gpt-local-2"}]}`)
	got = parseLocalProbeModels(openAIJSON, false)
	if len(got) != 2 || got[0] != "gpt-local-1" {
		t.Fatalf("openai parse = %v", got)
	}
	genericJSON := []byte(`{"models":[{"id":"mlx-1"},{"name":"mlx-2"}]}`)
	got = parseLocalProbeModels(genericJSON, false)
	if len(got) != 2 || got[0] != "mlx-1" || got[1] != "mlx-2" {
		t.Fatalf("generic parse = %v", got)
	}

	// probeHostLocalModels with a mocked local target via temporary replacement
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/tags":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(ollamaJSON)
		case "/bad":
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer srv.Close()

	origTargets := defaultHostLocalModelTargets
	t.Cleanup(func() { defaultHostLocalModelTargets = origTargets })
	defaultHostLocalModelTargets = []localModelProbeTarget{
		{engine: "ollama-test", port: 11434, baseURL: srv.URL + "/v1", probeURL: srv.URL + "/api/tags", protocol: "openai", isOllama: true},
		{engine: "err-test", port: 1234, baseURL: srv.URL + "/v1", probeURL: srv.URL + "/bad", protocol: "openai"},
		{engine: "self-skip", port: 8080, baseURL: srv.URL + "/v1", probeURL: srv.URL + "/api/tags", protocol: "openai"},
	}
	probed := probeHostLocalModels(nil, 8080)
	if len(probed) != 3 || probed[0].Status != "online" || len(probed[0].Models) != 2 || probed[1].Status != "offline" || probed[2].Status != "offline" {
		t.Fatalf("unexpected probeHostLocalModels results: %+v", probed)
	}

	// 2. Nil compute / nil hub degraded responses
	h := &Handler{
		Port: ":8080",
		RunnerRegistry: &fakeRuntimeLister{
			items: []drivers.RuntimeInfo{
				{Engine: "pi", Locality: drivers.LocalityServerProcess, Available: true},
				{Engine: "remote:gpu-1:opencode", Locality: drivers.LocalityRemoteNode, NodeSlug: "gpu-1", Available: true},
			},
		},
	}
	router := mountFabricRouter(h, nil)

	// GET /api/v1/runtimes with Auth==nil returns both host and remote + host local probes
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /runtimes status=%d body=%s", rec.Code, rec.Body.String())
	}
	var rtResp struct {
		Items       []drivers.RuntimeInfo      `json:"items"`
		LocalModels []drivers.RemoteLocalModel `json:"local_models"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &rtResp)
	if len(rtResp.Items) != 2 || len(rtResp.LocalModels) != 3 {
		t.Fatalf("unexpected runtimes response: %+v", rtResp)
	}

	// GET /api/v1/compute-nodes with nil compute -> 200 empty
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("GET /compute-nodes nil svc: %d %s", rec.Code, rec.Body.String())
	}

	// Heartbeat, Enroll, Delete with nil compute -> 503
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/compute-nodes/heartbeat", `{"slug":"gpu-1"}`},
		{http.MethodPost, "/api/v1/compute-nodes/enroll", `{"slug":"gpu-1"}`},
		{http.MethodDelete, "/api/v1/compute-nodes/gpu-1", ""},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil compute expected 503, got %d", tc.method, tc.path, rec.Code)
		}
	}

	// handleComputeNodeWS with nil hub -> 503; with hub but nil compute -> 503
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes/gpu-1/ws", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("WS nil hub expected 503, got %d", rec.Code)
	}
	hub := bridge.NewComputeNodeWSHub()
	defer func() { _ = hub.Close() }()
	routerWithHub := mountFabricRouter(&Handler{ComputeNodeHub: hub}, nil)
	rec = httptest.NewRecorder()
	routerWithHub.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes/gpu-1/ws", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("WS nil compute expected 503, got %d", rec.Code)
	}
}

func openIsolatedFabricPG(t *testing.T) (*db.Manager, *auth.Service, *storage.PostgresStore, *compute.Service, *coreops.AuditService, *ha.ControlBus) {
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
		t.Skip("PG17 unreachable; skipping PG-backed fabric API test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_fabric_" + hex.EncodeToString(rnd[:])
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
	bus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool:    testMgr.Pooled(),
		NodeID:        "node-test-1",
		Channel:       "fdbase_fabric_test",
		ClusterSecret: "test-cluster-secret-hmac",
	})
	if err != nil {
		t.Fatalf("NewControlBus: %v", err)
	}
	return testMgr,
		auth.NewService(testMgr.Pooled(), nil),
		storage.NewPostgresStore(testMgr.Pooled()),
		compute.NewService(compute.Config{Pool: testMgr.Pooled()}),
		coreops.NewAuditService(testMgr.Pooled()),
		bus
}

func TestFabricHandler_PG17_EnrollHeartbeatRuntimesDeleteAndInternalHA(t *testing.T) {
	_, authSvc, pgStore, compSvc, auditSvc, bus := openIsolatedFabricPG(t)
	ctx := context.Background()
	hub := bridge.NewComputeNodeWSHub()
	defer func() { _ = hub.Close() }()

	h := &Handler{
		Auth:           authSvc,
		Store:          pgStore,
		Audit:          auditSvc,
		Compute:        compSvc,
		ComputeNodeHub: hub,
		HA:             bus,
		RunnerRegistry: &fakeRuntimeLister{
			items: []drivers.RuntimeInfo{
				{Engine: "pi", Locality: drivers.LocalityServerProcess, Available: true},
				{Engine: "remote:gpu-org:opencode", Locality: drivers.LocalityRemoteNode, NodeSlug: "gpu-org", Available: true},
				{Engine: "remote:gpu-personal:opencode", Locality: drivers.LocalityRemoteNode, NodeSlug: "gpu-personal", Available: true},
				{Engine: "remote:gpu-other:opencode", Locality: drivers.LocalityRemoteNode, NodeSlug: "gpu-other", Available: true},
			},
		},
		LocalModelProbe: func(context.Context) []drivers.RemoteLocalModel {
			return []drivers.RemoteLocalModel{}
		},
	}

	// 1. Before Bootstrap (uninitialized system): GET /api/v1/runtimes returns only host-local runtimes (no remote nodes!)
	uninitRouter := mountFabricRouter(h, nil)
	rec := httptest.NewRecorder()
	uninitRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("uninit GET /runtimes status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "gpu-org") || !strings.Contains(rec.Body.String(), `"pi"`) {
		t.Fatalf("uninit GET /runtimes must only expose host-local pi: %s", rec.Body.String())
	}

	// Bootstrap org + create member
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Fabric Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	member, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member1",
		DisplayName: "Member",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	// Create local_only space to test resolveSpaceModelPolicy
	localSpace, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   boot.Org.ID,
		OwnerID: boot.User.ID,
		Slug:    "private-ai",
		Name:    "Private AI",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}
	mp := "local_only"
	if _, err := pgStore.UpdateSpace(ctx, localSpace.ID, storage.UpdateSpaceInput{ModelPolicy: &mp}); err != nil {
		t.Fatalf("UpdateSpace: %v", err)
	}

	ownerCookieP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	ownerBearerP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodBearer}
	memberCookieP := auth.Principal{Org: boot.Org, User: member, AuthMethod: auth.AuthMethodCookie}

	ownerRouter := mountFabricRouter(h, &ownerCookieP)
	ownerBearerRouter := mountFabricRouter(h, &ownerBearerP)
	memberRouter := mountFabricRouter(h, &memberCookieP)
	anonRouter := mountFabricRouter(h, nil)

	// After bootstrap: unauthenticated GET /runtimes -> 401
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("initialized anon GET /runtimes expected 401, got %d", rec.Code)
	}

	// Anon enroll -> 401
	req := httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/enroll", strings.NewReader(`{"slug":"gpu-org","scope":"org"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon enroll expected 401, got %d", rec.Code)
	}

	// 2. Owner enrolls org node -> 201, then re-enrolls to rotate token -> 201
	req = httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/enroll", strings.NewReader(`{"slug":"gpu-org","name":"Org GPU","scope":"org","max_slots":4}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("owner enroll org node expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var enrollRes1 compute.EnrollComputeNodeResult
	_ = json.Unmarshal(rec.Body.Bytes(), &enrollRes1)
	if !strings.HasPrefix(enrollRes1.NodeToken, compute.NodeTokenPrefix) {
		t.Fatalf("expected node token prefix, got %q", enrollRes1.NodeToken)
	}

	// Re-enroll same slug triggers token rotation path
	req = httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/enroll", strings.NewReader(`{"slug":"gpu-org","name":"Org GPU","scope":"org"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("re-enroll expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var enrollRes2 compute.EnrollComputeNodeResult
	_ = json.Unmarshal(rec.Body.Bytes(), &enrollRes2)
	if enrollRes2.NodeToken == "" || enrollRes2.NodeToken == enrollRes1.NodeToken {
		t.Fatalf("expected rotated NodeToken on re-enroll: old=%q new=%q", enrollRes1.NodeToken, enrollRes2.NodeToken)
	}

	// Member enrolls personal node -> 201
	req = httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/enroll", strings.NewReader(`{"slug":"gpu-personal","name":"My Laptop","scope":"personal"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("member personal enroll expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Heartbeat: with node_token (valid 200, invalid 401), with owner (200), with member (403)
	hbReq := httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/heartbeat", strings.NewReader(`{"slug":"gpu-org","status":"online","lease_ttl_sec":60}`))
	hbReq.Header.Set("Content-Type", "application/json")
	hbReq.Header.Set("Authorization", "Bearer "+enrollRes2.NodeToken)
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, hbReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("node_token heartbeat expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	badHB := httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/heartbeat", strings.NewReader(`{"slug":"gpu-org"}`))
	badHB.Header.Set("Content-Type", "application/json")
	badHB.Header.Set("Authorization", "Bearer "+compute.NodeTokenPrefix+"invalid")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, badHB)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("invalid node_token heartbeat expected 401, got %d", rec.Code)
	}

	ownerHB := httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/heartbeat", strings.NewReader(`{"slug":"gpu-org","kind":"remote_gpu","status":"online"}`))
	ownerHB.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, ownerHB)
	if rec.Code != http.StatusOK {
		t.Fatalf("owner heartbeat expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	memberHB := httptest.NewRequest(http.MethodPost, "/api/v1/compute-nodes/heartbeat", strings.NewReader(`{"slug":"gpu-org","status":"online"}`))
	memberHB.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, memberHB)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member heartbeat without node_token expected 403, got %d", rec.Code)
	}

	// 4. List compute nodes & list runtimes with space model_policy + RBAC filtering
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gpu-org") || !strings.Contains(rec.Body.String(), "gpu-personal") {
		t.Fatalf("member GET /compute-nodes: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes?space_slug=private-ai", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"model_policy":"local_only"`) || strings.Contains(rec.Body.String(), "gpu-other") {
		t.Fatalf("owner GET /runtimes with local_only space: %d %s", rec.Code, rec.Body.String())
	}
	// Member without space permission -> 403
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes?space_slug=private-ai", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member GET /runtimes on private-ai expected 403, got %d", rec.Code)
	}
	// Member without space sees pi + gpu-org + gpu-personal, NOT gpu-other
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gpu-personal") || strings.Contains(rec.Body.String(), "gpu-other") {
		t.Fatalf("member GET /runtimes visibility failed: %d %s", rec.Code, rec.Body.String())
	}

	// 5. Delete node: Bearer token rejected (403 cookie required); member deleting org node rejected (403); owner cookie deletes (200)
	rec = httptest.NewRecorder()
	ownerBearerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/compute-nodes/gpu-org", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer token DELETE expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/compute-nodes/gpu-org", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member deleting org node expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/compute-nodes/gpu-org", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"deleted":"gpu-org"`) {
		t.Fatalf("owner DELETE expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 6. ComputeNode WS auth failure (missing / invalid bearer token)
	wsReq := httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes/gpu-personal/ws", nil)
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, wsReq)
	if rec.Code == http.StatusOK || rec.Code == http.StatusSwitchingProtocols {
		t.Fatalf("WS without token must reject, got %d", rec.Code)
	}
	wsBadReq := httptest.NewRequest(http.MethodGet, "/api/v1/compute-nodes/gpu-personal/ws", nil)
	wsBadReq.Header.Set("Authorization", "Bearer "+compute.NodeTokenPrefix+"wrong")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, wsBadReq)
	if rec.Code == http.StatusOK || rec.Code == http.StatusSwitchingProtocols {
		t.Fatalf("WS with bad token must reject, got %d", rec.Code)
	}

	// 7. Signed HA internal cluster endpoints (dispatch, cancel, local-llm): invalid signature 401, bad JSON 400, valid signed request hitting hub
	secret := bus.ClusterSecret()
	sign := func(path, body string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		ha.SignRequest(r, "peer-remote", secret, time.Now().UTC())
		return r
	}

	// Unsigned -> 401
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, ha.InternalNodeCancelPath, strings.NewReader(`{"node_slug":"x"}`)))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unsigned internal cancel expected 401, got %d", rec.Code)
	}

	// Bad JSON / missing node_slug -> 400 on all 3 endpoints
	for _, p := range []string{ha.InternalNodeDispatchPath, ha.InternalNodeCancelPath, ha.InternalNodeLocalLLMPath} {
		rec = httptest.NewRecorder()
		anonRouter.ServeHTTP(rec, sign(p, `{}`))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("POST %s empty node_slug expected 400, got %d body=%s", p, rec.Code, rec.Body.String())
		}
	}

	// Valid signed dispatch to offline node -> 200 SSE with error frame
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, sign(ha.InternalNodeDispatchPath, `{"node_slug":"offline-node","run_id":"r1","engine":"opencode","prompt":"hi"}`))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/event-stream") || !strings.Contains(rec.Body.String(), `"type":"error"`) {
		t.Fatalf("signed dispatch to offline node unexpected response: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// Valid signed cancel to offline node -> error mapped by WriteRawErr
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, sign(ha.InternalNodeCancelPath, `{"node_slug":"offline-node","run_id":"r1","reason":"stop"}`))
	if rec.Code < 400 {
		t.Fatalf("signed cancel to offline node expected error status, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Valid signed local-llm to offline node -> error mapped by WriteRawErr
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, sign(ha.InternalNodeLocalLLMPath, `{"node_slug":"offline-node","request":{"method":"GET","path":"/v1/models"}}`))
	if rec.Code < 400 {
		t.Fatalf("signed local-llm to offline node expected error status, got %d body=%s", rec.Code, rec.Body.String())
	}
}
