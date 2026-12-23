package gateway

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
	coregateway "github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func mountGatewayRouter(h *Handler, principal *auth.Principal) chi.Router {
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
	api := humachi.New(r, huma.DefaultConfig("Gateway Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func startMockOpenAIUpstream(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/models"):
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"gpt-4o-mini","object":"model"},{"id":"gpt-4.1","object":"model"}]}`))
		case strings.HasSuffix(r.URL.Path, "/chat/completions"):
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"gpt-4o-mini","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestGatewayHandler_PublicNilDegradedAndScopeValidation(t *testing.T) {
	upstream := startMockOpenAIUpstream(t)

	h := &Handler{
		ListenPort:      ":8080",
		AllowPrivateLAN: true,
	}
	router := mountGatewayRouter(h, nil)

	// 1. GET /api/v1/gateway/presets -> 200
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/presets", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "openai") {
		t.Fatalf("GET /presets: %d %s", rec.Code, rec.Body.String())
	}

	// 2. GET /api/v1/gateway/catalog with search & limit -> 200
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/catalog?q=openai&limit=2", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /catalog: %d %s", rec.Code, rec.Body.String())
	}
	var catResp struct {
		Items []coregateway.CatalogEntry `json:"items"`
		Total int                        `json:"total"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &catResp)
	if catResp.Total == 0 || len(catResp.Items) > 2 {
		t.Fatalf("unexpected catalog response: total=%d len=%d", catResp.Total, len(catResp.Items))
	}

	// 3. POST /api/v1/gateway/providers/parse-paste (raw, text, and empty error)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"text":"OPENAI_API_KEY=sk-proj-abc12345678901234567890"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("parse-paste valid expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"raw":""}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("parse-paste empty expected 400, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Draft probe & discover: non-local loopback is SSRF blocked (403); is_local=true succeeds (200)
	ssrfDiscoverBody := fmt.Sprintf(`{"protocol":"openai","base_url":%q,"auth_mode":"api_key","api_key":"sk-mock-1234567890"}`, upstream.URL+"/v1")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/discover", strings.NewReader(ssrfDiscoverBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("draft discover non-local loopback expected 403 SSRF_BLOCKED, got %d body=%s", rec.Code, rec.Body.String())
	}

	draftDiscoverBody := fmt.Sprintf(`{"protocol":"openai","base_url":%q,"auth_mode":"api_key","api_key":"sk-mock-1234567890","is_local":true}`, upstream.URL+"/v1")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/discover", strings.NewReader(draftDiscoverBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gpt-4o-mini") {
		t.Fatalf("draft discover expected 200 with gpt-4o-mini, got %d body=%s", rec.Code, rec.Body.String())
	}

	draftProbeBody := fmt.Sprintf(`{"protocol":"openai","base_url":%q,"auth_mode":"api_key","api_key":"sk-mock-1234567890","model":"gpt-4o-mini","is_local":true}`, upstream.URL+"/v1")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/probe", strings.NewReader(draftProbeBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("draft probe expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Nil Gateway / RunTokens degraded paths
	for _, p := range []string{"/api/v1/gateway/providers", "/api/v1/gateway/aliases", "/api/v1/gateway/usage/summary?days=0"} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s nil gateway expected 200, got %d", p, rec.Code)
		}
	}
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/gateway/providers", `{"slug":"p1","name":"P1"}`},
		{http.MethodPatch, "/api/v1/gateway/providers/p1", `{"name":"P2"}`},
		{http.MethodDelete, "/api/v1/gateway/providers/p1", ""},
		{http.MethodPost, "/api/v1/gateway/providers/p1/test", ""},
		{http.MethodPost, "/api/v1/gateway/providers/p1/probe", `{}`},
		{http.MethodPost, "/api/v1/gateway/providers/p1/discover", ""},
		{http.MethodPut, "/api/v1/gateway/aliases", `{"alias":"default","provider_id":"p1","upstream_model":"gpt-4o-mini"}`},
		{http.MethodPost, "/api/v1/gateway/aliases/default/probe", ""},
		{http.MethodDelete, "/api/v1/gateway/aliases/default", ""},
		{http.MethodPost, "/api/v1/gateway/runtokens", `{}`},
	} {
		var r *http.Request
		if tc.body != "" {
			r = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			r.Header.Set("Content-Type", "application/json")
		} else {
			r = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, r)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 6. validateRunTokenScopes unit matrix
	if sc, err := validateRunTokenScopes(nil, false); err != nil || sc != nil {
		t.Fatalf("nil scopes: (%v,%v)", sc, err)
	}
	if _, err := validateRunTokenScopes(make([]string, 17), true); err == nil {
		t.Fatal("expected error for >16 scopes")
	}
	if _, err := validateRunTokenScopes([]string{" "}, true); err == nil {
		t.Fatal("expected error for empty scope")
	}
	if _, err := validateRunTokenScopes([]string{"system:gateway"}, false); err == nil || err.(huma.StatusError).GetStatus() != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin system:gateway, got %v", err)
	}
	if _, err := validateRunTokenScopes([]string{"evil:scope"}, true); err == nil || err.(huma.StatusError).GetStatus() != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsupported scope, got %v", err)
	}
	if sc, err := validateRunTokenScopes([]string{"llm:chat", "llm:chat", "system:gateway"}, true); err != nil || len(sc) != 2 {
		t.Fatalf("dedup admin scopes failed: (%v,%v)", sc, err)
	}
}

