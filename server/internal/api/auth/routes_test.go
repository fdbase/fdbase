package auth

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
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

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func mountAuthRouter(h *Handler, principal *coreauth.Principal) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(h.TrustedProxies, h.PublicURL))
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(coreauth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Auth Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, func(method, pattern string, fn http.HandlerFunc) {
		r.MethodFunc(method, pattern, fn)
	})
	return r
}

func TestAuthHandler_NilDegradedAndHelpers(t *testing.T) {
	// Pure helper coverage
	if got := buildPairNodeSlug("Alice_1", "MacBook Pro!", ""); got != "desk-alice-1-macbook-pro" {
		t.Fatalf("buildPairNodeSlug = %q", got)
	}
	if got := buildPairNodeSlug("!!!", "", ""); got != "desk-user-desktop" {
		t.Fatalf("buildPairNodeSlug fallback = %q", got)
	}
	longSlug := buildPairNodeSlug("averylongusername", strings.Repeat("device", 15), "")
	if len(longSlug) > 48 {
		t.Fatalf("long slug exceeded 48 chars: len=%d %q", len(longSlug), longSlug)
	}

	if p, err := parseOIDCLoopbackPort(""); err != nil || p != 0 {
		t.Fatalf("empty loopback port = (%d,%v)", p, err)
	}
	if p, err := parseOIDCLoopbackPort("43210"); err != nil || p != 43210 {
		t.Fatalf("valid loopback port = (%d,%v)", p, err)
	}
	for _, bad := range []string{"80", "70000", "abc"} {
		if _, err := parseOIDCLoopbackPort(bad); err == nil {
			t.Fatalf("expected error for loopback_port=%q", bad)
		}
	}

	rec := httptest.NewRecorder()
	renderDesktopOIDCFallbackHTML(rec, "https://app.example.com", "code-xyz")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "fdb://auth-callback?") || !strings.Contains(rec.Body.String(), "code-xyz") {
		t.Fatalf("renderDesktopOIDCFallbackHTML unexpected: %d %s", rec.Code, rec.Body.String())
	}

	// Nil services degraded responses
	h := &Handler{
		PublicURL: "https://auth.example.com",
		Brand:     brand.NewManager(t.TempDir()),
	}
	router := mountAuthRouter(h, nil)

	// Setup status -> initialized=true local fallback
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/setup/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"initialized":true`) {
		t.Fatalf("GET /setup/status nil auth: %d %s", rec.Code, rec.Body.String())
	}

	// Auth me & update me & update org & logout & scopes & list OIDC -> 200 local-dev fallback
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"local-dev"`) {
		t.Fatalf("GET /auth/me nil auth: %d %s", rec.Code, rec.Body.String())
	}

	req := httptest.NewRequest(http.MethodPatch, "/api/v1/auth/me", strings.NewReader(`{"display_name":"Dev","locale":"zh-CN","timezone":"Asia/Shanghai"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"zh-CN"`) {
		t.Fatalf("PATCH /auth/me nil auth: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"name":"Local","mode":"enterprise","base_currency":"cny","default_locale":"zh-CN","default_timezone":"Asia/Shanghai"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"CNY"`) {
		t.Fatalf("PATCH /auth/organization nil auth: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/logout", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Set-Cookie"), coreauth.SessionCookieName) {
		t.Fatalf("POST /auth/logout nil auth: %d hdr=%q", rec.Code, rec.Header().Get("Set-Cookie"))
	}

	for _, p := range []string{"/api/v1/auth/tokens/scopes", "/api/v1/auth/api-tokens/scopes", "/api/v1/auth/oidc/providers"} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s nil auth expected 200, got %d", p, rec.Code)
		}
	}

	// All DB-requiring endpoints return 503 when Auth/OIDC/AuthEvents are nil
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/v1/setup/bootstrap", `{"username":"admin","password":"StrongPassword!1"}`},
		{http.MethodPost, "/api/v1/auth/login", `{"username":"admin","password":"x"}`},
		{http.MethodGet, "/api/v1/auth/tokens", ""},
		{http.MethodPost, "/api/v1/auth/tokens", `{"name":"t1"}`},
		{http.MethodPost, "/api/v1/auth/tokens/id1/rotate", `{}`},
		{http.MethodDelete, "/api/v1/auth/tokens/id1", ""},
		{http.MethodDelete, "/api/v1/auth/tokens/current", ""},
		{http.MethodGet, "/api/v1/users", ""},
		{http.MethodPost, "/api/v1/users", `{"username":"u1","password":"StrongPassword!1","role":"member"}`},
		{http.MethodPost, "/api/v1/users/u1/disable", ""},
		{http.MethodPost, "/api/v1/users/u1/enable", ""},
		{http.MethodPatch, "/api/v1/users/u1/role", `{"role":"admin"}`},
		{http.MethodPost, "/api/v1/users/u1/password", `{}`},
		{http.MethodGet, "/api/v1/users/u1/sessions", ""},
		{http.MethodGet, "/api/v1/ops/sessions", ""},
		{http.MethodPost, "/api/v1/users/u1/sessions/revoke-all", `{}`},
		{http.MethodGet, "/api/v1/auth/sessions", ""},
		{http.MethodDelete, "/api/v1/auth/sessions/s1", ""},
		{http.MethodPost, "/api/v1/auth/sessions/revoke-others", ""},
		{http.MethodPost, "/api/v1/auth/password", `{"current_password":"a","new_password":"StrongPassword!2"}`},
		{http.MethodPost, "/api/v1/auth/desktop/exchange", `{"code":"c","code_verifier":"v"}`},
		{http.MethodPost, "/api/v1/auth/web-ticket", ""},
		{http.MethodPost, "/api/v1/auth/web-ticket/exchange", `{"ticket":"t"}`},
		{http.MethodPost, "/api/v1/auth/pair-codes", ""},
		{http.MethodPost, "/api/v1/auth/pair-codes/preview", `{"code":"123456"}`},
		{http.MethodPost, "/api/v1/auth/pair-codes/redeem", `{"code":"123456"}`},
		{http.MethodGet, "/api/v1/spaces/org-all/grants", ""},
		{http.MethodPut, "/api/v1/spaces/org-all/grants", `{"subject_type":"user","subject_id":"u1","permission":"read"}`},
		{http.MethodDelete, "/api/v1/spaces/org-all/grants?subject_type=user&subject_id=u1", ""},
		{http.MethodPost, "/api/v1/auth/oidc/providers", `{"slug":"corp","issuer_url":"https://idp.example.com","client_id":"cid"}`},
		{http.MethodPost, "/api/v1/auth/oidc/providers/test", `{"issuer_url":"https://idp.example.com"}`},
		{http.MethodDelete, "/api/v1/auth/oidc/providers/corp", ""},
		{http.MethodGet, "/api/v1/auth/oidc/corp/login", ""},
		{http.MethodGet, "/api/v1/auth/oidc/corp/callback", ""},
		{http.MethodGet, "/api/v1/auth/events", ""},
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
}

