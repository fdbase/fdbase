// Package testkernel provides a reusable, sub-second Layer 1 + Layer 2 single-plugin TDD
// test host (docs/ARCHITECTURE.md §5.2). Every TestKernel boots an isolated temporary PG17
// database with ONLY Layer 1 core migrations (0001–0008, zero Layer 3 tables, zero pgvector),
// real Auth/RBAC/Space ACL, Vault, Gateway, Approvals, Ops, Cordis Container, DynamicRouter,
// and an httptest.Server so any Layer 3 plugin can be developed and sealed in total isolation.
package testkernel

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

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
	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	defaultSetupToken = "tk-setup-token-001"
	defaultLocalPG    = "127.0.0.1:5435"
)

var (
	// ErrUnauthorized is returned by KernelFacade.Authorize when the request carries no authenticated principal.
	ErrUnauthorized = errors.New("testkernel: unauthorized")
	// ErrForbidden is returned by KernelFacade.Authorize when the authenticated principal lacks Space ACL or scope access.
	ErrForbidden = errors.New("testkernel: forbidden")
)

// TestActor represents an authenticated test user with both session cookie and bearer token credentials.
type TestActor struct {
	User        auth.User
	Cookie      *http.Cookie
	BearerToken string
	Password    string
}

// Option customizes a TestKernel instance.
type Option func(*options)

type options struct {
	baseDSN         string
	setupToken      string
	pgCapabilities  []string
	skipBootstrap   bool
	extraRegistrars []httpx.RouteRegistrar
	jobBackend      extruntime.JobBackend
	blobStore       drivers.BlobStore
}

// WithDatabaseURL overrides PG17 base DSN discovery with an explicit connection string.
func WithDatabaseURL(dsn string) Option {
	return func(o *options) { o.baseDSN = strings.TrimSpace(dsn) }
}

// WithSetupToken overrides the pre-bootstrap setup token.
func WithSetupToken(token string) Option {
	return func(o *options) {
		if strings.TrimSpace(token) != "" {
			o.setupToken = strings.TrimSpace(token)
		}
	}
}

// WithPGCapabilities advertises PostgreSQL capabilities (e.g. "pg.extension:pg_trgm") to the Container.
func WithPGCapabilities(caps ...string) Option {
	return func(o *options) { o.pgCapabilities = append(o.pgCapabilities, caps...) }
}

// WithSkipBootstrap leaves the kernel uninitialized (pre-setup) for bootstrap/setup tests.
func WithSkipBootstrap() Option {
	return func(o *options) { o.skipBootstrap = true }
}

// WithExtraRegistrars attaches additional Layer 1/2 httpx.RouteRegistrars to the test router.
func WithExtraRegistrars(regs ...httpx.RouteRegistrar) Option {
	return func(o *options) { o.extraRegistrars = append(o.extraRegistrars, regs...) }
}

// WithJobBackend wires a custom extruntime.JobBackend into the TestKernel Cordis Container.
func WithJobBackend(b extruntime.JobBackend) Option {
	return func(o *options) { o.jobBackend = b }
}

// WithBlobStore overrides the default LocalCASBlobStore wired into TestKernel.
func WithBlobStore(bs drivers.BlobStore) Option {
	return func(o *options) { o.blobStore = bs }
}

// SpaceOption customizes CreateSpace.
type SpaceOption func(map[string]any)

// WithSpaceKind sets the space kind (e.g. "team", "department", "personal").
func WithSpaceKind(kind string) SpaceOption {
	return func(payload map[string]any) { payload["kind"] = kind }
}

// WithSpaceModelPolicy sets the space model policy ("any" or "local_only").
func WithSpaceModelPolicy(policy string) SpaceOption {
	return func(payload map[string]any) { payload["model_policy"] = policy }
}

// TestKernel encapsulates an isolated Layer 1 + Layer 2 FDBase runtime for single-plugin TDD.
type TestKernel struct {
	Server           *httptest.Server
	BaseURL          string
	DSN              string
	DBName           string
	DataDir          string
	SetupToken       string
	Pool             *pgxpool.Pool
	Vault            *platformcrypto.Vault
	Store            *storage.PostgresStore
	BlobStore        drivers.BlobStore
	EventBus         drivers.EventBus
	Auth             *auth.Service
	OIDC             *auth.OIDCService
	Brand            *brand.Manager
	GatewayStore     *gateway.Store
	RunTokens        *gateway.RunTokenManager
	GatewayProxy     *gateway.ProxyHandler
	Approvals        *approvals.Service
	Audit            *coreops.AuditService
	DualLedger       *coreops.DualLedgerService
	GDPR             *coreops.GDPRService
	Backups          *coreops.BackupManager
	SupportBundle    *coreops.SupportBundleService
	Metrics          *coreops.MetricsCollector
	Compute          *compute.Service
	ComputeNodeHub   *bridge.ComputeNodeWSHub
	WireHub          *extwire.Hub
	OverlayStore     *overlay.Store
	FitoutLifecycle  *fitout.LifecycleStore
	ExtHandler       *apiext.Handler
	Container        *extruntime.Container
	ExtRegistry      *registry.Registry
	KernelFacade     extruntime.KernelFacade
	Org              auth.Organization
	Owner            TestActor

	ownerTB           testing.TB
	closeServerOnce   sync.Once
	bridgeMu          sync.Mutex
	unregSpaceDelHook func()
}

