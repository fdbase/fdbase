package server_test

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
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
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	bareKernelSetupToken = "bk-setup-token-seal-001"
	bareKernelLocalPG    = "127.0.0.1:5435"
)

// bareKernelEnv encapsulates an isolated Layer 1 Locked Solid Core runtime booted
// with ONLY core migrations, ZERO Layer 3 module tables, ZERO pgvector dependency,
// and ZERO Layer 3 business plugins/routes mounted.
type bareKernelEnv struct {
	ts               *httptest.Server
	baseDSN          string
	dbDSN            string
	pool             *pgxpool.Pool
	dataDir          string
	webDistDir       string
	vault            *platformcrypto.Vault
	store            *storage.PostgresStore
	authSvc          *auth.Service
	oidcSvc          *auth.OIDCService
	gwStore          *gateway.Store
	runTokens        *gateway.RunTokenManager
	gwProxy          *gateway.ProxyHandler
	approvalsSvc     *approvals.Service
	auditSvc         *coreops.AuditService
	dualLedgerSvc    *coreops.DualLedgerService
	gdprSvc          *coreops.GDPRService
	backupMgr        *coreops.BackupManager
	supportBundleSvc *coreops.SupportBundleService
	updateSvc        *coreops.UpdateService
	updateFetcher    *bkStubManifestFetcher
	updateClockMu    sync.Mutex
	updateNow        time.Time
	updateRelPriv    ed25519.PrivateKey
	updateCert       updater.ReleaseKeyCert
	container        *extruntime.Container
	extRegistry      *registry.Registry
	computeSvc       *compute.Service
	computeNodeHub   *bridge.ComputeNodeWSHub
}

type bkStubManifestFetcher struct {
	mu     sync.Mutex
	result *updater.FetchResult
	err    error
}

func (f *bkStubManifestFetcher) setResult(res *updater.FetchResult, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.result = res
	f.err = err
}

func (f *bkStubManifestFetcher) Fetch(_ context.Context, _ string) (*updater.FetchResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return f.result, nil
}