func openIsolatedAuthPG(t *testing.T) *db.Manager {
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
		t.Skip("PG17 unreachable; skipping PG-backed auth API test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_authapi_" + hex.EncodeToString(rnd[:])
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

func startMockOIDCServer(t *testing.T, clientID string) (*httptest.Server, func(nonce string)) {
	t.Helper()
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	var currentNonce string
	var srv *httptest.Server

	signIDToken := func(issuer, sub, email, name, nonce string) string {
		hdr, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "k1"})
		now := time.Now().UTC().Unix()
		claims, _ := json.Marshal(map[string]any{
			"iss":                issuer,
			"sub":                sub,
			"aud":                clientID,
			"exp":                now + 300,
			"iat":                now,
			"nonce":              nonce,
			"email":              email,
			"email_verified":     true,
			"preferred_username": "oidcuser",
			"name":               name,
		})
		signingInput := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(claims)
		sum := sha256.Sum256([]byte(signingInput))
		sig, err := rsa.SignPKCS1v15(rand.Reader, rsaKey, crypto.SHA256, sum[:])
		if err != nil {
			t.Fatalf("sign jwt: %v", err)
		}
		return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                           srv.URL,
			"authorization_endpoint":           srv.URL + "/authorize",
			"token_endpoint":                   srv.URL + "/token",
			"jwks_uri":                         srv.URL + "/jwks.json",
			"code_challenge_methods_supported": []string{"S256"},
		})
	})
	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "RSA",
				"use": "sig",
				"alg": "RS256",
				"kid": "k1",
				"n":   base64.RawURLEncoding.EncodeToString(rsaKey.PublicKey.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.PublicKey.E)).Bytes()),
			}},
		})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		idTok := signIDToken(srv.URL, "oidc-sub-1", "oidc@example.com", "OIDC User", currentNonce)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "acc-123",
			"token_type":   "Bearer",
			"id_token":     idTok,
		})
	})
	srv = httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, func(n string) { currentNonce = n }
}