// NewTestKernel boots an isolated Layer 1 + Layer 2 FDBase kernel against a fresh temporary PG17
// database containing ONLY core migrations 0001–0008 (zero Layer 3 tables, zero pgvector).
// All resources (HTTP server, Cordis Container, EventBus, pgxpool, and temp PG17 database)
// are automatically cleaned up via t.Cleanup in strict LIFO order.
func NewTestKernel(t testing.TB, opts ...Option) *TestKernel {
	t.Helper()

	cfg := options{
		setupToken: defaultSetupToken,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	baseDSN := cfg.baseDSN
	if baseDSN == "" {
		baseDSN = resolvePGDSN(t)
	} else if err := pingPG(baseDSN); err != nil {
		t.Fatalf("explicit TestKernel database URL failed ping: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	pool, dbName, fromTemplate, preBoot := createTempPGDB(t, baseDSN, "fdbase_tk", !cfg.skipBootstrap)
	dbDSN := pool.Config().ConnString()
	if !fromTemplate {
		runCoreMigrations(t, ctx, pool)
	}

	dataDir := t.TempDir()
	appCfg := config.Config{
		Profile:                config.ProfileMinimal,
		DataDir:                dataDir,
		SetupToken:             cfg.setupToken,
		DatabaseURL:            dbDSN,
		GatewayAllowPrivateLAN: true,
	}
	if err := appCfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    dataDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	blobStore := cfg.blobStore
	if blobStore == nil {
		localCAS, bErr := drivers.NewLocalCASBlobStore(filepath.Join(dataDir, "blobs"))
		if bErr != nil {
			t.Fatalf("NewLocalCASBlobStore: %v", bErr)
		}
		if rErr := localCAS.EnsureReady(ctx); rErr != nil {
			_ = localCAS.Close()
			t.Fatalf("LocalCASBlobStore.EnsureReady: %v", rErr)
		}
		blobStore = localCAS
		t.Cleanup(func() { _ = localCAS.Close() })
	}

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
		t.Fatalf("TestKernel PostgresStore must start with 0 implicit SpaceInUseGuards, got %v", guards)
	}
	if hooks := pgStore.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
		t.Fatalf("TestKernel PostgresStore must start with 0 implicit SpaceDeleteHooks, got %v", hooks)
	}

	authSvc := auth.NewService(pool, bus)
	authEvents := auth.NewEventHub()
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
	metrics := coreops.NewMetricsCollector(coreops.MetricsConfig{DataDir: dataDir})

	facade := &tkKernelFacade{
		dataDir:   dataDir,
		store:     pgStore,
		auth:      authSvc,
		vault:     vault,
		audit:     auditSvc,
		approvals: approvalsSvc,
		secrets:   make(map[string]string),
		roots:     make(map[string]*os.Root),
	}
	t.Cleanup(facade.closeRoots)

	containerOpts := []extruntime.ContainerOption{
		extruntime.WithKernelFacade(facade),
	}
	if cfg.jobBackend != nil {
		containerOpts = append(containerOpts, extruntime.WithJobBackend(cfg.jobBackend))
	}
	if len(cfg.pgCapabilities) > 0 {
		containerOpts = append(containerOpts, extruntime.WithPGCapabilities(cfg.pgCapabilities...))
	}
	container := extruntime.NewContainer(containerOpts...)
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })

	// Bridge Layer 1 approvals decisions (drivers.EventBus) -> Cordis ApprovalHookRegistry so
	// L3 plugins automatically receive OnApprovalDecided when approvals are decided.
	approvalSub, subErr := bus.Subscribe(approvals.EventApprovalDecided, func(evtCtx context.Context, evt drivers.Event) {
		if container.ApprovalHooks().Count() == 0 {
			return
		}
		var data approvals.ApprovalEventData
		if err := json.Unmarshal(evt.Data, &data); err != nil || data.ApprovalID == "" {
			return
		}
		hookEvt := extsdk.ApprovalEvent{
			ApprovalID: data.ApprovalID,
			Kind:       data.Kind,
			SpaceID:    data.SpaceID,
			SubjectURI: evt.SubjectURI,
			Status:     data.Status,
			ActorID:    data.DecidedBy,
		}
		if data.DecidedAt != nil {
			hookEvt.DecidedAt = *data.DecidedAt
		} else {
			hookEvt.DecidedAt = time.Now().UTC()
		}
		if apv, err := approvalsSvc.Get(evtCtx, data.ApprovalID); err == nil {
			hookEvt.Payload = apv.Payload
			if len(apv.ContextSummary) > 0 {
				var summary map[string]string
				if json.Unmarshal(apv.ContextSummary, &summary) == nil && summary["subject_uri"] != "" {
					hookEvt.SubjectURI = summary["subject_uri"]
				}
			}
		}
		_ = container.ApprovalHooks().Dispatch(evtCtx, hookEvt)
	})
	if subErr != nil {
		t.Fatalf("subscribe ApprovalHooks bridge: %v", subErr)
	}
	t.Cleanup(approvalSub.Unsubscribe)

	extRegistry := registry.New()
	wireHub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = wireHub.Close() })
	overlayStore := overlay.NewStore(pool)
	fitoutLifecycle := fitout.NewLifecycleStore(pool, overlayStore)

	computeSvc := compute.NewService(compute.Config{
		Pool:     pool,
		EventBus: bus,
	})
	computeNodeHub := bridge.NewComputeNodeWSHub()

	extHandler := &apiext.Handler{
		Auth:            authSvc,
		ExtRegistry:     extRegistry,
		Container:       container,
		WireHub:         wireHub,
		OverlayStore:    overlayStore,
		FitoutLifecycle: fitoutLifecycle,
		DatabaseURL:     dbDSN,
		Profile:         config.ProfileMinimal,
		HasPGVector:     false,
		RefineryEnabled: false,
	}
	for _, raw := range strings.Split(strings.TrimSpace(os.Getenv("FDBASE_FITOUT_TRUSTED_PUBKEYS")), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if pub, err := fitout.ParsePublicKeyBase64(raw); err == nil {
			extHandler.FitoutTrustedPublicKeys = append(extHandler.FitoutTrustedPublicKeys, pub)
		}
	}

	coreRegistrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken: cfg.setupToken,
			Auth:       authSvc,
			AuthEvents: authEvents,
			OIDC:       oidcSvc,
			Brand:      brandMgr,
			Store:      pgStore,
			Gateway:    gwStore,
			Audit:      auditSvc,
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
			SupportBundle: supportBundleSvc,
			Gateway:       gwStore,
			RunTokens:     runTokens,
		},
		extHandler,
		&apifabric.Handler{
			Auth:           authSvc,
			Store:          pgStore,
			Gateway:        gwStore,
			Audit:          auditSvc,
			Compute:        computeSvc,
			ComputeNodeHub: computeNodeHub,
		},
	}
	coreRegistrars = append(coreRegistrars, cfg.extraRegistrars...)

	router, _ := server.NewRouter(server.ShellConfig{
		Config:          appCfg,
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

	ts := httptest.NewServer(router)

	tk := &TestKernel{
		Server:         ts,
		BaseURL:        ts.URL,
		DSN:            dbDSN,
		DBName:         dbName,
		DataDir:        dataDir,
		SetupToken:     cfg.setupToken,
		Pool:           pool,
		Vault:          vault,
		Store:          pgStore,
		BlobStore:      blobStore,
		EventBus:       bus,
		Auth:           authSvc,
		OIDC:           oidcSvc,
		Brand:          brandMgr,
		GatewayStore:   gwStore,
		RunTokens:      runTokens,
		GatewayProxy:   gwProxy,
		Approvals:      approvalsSvc,
		Audit:          auditSvc,
		DualLedger:     dualLedgerSvc,
		GDPR:           gdprSvc,
		Backups:        backupMgr,
		SupportBundle:  supportBundleSvc,
		Metrics:        metrics,
		Compute:        computeSvc,
		ComputeNodeHub: computeNodeHub,
		WireHub:         wireHub,
		OverlayStore:    overlayStore,
		FitoutLifecycle: fitoutLifecycle,
		ExtHandler:      extHandler,
		Container:      container,
		ExtRegistry:    extRegistry,
		KernelFacade:   facade,
		ownerTB:        t,
	}
	facade.defaultOrgID = func() string { return tk.Org.ID }
	t.Cleanup(tk.closeServer)

	if !cfg.skipBootstrap {
		if preBoot != nil {
			tk.Org = preBoot.org
			tk.Owner = preBoot.cloneOwner()
		} else {
			tk.bootstrapDefaultOwner(t)
		}
	}
	return tk
}

func (k *TestKernel) closeServer() {
	k.closeServerOnce.Do(func() {
		if k.Server != nil {
			k.Server.Close()
		}
	})
}

func (k *TestKernel) bootstrapDefaultOwner(t testing.TB) {
	t.Helper()
	const ownerPass = "TestKernelOwner!2026"
	resp, raw := k.DoRequest(t, http.MethodPost, "/api/v1/setup/bootstrap", nil, "", map[string]string{
		"X-FDBase-Setup-Token": k.SetupToken,
	}, map[string]any{
		"org_name": "TestKernel Org",
		"mode":     "enterprise",
		"username": "tkowner",
		"email":    "tkowner@testkernel.local",
		"password": ownerPass,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("TestKernel bootstrap expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var bootOut struct {
		Org  auth.Organization `json:"org"`
		User auth.User         `json:"user"`
	}
	if err := json.Unmarshal(raw, &bootOut); err != nil {
		t.Fatalf("decode bootstrap output: %v", err)
	}
	k.Org = bootOut.Org
	k.Owner = k.loginActor(t, bootOut.User, ownerPass)
}

func (k *TestKernel) loginActor(t testing.TB, user auth.User, password string) TestActor {
	t.Helper()
	resp, raw := k.DoRequest(t, http.MethodPost, "/api/v1/auth/login", nil, "", nil, map[string]any{
		"username":            user.Username,
		"password":            password,
		"issue_desktop_token": true,
		"device_name":         "testkernel",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login %s expected 200, got %d: %s", user.Username, resp.StatusCode, raw)
	}
	var cookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			cookie = c
			break
		}
	}
	var out struct {
		DesktopToken string    `json:"desktop_token"`
		User         auth.User `json:"user"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode login response for %s: %v", user.Username, err)
	}
	if out.User.ID != "" {
		user = out.User
	}
	return TestActor{
		User:        user,
		Cookie:      cookie,
		BearerToken: out.DesktopToken,
		Password:    password,
	}
}

// MountPlugin registers and activates a single Cordis runtime.Plugin on this TestKernel,
// bridges any SpaceDeleteHooks registered by the plugin into PostgresStore, and schedules
// automatic LIFO Scope.Dispose() + zero-residue verification via t.Cleanup.
func (k *TestKernel) MountPlugin(t testing.TB, p extruntime.Plugin) {
	t.Helper()
	if p == nil {
		t.Fatal("MountPlugin: plugin must not be nil")
	}
	slug := p.Manifest().Slug
	if err := k.Container.Register(p); err != nil {
		if errors.Is(err, extruntime.ErrDuplicatePlugin) && !k.Container.IsActive(slug) {
			if uErr := k.Container.Unregister(slug); uErr != nil {
				t.Fatalf("MountPlugin(%q) Unregister inactive duplicate failed: %v", slug, uErr)
			}
			err = k.Container.Register(p)
		}
		if err != nil {
			t.Fatalf("MountPlugin(%q) Register failed: %v", slug, err)
		}
	}
	if err := k.Container.ActivatePlugin(context.Background(), slug); err != nil {
		t.Fatalf("MountPlugin(%q) ActivatePlugin failed: %v", slug, err)
	}
	k.syncSpaceDeleteHookBridge()

	t.Cleanup(func() {
		// Ensure HTTP server shuts down BEFORE tearing down plugins on kernel-owner test exit.
		if t == k.ownerTB {
			k.closeServer()
		}
		if k.Container.IsActive(slug) {
			if err := k.Container.DeactivatePlugin(context.Background(), slug); err != nil {
				t.Errorf("t.Cleanup DeactivatePlugin(%q) failed: %v", slug, err)
			}
			_ = k.Container.Unregister(slug)
			k.syncSpaceDeleteHookBridge()
			k.AssertLIFOCleanup(t, slug)
		}
	})
}

// MountSDKPlugin adapts and mounts a public extsdk.Plugin on this TestKernel.
func (k *TestKernel) MountSDKPlugin(t testing.TB, p extsdk.Plugin) {
	t.Helper()
	if p == nil {
		t.Fatal("MountSDKPlugin: plugin must not be nil")
	}
	k.MountPlugin(t, extruntime.FromSDKPlugin(p))
}

// UnmountPlugin explicitly deactivates slug, unregisters it for clean re-mounting,
// reconciles bridged hooks, and asserts LIFO cleanup.
func (k *TestKernel) UnmountPlugin(t testing.TB, slug string) {
	t.Helper()
	if err := k.Container.DeactivatePlugin(context.Background(), slug); err != nil {
		t.Fatalf("UnmountPlugin(%q) failed: %v", slug, err)
	}
	_ = k.Container.Unregister(slug)
	k.syncSpaceDeleteHookBridge()
	k.AssertLIFOCleanup(t, slug)
}

func (k *TestKernel) syncSpaceDeleteHookBridge() {
	k.bridgeMu.Lock()
	defer k.bridgeMu.Unlock()

	hasHooks := k.Container.SpaceDeleteHooks().Count() > 0
	if hasHooks && k.unregSpaceDelHook == nil {
		k.unregSpaceDelHook = k.Store.RegisterSpaceDeleteHook("cordis.container", k.Container.SpaceDeleteHooks().Run)
	} else if !hasHooks && k.unregSpaceDelHook != nil {
		k.unregSpaceDelHook()
		k.unregSpaceDelHook = nil
	}
}

// CreateUser creates a new user with the requested RBAC role using the kernel Owner and logs them in.
func (k *TestKernel) CreateUser(t testing.TB, username, email, password, role string) TestActor {
	t.Helper()
	if k.Owner.Cookie == nil {
		t.Fatal("CreateUser requires bootstrapped Owner (do not pass WithSkipBootstrap)")
	}
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/users", map[string]any{
		"username":     username,
		"email":        email,
		"display_name": username,
		"role":         role,
		"password":     password,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("CreateUser(%q) expected 201, got %d: %s", username, resp.StatusCode, raw)
	}
	var user auth.User
	if err := json.Unmarshal(raw, &user); err != nil {
		t.Fatalf("decode created user %q: %v", username, err)
	}
	return k.loginActor(t, user, password)
}

// CreateSpace creates a new Space as the kernel Owner.
func (k *TestKernel) CreateSpace(t testing.TB, slug, name string, opts ...SpaceOption) storage.Space {
	t.Helper()
	if k.Owner.Cookie == nil {
		t.Fatal("CreateSpace requires bootstrapped Owner (do not pass WithSkipBootstrap)")
	}
	payload := map[string]any{
		"slug": slug,
		"name": name,
		"kind": "department",
	}
	for _, opt := range opts {
		if opt != nil {
			opt(payload)
		}
	}
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodPost, "/api/v1/spaces", payload)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("CreateSpace(%q) expected 201, got %d: %s", slug, resp.StatusCode, raw)
	}
	var sp storage.Space
	if err := json.Unmarshal(raw, &sp); err != nil {
		t.Fatalf("decode created space %q: %v", slug, err)
	}
	return sp
}

// GrantSpaceAccess grants a user ("read", "write", or "admin") permission on spaceSlug.
func (k *TestKernel) GrantSpaceAccess(t testing.TB, spaceSlug, userID, permission string) {
	t.Helper()
	resp, raw := k.AuthRequest(t, k.Owner, http.MethodPut, "/api/v1/spaces/"+spaceSlug+"/grants", map[string]any{
		"subject_type": "user",
		"subject_id":   userID,
		"permission":   permission,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GrantSpaceAccess(%q, %q, %q) expected 200, got %d: %s", spaceSlug, userID, permission, resp.StatusCode, raw)
	}
}

// PrincipalOf converts a TestActor into an extsdk.Principal with optional explicit scopes.
func (k *TestKernel) PrincipalOf(actor TestActor, scopes ...string) extsdk.Principal {
	return extsdk.Principal{
		UserID: actor.User.ID,
		OrgID:  actor.User.OrgID,
		Role:   actor.User.Role,
		Scopes: scopes,
	}
}

// AuthRequest sends an authenticated HTTP JSON request as actor against the TestKernel HTTP server.
func (k *TestKernel) AuthRequest(t testing.TB, actor TestActor, method, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return k.DoRequest(t, method, path, actor.Cookie, "", nil, body)
}

// DoRequest executes an HTTP request against the TestKernel server with optional cookie, bearer token, headers, and JSON body.
func (k *TestKernel) DoRequest(
	t testing.TB,
	method, path string,
	cookie *http.Cookie,
	bearer string,
	extraHeaders map[string]string,
	body any,
) (*http.Response, []byte) {
	t.Helper()

	targetURL := path
	if !strings.HasPrefix(path, "http://") && !strings.HasPrefix(path, "https://") {
		if !strings.HasPrefix(path, "/") {
			path = "/" + path
		}
		targetURL = k.BaseURL + path
	}

	var reqBody []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body for %s %s: %v", method, targetURL, err)
		}
		reqBody = b
	}
	req, err := http.NewRequest(method, targetURL, bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
		if u, uErr := url.Parse(targetURL); uErr == nil {
			req.Header.Set("Origin", u.Scheme+"://"+u.Host)
		}
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for hk, hv := range extraHeaders {
		req.Header.Set(hk, hv)
	}

	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HTTP %s %s failed: %v", method, targetURL, err)
	}
	defer resp.Body.Close()

	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp, buf.Bytes()
}

// allowedLayer1CoreTables locks the exact set of tables permitted in a bare Layer 1 TestKernel DB.
var allowedLayer1CoreTables = map[string]bool{
	"schema_migrations":        true,
	"module_schema_migrations": true,
	"schema_metadata":          true,
	"organizations":            true,
	"departments":              true,
	"users":                    true,
	"auth_sessions":            true,
	"api_tokens":               true,
	"user_identities":          true,
	"auth_challenges":          true,
	"oidc_providers":           true,
	"spaces":                   true,
	"space_grants":             true,
	"model_providers":          true,
	"model_aliases":            true,
	"llm_usage_logs":           true,
	"llm_usage_logs_default":   true,
	"run_token_revocations":    true,
	"approval_requests":        true,
	"audit_logs":               true,
	"audit_logs_default":       true,
	"audit_log_chain_heads":    true,
	"compute_nodes":            true,
	"fdbase_jobs":              true,
	"fitout_bundles":           true,
	"fitout_tenant_overlays":   true,
	"fitout_releases":          true,
}

func isAllowedLayer1Table(name string) bool {
	if allowedLayer1CoreTables[name] {
		return true
	}
	return strings.HasPrefix(name, "audit_logs_") || strings.HasPrefix(name, "llm_usage_logs_")
}

// AssertZeroL3Tables verifies that the TestKernel PostgreSQL database contains ONLY Layer 1
// core tables (zero Layer 3 module tables) and has NOT installed the pgvector extension.
func (k *TestKernel) AssertZeroL3Tables(t testing.TB) {
	t.Helper()
	ctx := context.Background()

	rows, err := k.Pool.Query(ctx, `SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename`)
	if err != nil {
		t.Fatalf("AssertZeroL3Tables query pg_tables: %v", err)
	}
	defer rows.Close()

	var unexpected []string
	var count int
	for rows.Next() {
		var tbl string
		if err := rows.Scan(&tbl); err != nil {
			t.Fatalf("scan tablename: %v", err)
		}
		count++
		if !isAllowedLayer1Table(tbl) {
			unexpected = append(unexpected, tbl)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate pg_tables: %v", err)
	}
	if count == 0 {
		t.Fatal("AssertZeroL3Tables: expected Layer 1 core tables to exist, found 0")
	}
	if len(unexpected) > 0 {
		t.Fatalf("AssertZeroL3Tables: unexpected non-Layer-1 tables present in public schema: %v", unexpected)
	}

	var hasVector bool
	if err := k.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'vector')`).Scan(&hasVector); err != nil {
		t.Fatalf("check pg_extension(vector): %v", err)
	}
	if hasVector {
		t.Fatal("AssertZeroL3Tables: bare TestKernel DB must NOT install pgvector extension")
	}
}

// AssertLIFOCleanup verifies that deactivating plugin slug left ZERO runtime residue across
// DynamicRouter, ToolRegistry, SearchRegistry, ResolverRegistry, SchedulerRegistry,
// SpaceDeleteHookRegistry, and PostgresStore hooks.
func (k *TestKernel) AssertLIFOCleanup(t testing.TB, slug string) {
	t.Helper()

	if k.Container.IsActive(slug) {
		t.Fatalf("AssertLIFOCleanup(%q): plugin is still active in Container", slug)
	}

	prefix := "/api/v1/ext/routes/" + slug
	for _, mounted := range k.Container.Router().MountedPrefixes() {
		if mounted == prefix || strings.HasPrefix(mounted, prefix+"/") {
			t.Fatalf("AssertLIFOCleanup(%q): zombie HTTP route still mounted: %q", slug, mounted)
		}
	}
	for _, spec := range k.Container.Tools().List() {
		if spec.PluginSlug == slug {
			t.Fatalf("AssertLIFOCleanup(%q): zombie tool still registered: %q", slug, spec.Name)
		}
	}
	for _, sp := range k.Container.Search().Providers() {
		if sp.PluginSlug == slug {
			t.Fatalf("AssertLIFOCleanup(%q): zombie search provider still registered: %q", slug, sp.Name)
		}
	}
	for _, job := range k.Container.Schedulers().List() {
		if job.PluginSlug == slug {
			t.Fatalf("AssertLIFOCleanup(%q): zombie scheduler still running: %q", slug, job.Name)
		}
	}
	for _, prov := range k.Container.Resolvers().Providers() {
		if prov == "ext:"+slug || prov == slug {
			t.Fatalf("AssertLIFOCleanup(%q): zombie resolver provider still registered: %q", slug, prov)
		}
	}
	uiManifest := k.Container.UIManifest(context.Background(), extsdk.Principal{Role: extsdk.RoleOwner})
	for slotName, items := range uiManifest.Slots {
		for _, item := range items {
			if item.PluginSlug == slug {
				t.Fatalf("AssertLIFOCleanup(%q): zombie UISlot still registered in %q: %q", slug, slotName, item.ID)
			}
		}
	}
	jobPrefix := "ext." + slug + "."
	for _, q := range k.Container.Jobs().ListQueues() {
		if strings.HasPrefix(q, jobPrefix) {
			t.Fatalf("AssertLIFOCleanup(%q): zombie job queue still registered: %q", slug, q)
		}
	}
	for _, metricName := range k.Container.Metrics().Names() {
		if metricName == slug || strings.HasPrefix(metricName, slug+".") || strings.HasPrefix(metricName, slug+":") {
			t.Fatalf("AssertLIFOCleanup(%q): zombie DashboardMetric still registered: %q", slug, metricName)
		}
	}
	for _, name := range k.Container.SpaceDeleteHooks().Names() {
		if name == slug || strings.HasPrefix(name, slug+":") {
			t.Fatalf("AssertLIFOCleanup(%q): zombie SpaceDeleteHook still registered in Container: %q", slug, name)
		}
	}
	if len(k.Container.ActivePlugins()) == 0 {
		if provs := k.Container.Resolvers().Providers(); len(provs) != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 Resolver providers when 0 plugins active, got %v", slug, provs)
		}
		if queues := k.Container.Jobs().ListQueues(); len(queues) != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 Job queues when 0 plugins active, got %v", slug, queues)
		}
		if mNames := k.Container.Metrics().Names(); len(mNames) != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 DashboardMetrics when 0 plugins active, got %v", slug, mNames)
		}
		if k.Container.SpaceDeleteHooks().Count() != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 Container SpaceDeleteHooks when 0 plugins active, got %d", slug, k.Container.SpaceDeleteHooks().Count())
		}
		if hooks := k.Store.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 PostgresStore SpaceDeleteHooks when 0 plugins active, got %v", slug, hooks)
		}
		if k.Container.Events().SubscriberCount() != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 EventBus subscribers when 0 plugins active, got %d", slug, k.Container.Events().SubscriberCount())
		}
		if k.Container.ApprovalHooks().Count() != 0 {
			t.Fatalf("AssertLIFOCleanup(%q): expected 0 ApprovalHooks when 0 plugins active, got %d", slug, k.Container.ApprovalHooks().Count())
		}
	}
}