func bkCreateStubWebDistDir(t *testing.T) string {
	t.Helper()
	distDir := t.TempDir()
	indexHTML := `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <!--FDBASE_BRAND-->
    <title>FDBase</title>
    <script src="/theme-init.js"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(indexHTML), 0o644); err != nil {
		t.Fatalf("write stub index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "theme-init.js"), []byte("window.__FDBASE_THEME_INIT__=true;\n"), 0o644); err != nil {
		t.Fatalf("write stub theme-init.js: %v", err)
	}
	iconDir := filepath.Join(distDir, "provider-icons")
	if err := os.MkdirAll(iconDir, 0o755); err != nil {
		t.Fatalf("mkdir stub provider-icons: %v", err)
	}
	if err := os.WriteFile(filepath.Join(iconDir, "openai.svg"), []byte("<svg>openai-ok</svg>"), 0o644); err != nil {
		t.Fatalf("write stub openai.svg: %v", err)
	}
	return distDir
}

type bkMockOIDCIdP struct {
	server *httptest.Server

	rsaKey   *rsa.PrivateKey
	rogueKey *rsa.PrivateKey
	kid      string

	mu                sync.Mutex
	expectedClientID  string
	expectedSecret    string
	expectedChallenge string
	forceBadSig       bool
	forceAlgNone      bool
	forcePKCEReject   bool
	nextSub           string
	nextEmail         string
	nextUsername      string
	nextDisplayName   string
	lastCodeVerifier  string
	tokenHits         int
}

func newBKMockOIDCIdP(t *testing.T) *bkMockOIDCIdP {
	t.Helper()
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key for mock OIDC IdP: %v", err)
	}
	rogueKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rogue RSA key for mock OIDC IdP: %v", err)
	}

	idp := &bkMockOIDCIdP{
		rsaKey:          rsaKey,
		rogueKey:        rogueKey,
		kid:             "bk-key-1",
		nextSub:         "oidc-sub-seal-001",
		nextEmail:       "oidc.seal@seal.test",
		nextUsername:    "oidc_seal",
		nextDisplayName: "OIDC Seal User",
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                           idp.server.URL,
			"authorization_endpoint":           idp.server.URL + "/authorize",
			"token_endpoint":                   idp.server.URL + "/token",
			"jwks_uri":                         idp.server.URL + "/jwks.json",
			"code_challenge_methods_supported": []string{"S256"},
		})
	})
	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []any{map[string]any{
				"kty": "RSA",
				"use": "sig",
				"alg": "RS256",
				"kid": idp.kid,
				"n":   base64.RawURLEncoding.EncodeToString(idp.rsaKey.PublicKey.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(idp.rsaKey.PublicKey.E)).Bytes()),
			}},
		})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		code := r.FormValue("code")
		clientID := r.FormValue("client_id")
		clientSecret := r.FormValue("client_secret")
		codeVerifier := r.FormValue("code_verifier")

		idp.mu.Lock()
		idp.tokenHits++
		idp.lastCodeVerifier = codeVerifier
		expClientID := idp.expectedClientID
		expSecret := idp.expectedSecret
		expChallenge := idp.expectedChallenge
		forceBadSig := idp.forceBadSig
		forceAlgNone := idp.forceAlgNone
		forcePKCEReject := idp.forcePKCEReject
		sub := idp.nextSub
		email := idp.nextEmail
		username := idp.nextUsername
		displayName := idp.nextDisplayName
		issuer := idp.server.URL
		idp.mu.Unlock()

		if expClientID != "" && clientID != expClientID {
			http.Error(w, `{"error":"invalid_client"}`, http.StatusUnauthorized)
			return
		}
		if expSecret != "" && clientSecret != expSecret {
			http.Error(w, `{"error":"invalid_client"}`, http.StatusUnauthorized)
			return
		}
		if forcePKCEReject {
			http.Error(w, `{"error":"invalid_grant","error_description":"pkce mismatch"}`, http.StatusBadRequest)
			return
		}
		if expChallenge != "" {
			sum := sha256.Sum256([]byte(codeVerifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			if gotChallenge != expChallenge {
				http.Error(w, `{"error":"invalid_grant","error_description":"pkce challenge mismatch"}`, http.StatusBadRequest)
				return
			}
		}

		nonce := strings.TrimPrefix(code, "code:")
		now := time.Now().Unix()
		claims := map[string]any{
			"iss":                issuer,
			"sub":                sub,
			"aud":                clientID,
			"exp":                now + 300,
			"iat":                now,
			"nonce":              nonce,
			"email":              email,
			"email_verified":     true,
			"preferred_username": username,
			"name":               displayName,
		}

		var idToken string
		switch {
		case forceAlgNone:
			hdr, _ := json.Marshal(map[string]any{"alg": "none", "typ": "JWT"})
			pld, _ := json.Marshal(claims)
			idToken = base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pld) + ".fake"
		case forceBadSig:
			idToken = bkSignRS256JWT(t, idp.rogueKey, idp.kid, claims)
		default:
			idToken = bkSignRS256JWT(t, idp.rsaKey, idp.kid, claims)
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "mock-bk-access-token",
			"token_type":   "Bearer",
			"id_token":     idToken,
		})
	})

	idp.server = httptest.NewServer(mux)
	t.Cleanup(idp.server.Close)
	return idp
}

func bkSignRS256JWT(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": kid})
	pldBytes, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(pldBytes)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("sign RS256 JWT: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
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

func bootBareKernel(t *testing.T, baseDSN string) *bareKernelEnv {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	pool, _ := bkCreateTempPGDB(t, baseDSN, "fdbase_barekernel")
	dbDSN := pool.Config().ConnString()
	runBareKernelCoreMigrations(t, ctx, pool)

	dataDir := t.TempDir()
	webDistDir := bkCreateStubWebDistDir(t)

	cfg := config.Config{
		Profile:                config.ProfileMinimal,
		DataDir:                dataDir,
		WebDistDir:             webDistDir,
		SetupToken:             bareKernelSetupToken,
		DatabaseURL:            dbDSN,
		GatewayAllowPrivateLAN: true,
	}
	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("cfg.EnsureDataDirs: %v", err)
	}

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
	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 0 {
		t.Fatalf("bare kernel PostgresStore must start with 0 implicit SpaceInUseGuards, got %v", guards)
	}
	if hooks := pgStore.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
		t.Fatalf("bare kernel PostgresStore must start with 0 implicit SpaceDeleteHooks, got %v", hooks)
	}

	authSvc := auth.NewService(pool, bus)
	authEvents := auth.NewEventHub()

	// Keep netsec active on OIDCService (blocks IMDS, NAT64, cross-origin redirects),
	// allowing only loopback for the in-process mock OIDC IdP.
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault, auth.WithOIDCNetsecPolicy(netsec.Policy{
		AllowLoopback: true,
	}))
	brandMgr := brand.NewManager(dataDir)

	gwStore, err := gateway.NewStore(pool, vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, 5*time.Minute)
	if err != nil {
		t.Fatalf("gateway.NewRunTokenManager: %v", err)
	}
	// Use netsec-hardened safe transport (AllowPrivateLocal for local mock upstreams;
	// strict AllowPrivateLAN=false SSRF checks are sealed in 10_NetsecSSRFProtection).
	gwProxy, err := gateway.NewProxyHandler(
		runTokens,
		gwStore,
		gateway.WithHTTPClient(netsec.NewSafeHTTPClient(netsec.Policy{
			AllowLoopback:     true,
			AllowPrivateLocal: true,
			DisableProxy:      true,
		}, 0)),
		gateway.WithSyncUsage(true),
	)
	if err != nil {
		t.Fatalf("gateway.NewProxyHandler: %v", err)
	}

	approvalsSvc := approvals.NewService(pool, bus)
	approvalsSvc.SetExplicitCollectorsOnly(true)

	auditSvc := coreops.NewAuditService(pool)
	dualLedgerSvc := coreops.NewDualLedgerService(pool)
	dualLedgerSvc.SetExplicitCollectorsOnly(true)
	if cols := dualLedgerSvc.RegisteredCollectorNames(); len(cols) != 0 {
		t.Fatalf("bare kernel DualLedgerService must start with 0 implicit collectors, got %v", cols)
	}

	gdprSvc := coreops.NewGDPRService(pool, bus)
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		Pool:      pool,
		DirectDSN: dbDSN,
	})
	if err != nil {
		t.Fatalf("coreops.NewBackupManager: %v", err)
	}
	supportBundleSvc := coreops.NewSupportBundleService(coreops.SupportBundleConfig{
		Pool:      pool,
		DataDir:   dataDir,
		Version:   config.Version,
		StartedAt: time.Now().Add(-time.Minute),
	})

	// Wire real Ed25519 UpdateService with an isolated test root keypair so tamper/rollback
	// verification is exercised through real /api/v1/system/update* HTTP routes.
	updateNow := time.Date(2026, 6, 20, 12, 0, 0, 0, time.UTC)
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate updater root key: %v", err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate updater release key: %v", err)
	}
	relCert, err := updater.SignKeyCert("bk-root-1", rootPriv, updater.ReleaseKeyCert{
		KeyID:     "bk-rel-2026",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: updateNow.Add(-time.Hour),
		NotAfter:  updateNow.Add(90 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("sign updater key cert: %v", err)
	}
	updateFetcher := &bkStubManifestFetcher{}
	env := &bareKernelEnv{
		baseDSN:          baseDSN,
		dbDSN:            dbDSN,
		pool:             pool,
		dataDir:          dataDir,
		webDistDir:       webDistDir,
		vault:            vault,
		store:            pgStore,
		authSvc:          authSvc,
		oidcSvc:          oidcSvc,
		gwStore:          gwStore,
		runTokens:        runTokens,
		gwProxy:          gwProxy,
		approvalsSvc:     approvalsSvc,
		auditSvc:         auditSvc,
		dualLedgerSvc:    dualLedgerSvc,
		gdprSvc:          gdprSvc,
		backupMgr:        backupMgr,
		supportBundleSvc: supportBundleSvc,
		updateFetcher:    updateFetcher,
		updateNow:        updateNow,
		updateRelPriv:    relPriv,
		updateCert:       relCert,
	}
	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		ManualCooldown:     time.Second,
		Fetcher:            updateFetcher,
		RootKeys:           []updater.RootKey{{ID: "bk-root-1", PublicKey: rootPub}},
		Now: func() time.Time {
			env.updateClockMu.Lock()
			defer env.updateClockMu.Unlock()
			return env.updateNow
		},
	})
	if err != nil {
		t.Fatalf("coreops.NewUpdateService: %v", err)
	}
	env.updateSvc = updateSvc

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
			DataDir:       dataDir,
			Auth:          authSvc,
			Audit:         auditSvc,
			DualLedger:    dualLedgerSvc,
			GDPR:          gdprSvc,
			Backups:       backupMgr,
			Updates:       updateSvc,
			SupportBundle: supportBundleSvc,
			Gateway:       gwStore,
			RunTokens:     runTokens,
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
		Updates:         updateSvc,
		EventBus:        bus,
		Approvals:       approvalsSvc,
		ExtRegistry:     extRegistry,
		Container:       container,
		HasPGVector:     false,
		RefineryEnabled: false,
	}, coreRegistrars...)

	ts := httptest.NewServer(router)
	t.Cleanup(ts.Close)

	env.ts = ts
	env.container = container
	env.extRegistry = extRegistry
	env.computeSvc = computeSvc
	env.computeNodeHub = computeNodeHub
	return env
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

	// Spin up an in-process mock OIDC IdP (RS256 + PKCE S256 + /token) for full OIDC contract checks.
	mockIDP := newBKMockOIDCIdP(t)
	env := bootBareKernel(t, baseDSN)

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

		// Confirm core migration recorded and ZERO Layer 3 tables (all 18 purged L3 tables + all 24 module tables) exist.
		var coreMigrated bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0001_init.sql')`).Scan(&coreMigrated); err != nil {
			t.Fatalf("query schema_migrations: %v", err)
		}
		if !coreMigrated {
			t.Fatalf("expected core migration 0001_init.sql to be recorded")
		}

		forbiddenL3ModuleTables := []string{
			// All 18 Layer 3 tables purged from core migrations (Issue #17/#19) + KB governance tables (Issue #116):
			"space_folders", "space_files", "space_file_versions", "share_links", "document_chunks",
			"kb_doc_governance", "kb_taxonomy_terms", "kb_file_tags", "kb_acl_policies", "kb_acl_entries", "space_file_fts", "kb_knowledge_gaps",
			"im_channels",
			"conversations", "conversation_participants", "agent_runs", "conversation_messages",
			"tables", "table_fields", "table_views", "table_records",
			"table_record_revisions", "table_record_links", "table_sequences", "table_staged_batches",
			// All remaining Layer 3 module tables:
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
				t.Errorf("bare kernel DB must NOT contain Layer 3 table public.%s", tbl)
			}
		}

		// Confirm pgvector extension is NOT installed on bare kernel DB.
		var hasPGVector bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&hasPGVector); err != nil {
			t.Fatalf("check pg_extension('vector'): %v", err)
		}
		if hasPGVector {
			t.Fatalf("bare kernel DB must NOT install pgvector extension")
		}

		// Confirm storage.MigrateCheck passes with ZERO pgvector warnings on bare kernel DB.
		migRep, err := storage.MigrateCheck(ctx, env.pool, storage.MigrateCheckOptions{CurrentVersion: config.Version})
		if err != nil || !migRep.OK {
			t.Fatalf("storage.MigrateCheck on bare kernel failed: ok=%v err=%v warnings=%v", migRep.OK, err, migRep.Warnings)
		}
		for _, w := range migRep.Warnings {
			if strings.Contains(strings.ToLower(w), "vector") {
				t.Errorf("unexpected pgvector warning from bare kernel MigrateCheck: %q", w)
			}
		}

		// Verify Zero-FOUC SPA HTML & strict per-request CSP nonce security headers on GET /.
		spaResp1, spaBody1 := bkDoJSON(t, http.MethodGet, env.ts.URL+"/", nil, "", nil, nil)
		if spaResp1.StatusCode != http.StatusOK {
			t.Fatalf("GET / expected 200, got %d: %s", spaResp1.StatusCode, spaBody1)
		}
		html1 := string(spaBody1)
		if strings.Contains(html1, brand.BrandPlaceholder) || !strings.Contains(html1, "window.__FDBASE_BRAND__") {
			t.Fatalf("GET / missing Zero-FOUC brand injection: %s", html1)
		}
		if !strings.Contains(html1, `/theme-init.js`) {
			t.Fatalf("GET / missing /theme-init.js script reference: %s", html1)
		}
		csp1 := spaResp1.Header.Get("Content-Security-Policy")
		for _, wantDirective := range []string{
			"default-src 'self'",
			"script-src 'self' 'nonce-",
			"style-src 'self' 'nonce-",
			"object-src 'none'",
			"frame-ancestors 'none'",
		} {
			if !strings.Contains(csp1, wantDirective) {
				t.Errorf("GET / CSP missing %q; got %q", wantDirective, csp1)
			}
		}
		if got := spaResp1.Header.Get("X-Frame-Options"); got != "DENY" {
			t.Errorf("GET / X-Frame-Options = %q, want DENY", got)
		}
		if got := spaResp1.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("GET / X-Content-Type-Options = %q, want nosniff", got)
		}
		if got := spaResp1.Header.Get("Referrer-Policy"); got != "strict-origin-when-cross-origin" {
			t.Errorf("GET / Referrer-Policy = %q, want strict-origin-when-cross-origin", got)
		}
		// Extract CSP nonce and assert it matches inline script tag and rotates per request.
		extractNonce := func(csp string) string {
			const marker = "'nonce-"
			i := strings.Index(csp, marker)
			if i < 0 {
				return ""
			}
			rest := csp[i+len(marker):]
			j := strings.IndexByte(rest, '\'')
			if j < 0 {
				return ""
			}
			return rest[:j]
		}
		nonce1 := extractNonce(csp1)
		if nonce1 == "" || !strings.Contains(html1, `nonce="`+nonce1+`"`) {
			t.Fatalf("GET / CSP nonce %q not reflected in injected HTML script tag", nonce1)
		}
		spaResp2, _ := bkDoJSON(t, http.MethodGet, env.ts.URL+"/", nil, "", nil, nil)
		nonce2 := extractNonce(spaResp2.Header.Get("Content-Security-Policy"))
		if nonce2 == "" || nonce2 == nonce1 {
			t.Fatalf("GET / CSP nonce must rotate per request: nonce1=%q nonce2=%q", nonce1, nonce2)
		}
		themeResp, themeBody := bkDoJSON(t, http.MethodGet, env.ts.URL+"/theme-init.js", nil, "", nil, nil)
		if themeResp.StatusCode != http.StatusOK || !strings.Contains(string(themeBody), "__FDBASE_THEME_INIT__") {
			t.Fatalf("GET /theme-init.js expected 200, got %d: %s", themeResp.StatusCode, themeBody)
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
				"slug": "evil-idp", "display_name": "Evil", "issuer_url": mockIDP.server.URL, "client_id": "x",
			}},
			{http.MethodGet, "/api/v1/auth/oidc/providers?all=1", nil},
		}
		for _, chk := range adminChecks {
			r, b := bkDoJSON(t, chk.method, env.ts.URL+chk.path, aliceCookie, "", nil, chk.body)
			if r.StatusCode != http.StatusForbidden {
				t.Errorf("RBAC violation: member %s %s expected 403, got %d: %s", chk.method, chk.path, r.StatusCode, b)
			}
		}

		// Verify /api/v1/system/info reports ONLY the 6 Layer 1 core modules (0 L3 modules).
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/system/info", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/system/info expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var sysInfo struct {
			Modules []string `json:"modules"`
		}
		if err := json.Unmarshal(raw, &sysInfo); err != nil {
			t.Fatalf("decode /api/v1/system/info: %v", err)
		}
		gotMods := append([]string(nil), sysInfo.Modules...)
		sort.Strings(gotMods)
		wantMods := []string{"approvals", "auth", "brand", "gateway", "ops", "spaces"}
		if strings.Join(gotMods, ",") != strings.Join(wantMods, ",") {
			t.Fatalf("/api/v1/system/info modules = %v, want strictly Layer 1 core %v (0 L3 modules)", gotMods, wantMods)
		}

		// OIDC Discovery & Configuration Contract:
		// 1. Admin probes discovery + JWKS + PKCE S256 without persisting secrets.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/oidc/providers/test", ownerCookie, "", nil, map[string]any{
			"issuer_url": mockIDP.server.URL,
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
		mockIDP.mu.Lock()
		mockIDP.expectedClientID = "fdbase-seal-client"
		mockIDP.expectedSecret = oidcSecret
		mockIDP.mu.Unlock()

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/auth/oidc/providers", ownerCookie, "", nil, map[string]any{
			"slug":           "corp-sso",
			"display_name":   "Corp SSO",
			"issuer_url":     mockIDP.server.URL,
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

		// 4. Full OIDC PKCE S256 /login -> /callback + RS256 JWKS verification + negative tests + user auto-provisioning.
		startOIDCLogin := func() (state, nonce, challenge string) {
			t.Helper()
			r, _ := bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/oidc/corp-sso/login", nil, "", nil, nil)
			if r.StatusCode != http.StatusFound {
				t.Fatalf("GET /api/v1/auth/oidc/corp-sso/login expected 302, got %d", r.StatusCode)
			}
			loc := r.Header.Get("Location")
			u, uErr := url.Parse(loc)
			if uErr != nil || !strings.HasPrefix(loc, mockIDP.server.URL+"/authorize") {
				t.Fatalf("unexpected OIDC authorization redirect Location: %q (err=%v)", loc, uErr)
			}
			q := u.Query()
			if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("state") == "" || q.Get("nonce") == "" {
				t.Fatalf("OIDC redirect missing S256 PKCE/state/nonce params: %q", loc)
			}
			return q.Get("state"), q.Get("nonce"), q.Get("code_challenge")
		}

		// 4a. Unknown/tampered state MUST be rejected without setting session cookie.
		resp, _ = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/oidc/corp-sso/callback?code=code:fake&state=tampered-invalid-state", nil, "", nil, nil)
		if bkSessionCookie(resp) != nil {
			t.Fatalf("SECURITY BUG: OIDC callback with unknown state issued session cookie")
		}
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("OIDC callback with unknown state must fail, got 200")
		}

		// 4b. PKCE rejection at IdP token endpoint MUST be rejected without issuing session cookie.
		stPKCE, noncePKCE, _ := startOIDCLogin()
		mockIDP.mu.Lock()
		mockIDP.forcePKCEReject = true
		mockIDP.mu.Unlock()
		resp, _ = bkDoJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/auth/oidc/corp-sso/callback?code=%s&state=%s",
			env.ts.URL, url.QueryEscape("code:"+noncePKCE), url.QueryEscape(stPKCE)), nil, "", nil, nil)
		mockIDP.mu.Lock()
		mockIDP.forcePKCEReject = false
		mockIDP.mu.Unlock()
		if bkSessionCookie(resp) != nil {
			t.Fatalf("SECURITY BUG: OIDC callback with PKCE failure issued session cookie")
		}

		// 4c. Rogue-signed RS256 id_token (not matching JWKS) MUST be rejected without session cookie.
		stBadSig, nonceBadSig, chBadSig := startOIDCLogin()
		mockIDP.mu.Lock()
		mockIDP.expectedChallenge = chBadSig
		mockIDP.forceBadSig = true
		mockIDP.mu.Unlock()
		resp, _ = bkDoJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/auth/oidc/corp-sso/callback?code=%s&state=%s",
			env.ts.URL, url.QueryEscape("code:"+nonceBadSig), url.QueryEscape(stBadSig)), nil, "", nil, nil)
		mockIDP.mu.Lock()
		mockIDP.forceBadSig = false
		mockIDP.mu.Unlock()
		if bkSessionCookie(resp) != nil {
			t.Fatalf("SECURITY BUG: OIDC callback accepted rogue-signed RS256 id_token")
		}

		// 4d. alg:none JWT MUST be rejected without session cookie.
		stAlgNone, nonceAlgNone, chAlgNone := startOIDCLogin()
		mockIDP.mu.Lock()
		mockIDP.expectedChallenge = chAlgNone
		mockIDP.forceAlgNone = true
		mockIDP.mu.Unlock()
		resp, _ = bkDoJSON(t, http.MethodGet, fmt.Sprintf("%s/api/v1/auth/oidc/corp-sso/callback?code=%s&state=%s",
			env.ts.URL, url.QueryEscape("code:"+nonceAlgNone), url.QueryEscape(stAlgNone)), nil, "", nil, nil)
		mockIDP.mu.Lock()
		mockIDP.forceAlgNone = false
		mockIDP.mu.Unlock()
		if bkSessionCookie(resp) != nil {
			t.Fatalf("SECURITY BUG: OIDC callback accepted alg:none id_token")
		}

		// 4e. Valid PKCE S256 + RS256 JWKS callback auto-provisions user & issues HttpOnly session cookie.
		stOK, nonceOK, chOK := startOIDCLogin()
		mockIDP.mu.Lock()
		mockIDP.expectedChallenge = chOK
		mockIDP.mu.Unlock()
		cbURL := fmt.Sprintf("%s/api/v1/auth/oidc/corp-sso/callback?code=%s&state=%s",
			env.ts.URL, url.QueryEscape("code:"+nonceOK), url.QueryEscape(stOK))
		resp, raw = bkDoJSON(t, http.MethodGet, cbURL, nil, "", nil, nil)
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("valid OIDC callback expected 302 redirect, got %d: %s", resp.StatusCode, raw)
		}
		oidcCookie := bkSessionCookie(resp)
		if oidcCookie == nil {
			t.Fatalf("valid OIDC callback did not set %s session cookie", auth.SessionCookieName)
		}
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/auth/me", oidcCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"oidc.seal@seal.test"`) || !strings.Contains(string(raw), `"member"`) {
			t.Fatalf("auto-provisioned OIDC user /auth/me mismatch: status=%d body=%s", resp.StatusCode, raw)
		}

		// 4f. Replaying the consumed state MUST be rejected (single-use state).
		resp, _ = bkDoJSON(t, http.MethodGet, cbURL, nil, "", nil, nil)
		if bkSessionCookie(resp) != nil {
			t.Fatalf("SECURITY BUG: replayed OIDC callback state issued a second session cookie")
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

		// True Red-Green TDD seal: verify DeleteSpace and ReconcilePlaceholderPersonalSpace
		// against a fresh core-migrated PG17 database containing LITERALLY ZERO Layer 3
		// business tables (no DROP TABLE hack — core migrations themselves create 0 L3 tables!).
		t.Run("ZeroL3Tables_DeleteSpaceAndReconcilePlaceholderPersonalSpace", func(t *testing.T) {
			ctx := context.Background()
			purePool, _ := bkCreateTempPGDB(t, baseDSN, "fdbase_pure_l1")
			runBareKernelCoreMigrations(t, ctx, purePool)

			// Assert core migrations themselves created 0 of the 18 L3 tables (zero DROP TABLE needed).
			for _, tbl := range []string{
				"space_folders", "space_files", "space_file_versions", "share_links", "document_chunks",
				"kb_doc_governance", "kb_taxonomy_terms", "kb_file_tags", "kb_acl_policies", "kb_acl_entries", "space_file_fts", "kb_knowledge_gaps",
				"im_channels", "conversations", "conversation_participants", "agent_runs", "conversation_messages",
				"tables", "table_fields", "table_views", "table_records", "table_record_revisions",
				"table_record_links", "table_sequences", "table_staged_batches",
			} {
				var reg *string
				if err := purePool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+tbl).Scan(&reg); err != nil {
					t.Fatalf("probe pure-L1 table %s: %v", tbl, err)
				}
				if reg != nil && *reg != "" {
					t.Fatalf("core migrations leaked L3 table public.%s in pure-L1 DB", tbl)
				}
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

			// 2. ReconcilePlaceholderPersonalSpace MUST delete the seeded empty placeholder 'personal'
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

		// 4. Multi-protocol prefixes (/gateway/anthropic/v1 & /gateway/gemini/v1beta) + forbidden path rejection.
		var anthropicHits, geminiHits atomic.Int64
		anthropicUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			anthropicHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":          "msg_bk_01",
				"type":        "message",
				"role":        "assistant",
				"model":       "claude-bk-mock",
				"stop_reason": "end_turn",
				"content":     []any{map[string]any{"type": "text", "text": "ok-from-anthropic"}},
				"usage":       map[string]any{"input_tokens": 8, "output_tokens": 4},
			})
		}))
		t.Cleanup(anthropicUpstream.Close)

		geminiUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			geminiHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"candidates": []any{map[string]any{
					"content": map[string]any{
						"role":  "model",
						"parts": []any{map[string]any{"text": "ok-from-gemini"}},
					},
					"finishReason": "STOP",
				}},
				"usageMetadata": map[string]any{
					"promptTokenCount":     6,
					"candidatesTokenCount": 3,
					"totalTokenCount":      9,
				},
			})
		}))
		t.Cleanup(geminiUpstream.Close)

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, map[string]any{
			"slug":     "anthropic-mock",
			"name":     "Anthropic Mock Provider",
			"protocol": gateway.ProtocolAnthropic,
			"base_url": anthropicUpstream.URL + "/v1",
			"api_key":  "sk-ant-mock-key",
			"is_local": false,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create anthropic-mock provider expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var anthroProv gateway.Provider
		_ = json.Unmarshal(raw, &anthroProv)

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/providers", ownerCookie, "", nil, map[string]any{
			"slug":     "gemini-mock",
			"name":     "Gemini Mock Provider",
			"protocol": gateway.ProtocolGemini,
			"base_url": geminiUpstream.URL + "/v1beta",
			"api_key":  "AIza-gemini-mock-key",
			"is_local": false,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create gemini-mock provider expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var gemProv gateway.Provider
		_ = json.Unmarshal(raw, &gemProv)

		for _, aliasBody := range []map[string]any{
			{"alias": "anthropic-chat", "provider_id": anthroProv.ID, "upstream_model": "claude-bk-mock"},
			{"alias": "gemini-chat", "provider_id": gemProv.ID, "upstream_model": "gemini-2.5-flash"},
		} {
			r, b := bkDoJSON(t, http.MethodPut, env.ts.URL+"/api/v1/gateway/aliases", ownerCookie, "", nil, aliasBody)
			if r.StatusCode != http.StatusOK {
				t.Fatalf("upsert alias %v expected 200, got %d: %s", aliasBody["alias"], r.StatusCode, b)
			}
		}

		// Issue fresh Space A RunToken for Anthropic, Gemini, and forbidden-route tests.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/runtokens", aliceCookie, "", nil, map[string]any{
			"space_slug": "space-alpha",
			"scopes":     []string{"llm:chat"},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("issue multi-proto RunToken expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var rtMulti struct {
			Token string `json:"token"`
		}
		_ = json.Unmarshal(raw, &rtMulti)

		// Anthropic native prefix (/gateway/anthropic/v1/messages)
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+gateway.AnthropicGatewayPrefix+"/messages", nil, "", map[string]string{
			"x-api-key": rtMulti.Token,
		}, map[string]any{
			"model":      "anthropic-chat",
			"max_tokens": 128,
			"messages":   []any{map[string]any{"role": "user", "content": "hi"}},
		})
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ok-from-anthropic") || anthropicHits.Load() != 1 {
			t.Fatalf("Anthropic prefix expected 200 + ok-from-anthropic (hits=%d), got %d: %s", anthropicHits.Load(), resp.StatusCode, raw)
		}

		// Gemini native prefix (/gateway/gemini/v1beta/models/gemini-chat:generateContent)
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+gateway.GeminiGatewayPrefix+"/models/gemini-chat:generateContent", nil, "", map[string]string{
			"x-goog-api-key": rtMulti.Token,
		}, map[string]any{
			"contents": []any{map[string]any{
				"role":  "user",
				"parts": []any{map[string]any{"text": "hi"}},
			}},
		})
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "ok-from-gemini") || geminiHits.Load() != 1 {
			t.Fatalf("Gemini prefix expected 200 + ok-from-gemini (hits=%d), got %d: %s", geminiHits.Load(), resp.StatusCode, raw)
		}

		// Forbidden gateway methods, management endpoints, and path traversals MUST be blocked (403/404, 0 upstream hits).
		cBefore, aBefore, gBefore := cloudHits.Load(), anthropicHits.Load(), geminiHits.Load()
		for _, tc := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodGet, gateway.OpenAIGatewayPrefix + "/organization/api_keys", nil},
			{http.MethodDelete, gateway.OpenAIGatewayPrefix + "/files/file-123", nil},
			{http.MethodPost, gateway.OpenAIGatewayPrefix + "/%2e%2e/organization/api_keys", cloudReq},
			{http.MethodGet, gateway.AnthropicGatewayPrefix + "/models", nil},
			{http.MethodPost, gateway.GeminiGatewayPrefix + "/models/gemini-chat/..:generateContent", map[string]any{}},
		} {
			r, b := bkDoJSON(t, tc.method, env.ts.URL+tc.path, nil, rtMulti.Token, nil, tc.body)
			if r.StatusCode != http.StatusForbidden && r.StatusCode != http.StatusNotFound {
				t.Errorf("forbidden gateway path %s %s expected 403/404, got %d: %s", tc.method, tc.path, r.StatusCode, b)
			}
		}
		if cloudHits.Load() != cBefore || anthropicHits.Load() != aBefore || geminiHits.Load() != gBefore {
			t.Fatalf("SECURITY BUG: forbidden gateway path contacted upstream (cloud=%d/%d anthro=%d/%d gemini=%d/%d)",
				cloudHits.Load(), cBefore, anthropicHits.Load(), aBefore, geminiHits.Load(), gBefore)
		}

		// 5. Gateway budget circuit-breaker (including sub-cent accumulation) -> 429 ErrCodeQuotaExceeded.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/spaces", ownerCookie, "", nil, map[string]any{
			"slug":         "space-budget-cap",
			"name":         "Budget Cap Space",
			"kind":         "department",
			"model_policy": "any",
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create space-budget-cap expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var budgetSpace storage.Space
		_ = json.Unmarshal(raw, &budgetSpace)

		// Set monthly_budget_cents = 1 (10,000 micros) and record 3 sub-cent calls of 4,000 micros each
		// (each rounds to 0 cents individually, but sum = 12,000 micros >= 10,000 micros).
		if _, err := env.pool.Exec(context.Background(), `UPDATE spaces SET monthly_budget_cents = 1 WHERE id = $1::uuid`, budgetSpace.ID); err != nil {
			t.Fatalf("set monthly_budget_cents=1: %v", err)
		}
		micros4k := int64(4_000)
		for i := 0; i < 3; i++ {
			if err := env.gwStore.RecordUsage(context.Background(), gateway.UsageRecord{
				OrgID:            orgID,
				SpaceID:          budgetSpace.ID,
				ProviderID:       cloudProv.ID,
				Model:            "gpt-cloud-mock",
				OriginalCurrency: "USD",
				CostMicros:       &micros4k,
			}); err != nil {
				t.Fatalf("RecordUsage sub-cent #%d: %v", i, err)
			}
		}

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gateway/runtokens", ownerCookie, "", nil, map[string]any{
			"space_slug": "space-budget-cap",
			"scopes":     []string{"llm:chat"},
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("issue budget-cap RunToken expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var rtBudget struct {
			Token string `json:"token"`
		}
		_ = json.Unmarshal(raw, &rtBudget)

		hitsBeforeBudget := cloudHits.Load()
		resp, raw = bkDoJSON(t, http.MethodPost, chatURL, nil, rtBudget.Token, nil, cloudReq)
		if (resp.StatusCode != http.StatusPaymentRequired && resp.StatusCode != http.StatusTooManyRequests) || !strings.Contains(string(raw), gateway.ErrCodeQuotaExceeded) {
			t.Fatalf("sub-cent budget circuit-breaker expected 402/429 %s, got %d: %s", gateway.ErrCodeQuotaExceeded, resp.StatusCode, raw)
		}
		if cloudHits.Load() != hitsBeforeBudget {
			t.Fatalf("SECURITY BUG: over-budget request reached cloud upstream!")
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

		// Immutability check: audit_logs exposes NO DELETE/PUT/PATCH HTTP endpoints.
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

		// DB-level audit_logs immutability: PostgreSQL trigger MUST block UPDATE, DELETE, and TRUNCATE (SQLSTATE 42501).
		ctx := context.Background()
		var auditRowID int64
		var auditOrgID string
		if err := env.pool.QueryRow(ctx, `SELECT id, org_id::text FROM audit_logs ORDER BY id ASC LIMIT 1`).Scan(&auditRowID, &auditOrgID); err != nil {
			t.Fatalf("lookup audit_logs row for DB immutability check: %v", err)
		}
		assertDBImmutable := func(op string, err error) {
			t.Helper()
			if err == nil {
				t.Fatalf("SECURITY VIOLATION: %s succeeded on audit_logs; DB trigger must reject it", op)
			}
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) || pgErr.Code != "42501" {
				t.Fatalf("%s expected SQLSTATE 42501 (insufficient_privilege), got %v", op, err)
			}
		}
		_, err := env.pool.Exec(ctx, `UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, auditRowID)
		assertDBImmutable("UPDATE audit_logs", err)
		_, err = env.pool.Exec(ctx, `DELETE FROM audit_logs WHERE id = $1`, auditRowID)
		assertDBImmutable("DELETE audit_logs", err)
		_, err = env.pool.Exec(ctx, `TRUNCATE TABLE audit_logs`)
		assertDBImmutable("TRUNCATE audit_logs", err)

		// Verify tamper-evident audit hash chain integrity across all recorded bare-kernel events.
		chainRes, err := coreops.VerifyAuditChain(ctx, env.pool, auditOrgID)
		if err != nil || !chainRes.Valid || chainRes.CheckedEntries == 0 {
			t.Fatalf("VerifyAuditChain failed on bare kernel: res=%+v err=%v", chainRes, err)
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

	// -------------------------------------------------------------------------
	// 9. Core Ops (GDPR DSAR Export/Erase, SupportBundle, Backup, Dashboard) on 0-L3-Table DB
	// -------------------------------------------------------------------------
	t.Run("09_CoreOpsOnZeroL3TablesDB", func(t *testing.T) {
		// 1. Dashboard endpoints operate cleanly with 0 L3 collectors and 0 L3 tables.
		for _, dashPath := range []string{
			"/api/v1/dashboard/dual-ledger?days=7",
			"/api/v1/dashboard/overview?days=7",
			"/api/v1/dashboard/governance-health?days=7",
		} {
			resp, raw := bkDoJSON(t, http.MethodGet, env.ts.URL+dashPath, ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET %s on 0-L3-table DB expected 200, got %d: %s", dashPath, resp.StatusCode, raw)
			}
		}

		// 2. GDPR DSAR Export & Erase via real HTTP endpoints on 0-L3-table DB.
		resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/users", ownerCookie, "", nil, map[string]any{
			"username":     "dsar_subject",
			"email":        "dsar.subject@seal.test",
			"display_name": "DSAR Subject",
			"role":         "member",
			"password":     "DsarStrongPass!2026",
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create dsar_subject expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var dsarUser auth.User
		_ = json.Unmarshal(raw, &dsarUser)

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gdpr/dsar/export", ownerCookie, "", nil, map[string]any{
			"user_id": dsarUser.ID,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/v1/gdpr/dsar/export on 0-L3-table DB expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var dsarExp coreops.DSARExport
		if err := json.Unmarshal(raw, &dsarExp); err != nil || dsarExp.SubjectID != dsarUser.ID {
			t.Fatalf("unexpected DSAR export: err=%v body=%s", err, raw)
		}
		if strings.Contains(string(raw), "DsarStrongPass!2026") {
			t.Fatalf("SECURITY LEAK: raw password leaked in DSAR export")
		}

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/gdpr/dsar/erase", ownerCookie, "", nil, map[string]any{
			"user_id": dsarUser.ID,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /api/v1/gdpr/dsar/erase on 0-L3-table DB expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var dsarCert coreops.DSAREraseCertificate
		if err := json.Unmarshal(raw, &dsarCert); err != nil || dsarCert.TargetUserID != dsarUser.ID {
			t.Fatalf("unexpected DSAR erase certificate: err=%v body=%s", err, raw)
		}

		// 3. SupportBundle ZIP via real HTTP endpoint on 0-L3-table DB: valid ZIP + zero secret leaks.
		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/ops/support-bundle", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/ops/support-bundle on 0-L3-table DB expected 200, got %d: %s", resp.StatusCode, raw)
		}
		zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if err != nil || len(zr.File) == 0 {
			t.Fatalf("invalid support bundle zip: files=%d err=%v", len(zr.File), err)
		}
		for _, f := range zr.File {
			rc, oErr := f.Open()
			if oErr != nil {
				t.Fatalf("open support bundle entry %s: %v", f.Name, oErr)
			}
			entryBytes, _ := io.ReadAll(rc)
			_ = rc.Close()
			text := string(entryBytes)
			if strings.Contains(text, gwSecret) || strings.Contains(text, oidcSecret) {
				t.Fatalf("SECURITY LEAK: secret leaked into support bundle entry %s", f.Name)
			}
		}

		// 4. Backup create -> list -> verify -> dry-run-restore via real HTTP endpoints on 0-L3-table DB.
		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/ops/backups", ownerCookie, "", nil, map[string]any{
			"label": "bare-kernel-seal",
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("POST /api/v1/ops/backups expected 201, got %d: %s", resp.StatusCode, raw)
		}
		var backupRec coreops.BackupRecord
		if err := json.Unmarshal(raw, &backupRec); err != nil || backupRec.ID == "" || backupRec.SHA256 == "" {
			t.Fatalf("unexpected backup record: err=%v body=%s", err, raw)
		}

		resp, raw = bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/ops/backups", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), backupRec.ID) {
			t.Fatalf("GET /api/v1/ops/backups missing %s: %d %s", backupRec.ID, resp.StatusCode, raw)
		}

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/ops/backups/"+backupRec.ID+"/verify", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /verify expected 200, got %d: %s", resp.StatusCode, raw)
		}
		var verifyRes coreops.BackupVerifyResult
		if err := json.Unmarshal(raw, &verifyRes); err != nil || !verifyRes.Valid || !verifyRes.SHA256Match {
			t.Fatalf("backup verify failed: %+v", verifyRes)
		}

		resp, raw = bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/ops/backups/"+backupRec.ID+"/dry-run-restore", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"compatible":true`) {
			t.Fatalf("backup dry-run-restore expected compatible=true, got %d: %s", resp.StatusCode, raw)
		}
	})

	// -------------------------------------------------------------------------
	// 10. netsec SSRF Rejection (AllowPrivateLAN=false across Gateway, OIDC, BlobStore, Updater)
	// -------------------------------------------------------------------------
	t.Run("10_NetsecSSRFProtection", func(t *testing.T) {
		ctx := context.Background()

		// Redirect trap targeting cloud IMDS (169.254.169.254).
		redirectToIMDS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		}))
		t.Cleanup(redirectToIMDS.Close)

		// 1. Core netsec policy blocks IMDS, loopback, RFC1918, NAT64, and cross-origin redirect.
		strictPolicy := netsec.PolicyForProvider(false, false)
		for _, ipStr := range []string{"169.254.169.254", "127.0.0.1", "10.0.0.1", "192.168.1.5", "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1"} {
			if err := strictPolicy.ValidateAddr(netip.MustParseAddr(ipStr)); !errors.Is(err, netsec.ErrSSRFBlocked) {
				t.Errorf("strict netsec Policy must block %s with ErrSSRFBlocked, got %v", ipStr, err)
			}
		}
		strictClient := netsec.NewSafeHTTPClient(strictPolicy, 2*time.Second)
		if resp, err := strictClient.Get(redirectToIMDS.URL); !errors.Is(err, netsec.ErrSSRFBlocked) {
			if resp != nil {
				_ = resp.Body.Close()
			}
			t.Fatalf("strict netsec HTTP client must block loopback/redirect target, got err=%v", err)
		}

		// 2. Gateway handler with AllowPrivateLAN=false rejects IMDS/loopback/NAT64 probes and proxy egress.
		strictGWRouter, _ := server.NewRouter(server.ShellConfig{
			Config: config.Config{Profile: config.ProfileMinimal, DataDir: env.dataDir, GatewayAllowPrivateLAN: false},
			Store:  env.store,
			Auth:   env.authSvc,
		}, &apigateway.Handler{
			Auth:            env.authSvc,
			Store:           env.store,
			Gateway:         env.gwStore,
			RunTokens:       env.runTokens,
			Audit:           env.auditSvc,
			AllowPrivateLAN: false,
		})
		strictGWServer := httptest.NewServer(strictGWRouter)
		t.Cleanup(strictGWServer.Close)

		for _, evilURL := range []string{
			"http://169.254.169.254/latest/meta-data/v1",
			"http://127.0.0.1:9999/v1",
			"http://[64:ff9b::a9fe:a9fe]/v1",
			redirectToIMDS.URL + "/v1",
		} {
			r, b := bkDoJSON(t, http.MethodPost, strictGWServer.URL+"/api/v1/gateway/providers/probe", ownerCookie, "", nil, map[string]any{
				"protocol": "openai",
				"base_url": evilURL,
				"model":    "gpt-4.1",
				"is_local": false,
			})
			if r.StatusCode == http.StatusOK && strings.Contains(string(b), `"ok":true`) {
				t.Fatalf("SECURITY BUG: strict Gateway (AllowPrivateLAN=false) probed SSRF target %s: %s", evilURL, b)
			}
		}

		// 3. OIDC default service (without AllowLoopback) rejects IMDS, NAT64, loopback, and 302 -> IMDS.
		strictOIDC := auth.NewOIDCService(nil, nil, nil)
		for _, evilIssuer := range []string{
			"http://169.254.169.254",
			"http://[64:ff9b::a9fe:a9fe]",
			redirectToIMDS.URL,
		} {
			if _, err := strictOIDC.Discover(ctx, evilIssuer); err == nil ||
				(!errors.Is(err, netsec.ErrSSRFBlocked) && !errors.Is(err, netsec.ErrCrossOriginRedirect)) {
				t.Fatalf("strict OIDC Discover(%s) expected netsec SSRF/redirect error, got %v", evilIssuer, err)
			}
		}

		// 4. BlobStore (S3) rejects IMDS, loopback (default), private LAN (default), and non-HTTP schemes.
		for _, evilS3 := range []string{
			"http://169.254.169.254",
			"http://metadata.google.internal",
			"http://127.0.0.1:9000",
			"http://10.0.0.5:9000",
			"file:///etc/passwd",
		} {
			if _, err := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
				Endpoint:        evilS3,
				Bucket:          "fdbase",
				AccessKeyID:     "ak",
				SecretAccessKey: "sk",
			}); err == nil {
				t.Fatalf("SECURITY BUG: NewS3BlobStore accepted SSRF/forbidden endpoint %s", evilS3)
			}
		}

		// 5. Updater HTTPFetcher rejects IMDS, NAT64, loopback, and 302 -> IMDS.
		for _, evilManifest := range []string{
			"http://169.254.169.254/manifest.json",
			"http://[64:ff9b::a9fe:a9fe]/manifest.json",
			redirectToIMDS.URL + "/manifest.json",
		} {
			fetcher := updater.NewHTTPFetcher(updater.HTTPFetcherConfig{
				PrimaryURL:      evilManifest,
				DisableFallback: true,
				Timeout:         2 * time.Second,
			})
			if _, err := fetcher.Fetch(ctx, ""); err == nil ||
				(!errors.Is(err, netsec.ErrSSRFBlocked) &&
					!errors.Is(err, netsec.ErrCrossOriginRedirect) &&
					!strings.Contains(strings.ToLower(err.Error()), "ssrf") &&
					!strings.Contains(strings.ToLower(err.Error()), "redirect")) {
				t.Fatalf("Updater HTTPFetcher(%s) expected netsec SSRF/redirect block, got %v", evilManifest, err)
			}
		}
	})

	// -------------------------------------------------------------------------
	// 11. Core L1 Primitives: Dual-DSN, os.Root, BlobStore, Ed25519 Updater, Cordis LIFO, Dual-UID
	// -------------------------------------------------------------------------
	t.Run("11_CoreL1PrimitivesAndCordisLIFO", func(t *testing.T) {
		ctx := context.Background()

		// 1. Dual-DSN platform/db.NewManager (PgBouncer QueryExecModeCacheDescribe on Pooled, CacheStatement on Direct).
		t.Run("DualDSN_PgBouncerExecMode", func(t *testing.T) {
			sep := "?"
			if strings.Contains(env.dbDSN, "?") {
				sep = "&"
			}
			pooledDSN := env.dbDSN + sep + "application_name=bk_pooled"
			directDSN := env.dbDSN + sep + "application_name=bk_direct"

			mgr, err := platformdb.NewManager(ctx, platformdb.Config{
				PooledURL: pooledDSN,
				DirectURL: directDSN,
			})
			if err != nil {
				t.Fatalf("platformdb.NewManager(split): %v", err)
			}
			defer mgr.Close()

			if !mgr.IsSplit() || mgr.Pooled() == mgr.Direct() {
				t.Fatalf("expected split Dual-DSN pools")
			}
			if got := mgr.Pooled().Config().ConnConfig.DefaultQueryExecMode; got != pgx.QueryExecModeCacheDescribe {
				t.Fatalf("split Pooled() DefaultQueryExecMode = %v, want QueryExecModeCacheDescribe (PgBouncer transaction-pool safe)", got)
			}
			if got := mgr.Direct().Config().ConnConfig.DefaultQueryExecMode; got != pgx.QueryExecModeCacheStatement {
				t.Fatalf("split Direct() DefaultQueryExecMode = %v, want QueryExecModeCacheStatement", got)
			}
			if err := mgr.Pooled().Ping(ctx); err != nil {
				t.Fatalf("Pooled().Ping failed: %v", err)
			}
			if err := mgr.Direct().Ping(ctx); err != nil {
				t.Fatalf("Direct().Ping failed: %v", err)
			}
		})

		// 2. os.Root symlink & path-traversal sandbox on live bare kernel HTTP endpoints.
		t.Run("OSRoot_SymlinkAndTraversalRejection", func(t *testing.T) {
			outsideSecret := filepath.Join(t.TempDir(), "host-secret.txt")
			if err := os.WriteFile(outsideSecret, []byte("BARE_KERNEL_OUTSIDE_SECRET_999"), 0o600); err != nil {
				t.Fatalf("write outside secret: %v", err)
			}
			relCacheDir := filepath.Join(env.dataDir, "cache", "updates", "desktop")
			if err := os.MkdirAll(relCacheDir, 0o750); err != nil {
				t.Fatalf("mkdir desktop releases cache: %v", err)
			}
			if err := os.Symlink(outsideSecret, filepath.Join(relCacheDir, "latest-mac.yml")); err != nil {
				t.Fatalf("create escaping release symlink: %v", err)
			}
			if err := os.WriteFile(filepath.Join(relCacheDir, "latest.yml"), []byte("version: 0.5.0\n"), 0o644); err != nil {
				t.Fatalf("write regular latest.yml: %v", err)
			}
			if err := os.Symlink(outsideSecret, filepath.Join(env.webDistDir, "provider-icons", "evil.svg")); err != nil {
				t.Fatalf("create escaping icon symlink: %v", err)
			}

			for _, evilPath := range []string{
				"/api/v1/desktop/releases/latest-mac.yml",
				"/api/v1/desktop/releases/..%2f.master.key",
				"/provider-icons/evil.svg",
			} {
				r, b := bkDoJSON(t, http.MethodGet, env.ts.URL+evilPath, nil, "", nil, nil)
				if r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusBadRequest {
					t.Errorf("os.Root escape check %s expected 400/404, got %d: %s", evilPath, r.StatusCode, b)
				}
				if strings.Contains(string(b), "BARE_KERNEL_OUTSIDE_SECRET_999") {
					t.Fatalf("SECURITY BUG: os.Root escape leaked outside file on %s", evilPath)
				}
			}

			// Regular artifacts inside sandboxed roots still serve cleanly.
			r, b := bkDoJSON(t, http.MethodGet, env.ts.URL+"/api/v1/desktop/releases/latest.yml", nil, "", nil, nil)
			if r.StatusCode != http.StatusOK || !strings.Contains(string(b), "version: 0.5.0") {
				t.Fatalf("regular desktop release artifact failed: %d %s", r.StatusCode, b)
			}
			r, b = bkDoJSON(t, http.MethodGet, env.ts.URL+"/provider-icons/openai.svg", nil, "", nil, nil)
			if r.StatusCode != http.StatusOK || !strings.Contains(string(b), "openai-ok") {
				t.Fatalf("regular provider icon failed: %d %s", r.StatusCode, b)
			}
		})

		// 3. BlobStore contract: LocalCAS round-trip + traversal rejection, and S3 contract round-trip.
		t.Run("BlobStore_LocalCASAndS3Contract", func(t *testing.T) {
			cas, err := drivers.NewLocalCASBlobStore(filepath.Join(env.dataDir, "blobs"))
			if err != nil {
				t.Fatalf("NewLocalCASBlobStore: %v", err)
			}
			defer cas.Close()
			if err := cas.EnsureReady(ctx); err != nil {
				t.Fatalf("LocalCAS.EnsureReady: %v", err)
			}
			key := drivers.CASBlobKey("org-seal", "deadbeef01234567")
			payload := []byte("0123456789-bare-kernel-cas-blob")
			if _, err := cas.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "text/plain"); err != nil {
				t.Fatalf("LocalCAS.Put: %v", err)
			}
			rc, _, err := cas.Get(ctx, key)
			if err != nil {
				t.Fatalf("LocalCAS.Get: %v", err)
			}
			got, _ := io.ReadAll(rc)
			_ = rc.Close()
			if !bytes.Equal(got, payload) {
				t.Fatalf("LocalCAS.Get mismatch: got %q want %q", got, payload)
			}
			rngRC, _, err := cas.GetRange(ctx, key, 2, 5)
			if err != nil {
				t.Fatalf("LocalCAS.GetRange: %v", err)
			}
			rngBytes, _ := io.ReadAll(rngRC)
			_ = rngRC.Close()
			if string(rngBytes) != "23456" {
				t.Fatalf("LocalCAS.GetRange = %q, want 23456", rngBytes)
			}
			if _, err := cas.Put(ctx, "../escape.bin", bytes.NewReader([]byte("x")), 1, "application/octet-stream"); !errors.Is(err, drivers.ErrInvalidPath) {
				t.Fatalf("LocalCAS traversal expected ErrInvalidPath, got %v", err)
			}
			if err := cas.Delete(ctx, key); err != nil {
				t.Fatalf("LocalCAS.Delete: %v", err)
			}
			if _, err := cas.Stat(ctx, key); !errors.Is(err, drivers.ErrBlobNotFound) {
				t.Fatalf("LocalCAS.Stat after delete expected ErrBlobNotFound, got %v", err)
			}

			// Minimal in-process S3 mock verifying S3BlobStore Put/Stat/Get/PresignGet/Delete contract.
			var s3Mu sync.Mutex
			s3Objs := map[string][]byte{}
			mockS3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				trimmed := strings.TrimPrefix(r.URL.Path, "/")
				if trimmed == "bk-bucket" || trimmed == "bk-bucket/" {
					w.WriteHeader(http.StatusOK)
					return
				}
				objKey := strings.TrimPrefix(trimmed, "bk-bucket/")
				s3Mu.Lock()
				defer s3Mu.Unlock()
				switch r.Method {
				case http.MethodPut:
					b, _ := io.ReadAll(r.Body)
					s3Objs[objKey] = b
					w.Header().Set("ETag", `"bk-etag"`)
					w.WriteHeader(http.StatusOK)
				case http.MethodHead:
					b, ok := s3Objs[objKey]
					if !ok {
						http.NotFound(w, r)
						return
					}
					w.Header().Set("Content-Length", fmt.Sprintf("%d", len(b)))
					w.WriteHeader(http.StatusOK)
				case http.MethodGet:
					b, ok := s3Objs[objKey]
					if !ok {
						http.NotFound(w, r)
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(b)
				case http.MethodDelete:
					delete(s3Objs, objKey)
					w.WriteHeader(http.StatusNoContent)
				}
			}))
			t.Cleanup(mockS3.Close)

			s3Store, err := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
				Endpoint:        mockS3.URL,
				PublicEndpoint:  mockS3.URL,
				Bucket:          "bk-bucket",
				AccessKeyID:     "bk-ak",
				SecretAccessKey: "bk-sk",
				AllowLoopback:   true,
			})
			if err != nil {
				t.Fatalf("NewS3BlobStore: %v", err)
			}
			s3Key := drivers.CASBlobKey("org-seal", "cafebabe01234567")
			s3Data := []byte("s3-bare-kernel-payload")
			if _, err := s3Store.Put(ctx, s3Key, bytes.NewReader(s3Data), int64(len(s3Data)), "text/plain"); err != nil {
				t.Fatalf("S3.Put: %v", err)
			}
			if _, err := s3Store.Stat(ctx, s3Key); err != nil {
				t.Fatalf("S3.Stat: %v", err)
			}
			s3RC, _, err := s3Store.Get(ctx, s3Key)
			if err != nil {
				t.Fatalf("S3.Get: %v", err)
			}
			gotS3, _ := io.ReadAll(s3RC)
			_ = s3RC.Close()
			if !bytes.Equal(gotS3, s3Data) {
				t.Fatalf("S3.Get mismatch: got %q want %q", gotS3, s3Data)
			}
			presigned, err := s3Store.PresignGet(ctx, s3Key, time.Minute)
			if err != nil || !strings.Contains(presigned, "X-Amz-Signature=") {
				t.Fatalf("S3.PresignGet failed: url=%q err=%v", presigned, err)
			}
			if err := s3Store.Delete(ctx, s3Key); err != nil {
				t.Fatalf("S3.Delete: %v", err)
			}
		})

		// 4. Ed25519 Updater verification via real /api/v1/system/update* endpoints (valid, tamper, downgrade, offline).
		t.Run("Ed25519Updater_VerifyTamperAndDowngradeRejection", func(t *testing.T) {
			signManifest := func(seq uint64, ver string) ([]byte, []byte) {
				m := updater.Manifest{
					SchemaVersion: updater.ManifestSchemaVersionV1,
					Seq:           seq,
					SigningKeyID:  env.updateCert.KeyID,
					PublishedAt:   env.updateNow.Add(-time.Hour),
					ExpiresAt:     env.updateNow.Add(48 * time.Hour),
					Channels:      map[string]updater.ChannelInfo{"stable": {Latest: ver}},
					Releases: map[string]updater.ReleaseInfo{
						ver: {Version: ver, Channel: "stable", MigrationRisk: updater.MigrationRiskSafe},
					},
				}
				mBytes, err := json.Marshal(m)
				if err != nil {
					t.Fatalf("marshal manifest: %v", err)
				}
				sigBytes, err := updater.SignManifest(mBytes, env.updateRelPriv, env.updateCert, env.updateNow)
				if err != nil {
					t.Fatalf("SignManifest: %v", err)
				}
				return mBytes, sigBytes
			}

			// 4a. Valid Ed25519-signed manifest (seq=10, v0.5.0) succeeds via HTTP /api/v1/system/update/check.
			m10, sig10 := signManifest(10, "0.5.0")
			env.updateFetcher.setResult(&updater.FetchResult{
				ManifestBytes: m10,
				SigBytes:      sig10,
				ETag:          `"bk-seq-10"`,
				SourceURL:     "https://fdbase.com/releases/manifest.json",
				FetchedAt:     env.updateNow,
			}, nil)
			resp, raw := bkDoJSON(t, http.MethodPost, env.ts.URL+"/api/v1/system/update/check", ownerCookie, "", nil, nil)
			if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"0.5.0"`) {
				t.Fatalf("valid Ed25519 update check expected 200 with 0.5.0, got %d: %s", resp.StatusCode, raw)
			}

			advanceUpdateClock := func(d time.Duration) time.Time {
				env.updateClockMu.Lock()
				defer env.updateClockMu.Unlock()
				env.updateNow = env.updateNow.Add(d)
				return env.updateNow
			}

			// 4b. Tampered manifest bytes with original signature MUST be rejected with ErrInvalidSignature.
			tampered := append([]byte(nil), m10...)
			tampered = bytes.Replace(tampered, []byte("0.5.0"), []byte("9.9.9"), 1)
			t2 := advanceUpdateClock(2 * time.Minute)
			env.updateFetcher.setResult(&updater.FetchResult{
				ManifestBytes: tampered,
				SigBytes:      sig10,
				ETag:          `"bk-tampered"`,
				SourceURL:     "https://fdbase.com/releases/manifest.json",
				FetchedAt:     t2,
			}, nil)
			if _, err := env.updateSvc.CheckNow(ctx); !errors.Is(err, updater.ErrInvalidSignature) {
				t.Fatalf("SECURITY BUG: tampered manifest expected ErrInvalidSignature, got %v", err)
			}

			// 4c. Validly signed downgrade/rollback manifest (seq=5 < 10) MUST be rejected with ErrRollbackDetected.
			m5, sig5 := signManifest(5, "0.4.0")
			t3 := advanceUpdateClock(2 * time.Minute)
			env.updateFetcher.setResult(&updater.FetchResult{
				ManifestBytes: m5,
				SigBytes:      sig5,
				ETag:          `"bk-seq-5"`,
				SourceURL:     "https://fdbase.com/releases/manifest.json",
				FetchedAt:     t3,
			}, nil)
			if _, err := env.updateSvc.CheckNow(ctx); !errors.Is(err, updater.ErrRollbackDetected) {
				t.Fatalf("SECURITY BUG: rollback manifest (seq=5 < 10) expected ErrRollbackDetected, got %v", err)
			}

			// 4d. Offline mode strictly returns NoopFetcher (zero network I/O).
			if _, err := updater.NewFetcher(true, updater.HTTPFetcherConfig{}).Fetch(ctx, ""); !errors.Is(err, updater.ErrOfflineMode) {
				t.Fatalf("offline fetcher expected ErrOfflineMode, got %v", err)
			}
		})

		// 5. Cordis Scope.MountRoute HTTP auth + LIFO unmount (401 -> 403 CSRF -> 200 -> LIFO Dispose -> 404).
		t.Run("CordisScope_HTTPAuthAndLIFOUnmount", func(t *testing.T) {
			scope := env.container.RootScope().Fork("plugin:bk-lifo", extsdk.ScopeLevelHost)
			var disposeOrder []string
			scope.Defer(func(context.Context) error {
				disposeOrder = append(disposeOrder, "first")
				return nil
			})
			scope.Defer(func(context.Context) error {
				disposeOrder = append(disposeOrder, "second")
				return nil
			})
			scope.MountRoute("/api/v1/ext/routes/bk-lifo", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				p, ok := auth.PrincipalFromContext(r.Context())
				if !ok {
					http.Error(w, "missing principal", http.StatusInternalServerError)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "role": p.User.Role})
			}))

			routeURL := env.ts.URL + "/api/v1/ext/routes/bk-lifo/ping"

			// 401 unauthenticated
			r, _ := bkDoJSON(t, http.MethodGet, routeURL, nil, "", nil, nil)
			if r.StatusCode != http.StatusUnauthorized {
				t.Fatalf("unauthenticated Cordis route expected 401, got %d", r.StatusCode)
			}
			// 403 cross-origin CSRF cookie POST
			r, _ = bkDoJSON(t, http.MethodPost, routeURL, ownerCookie, "", map[string]string{"Origin": "https://evil.example"}, map[string]any{"x": 1})
			if r.StatusCode != http.StatusForbidden {
				t.Fatalf("cross-origin Cordis route POST expected 403, got %d", r.StatusCode)
			}
			// 200 authenticated GET with principal
			r, b := bkDoJSON(t, http.MethodGet, routeURL, ownerCookie, "", nil, nil)
			if r.StatusCode != http.StatusOK || !strings.Contains(string(b), `"owner"`) {
				t.Fatalf("authenticated Cordis route expected 200 owner, got %d: %s", r.StatusCode, b)
			}

			// Dispose executes Defer callbacks in strict LIFO order and immediately unmounts route to 404.
			if err := scope.Dispose(ctx); err != nil {
				t.Fatalf("scope.Dispose: %v", err)
			}
			if strings.Join(disposeOrder, ",") != "second,first" {
				t.Fatalf("Cordis Scope.Dispose LIFO violation: got %v, want [second first]", disposeOrder)
			}
			r, _ = bkDoJSON(t, http.MethodGet, routeURL, ownerCookie, "", nil, nil)
			if r.StatusCode != http.StatusNotFound {
				t.Fatalf("Cordis route after Dispose expected 404, got %d", r.StatusCode)
			}
		})

		// 6. Dual-UID (10001/10002) permission & fail-closed invariants.
		t.Run("DualUID_PermissionAndFailClosedInvariants", func(t *testing.T) {
			if config.DefaultAgentUID != 10002 || config.DefaultAgentGID != 10002 {
				t.Fatalf("unexpected default Agent UID/GID: %d/%d", config.DefaultAgentUID, config.DefaultAgentGID)
			}
			// Control-plane exclusive directories must have 0700 (zero group/world access for UID 10002).
			for _, exclDir := range []string{"blobs", "backups", "agents", "cache/blobs"} {
				info, err := os.Stat(filepath.Join(env.dataDir, exclDir))
				if err != nil {
					t.Fatalf("stat %s: %v", exclDir, err)
				}
				if perm := info.Mode().Perm(); perm&0o077 != 0 {
					t.Errorf("Dual-UID violation: control-plane dir %s perm=%04o leaks group/world bits", exclDir, perm)
				}
			}
			// Non-root ProcessRuntime with RequireDualUID=true must fail closed with ErrDualUIDViolation.
			if runtime.GOOS != "windows" && os.Geteuid() != 0 {
				rt := drivers.NewProcessRuntime(config.DefaultAgentUID, config.DefaultAgentGID)
				pCfg := drivers.DefaultProcessConfig("/bin/sh", []string{"-c", "echo hi"}, t.TempDir())
				pCfg.RequireDualUID = true
				if _, err := rt.Spawn(ctx, pCfg); !errors.Is(err, drivers.ErrDualUIDViolation) {
					t.Fatalf("RequireDualUID=true non-root expected ErrDualUIDViolation, got %v", err)
				}
			}
		})
	})

	// -------------------------------------------------------------------------
	// 12. fdbase-conformance host --profile core against running bare kernel
	// -------------------------------------------------------------------------
	t.Run("12_ConformanceHostCoreProfile", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()

		confBin := filepath.Join(t.TempDir(), "fdbase-conformance")
		buildCmd := exec.CommandContext(ctx, "go", "build", "-o", confBin, "../../cmd/fdbase-conformance")
		if out, err := buildCmd.CombinedOutput(); err != nil {
			t.Fatalf("go build cmd/fdbase-conformance failed: %v\n%s", err, string(out))
		}

		// 1. --profile core MUST PASS 100% against the running bare kernel.
		runCore := exec.CommandContext(ctx, confBin,
			"host",
			"--url", env.ts.URL,
			"--profile", "core",
			"--cookie", auth.SessionCookieName+"="+ownerCookie.Value,
			"--min-extensions", "0",
			"--json",
		)
		coreOut, coreErr := runCore.CombinedOutput()
		if coreErr != nil {
			t.Fatalf("fdbase-conformance host --profile core failed: %v\n%s", coreErr, string(coreOut))
		}
		var rep struct {
			Standard string         `json:"standard"`
			Passed   bool           `json:"passed"`
			Metadata map[string]any `json:"metadata"`
			Checks   []struct {
				ID     string `json:"id"`
				Status string `json:"status"`
				Detail string `json:"detail"`
			} `json:"checks"`
		}
		if err := json.Unmarshal(coreOut, &rep); err != nil {
			t.Fatalf("decode conformance core JSON report: %v\n%s", err, string(coreOut))
		}
		if !rep.Passed || rep.Standard != "FDBase Core Compatible" || rep.Metadata["profile"] != "core" {
			t.Fatalf("unexpected core conformance report: passed=%v standard=%q meta=%+v", rep.Passed, rep.Standard, rep.Metadata)
		}
		if len(rep.Checks) == 0 {
			t.Fatalf("expected non-empty conformance check list")
		}
		for _, chk := range rep.Checks {
			if !strings.EqualFold(chk.Status, "pass") {
				t.Errorf("core conformance check %s did not PASS: status=%s detail=%s", chk.ID, chk.Status, chk.Detail)
			}
		}

		// 2. --profile flagship MUST FAIL against the bare kernel (proving L3 routes like /api/v1/conversations are genuinely absent).
		runFlagship := exec.CommandContext(ctx, confBin,
			"host",
			"--url", env.ts.URL,
			"--profile", "flagship",
			"--cookie", auth.SessionCookieName+"="+ownerCookie.Value,
			"--min-extensions", "0",
			"--json",
		)
		flagshipOut, flagshipErr := runFlagship.CombinedOutput()
		if flagshipErr == nil {
			t.Fatalf("expected fdbase-conformance host --profile flagship to FAIL on bare kernel, but it passed:\n%s", string(flagshipOut))
		}
	})
}