func TestAuthHandler_PG17_FullLifecycleTokensUsersGrantsAndOIDC(t *testing.T) {
	mgr := openIsolatedAuthPG(t)
	ctx := context.Background()

	var keyBytes [32]byte
	_, _ = rand.Read(keyBytes[:])
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:  hex.EncodeToString(keyBytes[:]),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	authSvc := coreauth.NewService(mgr.Pooled(), nil)
	eventsHub := coreauth.NewEventHub()
	gwStore, err := gateway.NewStore(mgr.Pooled(), vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	pgStore := storage.NewPostgresStore(mgr.Pooled())
	auditSvc := coreops.NewAuditService(mgr.Pooled())

	idpSrv, setIDPNonce := startMockOIDCServer(t, "fdbase-client")
	if err := coreauth.EnsureOIDCSchema(ctx, mgr.Pooled()); err != nil {
		t.Fatalf("EnsureOIDCSchema: %v", err)
	}
	oidcSvc := coreauth.NewOIDCService(mgr.Pooled(), authSvc, vault, coreauth.WithOIDCHTTPClient(idpSrv.Client()))

	var provisionedSpaces []string
	var revokedUsers []string
	var revokedNodes []string
	var roleUpdates []string

	h := &Handler{
		SetupToken: "init-token-99",
		PublicURL:  "https://app.example.com",
		Auth:       authSvc,
		AuthEvents: eventsHub,
		OIDC:       oidcSvc,
		Store:      pgStore,
		Gateway:    gwStore,
		Audit:      auditSvc,
		OnSpaceProvisioned: func(_ context.Context, _, _, _, slug, _, _ string) {
			provisionedSpaces = append(provisionedSpaces, slug)
		},
		OnRevokeUser: func(_ context.Context, _, uid, _ string, _ int) {
			revokedUsers = append(revokedUsers, uid)
		},
		OnRevokeUserNodes: func(_ context.Context, _, uid, _ string, _ int) {
			revokedNodes = append(revokedNodes, uid)
		},
		OnRoleUpdated: func(_ context.Context, _, uid, role string) {
			roleUpdates = append(roleUpdates, uid+":"+role)
		},
		EnrollPairNode: func(_ context.Context, in EnrollPairNodeInput) (*EnrollPairNodeResult, error) {
			return &EnrollPairNodeResult{
				Node:      map[string]any{"slug": in.Slug, "name": in.Name},
				NodeToken: "fdbnode_pair_mock",
			}, nil
		},
	}

	anonRouter := mountAuthRouter(h, nil)

	// 1. Setup status before bootstrap -> initialized:false
	rec := httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/setup/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"initialized":false`) {
		t.Fatalf("GET /setup/status before bootstrap: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Bootstrap without setup token -> 403; with setup token + initial provider -> 201; second call -> 410 Gone
	bootBody := `{"org_name":"Acme AI","mode":"enterprise","username":"owner1","display_name":"Owner One","password":"StrongPass!1234","provider":{"preset_slug":"openai","name":"OpenAI","protocol":"openai","base_url":"https://api.openai.com/v1","api_key":"sk-test-bootstrap-123456","default_model":"gpt-4o-mini"}}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bootstrap without token expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FDBase-Setup-Token", "init-token-99")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Header().Get("Set-Cookie"), coreauth.SessionCookieName) {
		t.Fatalf("bootstrap expected 201 + Set-Cookie, got %d body=%s", rec.Code, rec.Body.String())
	}
	var bootResp struct {
		Org       coreauth.Organization `json:"org"`
		User      coreauth.User         `json:"user"`
		SessionID string                `json:"session_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &bootResp)
	if len(provisionedSpaces) == 0 {
		t.Fatal("expected OnSpaceProvisioned callback during bootstrap")
	}

	// Second bootstrap -> 410 Gone
	req = httptest.NewRequest(http.MethodPost, "/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FDBase-Setup-Token", "init-token-99")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusGone {
		t.Fatalf("second bootstrap expected 410 Gone, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Login (bad password 401; valid + desktop token 200) & Logout (200)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"owner1","password":"wrong"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password expected 401, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(`{"username":"owner1","password":"StrongPass!1234","client_type":"desktop","device_name":"MacBook"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("desktop login expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var loginResp struct {
		SessionID      string `json:"session_id"`
		DesktopToken   string `json:"desktop_token"`
		DesktopTokenID string `json:"desktop_token_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &loginResp)
	if loginResp.DesktopToken == "" {
		t.Fatalf("expected DesktopToken in desktop login response")
	}
	dtPrincipal, err := authSvc.AuthenticateAPIToken(ctx, loginResp.DesktopToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken desktop: %v", err)
	}

	ownerP := coreauth.Principal{
		Org:        bootResp.Org,
		User:       bootResp.User,
		AuthMethod: coreauth.AuthMethodCookie,
		SessionID:  bootResp.SessionID,
	}
	ownerRouter := mountAuthRouter(h, &ownerP)
	desktopRouter := mountAuthRouter(h, &dtPrincipal)

	// 4. Auth me & Update me & Update organization
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon GET /auth/me expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"owner1"`) {
		t.Fatalf("owner GET /auth/me: %d %s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/me", strings.NewReader(`{"display_name":"Owner Renamed","locale":"zh-CN"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Owner Renamed") {
		t.Fatalf("PATCH /auth/me: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"name":"Acme Corp","mode":"enterprise","base_currency":"CNY"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Acme Corp") {
		t.Fatalf("PATCH /auth/organization: %d %s", rec.Code, rec.Body.String())
	}

	// 5. API Tokens lifecycle: scopes, create (bearer 403, cookie 201), list, rotate, revoke-current, revoke-by-id
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/tokens/scopes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /tokens/scopes: %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/tokens", strings.NewReader(`{"name":"pat-1","scopes":["read"],"expires_in_days":7}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	desktopRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bearer create token expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/tokens", strings.NewReader(`{"name":"pat-1","scopes":["read"],"expires_in_days":7}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("cookie create token expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var createdTok coreauth.CreatedAPIToken
	_ = json.Unmarshal(rec.Body.Bytes(), &createdTok)

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/api-tokens", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), createdTok.Token.ID) {
		t.Fatalf("GET /api-tokens: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/api-tokens/"+createdTok.Token.ID+"/rotate", strings.NewReader(`{"expires_in_days":14}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotate token expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var rotatedTok coreauth.CreatedAPIToken
	_ = json.Unmarshal(rec.Body.Bytes(), &rotatedTok)

	// Revoke current token (cookie -> 403; bearer -> 200)
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/auth/tokens/current", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cookie DELETE /tokens/current expected 403, got %d", rec.Code)
	}
	rotPrincipal, err := authSvc.AuthenticateAPIToken(ctx, rotatedTok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateAPIToken rotated: %v", err)
	}
	rotRouter := mountAuthRouter(h, &rotPrincipal)
	rec = httptest.NewRecorder()
	rotRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/auth/tokens/current", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("bearer DELETE /tokens/current expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Revoke token by ID (create another then delete)
	tok2, err := authSvc.CreateAPIToken(ctx, bootResp.User, "pat-2", []string{"read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/auth/tokens/"+tok2.Token.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /tokens/{id} expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Users CRUD & lifecycle: create, list, role update, admin password reset, disable, enable
	req = httptest.NewRequest(http.MethodPost, "/api/v1/users", strings.NewReader(`{"username":"bob","display_name":"Bob","password":"BobPassword!1","role":"member"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /users expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var bob coreauth.User
	_ = json.Unmarshal(rec.Body.Bytes(), &bob)

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/users", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), bob.ID) {
		t.Fatalf("GET /users: %d %s", rec.Code, rec.Body.String())
	}

	// Update role -> admin (check admin cannot change org mode)
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/users/"+bob.ID+"/role", strings.NewReader(`{"role":"admin"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || len(roleUpdates) != 1 {
		t.Fatalf("PATCH /users/{id}/role: %d updates=%v body=%s", rec.Code, roleUpdates, rec.Body.String())
	}
	bob.Role = coreauth.RoleAdmin
	bobAdminRouter := mountAuthRouter(h, &coreauth.Principal{Org: bootResp.Org, User: bob, AuthMethod: coreauth.AuthMethodCookie})
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"mode":"opc"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	bobAdminRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("admin changing org mode expected 403, got %d", rec.Code)
	}

	// Admin reset Bob's password, disable Bob, enable Bob
	req = httptest.NewRequest(http.MethodPost, "/api/v1/users/"+bob.ID+"/password", strings.NewReader(`{"require_change":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"temporary_password"`) {
		t.Fatalf("POST /users/{id}/password: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/users/"+bob.ID+"/disable", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"disabled":true`) {
		t.Fatalf("POST /users/{id}/disable: %d %s", rec.Code, rec.Body.String())
	}
	if len(revokedUsers) < 2 {
		t.Fatalf("expected OnRevokeUser called on reset+disable, got %v", revokedUsers)
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/users/"+bob.ID+"/enable", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /users/{id}/enable: %d %s", rec.Code, rec.Body.String())
	}

	// 7. Space Grants: upsert -> list -> delete
	req = httptest.NewRequest(http.MethodPut, "/api/v1/spaces/org-all/grants", strings.NewReader(fmt.Sprintf(`{"subject_type":"user","subject_id":%q,"permission":"write"}`, bob.ID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /spaces/org-all/grants: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/org-all/grants", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), bob.ID) {
		t.Fatalf("GET /spaces/org-all/grants: %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/org-all/grants?subject_type=user&subject_id="+bob.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /spaces/org-all/grants: %d %s", rec.Code, rec.Body.String())
	}

	// 8. Sessions & Own Password Change
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/sessions", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), loginResp.SessionID) {
		t.Fatalf("GET /auth/sessions: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/users/"+bootResp.User.ID+"/sessions", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /users/{id}/sessions: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ops/sessions", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /ops/sessions: %d", rec.Code)
	}

	// Revoke specific session
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/auth/sessions/"+loginResp.SessionID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /auth/sessions/{id}: %d %s", rec.Code, rec.Body.String())
	}

	// Create another session for owner, then change password revoking sibling sessions + nodes
	sess2, err := authSvc.CreateSessionForUser(ctx, bootResp.User.ID, "127.0.0.1", "test")
	if err != nil {
		t.Fatalf("CreateSessionForUser: %v", err)
	}
	_ = sess2
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/password", strings.NewReader(`{"current_password":"StrongPass!1234","new_password":"NewStrongPass!5678","revoke_other_sessions":true,"revoke_tokens_and_nodes":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || len(revokedNodes) != 1 {
		t.Fatalf("POST /auth/password: code=%d revokedNodes=%v body=%s", rec.Code, revokedNodes, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/sessions/revoke-others", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /auth/sessions/revoke-others: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/users/"+bob.ID+"/sessions/revoke-all", strings.NewReader(`{"revoke_tokens_and_nodes":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /users/{id}/sessions/revoke-all: %d %s", rec.Code, rec.Body.String())
	}

	// 9. Web Session Tickets (cookie mints -> exchange -> replay 401)
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/web-ticket", nil))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /auth/web-ticket expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var wt coreauth.WebSessionTicketResult
	_ = json.Unmarshal(rec.Body.Bytes(), &wt)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/web-ticket/exchange", strings.NewReader(fmt.Sprintf(`{"ticket":%q}`, wt.Ticket)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Set-Cookie"), coreauth.SessionCookieName) {
		t.Fatalf("POST /auth/web-ticket/exchange: %d %s", rec.Code, rec.Body.String())
	}

	// 10. Pair Codes: create -> preview -> redeem with enroll_node=true
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/auth/pair-codes", nil))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /auth/pair-codes expected 201, got %d body=%s", rec.Code, rec.Body.String())
	}
	var pc struct {
		Code    string `json:"code"`
		PairURI string `json:"pair_uri"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &pc)
	if !strings.HasPrefix(pc.PairURI, "fdb://pair?") {
		t.Fatalf("unexpected PairURI: %q", pc.PairURI)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/pair-codes/preview", strings.NewReader(fmt.Sprintf(`{"code":%q}`, pc.Code)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /auth/pair-codes/preview: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/pair-codes/redeem", strings.NewReader(fmt.Sprintf(`{"code":%q,"device_name":"Studio Mac","enroll_node":true}`, pc.Code)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"fdbnode_pair_mock"`) {
		t.Fatalf("POST /auth/pair-codes/redeem: %d %s", rec.Code, rec.Body.String())
	}

	// 11. Auth Events SSE (with pre-cancelled context so ServeSSE exits cleanly immediately)
	sseCtx, cancelSSE := context.WithCancel(ctx)
	cancelSSE()
	sseReq := httptest.NewRequest(http.MethodGet, "/api/v1/auth/events", nil).WithContext(sseCtx)
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, sseReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("GET /auth/events SSE: %d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}

	// 12. OIDC Providers CRUD + Discovery Test + Login + Callback (Web JSON, Desktop Loopback, Desktop Fallback, Error) + Desktop Exchange + Delete
	upsertOIDCBody := fmt.Sprintf(`{"slug":"corp-sso","display_name":"Corp SSO","issuer_url":%q,"client_id":"fdbase-client","client_secret":"top-secret-1","auto_provision":true,"enabled":true}`, idpSrv.URL)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/oidc/providers", strings.NewReader(upsertOIDCBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"has_client_secret":true`) {
		t.Fatalf("POST /oidc/providers: %d %s", rec.Code, rec.Body.String())
	}

	// Public list vs Admin ?all=1 list
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/providers", nil))
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "client_id") {
		t.Fatalf("public OIDC list should sanitize client_id: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/providers?all=1", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon ?all=1 expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/providers?all=1", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"fdbase-client"`) {
		t.Fatalf("admin ?all=1 OIDC list: %d %s", rec.Code, rec.Body.String())
	}

	// Discovery test
	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/oidc/providers/test", strings.NewReader(fmt.Sprintf(`{"issuer_url":%q}`, idpSrv.URL)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("POST /oidc/providers/test: %d %s", rec.Code, rec.Body.String())
	}

	// OIDC login invalid loopback_port -> 400
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/login?loopback_port=80", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid loopback_port expected 400, got %d", rec.Code)
	}

	// OIDC callback IdP error query -> 401
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/callback?error=access_denied&error_description=cancelled", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("IdP error callback expected 401, got %d", rec.Code)
	}

	// Full Web OIDC login -> callback (JSON Accept header -> 200)
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/login", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("OIDC web login expected 302, got %d body=%s", rec.Code, rec.Body.String())
	}
	authURL, _ := url.Parse(rec.Header().Get("Location"))
	setIDPNonce(authURL.Query().Get("nonce"))
	cbReq := httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/callback?code=authcode1&state="+url.QueryEscape(authURL.Query().Get("state")), nil)
	cbReq.Header.Set("Accept", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, cbReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"provider_slug":"corp-sso"`) {
		t.Fatalf("OIDC web JSON callback expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Full Desktop PKCE OIDC login (with loopback_port) -> callback (302 to 127.0.0.1) -> POST /desktop/exchange
	verifier := "test-pkce-verifier-012345678901234567890123456789012345"
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/login?client=desktop&loopback_port=45678&code_challenge="+challenge, nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("OIDC desktop login expected 302, got %d body=%s", rec.Code, rec.Body.String())
	}
	dAuthURL, _ := url.Parse(rec.Header().Get("Location"))
	setIDPNonce(dAuthURL.Query().Get("nonce"))
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/corp-sso/callback?code=authcode2&state="+url.QueryEscape(dAuthURL.Query().Get("state")), nil))
	if rec.Code != http.StatusFound || !strings.HasPrefix(rec.Header().Get("Location"), "http://127.0.0.1:45678/cb?") {
		t.Fatalf("OIDC desktop loopback callback expected 302 to loopback, got %d loc=%q body=%s", rec.Code, rec.Header().Get("Location"), rec.Body.String())
	}
	cbLoc, _ := url.Parse(rec.Header().Get("Location"))
	desktopCode := cbLoc.Query().Get("code")

	req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/desktop/exchange", strings.NewReader(fmt.Sprintf(`{"code":%q,"code_verifier":%q,"device_name":"Desktop"}`, desktopCode, verifier)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"desktop_token"`) {
		t.Fatalf("POST /auth/desktop/exchange expected 200 + desktop_token, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Delete OIDC provider
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/auth/oidc/providers/corp-sso", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /oidc/providers/corp-sso expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAuthHandler_PG17_ModeConsistencyAndMultiMemberOPCDowngradeGuard(t *testing.T) {
	mgr := openIsolatedAuthPG(t)
	authSvc := coreauth.NewService(mgr.Pooled(), nil)
	pgStore := storage.NewPostgresStore(mgr.Pooled())
	ctx := context.Background()

	// 1. Before bootstrap, SetupStatus falls back to DefaultOrgMode (opc).
	stBefore, err := authSvc.SetupStatus(ctx)
	if err != nil {
		t.Fatalf("SetupStatus before bootstrap: %v", err)
	}
	if !coreauth.ValidMode(stBefore.Mode) {
		t.Fatalf("unexpected SetupStatus mode: %q", stBefore.Mode)
	}
	if coreauth.NormalizeMode("") != coreauth.ModeOPC || coreauth.NormalizeMode("unknown") != coreauth.ModeOPC || coreauth.NormalizeMode("ENTERPRISE") != coreauth.ModeEnterprise {
		t.Fatalf("NormalizeMode invariant violated")
	}

	// 2. Bootstrap without explicit Mode defaults to opc (aligned with /setup and shell_bootstrap).
	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:  "Solo Workspace",
		Username: "solo_owner",
		Password: "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap default mode: %v", err)
	}
	if boot.Org.Mode != coreauth.ModeOPC {
		t.Fatalf("expected Bootstrap default mode=%q, got %q", coreauth.ModeOPC, boot.Org.Mode)
	}

	h := &Handler{
		Auth:  authSvc,
		Store: pgStore,
	}
	ownerP := coreauth.Principal{Org: boot.Org, User: boot.User, AuthMethod: coreauth.AuthMethodCookie}
	ownerRouter := mountAuthRouter(h, &ownerP)

	// 3. Upgrade to enterprise -> 200 OK.
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"mode":"enterprise"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mode":"enterprise"`) {
		t.Fatalf("upgrade to enterprise expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Add a second active member -> attempting to downgrade back to opc MUST fail with 409 ORG_DOWNGRADE_REQUIRES_SINGLE_MEMBER.
	member2, err := authSvc.CreateUser(ctx, boot.User, coreauth.CreateUserInput{
		Username:    "teammate1",
		DisplayName: "Teammate One",
		Password:    "StrongPass!1234",
		Role:        coreauth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser teammate1: %v", err)
	}
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"mode":"opc"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"ORG_DOWNGRADE_REQUIRES_SINGLE_MEMBER"`) {
		t.Fatalf("multi-member downgrade to opc expected 409 ORG_DOWNGRADE_REQUIRES_SINGLE_MEMBER, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. After disabling the second member (leaving 1 active user), switching back to opc succeeds -> 200 OK.
	if err := authSvc.DisableUser(ctx, boot.User, member2.ID); err != nil {
		t.Fatalf("DisableUser teammate1: %v", err)
	}
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/auth/organization", strings.NewReader(`{"mode":"opc"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mode":"opc"`) {
		t.Fatalf("single-active-member downgrade to opc expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
}