// --- Real Layer 1 KernelFacade for Plugins inside TestKernel ---

type tkKernelFacade struct {
	dataDir      string
	store        *storage.PostgresStore
	auth         *auth.Service
	vault        *platformcrypto.Vault
	audit        *coreops.AuditService
	approvals    *approvals.Service
	defaultOrgID func() string

	secMu   sync.RWMutex
	secrets map[string]string

	rootsMu sync.Mutex
	roots   map[string]*os.Root
}

func (f *tkKernelFacade) resolveOrgID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.OrgID) != "" {
		return p.User.OrgID
	}
	if f.defaultOrgID != nil {
		return strings.TrimSpace(f.defaultOrgID())
	}
	return ""
}

func (f *tkKernelFacade) closeRoots() {
	f.rootsMu.Lock()
	defer f.rootsMu.Unlock()
	for k, r := range f.roots {
		if r != nil {
			_ = r.Close()
		}
		delete(f.roots, k)
	}
}

type tkScopedDB struct {
	schema string
	mode   extsdk.PGIsolationMode
}

func (d tkScopedDB) SchemaName() string                  { return d.schema }
func (d tkScopedDB) IsolationMode() extsdk.PGIsolationMode { return d.mode }

func (f *tkKernelFacade) ScopedDB(_ context.Context) (extruntime.ScopedDB, error) {
	return tkScopedDB{schema: "public", mode: extsdk.IsolationModuleNamespace}, nil
}

