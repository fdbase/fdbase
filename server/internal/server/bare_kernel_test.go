package server_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	apiapprovals "github.com/realchendahuang/fdbase/server/internal/api/approvals"
	apiauth "github.com/realchendahuang/fdbase/server/internal/api/auth"
	apiext "github.com/realchendahuang/fdbase/server/internal/api/extensions"
	apifabric "github.com/realchendahuang/fdbase/server/internal/api/fabric"
	apigateway "github.com/realchendahuang/fdbase/server/internal/api/gateway"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apiops "github.com/realchendahuang/fdbase/server/internal/api/ops"
	apispaces "github.com/realchendahuang/fdbase/server/internal/api/spaces"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const (
	bareKernelSetupToken = "bk-setup-token-seal-001"
	bareKernelLocalPG    = "127.0.0.1:5435"
)

// bareKernelEnv encapsulates an isolated Layer 1 Locked Solid Core runtime booted
// with ONLY core migrations, ZERO Layer 3 module tables, ZERO pgvector dependency,
// and ZERO Layer 3 business plugins/routes mounted.
type bareKernelEnv struct {
	ts             *httptest.Server
	baseDSN        string
	pool           *pgxpool.Pool
	dataDir        string
	vault          *platformcrypto.Vault
	store          *storage.PostgresStore
	authSvc        *auth.Service
	oidcSvc        *auth.OIDCService
	gwStore        *gateway.Store
	runTokens      *gateway.RunTokenManager
	gwProxy        *gateway.ProxyHandler
	approvalsSvc   *approvals.Service
	auditSvc       *coreops.AuditService
	container      *extruntime.Container
	extRegistry    *registry.Registry
	computeSvc     *compute.Service
	computeNodeHub *bridge.ComputeNodeWSHub
}

// resolveBareKernelPGDSN discovers a reachable PostgreSQL 17 DSN without ever hardcoding
// machine-specific paths. It never skips when TEST_DATABASE_URL (or standard env vars)
// is set or when local PG17 is listening on 127.0.0.1:5435.
func resolveBareKernelPGDSN(t *testing.T) string {
	t.Helper()

	// 1. Explicit environment variables take strict precedence; misconfiguration fails loudly.
	for _, key := range []string{
		"TEST_DATABASE_URL",
		"FDBASE_DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL",
		"DATABASE_URL",
		"FDBOX_DATABASE_URL",
	} {
		if dsn := strings.TrimSpace(os.Getenv(key)); dsn != "" {
			if err := bkPingPG(dsn); err != nil {
				t.Fatalf("explicit %s is set but PostgreSQL 17 ping failed: %v", key, err)
			}
			return dsn
		}
	}

	// 2. Check if local PG17 is listening on 127.0.0.1:5435.
	conn, dialErr := net.DialTimeout("tcp", bareKernelLocalPG, 2*time.Second)
	if dialErr != nil {
		t.Skipf("PostgreSQL 17 unreachable (no TEST_DATABASE_URL/DATABASE_URL and %s closed: %v); skipping TestBareKernel", bareKernelLocalPG, dialErr)
	}
	_ = conn.Close()

	// 3. Local PG17 IS running on 127.0.0.1:5435 — never skip! Try repo-root .env and standard compose defaults.
	var candidates []string
	if envDSN := bkReadDotEnvDSN(filepath.Join("..", "..", ".env")); envDSN != "" {
		candidates = append(candidates, envDSN)
	}
	candidates = append(candidates,
		"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
		"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
	)

	var errs []string
	for _, dsn := range candidates {
		if err := bkPingPG(dsn); err == nil {
			return dsn
		} else {
			errs = append(errs, err.Error())
		}
	}
	t.Fatalf("local PostgreSQL 17 is listening on %s, but all candidate DSNs failed auth (set TEST_DATABASE_URL): %s", bareKernelLocalPG, strings.Join(errs, "; "))
	return ""
}

func bkPingPG(dsn string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	return pool.Ping(ctx)
}

func bkReadDotEnvDSN(relPath string) string {
	f, err := os.Open(relPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	found := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if v != "" {
			found[k] = v
		}
	}
	for _, key := range []string{"FDBASE_DATABASE_URL", "DATABASE_URL", "FDBOX_DATABASE_URL"} {
		if v := found[key]; v != "" {
			return v
		}
	}
	return ""
}

// bkCreateTempPGDB creates an isolated temporary PostgreSQL database and guarantees
// cleanup via t.Cleanup (closing pool first, then DROP DATABASE WITH FORCE).
func bkCreateTempPGDB(t *testing.T, baseDSN, prefix string) (*pgxpool.Pool, string) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG17: %v", err)
	}

	var rnd [6]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		adminPool.Close()
		t.Fatalf("rand bytes for temp db: %v", err)
	}
	dbName := prefix + "_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test database %s: %v", dbName, err)
	}

	// Registered first so it runs LAST (after pool.Close()) due to LIFO t.Cleanup ordering.
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + dbName

	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("ping isolated db %s: %v", dbName, err)
	}
	return pool, dbName
}

// runBareKernelCoreMigrations applies ONLY Layer 1 core migrations (zero Layer 3 module migrations).
func runBareKernelCoreMigrations(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate (core) failed: %v", err)
	}
	if err := auth.EnsureAuthChallengesSchema(ctx, pool); err != nil {
		t.Fatalf("auth.EnsureAuthChallengesSchema failed: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("auth.EnsureOIDCSchema failed: %v", err)
	}
	if err := platformjobs.EnsureSchema(ctx, pool); err != nil {
		t.Fatalf("platformjobs.EnsureSchema failed: %v", err)
	}
	if err := storage.RecordServerSchemaMetadata(ctx, pool, config.Version, ""); err != nil {
		t.Fatalf("storage.RecordServerSchemaMetadata failed: %v", err)
	}
}

