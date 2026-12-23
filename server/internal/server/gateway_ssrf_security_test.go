package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openIssue11PGPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("skipping PG17 test: DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("pg ping: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("storage.Migrate: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestIssue11_PreSetupProbeDiscoverAndBootstrapRateLimit(t *testing.T) {
	pool := openIssue11PGPool(t)
	ctx := context.Background()

	// Use an isolated PostgreSQL schema so we can test true uninitialized pre-setup state
	// without colliding with any other tests on the shared local PG17 instance.
	schemaName := "test_issue11_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	if _, err := pool.Exec(ctx, `CREATE SCHEMA `+schemaName); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = pool.Exec(c, `DROP SCHEMA IF EXISTS `+schemaName+` CASCADE`)
	})

	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	schemaDSN := dsn + sep + "search_path=" + schemaName + ",public"
	sPool, err := pgxpool.New(ctx, schemaDSN)
	if err != nil {
		t.Fatalf("open schema pool: %v", err)
	}
	t.Cleanup(sPool.Close)
	if err := storage.Migrate(ctx, sPool); err != nil {
		t.Fatalf("migrate isolated schema: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	limiter := auth.NewLoginRateLimiter(auth.RateLimitConfig{
		IPMaxAttempts: 3,
		IPWindow:      time.Minute,
	})
	authSvc := auth.NewService(sPool, nil, auth.WithLoginRateLimiter(limiter))
	gwStore, err := gateway.NewStore(sPool, vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, 10*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	store := storage.NewPostgresStore(sPool)

	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"qwen2.5"}],"choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer mockUpstream.Close()

	const setupToken = "super-secret-setup-token-11"
	r, _ := server.NewTestRouter(server.TestDeps{
		Config: config.Config{
			Port:                   "18080",
			DataDir:                t.TempDir(),
			SetupToken:             setupToken,
			GatewayAllowPrivateLAN: false,
		},
		DBPool:    sPool,
		Store:     store,
		Auth:      authSvc,
		Gateway:   gwStore,
		RunTokens: runTokens,
	})

	// 1. Pre-setup unauthenticated probe & discover MUST be blocked when SetupToken is configured.
	probeBody, _ := json.Marshal(map[string]any{
		"protocol": "openai",
		"base_url": mockUpstream.URL + "/v1",
		"model":    "qwen2.5",
		"is_local": true,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/probe", bytes.NewReader(probeBody))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = "198.51.100.10:12345"
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusForbidden {
		t.Fatalf("pre-setup unauthenticated probe expected 401/403, got %d: %s", rec.Code, rec.Body.String())
	}

	discBody, _ := json.Marshal(map[string]any{
		"protocol": "openai",
		"base_url": mockUpstream.URL + "/v1",
		"is_local": true,
	})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/gateway/providers/discover", bytes.NewReader(discBody))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = "198.51.100.11:12345"
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusForbidden {
		t.Fatalf("pre-setup unauthenticated discover expected 401/403, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. /api/v1/setup/bootstrap brute-force MUST return 429 Too Many Requests.
	bootBody := `{"org_name":"Brute Org","mode":"enterprise","username":"owner","password":"OwnerPassword123!"}`
	got429 := false
	for i := 0; i < 6; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/bootstrap", strings.NewReader(bootBody))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-FDBase-Setup-Token", "wrong-token")
		req.RemoteAddr = "198.51.100.99:44444"
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatalf("expected 429 Too Many Requests on /api/v1/setup/bootstrap brute-force")
	}

	// 3. Complete valid bootstrap from a fresh IP, create a non-admin member user confined to a local_only space,
	//    and verify member CANNOT mint space-less RunToken or arbitrary scopes.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/setup/bootstrap", strings.NewReader(bootBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FDBase-Setup-Token", setupToken)
	req.RemoteAddr = "198.51.100.50:55555"
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("bootstrap expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var bootResp struct {
		Org struct {
			ID string `json:"id"`
		} `json:"org"`
		User auth.User `json:"user"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &bootResp)
	ownerCookie := rec.Result().Cookies()[0]

	// Create a local_only space and a member user granted read access only to that space.
	localSpaceID := uuid.NewString()
	if _, err := sPool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1, $2, 'department', 'local-vault', 'Local Vault', 'spaces/local-vault', 'local_only')
	`, localSpaceID, bootResp.Org.ID); err != nil {
		t.Fatalf("insert local space: %v", err)
	}
	member, err := authSvc.CreateUser(ctx, bootResp.User, auth.CreateUserInput{
		Username:    "confined_member",
		DisplayName: "Confined Member",
		Role:        auth.RoleMember,
		Password:    "MemberPass123!",
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if _, err := sPool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1, 'user', $2, 'read')
	`, localSpaceID, member.ID); err != nil {
		t.Fatalf("grant space: %v", err)
	}
	loginRes, err := authSvc.Login(ctx, "confined_member", "MemberPass123!", "198.51.100.51")
	if err != nil {
		t.Fatalf("Login member: %v", err)
	}
	memberCookie := &http.Cookie{Name: auth.SessionCookieName, Value: loginRes.SessionToken}

	// Non-admin attempting to mint space-less RunToken MUST fail with 403!
	req = httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/gateway/runtokens", strings.NewReader(`{"model_policy":"any"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://example.com")
	req.AddCookie(memberCookie)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("SECURITY BUG: non-admin minted space-less RunToken, expected 403 got %d: %s", rec.Code, rec.Body.String())
	}

	// Arbitrary/wildcard scopes MUST fail with 400!
	req = httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/gateway/runtokens", strings.NewReader(`{"space_slug":"local-vault","scopes":["*","admin:all"]}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://example.com")
	req.AddCookie(memberCookie)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for arbitrary RunToken scopes, got %d: %s", rec.Code, rec.Body.String())
	}

	// Missing/nonexistent space_id MUST fail closed (NOT silently succeed with policy=any)!
	req = httptest.NewRequest(http.MethodPost, "http://example.com/api/v1/gateway/runtokens", strings.NewReader(`{"space_id":"`+uuid.NewString()+`","model_policy":"any"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://example.com")
	req.AddCookie(ownerCookie)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code == http.StatusCreated || rec.Code == http.StatusOK {
		t.Fatalf("SECURITY BUG: nonexistent space_id failed open in POST /gateway/runtokens: %d %s", rec.Code, rec.Body.String())
	}
}