func (f *tkKernelFacade) Authorize(ctx context.Context, spaceIDOrSlug string, requiredScopes ...string) (extsdk.Principal, error) {
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return extsdk.Principal{}, ErrUnauthorized
	}

	requiredPerm := "read"
	for _, sc := range requiredScopes {
		if strings.HasSuffix(sc, ":admin") {
			requiredPerm = "admin"
			break
		}
		if strings.HasSuffix(sc, ":write") || strings.HasSuffix(sc, ":delete") {
			requiredPerm = "write"
		}
	}

	var spaceRoles map[string]string
	if spaceIDOrSlug != "" {
		spaceID := spaceIDOrSlug
		if sp, err := f.store.GetSpaceBySlug(ctx, p.User.OrgID, spaceIDOrSlug); err == nil {
			spaceID = sp.ID
		}
		allowed, err := f.auth.CanAccessSpace(ctx, p.User, spaceID, requiredPerm)
		if err != nil {
			return extsdk.Principal{}, fmt.Errorf("%w: %v", ErrForbidden, err)
		}
		if !allowed {
			return extsdk.Principal{}, fmt.Errorf("%w: user %q lacks %s access to space %q", ErrForbidden, p.User.Username, requiredPerm, spaceIDOrSlug)
		}
		spaceRoles = map[string]string{spaceID: requiredPerm}
	}

	return extsdk.Principal{
		UserID:     p.User.ID,
		OrgID:      p.User.OrgID,
		Role:       p.User.Role,
		SpaceRoles: spaceRoles,
		Attrs:      p.CloneAttrs(),
	}, nil
}