func openIsolatedGatewayPG(t *testing.T) *db.Manager {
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
		t.Skip("PG17 unreachable; skipping PG-backed gateway API test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_gw_" + hex.EncodeToString(rnd[:])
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
	return testMgr
}

func TestGatewayHandler_PG17_ProvidersAliasesProbesAndRunTokens(t *testing.T) {
	mgr := openIsolatedGatewayPG(t)
	ctx := context.Background()
	upstream := startMockOpenAIUpstream(t)

	var keyBytes [32]byte
	_, _ = rand.Read(keyBytes[:])
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:  hex.EncodeToString(keyBytes[:]),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	gwStore, err := coregateway.NewStore(mgr.Pooled(), vault)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	gwStore.SetNetworkPolicy(coregateway.NetworkPolicyConfig{AllowPrivateLAN: true})

	runTokens, err := coregateway.NewRunTokenManager(vault, 5*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	authSvc := auth.NewService(mgr.Pooled(), nil)
	pgStore := storage.NewPostgresStore(mgr.Pooled())
	auditSvc := coreops.NewAuditService(mgr.Pooled())

	h := &Handler{
		Auth:            authSvc,
		Store:           pgStore,
		Gateway:         gwStore,
		RunTokens:       runTokens,
		Audit:           auditSvc,
		SetupToken:      "setup-secret-42",
		AllowPrivateLAN: true,
	}

	// 1. Before Bootstrap (uninitialized): parse-paste/probe/discover enforce SetupToken
	uninitRouter := mountGatewayRouter(h, nil)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"raw":"sk-proj-abc12345678901234567890"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	uninitRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("uninit parse-paste without setup token expected 403, got %d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"raw":"sk-proj-abc12345678901234567890"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FDBase-Setup-Token", "setup-secret-42")
	rec = httptest.NewRecorder()
	uninitRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("uninit parse-paste with valid setup token expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Bootstrap org & member + local_only space
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "GW Org",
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
	localSpace, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   boot.Org.ID,
		OwnerID: boot.User.ID,
		Slug:    "vault-space",
		Name:    "Vault Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}
	mp := "local_only"
	if _, err := pgStore.UpdateSpace(ctx, localSpace.ID, storage.UpdateSpaceInput{ModelPolicy: &mp}); err != nil {
		t.Fatalf("UpdateSpace: %v", err)
	}
	if _, err := authSvc.UpsertSpaceGrant(ctx, boot.User, auth.UpsertSpaceGrantInput{
		SpaceID:     localSpace.ID,
		SubjectType: auth.SubjectUser,
		SubjectID:   member.ID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant: %v", err)
	}

	ownerP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	memberP := auth.Principal{Org: boot.Org, User: member, AuthMethod: auth.AuthMethodCookie}
	ownerRouter := mountGatewayRouter(h, &ownerP)
	memberRouter := mountGatewayRouter(h, &memberP)
	anonRouter := mountGatewayRouter(h, nil)

	// After Bootstrap: anon parse-paste/probe/discover -> 401; member draft probe/discover -> 403
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/parse-paste", strings.NewReader(`{"raw":"sk-proj-abc12345678901234567890"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("initialized anon parse-paste expected 401, got %d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/probe", strings.NewReader(`{"protocol":"openai","base_url":"https://example.com/v1","model":"gpt-4o-mini"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member draft probe expected 403, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Providers CRUD: member 403, owner create -> list -> update -> revision conflict 409 -> test -> probe -> discover
	createProvBody := fmt.Sprintf(`{"slug":"mock-openai","name":"Mock OpenAI","preset_slug":"openai","protocol":"openai","auth_mode":"api_key","base_url":%q,"api_key":"sk-test-secret-0000011111","is_local":true}`, upstream.URL+"/v1")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers", strings.NewReader(createProvBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member create provider expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers", strings.NewReader(createProvBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("owner create provider expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var prov coregateway.Provider
	_ = json.Unmarshal(rec.Body.Bytes(), &prov)
	if prov.ID == "" || !prov.HasAPIKey {
		t.Fatalf("unexpected created provider: %+v", prov)
	}

	// List providers
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/providers", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "mock-openai") {
		t.Fatalf("list providers: %d %s", rec.Code, rec.Body.String())
	}

	// Update provider + stale revision -> 409
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/gateway/providers/"+prov.ID, strings.NewReader(fmt.Sprintf(`{"name":"Mock OpenAI V2","revision":%d}`, prov.Revision)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update provider expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/gateway/providers/"+prov.ID, strings.NewReader(fmt.Sprintf(`{"name":"Stale","expected_revision":%d}`, prov.Revision)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("stale revision update expected 409, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Test / Probe / Discover saved provider
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/"+prov.ID+"/test", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("test provider expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/"+prov.ID+"/probe", strings.NewReader(`{"model":"gpt-4o-mini"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe provider expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/"+prov.ID+"/discover?persist=true", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "gpt-4o-mini") {
		t.Fatalf("discover provider expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Aliases CRUD + Probe + Usage summary
	upsertAliasBody := fmt.Sprintf(`{"alias":"default","provider_id":%q,"upstream_model":"gpt-4o-mini"}`, prov.ID)
	req = httptest.NewRequest(http.MethodPut, "/api/v1/gateway/aliases", strings.NewReader(upsertAliasBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member upsert alias expected 403, got %d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPut, "/api/v1/gateway/aliases", strings.NewReader(upsertAliasBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("owner upsert alias expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/aliases", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"default"`) {
		t.Fatalf("list aliases: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/gateway/aliases/default/probe", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("probe alias expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/gateway/usage/summary?days=7", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("usage summary expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. RunTokens: invalid run_id (400), non-admin missing space (403), member on local_only space forces local_only (201), owner global token with system:gateway (201)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/runtokens", strings.NewReader(`{"run_id":"bad id with spaces"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid run_id expected 400, got %d body=%s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/runtokens", strings.NewReader(`{"scopes":["llm:chat"]}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member without space expected 403, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Member requesting model_policy=any on a local_only space MUST be clamped to local_only!
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/runtokens", strings.NewReader(`{"space_slug":"vault-space","model_policy":"any","scopes":["llm:chat"],"ttl_seconds":60}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("member runtoken on vault-space expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var rtOut struct {
		Token       string `json:"token"`
		RunID       string `json:"run_id"`
		ModelPolicy string `json:"model_policy"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &rtOut)
	if rtOut.Token == "" || rtOut.ModelPolicy != coregateway.ModelPolicyLocalOnly {
		t.Fatalf("expected local_only clamp on RunToken, got %+v", rtOut)
	}

	// Owner issuing global runtoken with system:gateway
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/runtokens", strings.NewReader(`{"run_id":"run-001","scopes":["system:gateway","llm:chat"]}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("owner global runtoken expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Delete alias & delete provider (member 403, owner 200, missing 404)
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/aliases/default", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member delete alias expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/aliases/default", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner delete alias expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/aliases/default", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("delete missing alias expected 404, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/providers/"+prov.ID, nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member delete provider expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/providers/"+prov.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner delete provider expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/gateway/providers/"+prov.ID, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("delete missing provider expected 404, got %d", rec.Code)
	}
}