func bootBareKernel(t *testing.T, baseDSN string, oidcHTTPClient *http.Client) *bareKernelEnv {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	pool, _ := bkCreateTempPGDB(t, baseDSN, "fdbase_barekernel")
	runBareKernelCoreMigrations(t, ctx, pool)

	// Explicitly disable implicit pgvector/document_chunks auto-resolution in bare kernel,
	// restoring the prior process-wide setting on cleanup so sibling tests stay isolated.
	prevChunkAutoResolve := platformdb.IsChunkIndexAutoResolveEnabled()
	platformdb.SetChunkIndexAutoResolveEnabled(false)
	t.Cleanup(func() { platformdb.SetChunkIndexAutoResolveEnabled(prevChunkAutoResolve) })

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    dataDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("platformcrypto.NewVault: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	opsProbe := drivers.NewStandardOpsProbe(drivers.DefaultProbeTimeout)
	opsProbe.RegisterLiveness("process", func(_ context.Context) drivers.CheckResult {
		return drivers.CheckResult{Name: "process", Status: drivers.StatusOK, CheckedAt: time.Now().UTC()}
	})
	opsProbe.RegisterReadiness("postgres", func(pCtx context.Context) drivers.CheckResult {
		if err := pool.Ping(pCtx); err != nil {
			return drivers.CheckResult{Name: "postgres", Status: drivers.StatusDown, Message: err.Error(), CheckedAt: time.Now().UTC()}
		}
		return drivers.CheckResult{Name: "postgres", Status: drivers.StatusOK, Message: "connected", CheckedAt: time.Now().UTC()}
	})

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, bus)
	authEvents := auth.NewEventHub()

	var oidcOpts []auth.OIDCOption
	if oidcHTTPClient != nil {
		oidcOpts = append(oidcOpts, auth.WithOIDCHTTPClient(oidcHTTPClient))
	}
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault, oidcOpts...)
	brandMgr := brand.NewManager(dataDir)

	gwStore, err := gateway.NewStore(pool, vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, 5*time.Minute)
	if err != nil {
		t.Fatalf("gateway.NewRunTokenManager: %v", err)
	}
	gwProxy, err := gateway.NewProxyHandler(
		runTokens,
		gwStore,
		gateway.WithHTTPClient(&http.Client{}),
		gateway.WithSyncUsage(true),
	)
	if err != nil {
		t.Fatalf("gateway.NewProxyHandler: %v", err)
	}

	approvalsSvc := approvals.NewService(pool, bus)
	auditSvc := coreops.NewAuditService(pool)
	dualLedgerSvc := coreops.NewDualLedgerService(pool)
	metrics := coreops.NewMetricsCollector(coreops.MetricsConfig{DataDir: dataDir})

	// Empty Cordis container & registry: ZERO Layer 3 plugins registered.
	container := extruntime.NewContainer()
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })
	extRegistry := registry.New()
	wireHub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = wireHub.Close() })
	computeSvc := compute.NewService(compute.Config{
		Pool:     pool,
		EventBus: bus,
	})
	computeNodeHub := bridge.NewComputeNodeWSHub()

	enrollPairNode := func(eCtx context.Context, in apiauth.EnrollPairNodeInput) (*apiauth.EnrollPairNodeResult, error) {
		res, eErr := computeSvc.EnrollComputeNode(eCtx, compute.EnrollComputeNodeInput{
			OrgID:        in.OrgID,
			ActorUserID:  in.ActorUserID,
			ActorRole:    in.ActorRole,
			Scope:        compute.NodeScopePersonal,
			Slug:         in.Slug,
			Name:         in.Name,
			Kind:         compute.NodeKindDesktopLocal,
			Transport:    compute.NodeTransportReverseWS,
			Capabilities: in.Capabilities,
		})
		if eErr != nil {
			return nil, eErr
		}
		return &apiauth.EnrollPairNodeResult{
			Node:      res.Node,
			NodeToken: res.NodeToken,
		}, nil
	}

	var ts *httptest.Server
	cfg := config.Config{
		Profile:                config.ProfileMinimal,
		DataDir:                dataDir,
		SetupToken:             bareKernelSetupToken,
		DatabaseURL:            baseDSN,
		GatewayAllowPrivateLAN: true,
	}

	// Mount ONLY Layer 1 Core registrars (ZERO Layer 3 module registrars:
	// no tables, conversations, channels, meetings, projects, gitkb, workflows,
	// devstudio, agentrooms, collab, cloudassets, or kb/vfs services).
	coreRegistrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:     bareKernelSetupToken,
			Auth:           authSvc,
			AuthEvents:     authEvents,
			OIDC:           oidcSvc,
			Brand:          brandMgr,
			Store:          pgStore,
			Gateway:        gwStore,
			Audit:          auditSvc,
			EnrollPairNode: enrollPairNode,
		},
		&apispaces.Handler{
			Auth:  authSvc,
			Store: pgStore,
			Audit: auditSvc,
			SetSpaceModelPolicy: func(pCtx context.Context, spaceID, policy string) error {
				_, uErr := pgStore.UpdateSpace(pCtx, spaceID, storage.UpdateSpaceInput{
					ModelPolicy: &policy,
				})
				return uErr
			},
		},
		&apigateway.Handler{
			Auth:            authSvc,
			Store:           pgStore,
			Gateway:         gwStore,
			RunTokens:       runTokens,
			Audit:           auditSvc,
			AllowPrivateLAN: true,
		},
		&apiapprovals.Handler{
			Auth:      authSvc,
			Store:     pgStore,
			Approvals: approvalsSvc,
		},
		&apiops.Handler{
			DataDir:    dataDir,
			Auth:       authSvc,
			Audit:      auditSvc,
			DualLedger: dualLedgerSvc,
			Gateway:    gwStore,
			RunTokens:  runTokens,
		},
		&apiext.Handler{
			Auth:            authSvc,
			ExtRegistry:     extRegistry,
			Container:       container,
			WireHub:         wireHub,
			Profile:         config.ProfileMinimal,
			HasPGVector:     false,
			RefineryEnabled: false,
		},
		&apifabric.Handler{
			Auth:           authSvc,
			Store:          pgStore,
			Gateway:        gwStore,
			Audit:          auditSvc,
			Compute:        computeSvc,
			ComputeNodeHub: computeNodeHub,
		},
	}

	router, _ := server.NewRouter(server.ShellConfig{
		Config:          cfg,
		Store:           pgStore,
		Ops:             opsProbe,
		Auth:            authSvc,
		OIDC:            oidcSvc,
		Brand:           brandMgr,
		GatewayProxy:    gwProxy,
		Metrics:         metrics,
		EventBus:        bus,
		Approvals:       approvalsSvc,
		ExtRegistry:     extRegistry,
		Container:       container,
		HasPGVector:     false,
		RefineryEnabled: false,
	}, coreRegistrars...)

	ts = httptest.NewServer(router)
	t.Cleanup(ts.Close)

	return &bareKernelEnv{
		ts:             ts,
		baseDSN:        baseDSN,
		pool:           pool,
		dataDir:        dataDir,
		vault:          vault,
		store:          pgStore,
		authSvc:        authSvc,
		oidcSvc:        oidcSvc,
		gwStore:        gwStore,
		runTokens:      runTokens,
		gwProxy:        gwProxy,
		approvalsSvc:   approvalsSvc,
		auditSvc:       auditSvc,
		container:      container,
		extRegistry:    extRegistry,
		computeSvc:     computeSvc,
		computeNodeHub: computeNodeHub,
	}
}

func bkDoJSON(t *testing.T, method, rawURL string, cookie *http.Cookie, bearer string, extraHeaders map[string]string, body any) (*http.Response, []byte) {
	t.Helper()
	var reqBody []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body for %s %s: %v", method, rawURL, err)
		}
		reqBody = b
	}
	req, err := http.NewRequest(method, rawURL, bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, rawURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
		if u, err := url.Parse(rawURL); err == nil {
			req.Header.Set("Origin", u.Scheme+"://"+u.Host)
		}
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HTTP %s %s failed: %v", method, rawURL, err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp, buf.Bytes()
}

func bkSessionCookie(resp *http.Response) *http.Cookie {
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			return c
		}
	}
	return nil
}