func (f *tkKernelFacade) Secrets() extsdk.SecretVault  { return f }
func (f *tkKernelFacade) Audit() extsdk.AuditRecorder  { return f }
func (f *tkKernelFacade) Approvals() extsdk.ApprovalGate { return f }

func (f *tkKernelFacade) GetSecret(_ context.Context, key string) (string, error) {
	f.secMu.RLock()
	enc, ok := f.secrets[key]
	f.secMu.RUnlock()
	if !ok {
		return "", errors.New("secret not found")
	}
	plain, err := f.vault.DecryptSecret(enc, []byte("testkernel:"+key))
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func (f *tkKernelFacade) SetSecret(_ context.Context, key, value string) error {
	enc, err := f.vault.EncryptSecret([]byte(value), []byte("testkernel:"+key))
	if err != nil {
		return err
	}
	f.secMu.Lock()
	f.secrets[key] = enc
	f.secMu.Unlock()
	return nil
}

func (f *tkKernelFacade) DeleteSecret(_ context.Context, key string) error {
	f.secMu.Lock()
	delete(f.secrets, key)
	f.secMu.Unlock()
	return nil
}

func (f *tkKernelFacade) Record(ctx context.Context, entry extsdk.AuditEntry) error {
	actorType := "system"
	actorID := strings.TrimSpace(entry.ActorID)
	if actorID != "" {
		actorType = "user"
	} else if strings.TrimSpace(entry.PluginSlug) != "" {
		actorType = "plugin"
		actorID = strings.TrimSpace(entry.PluginSlug)
	}
	detail := make(map[string]any, len(entry.Metadata)+2)
	for k, v := range entry.Metadata {
		detail[k] = v
	}
	if strings.TrimSpace(entry.Outcome) != "" {
		detail["outcome"] = strings.TrimSpace(entry.Outcome)
	}
	if !entry.OccurredAt.IsZero() {
		detail["occurred_at"] = entry.OccurredAt.UTC().Format(time.RFC3339Nano)
	}
	return f.audit.RecordStrict(ctx, coreops.AuditWriteInput{
		OrgID:      f.resolveOrgID(ctx),
		SpaceID:    entry.SpaceID,
		ActorType:  actorType,
		ActorID:    actorID,
		Action:     entry.Action,
		TargetType: entry.PluginSlug,
		TargetID:   entry.SubjectURI,
		Detail:     detail,
	})
}

func (f *tkKernelFacade) CreateApproval(ctx context.Context, req extsdk.ApprovalRequest) (*extsdk.ApprovalDecision, error) {
	summaryMap := map[string]string{"summary": req.Summary}
	if strings.TrimSpace(req.SubjectURI) != "" {
		summaryMap["subject_uri"] = strings.TrimSpace(req.SubjectURI)
	}
	summaryJSON, _ := json.Marshal(summaryMap)
	apv, err := f.approvals.Create(ctx, approvals.CreateInput{
		OrgID:          f.resolveOrgID(ctx),
		SpaceID:        req.SpaceID,
		Kind:           req.Kind,
		ContextSummary: summaryJSON,
		Payload:        req.Payload,
		RequestedBy:    req.ActorID,
		ActorID:        req.ActorID,
	})
	if err != nil {
		return nil, err
	}
	return &extsdk.ApprovalDecision{
		ApprovalID: apv.ID,
		Status:     apv.Status,
	}, nil
}

func (f *tkKernelFacade) GetApproval(ctx context.Context, approvalID string) (*extsdk.ApprovalDecision, error) {
	apv, err := f.approvals.Get(ctx, approvalID)
	if err != nil {
		return nil, err
	}
	dec := &extsdk.ApprovalDecision{
		ApprovalID: apv.ID,
		Status:     apv.Status,
		DecidedBy:  apv.DecidedBy,
	}
	if apv.DecidedAt != nil {
		dec.DecidedAt = *apv.DecidedAt
	}
	return dec, nil
}

type tkSafeFS struct {
	root *os.Root
}

func (s tkSafeFS) Open(name string) (fs.File, error)     { return s.root.Open(name) }
func (s tkSafeFS) Stat(name string) (fs.FileInfo, error) { return s.root.Stat(name) }

func (f *tkKernelFacade) SpaceRoot(_ context.Context, spaceID string) (extsdk.SafeFS, error) {
	trimmed := strings.TrimSpace(spaceID)
	if trimmed == "" || trimmed != spaceID || trimmed == "." ||
		strings.Contains(spaceID, "\x00") ||
		strings.Contains(spaceID, "/") ||
		strings.Contains(spaceID, "\\") ||
		strings.Contains(spaceID, "..") {
		return nil, errors.New("invalid spaceID")
	}

	f.rootsMu.Lock()
	defer f.rootsMu.Unlock()
	if existing, ok := f.roots[spaceID]; ok && existing != nil {
		return tkSafeFS{root: existing}, nil
	}
	dir := filepath.Join(f.dataDir, "spaces", spaceID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	f.roots[spaceID] = root
	return tkSafeFS{root: root}, nil
}

// --- PG17 Discovery, Process-Scoped Template DB & Isolated Temp DB Lifecycle ---

type preBootstrappedState struct {
	org   auth.Organization
	owner TestActor
}

func (p *preBootstrappedState) cloneOwner() TestActor {
	o := p.owner
	if o.Cookie != nil {
		c := *o.Cookie
		o.Cookie = &c
	}
	return o
}

type pgTemplateEntry struct {
	serverKey string
	baseDSN   string
	adminPool *pgxpool.Pool

	coreOnce sync.Once
	coreErr  error
	coreName string

	bootOnce  sync.Once
	bootErr   error
	bootName  string
	bootState *preBootstrappedState

	// cloneMu serializes `CREATE DATABASE <db> TEMPLATE <tpl>` and teardown against this
	// entry's template DBs so parallel NewTestKernel(t) boots never hit PG17 SQLSTATE 55006.
	cloneMu sync.Mutex
	dropped bool
}

type pgTemplateRegistry struct {
	mu      sync.Mutex
	entries map[string]*pgTemplateEntry
	// forceTemplateFail is a test-only hook (guarded by mu) to exercise the clean fallback
	// path when CREATE DATABASE ... TEMPLATE fails.
	forceTemplateFail bool
}

var tkTemplates = &pgTemplateRegistry{
	entries: make(map[string]*pgTemplateEntry),
}

// pgServerKey normalizes a PostgreSQL DSN to its server authority (scheme, userinfo, host,
// query), ignoring the database path so callers passing WithDatabaseURL(probe.DSN) share
// the same admin pool and process-scoped template databases on that PG17 instance.
func pgServerKey(dsn string) string {
	u, err := url.Parse(dsn)
	if err != nil {
		return dsn
	}
	u.Path = ""
	u.RawPath = ""
	return u.String()
}

// CleanupTemplates drops all process-scoped PG17 template databases created by NewTestKernel
// and closes their pooled admin connections. It is safe to call multiple times or from TestMain
// to guarantee zero orphaned fdbase_tk_tpl_* databases remain after a test binary exits.
func CleanupTemplates() {
	tkTemplates.mu.Lock()
	entries := make([]*pgTemplateEntry, 0, len(tkTemplates.entries))
	for k, e := range tkTemplates.entries {
		entries = append(entries, e)
		delete(tkTemplates.entries, k)
	}
	tkTemplates.mu.Unlock()

	for _, e := range entries {
		e.drop()
	}
}

func (e *pgTemplateEntry) drop() {
	e.cloneMu.Lock()
	defer e.cloneMu.Unlock()
	if e.dropped {
		return
	}
	e.dropped = true
	if e.adminPool != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		if e.bootName != "" {
			_, _ = e.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, e.bootName))
		}
		if e.coreName != "" {
			_, _ = e.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, e.coreName))
		}
		cancel()
		e.adminPool.Close()
		e.adminPool = nil
	}
}

func (r *pgTemplateRegistry) getOrCreate(ctx context.Context, baseDSN string) (*pgTemplateEntry, error) {
	key := pgServerKey(baseDSN)
	r.mu.Lock()
	if existing, ok := r.entries[key]; ok {
		r.mu.Unlock()
		return existing, nil
	}
	r.mu.Unlock()

	poolCfg, err := pgxpool.ParseConfig(baseDSN)
	if err != nil {
		return nil, err
	}
	if poolCfg.MaxConns == 0 || poolCfg.MaxConns > 4 {
		poolCfg.MaxConns = 4
	}
	adminPool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, err
	}
	if err := adminPool.Ping(ctx); err != nil {
		adminPool.Close()
		return nil, err
	}

	r.mu.Lock()
	if existing, ok := r.entries[key]; ok {
		r.mu.Unlock()
		adminPool.Close()
		return existing, nil
	}
	entry := &pgTemplateEntry{
		serverKey: key,
		baseDSN:   baseDSN,
		adminPool: adminPool,
	}
	r.entries[key] = entry
	r.mu.Unlock()
	return entry, nil
}

func (r *pgTemplateRegistry) cachedPing(baseDSN string) (bool, error) {
	key := pgServerKey(baseDSN)
	r.mu.Lock()
	entry, ok := r.entries[key]
	r.mu.Unlock()
	if !ok {
		return false, nil
	}
	entry.cloneMu.Lock()
	pool := entry.adminPool
	dropped := entry.dropped
	entry.cloneMu.Unlock()
	if dropped || pool == nil {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return true, pool.Ping(ctx)
}

func (r *pgTemplateRegistry) shouldForceTemplateFail() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.forceTemplateFail
}