// TestBareKernel is the Layer 1 Locked Solid Core TDD Sealing Suite (ADR-0002).
// It boots the real FDBase bare microkernel against an isolated temporary PG17 database
// with ONLY Layer 1 core migrations (zero Layer 3 module tables, zero pgvector required)
// and ZERO Layer 3 business plugins mounted, sealing every Layer 1 security, isolation,
// custody, gateway, governance, and compute-node invariant.
func TestBareKernel(t *testing.T) {
	baseDSN := resolveBareKernelPGDSN(t)

	// Spin up an in-process mock OIDC IdP (RS256 + PKCE S256) for OIDC contract checks.
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key for mock OIDC IdP: %v", err)
	}
	var mockIDP *httptest.Server
	idpMux := http.NewServeMux()
	idpMux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                           mockIDP.URL,
			"authorization_endpoint":           mockIDP.URL + "/authorize",
			"token_endpoint":                   mockIDP.URL + "/token",
			"jwks_uri":                         mockIDP.URL + "/jwks.json",
			"code_challenge_methods_supported": []string{"S256"},
		})
	})
	idpMux.HandleFunc("/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []any{map[string]any{
				"kty": "RSA",
				"use": "sig",
				"alg": "RS256",
				"kid": "bk-key-1",
				"n":   base64.RawURLEncoding.EncodeToString(rsaKey.PublicKey.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.PublicKey.E)).Bytes()),
			}},
		})
	})
	mockIDP = httptest.NewServer(idpMux)
	t.Cleanup(mockIDP.Close)

	env := bootBareKernel(t, baseDSN, mockIDP.Client())

	// Shared actors and fixtures populated progressively across ordered sealing invariants.
	var (
		ownerCookie *http.Cookie
		aliceCookie *http.Cookie
		aliceUser   auth.User
		spaceA      storage.Space
		spaceB      storage.Space
		oidcSecret  = "oidc-barekernel-secret-canary-7741"
		gwSecret    = "sk-barekernel-vault-canary-9a8b7c6d5e"
	)

	// -------------------------------------------------------------------------
	// 1. Bare Kernel Boot & Health
	// -------------------------------------------------------------------------
	t.Run("01_BareKernelBootAndHealth", func(t *testing.T) {
		ctx := context.Background()

		// Confirm core migration recorded and ZERO Layer 3 module tables exist.
		var coreMigrated bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0001_init.sql')`).Scan(&coreMigrated); err != nil {
			t.Fatalf("query schema_migrations: %v", err)
		}
		if !coreMigrated {
			t.Fatalf("expected core migration 0001_init.sql to be recorded")
		}

		forbiddenL3ModuleTables := []string{
			"projects", "project_members", "project_links", "project_memory",
			"meetings", "meeting_rules", "action_items",
			"workflows", "workflow_runs", "workflow_node_runs",
			"git_repositories", "git_sync_runs", "git_issues",
			"asset_stores", "asset_store_sync_runs",
			"comments", "space_file_links", "dashboard_widgets",
			"skills", "apps", "mcp_servers", "dev_works", "external_db_connectors",
			"agent_profiles",
		}
		for _, tbl := range forbiddenL3ModuleTables {
			var reg *string
			if err := env.pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+tbl).Scan(&reg); err != nil {
				t.Fatalf("check table %s: %v", tbl, err)
			}
			if reg != nil && *reg != "" {
				t.Errorf("bare kernel DB must NOT contain Layer 3 module table public.%s", tbl)
			}
		}

		// /api/v1/health, /api/v1/healthz, /api/v1/readyz
		for _, path := range []string{"/api/v1/health", "/api/v1/healthz", "/api/v1/readyz"} {
			resp, raw := bkDoJSON(t, http.MethodGet, env.ts.URL+path, nil, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET %s expected 200, got %d: %s", path, resp.StatusCode, raw)
			}
		}

		// /api/v1/capabilities
		resp, raw := bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/capabilities", nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/capabilities expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var caps struct {
			APIVersion           string   `json:"api_version"`
			SetupRequired        bool     `json:"setup_required"`
			SetupTokenRequired   bool     `json:"setup_token_required"`
			PasswordLoginEnabled bool     `json:"password_login_enabled"`
			OIDCEnabled          bool     `json:"oidc_enabled"`
			Features             []string `json:"features"`
		}
		if err := json.Unmarshal(raw, &caps); err != nil {
			t.Fatalf("decode capabilities: %v", err)
		}
		if caps.APIVersion != "v1" || !caps.SetupRequired || !caps.SetupTokenRequired || !caps.PasswordLoginEnabled || caps.OIDCEnabled {
			t.Fatalf("unexpected pre-setup capabilities: %+v", caps)
		}

		// /api/v1/extensions/ui-manifest reports profile=minimal, 0 extensions, 0 slots, pgvector=false, refinery=false
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/extensions/ui-manifest", nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/extensions/ui-manifest expected 200, got %d: %s", resp.StatusCode, raw)
		}
		etag := resp.Header.Get("ETag")
		if etag == "" {
			t.Fatalf("expected ETag header on ui-manifest")
		}
		var manifest httpx.UIManifestPayload
		if err := json.Unmarshal(raw, &manifest); err != nil {
			t.Fatalf("decode ui-manifest: %v", err)
		}
		if manifest.Profile != config.ProfileMinimal {
			t.Fatalf("expected ui-manifest profile=%q, got %q", config.ProfileMinimal, manifest.Profile)
		}
		if len(manifest.Extensions) != 0 {
			t.Fatalf("expected 0 Layer 3 extensions in bare kernel ui-manifest, got %+v", manifest.Extensions)
		}
		if len(manifest.Slots) != 0 {
			t.Fatalf("expected 0 Layer 3 UI slots in bare kernel ui-manifest, got %+v", manifest.Slots)
		}
		if manifest.Capabilities["pgvector"] || manifest.Capabilities["rag_pgvector"] || manifest.Capabilities["refinery"] {
			t.Fatalf("expected pgvector/rag_pgvector/refinery disabled in bare kernel, got %+v", manifest.Capabilities)
		}
		if !manifest.Capabilities["fts"] || !manifest.Capabilities["cordis_container"] {
			t.Fatalf("expected fts and cordis_container enabled in bare kernel, got %+v", manifest.Capabilities)
		}

		// Verify conditional ETag 304 Not Modified on ui-manifest.
		condResp, _ := bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/extensions/ui-manifest", nil, "", map[string]string{
			"If-None-Match": etag,
		}, nil)
		if condResp.StatusCode != http.StatusNotModified {
			t.Fatalf("expected 304 Not Modified for matching ui-manifest ETag, got %d", condResp.StatusCode)
		}

		// /api/v1/shell/bootstrap mirrors zero-brick minimal state
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/shell/bootstrap", nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/shell/bootstrap expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var boot server.ShellBootstrapResponse
		if err := json.Unmarshal(raw, &boot); err != nil {
			t.Fatalf("decode shell/bootstrap: %v", err)
		}
		if boot.Profile != config.ProfileMinimal || boot.Setup.Initialized || len(boot.UIManifest.Extensions) != 0 || len(boot.UIManifest.Slots) != 0 {
			t.Fatalf("unexpected bare kernel shell/bootstrap: profile=%q initialized=%v exts=%d slots=%d",
				boot.Profile, boot.Setup.Initialized, len(boot.UIManifest.Extensions), len(boot.UIManifest.Slots))
		}
	})

	// -------------------------------------------------------------------------
	// 2. Setup / Bootstrap & Auth / RBAC / OIDC Contract
	// -------------------------------------------------------------------------
	t.Run("02_SetupBootstrapAuthRBACAndOIDC", func(t *testing.T) {
		// Unauthenticated callers must be blocked (401) from protected endpoints.
		for _, path := range []string{"/api/v1/system/info", "/api/v1/users", "/api/v1/ops/audit-logs", "/api/v1/spaces"} {
			resp, _ := bkDoJSON(t, http.MethodGet, env.ts.URL+path, nil, "", nil, nil)
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("unauthenticated GET %s expected 401, got %d", path, resp.StatusCode)
			}
		}

		// Setup bootstrap rejects missing setup token (403) and succeeds with valid token (201).
		bootPayload := map[string]any{
			"org_name": "BareKernel Seal Org",
			"mode":     "enterprise",
			"username": "bkowner",
			"email":    "bkowner@seal.test",
			"password": "OwnerStrongPassword!2026",
		}
		resp, _ := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/setup/bootstrap", nil, "", nil, bootPayload)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("bootstrap without setup token expected 403, got %d", resp.StatusCode)
		}
		resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/setup/bootstrap", nil, "", map[string]string{
			"X-FDBase-Setup-Token": bareKernelSetupToken,
		}, bootPayload)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("bootstrap with valid token expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var bootOut struct {
			Initialized bool              `json:"initialized"`
			Org         auth.Organization `json:"org"`
			User        auth.User         `json:"user"`
			SessionID   string            `json:"session_id"`
		}
		if err := json.Unmarshal(raw, &bootOut); err != nil {
			t.Fatalf("decode bootstrap output: %v", err)
		}
		if !bootOut.Initialized || bootOut.Org.ID == "" || bootOut.User.Role != auth.RoleOwner || bootOut.SessionID == "" {
			t.Fatalf("unexpected bootstrap output: %+v", bootOut)
		}
		if bkSessionCookie(resp) == nil {
			t.Fatalf("expected HttpOnly session cookie from bootstrap")
		}

		// Login issues valid session cookie AND scoped desktop bearer token.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
			"username":            "bkowner",
			"password":            "OwnerStrongPassword!2026",
			"issue_desktop_token": true,
			"device_name":         "seal-mac",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("owner login expected 200, got %d: %s", resp.StatusCode, raw)
		}
		ownerCookie = bkSessionCookie(resp)
		if ownerCookie == nil {
			t.Fatalf("expected session cookie from login")
		}
		var loginOut struct {
			SessionID    string    `json:"session_id"`
			DesktopToken string    `json:"desktop_token"`
			User         auth.User `json:"user"`
		}
		if err := json.Unmarshal(raw, &loginOut); err != nil {
			t.Fatalf("decode login output: %v", err)
		}
		if loginOut.SessionID == "" || loginOut.DesktopToken == "" {
			t.Fatalf("expected non-empty session_id and desktop_token, got %+v", loginOut)
		}

		// Both session cookie and bearer token authenticate GET /api/v1/auth/me.
		for label, fn := range map[string]func() (*http.Response, []byte){
			"cookie": func() (*http.Response, []byte) {
				return bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/me", ownerCookie, "", nil, nil)
			},
			"desktop_bearer": func() (*http.Response, []byte) {
				return bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/me", nil, loginOut.DesktopToken, nil, nil)
			},
		} {
			r, b := fn()
			if r.StatusCode != http.StatusOK || !strings.Contains(string(b), `"bkowner"`) {
				t.Fatalf("/api/v1/auth/me via %s failed: %d %s", label, r.StatusCode, b)
			}
		}

		// CSRF guard: cookie-authenticated state-changing request with cross-origin Origin MUST be rejected (403).
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/users", ownerCookie, "", map[string]string{
			"Origin": "https://evil.example",
		}, map[string]any{
			"username": "csrf-victim",
			"password": "Password123!",
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("CSRF guard violation: cross-origin cookie POST expected 403, got %d: %s", resp.StatusCode, raw)
		}

		// Owner creates regular member 'alice' and logs alice in.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/users", ownerCookie, "", nil, map[string]any{
			"username":     "alice",
			"email":        "alice@seal.test",
			"display_name": "Alice Member",
			"role":         "member",
			"password":     "AliceStrongPassword!2026",
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create member alice expected 201, got %d: %s", resp.StatusCode, raw)
		}
		if err := json.Unmarshal(raw, &aliceUser); err != nil {
			t.Fatalf("decode alice user: %v", err)
		}

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
			"username": "alice",
			"password": "AliceStrongPassword!2026",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("alice login expected 200, got %d: %s", resp.StatusCode, raw)
		}
		aliceCookie = bkSessionCookie(resp)
		if aliceCookie == nil {
			t.Fatalf("expected session cookie for alice")
		}

		// RBAC: regular member MUST receive 403 on all admin-only endpoints.
		adminChecks := []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodGet, "/api/v1/system/info", nil},
			{http.MethodPost, "/api/v1/users", map[string]any{"username": "hacker", "password": "Password123!", "role": "admin"}},
			{http.MethodGet, "/api/v1/ops/audit-logs", nil},
			{http.MethodPost, "/api/v1/spaces", map[string]any{"slug": "illegal-space", "name": "Illegal"}},
			{http.MethodPost, "/api/v1/auth/oidc/providers", map[string]any{
				"slug": "evil-idp", "display_name": "Evil", "issuer_url": mockIDP.URL, "client_id": "x",
			}},
			{http.MethodGet, "/api/v1/auth/oidc/providers?all=1", nil},
		}
		for _, chk := range adminChecks {
			r, b := bkDoJSON(t, chk.method, env.ts.URL+chk.path, aliceCookie, "", nil, chk.body)
			if r.StatusCode != http.StatusForbidden {
				t.Errorf("RBAC violation: member %s %s expected 403, got %d: %s", chk.method, chk.path, r.StatusCode, b)
			}
		}

		// OIDC Discovery & Configuration Contract:
		// 1. Admin probes discovery + JWKS + PKCE S256 without persisting secrets.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/oidc/providers/test", ownerCookie, "", nil, map[string]any{
			"issuer_url": mockIDP.URL,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/v1/auth/oidc/providers/test expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var discRes auth.OIDCDiscoveryTestResult
		if err := json.Unmarshal(raw, &discRes); err != nil {
			t.Fatalf("decode oidc discovery test result: %v", err)
		}
		if !discRes.OK || !discRes.PKCES256Supported || discRes.JWKSKeyCount != 1 {
			t.Fatalf("unexpected OIDC discovery test result: %+v", discRes)
		}

		// 2. Admin persists OIDC provider; plaintext client_secret must NEVER echo back.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/oidc/providers", ownerCookie, "", nil, map[string]any{
			"slug":           "corp-sso",
			"display_name":   "Corp SSO",
			"issuer_url":     mockIDP.URL,
			"client_id":      "fdbase-seal-client",
			"client_secret":  oidcSecret,
			"auto_provision": true,
			"default_role":   "member",
			"enabled":        true,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/v1/auth/oidc/providers expected 200, got %d: %s", resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), oidcSecret) {
			t.Fatalf("SECURITY LEAK: OIDC client_secret leaked in upsert response")
		}

		// 3. Public listing exposes enabled provider without secret; capabilities reports oidc_enabled=true.
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/oidc/providers", nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"corp-sso"`) || strings.Contains(string(raw), oidcSecret) {
			t.Fatalf("unexpected public OIDC provider list: %d %s", resp.StatusCode, raw)
		}
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/capabilities", nil, "", nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"oidc_enabled":true`) {
			t.Fatalf("expected capabilities oidc_enabled=true after OIDC setup, got %d %s", resp.StatusCode, raw)
		}

		// 4. OIDC login initiates PKCE S256 302 redirect to IdP authorization endpoint.
		resp, _ = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/oidc/corp-sso/login", nil, "", nil, nil)
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("GET /api/v1/auth/oidc/corp-sso/login expected 302, got %d", resp.StatusCode)
		}
		loc := resp.Header.Get("Location")
		if !strings.HasPrefix(loc, mockIDP.URL+"/authorize") || !strings.Contains(loc, "code_challenge_method=S256") || !strings.Contains(loc, "state=") {
			t.Fatalf("unexpected OIDC authorization redirect Location: %q", loc)
		}
	})

	// -------------------------------------------------------------------------
	// 3. Space Governance & Cross-Space 403 ACL Isolation
	// -------------------------------------------------------------------------
	t.Run("03_SpaceGovernanceAndCrossSpaceACL", func(t *testing.T) {
		t.Run("CrossSpace403IsolationAndHTTPDelete", func(t *testing.T) {
			// Owner creates Space A (model_policy=any) and Space B (model_policy=local_only).
			resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/spaces", ownerCookie, "", nil, map[string]any{
				"slug":         "space-alpha",
				"name":         "Space Alpha",
				"kind":         "department",
				"model_policy": "any",
			})
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("create space-alpha expected 201, got %d: %s", resp.StatusCode, raw)
			}
			if err := json.Unmarshal(raw, &spaceA); err != nil {
				t.Fatalf("decode spaceA: %v", err)
			}

			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/spaces", ownerCookie, "", nil, map[string]any{
				"slug":         "space-beta",
				"name":         "Space Beta (Local Only)",
				"kind":         "department",
				"model_policy": "local_only",
			})
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("create space-beta expected 201, got %d: %s", resp.StatusCode, raw)
			}
			if err := json.Unmarshal(raw, &spaceB); err != nil {
				t.Fatalf("decode spaceB: %v", err)
			}

			// Grant regular member alice write permission ONLY to Space A (zero access to Space B).
			resp, raw = bkDoJSON(t, http.MethodPut, env.ts.URL+"/api/v1/spaces/space-alpha/grants", ownerCookie, "", nil, map[string]any{
				"subject_type": "user",
				"subject_id":   aliceUser.ID,
				"permission":   "write",
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("grant alice on space-alpha expected 200, got %d: %s", resp.StatusCode, raw)
			}

			// Alice lists spaces: MUST see Space A and MUST NOT see Space B.
			resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/spaces", aliceCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("alice list spaces expected 200, got %d: %s", resp.StatusCode, raw)
			}
			var listSpaces struct {
				Items []storage.Space `json:"items"`
			}
			if err := json.Unmarshal(raw, &listSpaces); err != nil {
				t.Fatalf("decode list spaces: %v", err)
			}
			var sawA, sawB bool
			for _, sp := range listSpaces.Items {
				if sp.Slug == "space-alpha" {
					sawA = true
				}
				if sp.Slug == "space-beta" {
					sawB = true
				}
			}
			if !sawA || sawB {
				t.Fatalf("space ACL list leak: sawA=%v sawB=%v (items=%+v)", sawA, sawB, listSpaces.Items)
			}

			// Alice can read Space A (200), but cross-space access to Space B MUST return 403!
			resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/spaces/space-alpha", aliceCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("alice GET space-alpha expected 200, got %d: %s", resp.StatusCode, raw)
			}
			resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/spaces/space-beta", aliceCookie, "", nil, nil)
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("cross-space ACL violation: alice GET space-beta expected 403, got %d: %s", resp.StatusCode, raw)
			}
			resp, raw = bkDoJSON(t, http.MethodPatch, env.ts.URL+"/api/v1/spaces/space-beta", aliceCookie, "", nil, map[string]any{
				"name": "Hijacked Beta",
			})
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("cross-space ACL violation: alice PATCH space-beta expected 403, got %d: %s", resp.StatusCode, raw)
			}
			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/runtokens", aliceCookie, "", nil, map[string]any{
				"space_slug": "space-beta",
			})
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("cross-space ACL violation: alice RunToken on space-beta expected 403, got %d: %s", resp.StatusCode, raw)
			}
			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals", aliceCookie, "", nil, map[string]any{
				"space_slug": "space-beta",
				"kind":       "tool_l3",
				"summary":    "cross-space unauthorized approval",
			})
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("cross-space ACL violation: alice POST /approvals on space-beta expected 403, got %d: %s", resp.StatusCode, raw)
			}

			// HTTP DeleteSpace on a throwaway space works cleanly in bare kernel.
			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/spaces", ownerCookie, "", nil, map[string]any{
				"slug": "space-ephemeral",
				"name": "Ephemeral Space",
			})
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("create ephemeral space expected 201, got %d: %s", resp.StatusCode, raw)
			}
			resp, raw = bkDoJSON(t, http.MethodDelete, env.ts.URL+"/api/v1/spaces/space-ephemeral", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("DELETE /api/v1/spaces/space-ephemeral expected 200, got %d: %s", resp.StatusCode, raw)
			}
			resp, _ = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/spaces/space-ephemeral", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusNotFound {
				t.Fatalf("expected 404 after deleting space-ephemeral, got %d", resp.StatusCode)
			}
		})

		// True Red-Green TDD seal for Scope #2 (storage-hooks):
		// Verify DeleteSpace, ReconcilePlaceholderPersonalSpace, LookupSpaceFile, and
		// ResolveSpaceFilePathByID against a PG17 database containing LITERALLY ZERO
		// Layer 3 business tables (not even space_files, conversations, or tables!).
		t.Run("ZeroL3Tables_DeleteSpaceAndReconcilePlaceholderPersonalSpace", func(t *testing.T) {
			ctx := context.Background()
			purePool, _ := bkCreateTempPGDB(t, baseDSN, "fdbase_pure_l1")
			runBareKernelCoreMigrations(t, ctx, purePool)

			// Drop all legacy Layer 3 tables bundled in baseline 0001_init.sql so ONLY
			// Layer 1 Solid Core tables remain in the database.
			dropL3Tables := `
				DROP TABLE IF EXISTS
					space_file_versions, space_files, space_folders, document_chunks,
					table_staged_batches, table_sequences, table_record_links, table_record_revisions,
					table_records, table_views, table_fields, tables,
					conversation_messages, agent_runs, conversation_participants, conversations,
					im_channels
				CASCADE;
			`
			if _, err := purePool.Exec(ctx, dropL3Tables); err != nil {
				t.Fatalf("drop legacy L3 tables from pure-L1 test DB: %v", err)
			}

			pureStore := storage.NewPostgresStore(purePool)

			var orgID, ownerID string
			if err := purePool.QueryRow(ctx, `SELECT id::text FROM organizations WHERE slug = 'default'`).Scan(&orgID); err != nil {
				t.Fatalf("lookup default org: %v", err)
			}
			if err := purePool.QueryRow(ctx, `SELECT id::text FROM users WHERE username = 'admin'`).Scan(&ownerID); err != nil {
				t.Fatalf("lookup seeded admin user: %v", err)
			}

			// 1. DeleteSpace must succeed cleanly with ZERO Layer 3 tables present.
			tmpSpace, err := pureStore.CreateSpace(ctx, storage.CreateSpaceInput{
				OrgID:   orgID,
				OwnerID: ownerID,
				Slug:    "pure-l1-temp",
				Name:    "Pure L1 Temp",
				Kind:    "department",
			})
			if err != nil {
				t.Fatalf("CreateSpace in pure-L1 DB: %v", err)
			}
			if err := pureStore.DeleteSpace(ctx, tmpSpace.ID, orgID); err != nil {
				t.Fatalf("DeleteSpace failed in pure-L1 DB (zero L3 tables): %v", err)
			}

			// 2. LookupSpaceFile & ResolveSpaceFilePathByID must degrade cleanly without error/panic.
			if rel, ok := pureStore.ResolveSpaceFilePathByID(ctx, tmpSpace.ID, uuid.NewString()); ok || rel != "" {
				t.Fatalf("expected ResolveSpaceFilePathByID=(\"\", false) with no VFS brick, got (%q, %v)", rel, ok)
			}
			if meta, ok := pureStore.LookupSpaceFile(ctx, tmpSpace.ID, uuid.NewString()); ok || meta != nil {
				t.Fatalf("expected LookupSpaceFile=(nil, false) with no VFS brick, got (%+v, %v)", meta, ok)
			}

			// 3. ReconcilePlaceholderPersonalSpace MUST delete the seeded empty placeholder 'personal'
			// space cleanly with ZERO Layer 3 tables (space_files / conversations / tables absent!).
			var existsBefore bool
			if err := purePool.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM spaces
					WHERE org_id = $1::uuid
					  AND id = '00000000-0000-0000-0000-000000000002'::uuid
					  AND slug = 'personal'
				)
			`, orgID).Scan(&existsBefore); err != nil {
				t.Fatalf("check seeded placeholder personal space before reconcile: %v", err)
			}
			if !existsBefore {
				t.Fatalf("expected seeded placeholder 'personal' space to exist before reconcile")
			}

			pureStore.ReconcilePlaceholderPersonalSpace(ctx, orgID)

			var existsAfter bool
			if err := purePool.QueryRow(ctx, `
				SELECT EXISTS(
					SELECT 1 FROM spaces
					WHERE org_id = $1::uuid
					  AND id = '00000000-0000-0000-0000-000000000002'::uuid
					  AND slug = 'personal'
				)
			`, orgID).Scan(&existsAfter); err != nil {
				t.Fatalf("check seeded placeholder personal space after reconcile: %v", err)
			}
			if existsAfter {
				t.Fatalf("Layer 1 leak detected: ReconcilePlaceholderPersonalSpace failed to delete empty placeholder personal space when Layer 3 tables (space_files/conversations/tables) are absent")
			}
		})
	})

	// -------------------------------------------------------------------------
	// 4. Vault .master.key Secret Custody
	// -------------------------------------------------------------------------
	t.Run("04_VaultMasterKeySecretCustody", func(t *testing.T) {
		ctx := context.Background()

		// Verify <DATA_DIR>/.master.key exists, is 32 bytes, and enforces strict 0600 permissions.
		keyPath := filepath.Join(env.dataDir, platformcrypto.MasterKeyFilename)
		info, err := os.Stat(keyPath)
		if err != nil {
			t.Fatalf("expected %s to exist: %v", keyPath, err)
		}
		if !info.Mode().IsRegular() {
			t.Fatalf("expected %s to be a regular file, mode=%v", keyPath, info.Mode())
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected .master.key permissions 0600, got %04o", perm)
		}
		if info.Size() != platformcrypto.MasterKeySize {
			t.Fatalf("expected .master.key size %d bytes, got %d", platformcrypto.MasterKeySize, info.Size())
		}

		// Reload Vault from same DATA_DIR and verify AEAD roundtrip + AAD binding + tamper rejection.
		reloaded, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
			DataDir:    env.dataDir,
			DisableEnv: true,
		})
		if err != nil {
			t.Fatalf("reload Vault from DATA_DIR: %v", err)
		}
		if reloaded.PrimaryKeyID() != env.vault.PrimaryKeyID() {
			t.Fatalf("reloaded Vault PrimaryKeyID mismatch: got %q want %q", reloaded.PrimaryKeyID(), env.vault.PrimaryKeyID())
		}
		aad := platformcrypto.RowAAD("bare_kernel_secrets", "row-1", "secret_enc")
		if _, err := env.vault.EncryptSecret([]byte("x"), nil); err != platformcrypto.ErrEmptyAAD {
			t.Fatalf("expected ErrEmptyAAD for empty AAD, got %v", err)
		}
		ct, err := env.vault.EncryptSecret([]byte("vault-roundtrip-secret"), aad)
		if err != nil {
			t.Fatalf("EncryptSecret: %v", err)
		}
		if !strings.HasPrefix(ct, platformcrypto.CiphertextPrefix) || strings.Contains(ct, "vault-roundtrip-secret") {
			t.Fatalf("unexpected ciphertext envelope: %q", ct)
		}
		pt, err := reloaded.DecryptSecret(ct, aad)
		if err != nil || string(pt) != "vault-roundtrip-secret" {
			t.Fatalf("DecryptSecret roundtrip failed: pt=%q err=%v", pt, err)
		}
		wrongAAD := platformcrypto.RowAAD("bare_kernel_secrets", "row-2", "secret_enc")
		if _, err := reloaded.DecryptSecret(ct, wrongAAD); err == nil {
			t.Fatalf("expected DecryptSecret with mismatched AAD to fail")
		}

		// Create a Gateway provider via API with a canary API key; assert zero plaintext leaks in API & PG DB.
		resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, map[string]any{
			"slug":     "vault-canary-provider",
			"name":     "Vault Canary Provider",
			"protocol": "openai",
			"base_url": "https://api.openai.com/v1",
			"api_key":  gwSecret,
			"is_local": false,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create vault canary provider expected 201, got %d: %s", resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), gwSecret) {
			t.Fatalf("SECURITY LEAK: plaintext api_key leaked in POST /api/v1/gateway/providers response")
		}
		var prov gateway.Provider
		if err := json.Unmarshal(raw, &prov); err != nil {
			t.Fatalf("decode created provider: %v", err)
		}

		// GET /api/v1/gateway/providers must also never expose plaintext api_key.
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), gwSecret) {
			t.Fatalf("SECURITY LEAK or error on GET /api/v1/gateway/providers: status=%d", resp.StatusCode)
		}

		// Inspect raw PostgreSQL row in model_providers: must store enc:v1: ciphertext and roundtrip via RowAAD.
		var apiKeyEnc string
		if err := env.pool.QueryRow(ctx, `SELECT api_key_enc FROM model_providers WHERE id = $1::uuid`, prov.ID).Scan(&apiKeyEnc); err != nil {
			t.Fatalf("query model_providers.api_key_enc: %v", err)
		}
		if !strings.HasPrefix(apiKeyEnc, platformcrypto.CiphertextPrefix) || strings.Contains(apiKeyEnc, gwSecret) {
			t.Fatalf("SECURITY LEAK: model_providers.api_key_enc is not properly Vault-encrypted: %q", apiKeyEnc)
		}
		decKey, err := env.vault.DecryptSecret(apiKeyEnc, platformcrypto.RowAAD("model_providers", prov.ID, "api_key_enc"))
		if err != nil || string(decKey) != gwSecret {
			t.Fatalf("Vault RowAAD decrypt mismatch for model_providers: got %q err=%v", decKey, err)
		}

		// Inspect raw PostgreSQL row in oidc_providers: client_secret_enc must be Vault-encrypted with org-bound TenantRowAAD.
		var oidcRowID, oidcOrgID, oidcEnc string
		if err := env.pool.QueryRow(ctx, `SELECT id::text, org_id::text, client_secret_enc FROM oidc_providers WHERE slug = 'corp-sso'`).Scan(&oidcRowID, &oidcOrgID, &oidcEnc); err != nil {
			t.Fatalf("query oidc_providers.client_secret_enc: %v", err)
		}
		if !strings.HasPrefix(oidcEnc, platformcrypto.CiphertextPrefix) || strings.Contains(oidcEnc, oidcSecret) {
			t.Fatalf("SECURITY LEAK: oidc_providers.client_secret_enc is not properly Vault-encrypted: %q", oidcEnc)
		}
		decOIDC, err := env.vault.DecryptSecret(oidcEnc, platformcrypto.TenantRowAAD(oidcOrgID, "oidc_providers", oidcRowID, "client_secret_enc"))
		if err != nil || string(decOIDC) != oidcSecret {
			t.Fatalf("Vault TenantRowAAD decrypt mismatch for oidc_providers: got %q err=%v", decOIDC, err)
		}
		if _, err := env.vault.DecryptSecret(oidcEnc, platformcrypto.RowAAD("oidc_providers", oidcRowID, "client_secret_enc")); err == nil {
			t.Fatalf("expected legacy org-less RowAAD to fail decrypting v2 oidc_providers.client_secret_enc")
		}
	})

	// -------------------------------------------------------------------------
	// 5. LLM Gateway RunToken & local_only Policy Enforcement
	// -------------------------------------------------------------------------
	t.Run("05_LLMGatewayRunTokenAndLocalOnly", func(t *testing.T) {
		var cloudHits, localHits atomic.Int64

		mockChatResponse := func(modelName string) map[string]any {
			return map[string]any{
				"id":      "chatcmpl-bk-test",
				"object":  "chat.completion",
				"created": time.Now().Unix(),
				"model":   modelName,
				"choices": []any{map[string]any{
					"index":         0,
					"finish_reason": "stop",
					"message":       map[string]any{"role": "assistant", "content": "ok-from-" + modelName},
				}},
				"usage": map[string]any{
					"prompt_tokens":     10,
					"completion_tokens": 5,
					"total_tokens":      15,
				},
			}
		}

		cloudUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			cloudHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mockChatResponse("gpt-cloud-mock"))
		}))
		t.Cleanup(cloudUpstream.Close)

		localUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			localHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mockChatResponse("qwen-local-mock"))
		}))
		t.Cleanup(localUpstream.Close)

		// Register cloud provider (is_local=false) and local provider (is_local=true).
		resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, map[string]any{
			"slug":     "cloud-mock",
			"name":     "Cloud Mock Provider",
			"protocol": "openai",
			"base_url": cloudUpstream.URL + "/v1",
			"api_key":  "sk-cloud-mock-key",
			"is_local": false,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create cloud-mock provider expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var cloudProv gateway.Provider
		_ = json.Unmarshal(raw, &cloudProv)

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, map[string]any{
			"slug":     "local-mock",
			"name":     "Local Mock Provider",
			"protocol": "openai",
			"base_url": localUpstream.URL + "/v1",
			"api_key":  "sk-local-mock-key",
			"is_local": true,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create local-mock provider expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var localProv gateway.Provider
		_ = json.Unmarshal(raw, &localProv)

		// Bind aliases cloud-chat and local-chat.
		for _, aliasBody := range []map[string]any{
			{"alias": "cloud-chat", "provider_id": cloudProv.ID, "upstream_model": "gpt-cloud-mock"},
			{"alias": "local-chat", "provider_id": localProv.ID, "upstream_model": "qwen-local-mock"},
		} {
			r, b := bkDoJSON(t, http.MethodPut, env.ts.URL+"/api/v1/gateway/aliases", ownerCookie, "", nil, aliasBody)
			if r.StatusCode != http.StatusOK {
				t.Fatalf("upsert alias %v expected 200, got %d: %s", aliasBody["alias"], r.StatusCode, b)
			}
		}

		chatURL := env.ts.URL + gateway.OpenAIGatewayPrefix + "/chat/completions"
		cloudReq := map[string]any{
			"model":    "cloud-chat",
			"messages": []any{map[string]any{"role": "user", "content": "ping"}},
		}
		localReq := map[string]any{
			"model":    "local-chat",
			"messages": []any{map[string]any{"role": "user", "content": "ping"}},
		}

		// 1. Missing and forged RunTokens MUST be rejected with 401.
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, "", nil, cloudReq)
		if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(raw), "missing_run_token") {
			t.Fatalf("expected 401 missing_run_token, got %d: %s", resp.StatusCode, raw)
		}
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, "fdrt_v1.forged.signature", nil, cloudReq)
		if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(raw), "invalid_run_token") {
			t.Fatalf("expected 401 invalid_run_token, got %d: %s", resp.StatusCode, raw)
		}

		// 2. Valid RunToken for Space A (model_policy=any) routes to cloud-chat (200), then fails after revocation (401).
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/runtokens", aliceCookie, "", nil, map[string]any{
			"space_slug": "space-alpha",
			"scopes":     []string{"llm:chat"},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("issue Space A RunToken expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var rtSpaceA struct {
			Token       string `json:"token"`
			RunID       string `json:"run_id"`
			ModelPolicy string `json:"model_policy"`
		}
		_ = json.Unmarshal(raw, &rtSpaceA)
		if rtSpaceA.Token == "" || rtSpaceA.ModelPolicy != gateway.ModelPolicyAny {
			t.Fatalf("unexpected Space A RunToken: %+v", rtSpaceA)
		}
		verifiedA, err := env.runTokens.Verify(rtSpaceA.Token)
		if err != nil {
			t.Fatalf("Verify Space A RunToken failed: %v", err)
		}
		if verifiedA.SpaceID != spaceA.ID || verifiedA.UserID != aliceUser.ID || len(verifiedA.Scopes) != 1 || verifiedA.Scopes[0] != "llm:chat" {
			t.Fatalf("RunToken scope/binding mismatch: %+v", verifiedA)
		}

		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, rtSpaceA.Token, nil, cloudReq)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ok-from-gpt-cloud-mock") {
			t.Fatalf("Space A cloud-chat expected 200, got %d: %s", resp.StatusCode, raw)
		}
		if cloudHits.Load() != 1 {
			t.Fatalf("expected cloudHits=1, got %d", cloudHits.Load())
		}

		env.runTokens.RevokeRun(rtSpaceA.RunID)
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, rtSpaceA.Token, nil, cloudReq)
		if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(raw), "revoked_run_token") {
			t.Fatalf("revoked RunToken expected 401 revoked_run_token, got %d: %s", resp.StatusCode, raw)
		}

		// 3. Space B has model_policy = 'local_only':
		//    - API MUST override caller-requested model_policy="any" to "local_only".
		//    - Gateway proxy MUST block cloud-chat with 403 local_only_violation (zero upstream egress!).
		//    - Even a manually signed token claiming model_policy="any" bound to Space B MUST be blocked via live DB check.
		//    - Local model local-chat MUST succeed (200 OK).
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/runtokens", ownerCookie, "", nil, map[string]any{
			"space_slug":   "space-beta",
			"model_policy": "any", // caller attempts downgrade; kernel must clamp to local_only
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("issue Space B RunToken expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var rtSpaceB struct {
			Token       string `json:"token"`
			RunID       string `json:"run_id"`
			ModelPolicy string `json:"model_policy"`
		}
		_ = json.Unmarshal(raw, &rtSpaceB)
		if rtSpaceB.ModelPolicy != gateway.ModelPolicyLocalOnly {
			t.Fatalf("kernel failed to clamp Space B RunToken model_policy to local_only: got %q", rtSpaceB.ModelPolicy)
		}

		hitsBefore := cloudHits.Load()
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, rtSpaceB.Token, nil, cloudReq)
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), gateway.ErrCodeLocalOnlyViolation) {
			t.Fatalf("local_only Space B cloud-chat expected 403 %s, got %d: %s", gateway.ErrCodeLocalOnlyViolation, resp.StatusCode, raw)
		}
		if cloudHits.Load() != hitsBefore {
			t.Fatalf("PRIVACY BREACH: cloud upstream was contacted despite Space B local_only policy!")
		}

		// Live Space policy enforcement even if token carries ModelPolicy="any".
		var orgID string
		_ = env.pool.QueryRow(context.Background(), `SELECT id::text FROM organizations LIMIT 1`).Scan(&orgID)
		forgedAnyTok, err := env.runTokens.Issue(gateway.RunTokenClaims{
			RunID:       "run-live-policy-check",
			OrgID:       orgID,
			SpaceID:     spaceB.ID,
			ModelPolicy: gateway.ModelPolicyAny,
		}, time.Minute)
		if err != nil {
			t.Fatalf("issue live-policy token: %v", err)
		}
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, forgedAnyTok, nil, cloudReq)
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), gateway.ErrCodeLocalOnlyViolation) {
			t.Fatalf("live Space B local_only check expected 403 %s, got %d: %s", gateway.ErrCodeLocalOnlyViolation, resp.StatusCode, raw)
		}
		if cloudHits.Load() != hitsBefore {
			t.Fatalf("PRIVACY BREACH: cloud upstream contacted on live Space B local_only check!")
		}

		// Local provider succeeds under local_only policy.
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, rtSpaceB.Token, nil, localReq)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ok-from-qwen-local-mock") {
			t.Fatalf("Space B local-chat expected 200, got %d: %s", resp.StatusCode, raw)
		}
		if localHits.Load() != 1 {
			t.Fatalf("expected localHits=1, got %d", localHits.Load())
		}

		// Verify partitioned llm_usage_logs ledger captured both allowed requests (and zero blocked cloud attempts).
		// Note: ServeHTTP writes usage metrics right after flushing the response body, so poll briefly.
		var usageRows int64
		deadline := time.Now().Add(2 * time.Second)
		for {
			if err := env.pool.QueryRow(context.Background(), `SELECT COUNT(*) FROM llm_usage_logs`).Scan(&usageRows); err != nil {
				t.Fatalf("query llm_usage_logs: %v", err)
			}
			if usageRows == 2 || time.Now().After(deadline) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if usageRows != 2 {
			t.Fatalf("expected exactly 2 metered llm_usage_logs rows (1 cloud Space A + 1 local Space B), got %d", usageRows)
		}
	})

	// -------------------------------------------------------------------------
	// 6. HITL Approvals & Immutable Audit Logs
	// -------------------------------------------------------------------------
	t.Run("06_HITLApprovalsAndImmutableAuditLogs", func(t *testing.T) {
		createApproval := func(summary string) string {
			resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals", aliceCookie, "", nil, map[string]any{
				"space_slug": "space-alpha",
				"kind":       "tool_l3",
				"action":     "deploy.release",
				"summary":    summary,
				"payload":    map[string]any{"target": "prod-cluster"},
			})
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("POST /api/v1/approvals expected 202 Accepted, got %d: %s", resp.StatusCode, raw)
			}
			var out struct {
				ApprovalID string `json:"approval_id"`
				Status     string `json:"status"`
			}
			if err := json.Unmarshal(raw, &out); err != nil {
				t.Fatalf("decode create approval: %v", err)
			}
			if out.ApprovalID == "" || out.Status != "pending" {
				t.Fatalf("unexpected created approval: %+v", out)
			}
			return out.ApprovalID
		}

		idApprove := createApproval("Approve bare-kernel L3 change")
		idReject := createApproval("Reject risky bare-kernel L3 change")

		// Regular member CANNOT decide approvals (403).
		resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals/"+idApprove+"/decide", aliceCookie, "", nil, map[string]any{
			"decision": "approved",
			"note":     "self-approve attempt",
		})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("member deciding approval expected 403, got %d: %s", resp.StatusCode, raw)
		}

		// Owner approves idApprove (200); duplicate decide MUST return 409 Conflict.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals/"+idApprove+"/decide", ownerCookie, "", nil, map[string]any{
			"decision": "approved",
			"note":     "verified safe",
		})
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"approved"`) {
			t.Fatalf("owner approve expected 200 approved, got %d: %s", resp.StatusCode, raw)
		}
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals/"+idApprove+"/decide", ownerCookie, "", nil, map[string]any{
			"decision": "rejected",
			"note":     "double decide must conflict",
		})
		if resp.StatusCode != http.StatusConflict {
			t.Fatalf("re-deciding finalized approval expected 409 Conflict, got %d: %s", resp.StatusCode, raw)
		}

		// Owner rejects idReject (200).
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/approvals/"+idReject+"/decide", ownerCookie, "", nil, map[string]any{
			"decision": "rejected",
			"note":     "policy rejected",
		})
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"rejected"`) {
			t.Fatalf("owner reject expected 200 rejected, got %d: %s", resp.StatusCode, raw)
		}

		// Approval timeline captures lifecycle events.
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/approvals/"+idApprove+"/timeline", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET approval timeline expected 200, got %d: %s", resp.StatusCode, raw)
		}

		// Audit logs capture all security-sensitive actions, redact secrets, and expose ZERO mutation endpoints.
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/ops/audit-logs?limit=200", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/ops/audit-logs expected 200, got %d: %s", resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), gwSecret) || strings.Contains(string(raw), oidcSecret) || strings.Contains(string(raw), "OwnerStrongPassword!2026") {
			t.Fatalf("SECURITY LEAK: raw secret/password found in audit logs response")
		}
		var auditOut coreops.AuditListResult
		if err := json.Unmarshal(raw, &auditOut); err != nil {
			t.Fatalf("decode audit logs: %v", err)
		}
		seenActions := make(map[string]bool, len(auditOut.Items))
		for _, item := range auditOut.Items {
			seenActions[item.Action] = true
		}
		for _, expectedAction := range []string{
			"user.created",
			"oidc.provider_upserted",
			"gateway.provider_created",
			"gateway.alias_upserted",
			approvals.EventApprovalCreated,
			approvals.EventApprovalDecided,
		} {
			if !seenActions[expectedAction] {
				t.Errorf("expected audit_logs to record security-sensitive action %q; seen=%v", expectedAction, seenActions)
			}
		}

		// Immutability check: audit_logs exposes NO DELETE/PUT/PATCH endpoints.
		for _, mut := range []struct {
			method string
			path   string
		}{
			{http.MethodDelete, "/api/v1/ops/audit-logs"},
			{http.MethodPatch, "/api/v1/ops/audit-logs"},
			{http.MethodPut, "/api/v1/ops/audit-logs"},
			{http.MethodDelete, "/api/v1/ops/audit-logs/1"},
		} {
			r, _ := bkDoJSON(t, mut.method, env.ts.URL+mut.path, ownerCookie, "", nil, nil)
			if r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusMethodNotAllowed {
				t.Errorf("audit log immutability violation: %s %s expected 404/405, got %d", mut.method, mut.path, r.StatusCode)
			}
		}
	})

	// -------------------------------------------------------------------------
	// 7. Zero Layer 3 Surface
	// -------------------------------------------------------------------------
	t.Run("07_ZeroLayer3Surface", func(t *testing.T) {
		if active := env.container.ActivePlugins(); len(active) != 0 {
			t.Fatalf("expected 0 active Cordis plugins in bare kernel, got %v", active)
		}

		// Unmounted Layer 3 module routes MUST return 404 Not Found.
		unmountedL3Routes := []struct {
			name   string
			method string
			path   string
		}{
			{"tables_list", http.MethodGet, "/api/v1/tables"},
			{"tables_space", http.MethodGet, "/api/v1/spaces/space-alpha/tables"},
			{"conversations_list", http.MethodGet, "/api/v1/conversations"},
			{"channels_list", http.MethodGet, "/api/v1/channels"},
			{"meetings_list", http.MethodGet, "/api/v1/spaces/space-alpha/meetings"},
			{"projects_list", http.MethodGet, "/api/v1/spaces/space-alpha/projects"},
			{"gitkb_repos", http.MethodGet, "/api/v1/spaces/space-alpha/git/repositories"},
			{"workflows_space", http.MethodGet, "/api/v1/spaces/space-alpha/workflows"},
			{"workflows_templates", http.MethodGet, "/api/v1/workflows/templates"},
			{"devstudio_skills", http.MethodGet, "/api/v1/skills"},
			{"devstudio_apps", http.MethodGet, "/api/v1/apps"},
			{"devstudio_mcp_servers", http.MethodGet, "/api/v1/mcp-servers"},
			{"devstudio_erp", http.MethodGet, "/api/v1/erp-connectors"},
			{"agentrooms_profiles", http.MethodGet, "/api/v1/agent-profiles"},
			{"collab_comments", http.MethodGet, "/api/v1/spaces/space-alpha/comments"},
			{"collab_backlinks", http.MethodGet, "/api/v1/spaces/space-alpha/backlinks"},
			{"cloudassets_stores", http.MethodGet, "/api/v1/spaces/space-alpha/asset-stores"},
		}
		for _, tc := range unmountedL3Routes {
			r, b := bkDoJSON(t, tc.method, env.ts.URL+tc.path, ownerCookie, "", nil, nil)
			if r.StatusCode != http.StatusNotFound {
				t.Errorf("Layer 3 surface leak [%s]: %s %s expected 404 Not Found, got %d: %s", tc.name, tc.method, tc.path, r.StatusCode, b)
			}
		}

		// KB/VFS routes hosted in spaces handler must be unavailable (404 or 503) when KBVFS is not mounted.
		disabledVFS := []struct {
			name   string
			method string
			path   string
		}{
			{"kb_files", http.MethodGet, "/api/v1/spaces/space-alpha/files"},
			{"kb_tree", http.MethodGet, "/api/v1/spaces/space-alpha/tree"},
		}
		for _, tc := range disabledVFS {
			r, b := bkDoJSON(t, tc.method, env.ts.URL+tc.path, ownerCookie, "", nil, nil)
			if r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusServiceUnavailable {
				t.Errorf("Layer 3 KB/VFS surface leak [%s]: %s %s expected 404/503, got %d: %s", tc.name, tc.method, tc.path, r.StatusCode, b)
			}
		}
	})

	// -------------------------------------------------------------------------
	// 8. Compute Nodes in Bare Kernel (with devstudio completely disabled)
	// -------------------------------------------------------------------------
	t.Run("08_ComputeNodesInBareKernel", func(t *testing.T) {
		t.Run("CoreSchema_ComputeNodesTable", func(t *testing.T) {
			var reg *string
			if err := env.pool.QueryRow(context.Background(), `SELECT to_regclass('public.compute_nodes')::text`).Scan(&reg); err != nil {
				t.Fatalf("probe public.compute_nodes: %v", err)
			}
			if reg == nil || *reg == "" {
				t.Fatalf("Layer 1 leak detected: public.compute_nodes table missing from core migrations (still trapped in Layer 3 devstudio)")
			}
		})

		t.Run("EnrollListHeartbeatDelete", func(t *testing.T) {
			// 1. Enroll a personal compute node via /api/v1/compute-nodes/enroll with devstudio disabled.
			resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/compute-nodes/enroll", ownerCookie, "", nil, map[string]any{
				"slug":      "bk-edge-node",
				"name":      "Bare Kernel Edge Node",
				"scope":     "personal",
				"kind":      "desktop_local",
				"transport": "reverse_ws",
			})
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("POST /api/v1/compute-nodes/enroll in bare kernel expected 201, got %d: %s", resp.StatusCode, raw)
			}
			var enrollOut struct {
				NodeToken string `json:"node_token"`
				Node      struct {
					Slug string `json:"slug"`
				} `json:"node"`
			}
			if err := json.Unmarshal(raw, &enrollOut); err != nil {
				t.Fatalf("decode enroll output: %v", err)
			}
			if enrollOut.Node.Slug != "bk-edge-node" || !strings.HasPrefix(enrollOut.NodeToken, "fdbnode_") {
				t.Fatalf("unexpected compute node enroll output: %+v", enrollOut)
			}

			// 2. List compute nodes via GET /api/v1/compute-nodes with devstudio disabled.
			resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/compute-nodes", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"bk-edge-node"`) {
				t.Fatalf("GET /api/v1/compute-nodes in bare kernel expected 200 with bk-edge-node, got %d: %s", resp.StatusCode, raw)
			}

			// 3. Compute node token heartbeat works in bare kernel.
			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/compute-nodes/heartbeat", nil, enrollOut.NodeToken, nil, map[string]any{
				"slug":   "bk-edge-node",
				"status": "online",
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("POST /api/v1/compute-nodes/heartbeat expected 200, got %d: %s", resp.StatusCode, raw)
			}

			// 4. Delete/revoke compute node works cleanly in bare kernel.
			resp, raw = bkDoJSON(t, http.MethodDelete, env.ts.URL+"/api/v1/compute-nodes/bk-edge-node", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("DELETE /api/v1/compute-nodes/bk-edge-node expected 200, got %d: %s", resp.StatusCode, raw)
			}
		})

		t.Run("PairCodeRedeemEnrollsNode", func(t *testing.T) {
			// Desktop pair-code flow enrolls a personal compute node in bare kernel without devstudio.
			resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/pair-codes", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusCreated {
				t.Fatalf("POST /api/v1/auth/pair-codes expected 201, got %d: %s", resp.StatusCode, raw)
			}
			var pairCodeOut struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(raw, &pairCodeOut)
			if pairCodeOut.Code == "" {
				t.Fatalf("expected non-empty pair code")
			}

			resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/pair-codes/redeem", nil, "", nil, map[string]any{
				"code":        pairCodeOut.Code,
				"device_id":   "bk-mac-01",
				"device_name": "BareKernel Mac",
				"enroll_node": true,
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("POST /api/v1/auth/pair-codes/redeem expected 200, got %d: %s", resp.StatusCode, raw)
			}
			var redeemOut struct {
				Node      any    `json:"node"`
				NodeToken string `json:"node_token"`
			}
			_ = json.Unmarshal(raw, &redeemOut)
			if redeemOut.Node == nil || !strings.HasPrefix(redeemOut.NodeToken, "fdbnode_") {
				t.Fatalf("Layer 1 leak detected: pair-code redeem with enroll_node=true failed to enroll compute node in bare kernel (still depends on devstudio): %s", raw)
			}
		})
	})
}