func connectDBPool(ctx context.Context, baseDSN, dbName string, maxConns int32) (*pgxpool.Pool, error) {
	u, err := url.Parse(baseDSN)
	if err != nil {
		return nil, fmt.Errorf("parse base DSN: %w", err)
	}
	u.Path = "/" + dbName
	poolCfg, err := pgxpool.ParseConfig(u.String())
	if err != nil {
		return nil, fmt.Errorf("parse db %s DSN: %w", dbName, err)
	}
	if maxConns > 0 && (poolCfg.MaxConns == 0 || poolCfg.MaxConns > maxConns) {
		poolCfg.MaxConns = maxConns
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("connect db %s: %w", dbName, err)
	}
	return pool, nil
}

func (e *pgTemplateEntry) buildTemplateDB(ctx context.Context, tplName, createSQL string, populate func(*pgxpool.Pool) error) error {
	e.cloneMu.Lock()
	var createErr error
	if e.dropped || e.adminPool == nil {
		createErr = errors.New("admin pool closed")
	} else {
		_, createErr = e.adminPool.Exec(ctx, createSQL)
	}
	e.cloneMu.Unlock()
	if createErr != nil {
		return fmt.Errorf("create template db %s: %w", tplName, createErr)
	}

	tplPool, err := connectDBPool(ctx, e.baseDSN, tplName, 2)
	if err != nil {
		_, _ = e.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tplName))
		return err
	}
	popErr := populate(tplPool)
	// Close all template connections BEFORE allowing any CREATE DATABASE ... TEMPLATE clone.
	tplPool.Close()
	if popErr != nil {
		_, _ = e.adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tplName))
		return fmt.Errorf("populate template db %s: %w", tplName, popErr)
	}
	return nil
}

func (e *pgTemplateEntry) ensureCoreTemplate(ctx context.Context) (string, error) {
	e.coreOnce.Do(func() {
		// Reap any stale template databases left behind by dead test processes (e.g. SIGKILL).
		reapStaleTemplates(ctx, e.adminPool)

		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		tplName := fmt.Sprintf("fdbase_tk_tpl_%d_%s", os.Getpid(), hex.EncodeToString(rnd[:]))

		if err := e.buildTemplateDB(ctx, tplName, fmt.Sprintf(`CREATE DATABASE %s`, tplName), func(p *pgxpool.Pool) error {
			return runCoreMigrationsErr(ctx, p)
		}); err != nil {
			e.coreErr = err
			return
		}
		e.coreName = tplName
	})
	return e.coreName, e.coreErr
}

// ensureBootstrappedTemplate builds a process-scoped template DB cloned from the core-migrated
// template with the default TestKernel owner/org/session/desktop-token seeded once via real
// auth.Service (avoiding redundant Argon2id hashing on every subsequent NewTestKernel boot).
func (e *pgTemplateEntry) ensureBootstrappedTemplate(ctx context.Context) (string, *preBootstrappedState, error) {
	coreName, err := e.ensureCoreTemplate(ctx)
	if err != nil {
		return "", nil, err
	}
	e.bootOnce.Do(func() {
		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		bootName := fmt.Sprintf("fdbase_tk_tpl_%d_b_%s", os.Getpid(), hex.EncodeToString(rnd[:]))

		var state *preBootstrappedState
		if err := e.buildTemplateDB(ctx, bootName, fmt.Sprintf(`CREATE DATABASE %s TEMPLATE %s`, bootName, coreName), func(p *pgxpool.Pool) error {
			var seedErr error
			state, seedErr = seedDefaultOwnerIntoDB(ctx, p)
			return seedErr
		}); err != nil {
			e.bootErr = err
			return
		}
		e.bootName = bootName
		e.bootState = state
	})
	return e.bootName, e.bootState, e.bootErr
}

func seedDefaultOwnerIntoDB(ctx context.Context, pool *pgxpool.Pool) (*preBootstrappedState, error) {
	const ownerPass = "TestKernelOwner!2026"
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	authSvc := auth.NewService(pool, bus)
	defer func() { _ = authSvc.Close(context.Background()) }()

	bootRes, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:  "TestKernel Org",
		Mode:     auth.ModeEnterprise,
		Username: "tkowner",
		Email:    "tkowner@testkernel.local",
		Password: ownerPass,
	})
	if err != nil {
		return nil, fmt.Errorf("auth.Bootstrap: %w", err)
	}
	loginRes, err := authSvc.Login(ctx, bootRes.User.Username, ownerPass, "127.0.0.1")
	if err != nil {
		return nil, fmt.Errorf("auth.Login: %w", err)
	}
	dt, err := authSvc.CreateDesktopToken(ctx, loginRes.User, "testkernel", nil, nil)
	if err != nil {
		return nil, fmt.Errorf("auth.CreateDesktopToken: %w", err)
	}
	cookie := &http.Cookie{
		Name:     auth.SessionCookieName,
		Value:    loginRes.SessionToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	}
	return &preBootstrappedState{
		org: bootRes.Org,
		owner: TestActor{
			User:        loginRes.User,
			Cookie:      cookie,
			BearerToken: dt.RawToken,
			Password:    ownerPass,
		},
	}, nil
}

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	if pid == os.Getpid() {
		return true
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = proc.Signal(syscall.Signal(0))
	return err == nil || errors.Is(err, syscall.EPERM)
}

func reapStaleTemplates(ctx context.Context, adminPool *pgxpool.Pool) {
	if adminPool == nil {
		return
	}
	rows, err := adminPool.Query(ctx, `SELECT datname FROM pg_catalog.pg_database WHERE datname LIKE 'fdbase_tk_tpl_%'`)
	if err != nil {
		return
	}
	var stale []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			continue
		}
		rest := strings.TrimPrefix(name, "fdbase_tk_tpl_")
		pidStr, _, ok := strings.Cut(rest, "_")
		if !ok {
			continue
		}
		pid, err := strconv.Atoi(pidStr)
		if err != nil || pid == os.Getpid() {
			continue
		}
		if !isProcessAlive(pid) {
			stale = append(stale, name)
		}
	}
	rows.Close()
	for _, name := range stale {
		_, _ = adminPool.Exec(ctx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, name))
	}
}

func resolvePGDSN(t testing.TB) string {
	t.Helper()

	for _, key := range []string{
		"TEST_DATABASE_URL",
		"FDBASE_DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL",
		"DATABASE_URL",
		"FDBOX_DATABASE_URL",
	} {
		if dsn := strings.TrimSpace(os.Getenv(key)); dsn != "" {
			if err := pingPG(dsn); err != nil {
				t.Fatalf("explicit %s is set but PostgreSQL 17 ping failed: %v", key, err)
			}
			return dsn
		}
	}

	conn, dialErr := net.DialTimeout("tcp", defaultLocalPG, 2*time.Second)
	if dialErr != nil {
		t.Skipf("PostgreSQL 17 unreachable (no TEST_DATABASE_URL/DATABASE_URL and %s closed: %v); skipping TestKernel test", defaultLocalPG, dialErr)
	}
	_ = conn.Close()

	var candidates []string
	if envDSN := readNearestDotEnvDSN(); envDSN != "" {
		candidates = append(candidates, envDSN)
	}
	candidates = append(candidates,
		"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
		"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
	)

	var errs []string
	for _, dsn := range candidates {
		if err := pingPG(dsn); err == nil {
			return dsn
		} else {
			errs = append(errs, err.Error())
		}
	}
	t.Fatalf("local PostgreSQL 17 is listening on %s, but all candidate DSNs failed auth (set TEST_DATABASE_URL): %s", defaultLocalPG, strings.Join(errs, "; "))
	return ""
}

func pingPG(dsn string) error {
	if hit, err := tkTemplates.cachedPing(dsn); hit && err == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	return pool.Ping(ctx)
}

func readNearestDotEnvDSN() string {
	dir, err := os.Getwd()
	if err != nil {
		return ""
	}
	for i := 0; i < 6; i++ {
		if dsn := parseDotEnvDSN(filepath.Join(dir, ".env")); dsn != "" {
			return dsn
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

func parseDotEnvDSN(path string) string {
	f, err := os.Open(path)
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

func dropTempPGDB(entry *pgTemplateEntry, baseDSN, dbName string) {
	cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cleanCancel()
	if entry != nil {
		entry.cloneMu.Lock()
		pool := entry.adminPool
		dropped := entry.dropped
		entry.cloneMu.Unlock()
		if !dropped && pool != nil {
			if _, err := pool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName)); err == nil {
				return
			}
		}
	}
	fallbackPool, err := pgxpool.New(cleanCtx, baseDSN)
	if err != nil {
		return
	}
	defer fallbackPool.Close()
	_, _ = fallbackPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
}

func createTempPGDB(t testing.TB, baseDSN, prefix string, withDefaultBootstrap bool) (*pgxpool.Pool, string, bool, *preBootstrappedState) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	entry, err := tkTemplates.getOrCreate(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG17: %v", err)
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := prefix + "_" + hex.EncodeToString(rnd[:])

	fromTemplate := false
	var preBoot *preBootstrappedState
	if !tkTemplates.shouldForceTemplateFail() {
		var (
			tplName string
			tplErr  error
			state   *preBootstrappedState
		)
		if withDefaultBootstrap {
			tplName, state, tplErr = entry.ensureBootstrappedTemplate(ctx)
		} else {
			tplName, tplErr = entry.ensureCoreTemplate(ctx)
		}
		if tplErr == nil && tplName != "" {
			entry.cloneMu.Lock()
			if !entry.dropped && entry.adminPool != nil {
				if _, cloneErr := entry.adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s TEMPLATE %s`, dbName, tplName)); cloneErr == nil {
					fromTemplate = true
					preBoot = state
				}
			}
			entry.cloneMu.Unlock()
		}
	}

	if !fromTemplate {
		entry.cloneMu.Lock()
		pool := entry.adminPool
		dropped := entry.dropped
		entry.cloneMu.Unlock()
		if dropped || pool == nil {
			t.Fatalf("create isolated test database %s: admin pool closed", dbName)
		}
		if _, err := pool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
			t.Fatalf("create isolated test database %s: %v", dbName, err)
		}
	}

	// Registered first so it executes LAST (after pool.Close()) via LIFO t.Cleanup.
	t.Cleanup(func() {
		dropTempPGDB(entry, baseDSN, dbName)
	})

	pool, err := connectDBPool(ctx, baseDSN, dbName, 4)
	if err != nil {
		t.Fatalf("connect isolated db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("ping isolated db %s: %v", dbName, err)
	}
	return pool, dbName, fromTemplate, preBoot
}

func runCoreMigrationsErr(ctx context.Context, pool *pgxpool.Pool) error {
	steps := []struct {
		name string
		fn   func(context.Context, *pgxpool.Pool) error
	}{
		{"storage.Migrate (core)", storage.Migrate},
		{"auth.EnsureAuthChallengesSchema", auth.EnsureAuthChallengesSchema},
		{"auth.EnsureOIDCSchema", auth.EnsureOIDCSchema},
		{"platformjobs.EnsureSchema", platformjobs.EnsureSchema},
		{"storage.RecordServerSchemaMetadata", func(c context.Context, p *pgxpool.Pool) error {
			return storage.RecordServerSchemaMetadata(c, p, config.Version, "")
		}},
	}
	for _, st := range steps {
		if err := st.fn(ctx, pool); err != nil {
			return fmt.Errorf("%s failed: %w", st.name, err)
		}
	}
	return nil
}

func runCoreMigrations(t testing.TB, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	if err := runCoreMigrationsErr(ctx, pool); err != nil {
		t.Fatalf("%v", err)
	}
}
