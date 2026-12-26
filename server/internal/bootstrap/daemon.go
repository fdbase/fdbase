package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/compose/clusterbridge"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/appdb"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/netsecproxy"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	platformdb "github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	platformwebhooks "github.com/fdbase/fdbase/server/internal/platform/webhooks"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Daemon represents a fully wired, running FDBase control plane instance whose lifecycle
// can be started by RunDaemon or exercised directly in integration tests without os.Exit.
type Daemon struct {
	router       chi.Router
	container    *extruntime.Container
	extRegistry  *registry.Registry
	eventBus     drivers.EventBus
	toolRegistry *compose.CompositeToolRegistry
	closeOnce    sync.Once
	cleanups     []func(context.Context)
}

func (d *Daemon) Router() chi.Router                           { return d.router }
func (d *Daemon) Container() *extruntime.Container             { return d.container }
func (d *Daemon) ExtRegistry() *registry.Registry              { return d.extRegistry }
func (d *Daemon) EventBus() drivers.EventBus                   { return d.eventBus }
func (d *Daemon) ToolRegistry() *compose.CompositeToolRegistry { return d.toolRegistry }

// Close gracefully tears down all subsystems in reverse initialization order (idempotent).
func (d *Daemon) Close(ctx context.Context) {
	if d == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	d.closeOnce.Do(func() {
		for i := len(d.cleanups) - 1; i >= 0; i-- {
			d.cleanups[i](ctx)
		}
	})
}

// RunDaemon boots and runs the full FDBase control plane daemon until SIGINT/SIGTERM.
func RunDaemon(cfg config.Config) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	d, err := BootDaemon(ctx, cfg)
	if err != nil {
		slog.Error("failed to boot fdbased control plane", "error", err)
		os.Exit(1)
	}
	srv := &http.Server{Addr: ":" + cfg.Port, Handler: d.Router(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("http server error", "error", err)
			os.Exit(1)
		}
	}()
	<-ctx.Done()
	slog.Info("shutting down fdbased control plane")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Error("graceful shutdown failed", "error", err)
		d.Close(shutdownCtx)
		os.Exit(1)
	}
	d.Close(shutdownCtx)
}

// BootDaemon initializes all FDBase microkernel, platform, and profile-enabled Layer 3
// subsystems and returns a ready Daemon instance. Any error rolls back already-opened resources.
func BootDaemon(ctx context.Context, cfg config.Config) (*Daemon, error) {
	d := &Daemon{}
	ok := false
	defer func() {
		if !ok {
			d.Close(context.Background())
		}
	}()
	addCleanup := func(fn func(context.Context)) {
		if fn != nil {
			d.cleanups = append(d.cleanups, fn)
		}
	}
	if err := cfg.EnsureDataDirs(); err != nil {
		return nil, fmt.Errorf("initialize data directories %q: %w", cfg.DataDir, err)
	}
	runtimeDriver, computeRuntimeLabel, err := InitRuntimeDriver(cfg)
	if err != nil {
		return nil, fmt.Errorf("initialize runtime driver %q: %w", cfg.RuntimeDriver, err)
	}
	if cr, isCR := runtimeDriver.(*drivers.ContainerRuntime); isCR {
		probeCtx, probeCancel := context.WithTimeout(ctx, 3*time.Second)
		if dErr := cr.CheckDaemon(probeCtx); dErr != nil {
			slog.Warn("container runtime daemon probe failed; container spawns will fail until daemon is reachable",
				"driver", cr.Name(), "binary", cr.Config().Binary, "image", cr.Config().Image, "error", dErr)
		}
		probeCancel()
	}
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{MasterKey: cfg.MasterKey, MasterKeyPrev: cfg.MasterKeyPrev, DataDir: cfg.DataDir})
	if err != nil {
		return nil, fmt.Errorf("initialize encryption vault: %w", err)
	}
	memAdmission := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: cfg.HostMemoryLimitMB})
	memSnap := memAdmission.Snapshot()
	extRegistry, brandMgr, eventBus := registry.New(), brand.NewManager(cfg.DataDir), drivers.NewMemoryEventBus()
	addCleanup(func(context.Context) { _ = eventBus.Close() })
	enabledModules, err := ResolveEnabledBuiltinModules(cfg)
	if err != nil {
		return nil, fmt.Errorf("resolve FDBASE_PROFILE / FDBASE_PATCH_FILE: %w", err)
	}
	opsProbe := drivers.NewStandardOpsProbe(drivers.DefaultProbeTimeout)
	opsProbe.RegisterLiveness("process", func(_ context.Context) drivers.CheckResult {
		return drivers.CheckResult{Name: "process", Status: drivers.StatusOK, Message: "fdbased alive", CheckedAt: time.Now().UTC()}
	})
	opsProbe.SetMigrating(true)
	store, dbMgr, cleanupDB, err := InitStore(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("initialize storage backend: %w", err)
	}
	addCleanup(func(context.Context) { cleanupDB() })
	pgCaps := storage.DetectCapabilities(ctx, dbMgr.Direct())
	ragEnabled, err := ResolveRAGPluginEnabled(cfg, pgCaps.PGVector)
	if err != nil {
		return nil, fmt.Errorf("resolve rag-pgvector activation state: %w", err)
	}
	refineryActive, err := ResolveRefineryPluginEnabled(cfg, enabledModules)
	if err != nil {
		return nil, fmt.Errorf("resolve ext-refinery activation state: %w", err)
	}
	if err := RunAllMigrationsLocked(ctx, dbMgr.Direct(), nil); err != nil {
		if errors.Is(err, storage.ErrIncompatibleSchema) {
			return nil, fmt.Errorf("startup aborted by schema version guard (%s): %w", config.Version, err)
		}
		return nil, fmt.Errorf("postgres core migration failed: %w", err)
	}
	profileDefaults := make(map[string]bool, len(enabledModules)+2)
	for k, v := range enabledModules {
		profileDefaults[k] = v
	}
	profileDefaults[ragpgvector.ModuleSlug] = ragEnabled
	profileDefaults[refinery.ModuleSlug] = refineryActive
	builtinCtrl := extruntime.NewBuiltinModuleController(extruntime.BuiltinModuleControllerConfig{Pool: dbMgr.Pooled()})
	persistedEnabled, err := builtinCtrl.LoadOrSeed(ctx, cfg.Profile, profileDefaults)
	if err != nil {
		return nil, fmt.Errorf("load persisted instance_plugin_states: %w", err)
	}
	enabledModules = persistedEnabled
	ragEnabled = persistedEnabled[ragpgvector.ModuleSlug] && pgCaps.PGVector
	refineryActive = persistedEnabled[refinery.ModuleSlug]
	if err := RunAllMigrationsLocked(ctx, dbMgr.Direct(), enabledModules); err != nil {
		if errors.Is(err, storage.ErrIncompatibleSchema) {
			return nil, fmt.Errorf("startup aborted by schema version guard (%s): %w", config.Version, err)
		}
		return nil, fmt.Errorf("postgres migration failed: %w", err)
	}
	opsProbe.RegisterReadiness("postgres", func(pCtx context.Context) drivers.CheckResult {
		start := time.Now()
		if err := dbMgr.Ping(pCtx); err != nil {
			return drivers.CheckResult{Name: "postgres", Status: drivers.StatusDown, Message: err.Error(), LatencyMS: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
		}
		return drivers.CheckResult{Name: "postgres", Status: drivers.StatusOK, Message: "connected", LatencyMS: time.Since(start).Milliseconds(), CheckedAt: time.Now().UTC()}
	})
	bgCtx, bgCancel := context.WithCancel(ctx)
	addCleanup(func(context.Context) { bgCancel() })
	go StartPartitionMaintainer(bgCtx, dbMgr)
	if enabledModules[kb.ModuleSlug] {
		if spList, listErr := store.ListSpaces(ctx); listErr == nil {
			for _, sp := range spList {
				_, _ = kb.EnsureSpaceRootForMount(cfg.DataDir, sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			}
		}
	}
	runTokens, err := gateway.NewRunTokenManager(vault, gateway.DefaultRunTokenTTL)
	if err != nil {
		return nil, fmt.Errorf("initialize run token manager: %w", err)
	}
	if err := runTokens.AttachPool(ctx, dbMgr.Pooled()); err != nil {
		slog.Warn("failed to attach run token revocation persistence pool", "error", err)
	}
	startedAt, authEvents := time.Now().UTC(), auth.NewEventHub()
	blockedGatewayPorts := buildBlockedGatewayPorts(cfg)
	gateway.SetCatalogRefreshURL(cfg.CatalogRefreshURL)
	nodeID := resolveDaemonNodeID(cfg.NodeID)
	computeSvc := compute.NewService(compute.Config{Pool: dbMgr.Pooled(), EventBus: eventBus})
	computeNodeHub := buildComputeNodeHub(computeSvc, nodeID)
	var haBus *platformha.ControlBus
	clusterBridge := clusterbridge.New(computeNodeHub, func(nCtx context.Context, slug string) (*compute.ComputeNode, error) {
		return computeSvc.GetNodeBySlug(nCtx, "", slug)
	}, func() *platformha.ControlBus { return haBus }, nodeID)
	authSvc := auth.NewService(dbMgr.Pooled(), eventBus)
	oidcSvc := auth.NewOIDCService(dbMgr.Pooled(), authSvc, vault, auth.WithOIDCNetsecPolicy(netsec.Policy{
		AllowPrivateLAN: cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedGatewayPorts, DisableProxy: true,
	}))
	gwStore, err := gateway.NewStore(dbMgr.Pooled(), vault)
	if err != nil {
		return nil, fmt.Errorf("initialize gateway store: %w", err)
	}
	gwStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{AllowPrivateLAN: cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedGatewayPorts})
	gwStore.EnableUsageFlusher(gateway.UsageFlusherConfig{})
	gwProxy, err := gateway.NewProxyHandler(runTokens, gwStore,
		gateway.WithAllowPrivateLAN(cfg.GatewayAllowPrivateLAN), gateway.WithBlockedPorts(blockedGatewayPorts...), gateway.WithLocalLLMNodeProxy(clusterBridge))
	if err != nil {
		return nil, fmt.Errorf("initialize gateway proxy: %w", err)
	}
	gwClient := gateway.NewClient(gwStore, gateway.WithClientAllowPrivateLAN(cfg.GatewayAllowPrivateLAN), gateway.WithClientBlockedPorts(blockedGatewayPorts...))
	blobStore, err := initOptionalBlobStore(ctx, cfg, blockedGatewayPorts)
	if err != nil {
		return nil, err
	}
	if blobStore != nil {
		addCleanup(func(context.Context) { _ = blobStore.Close() })
	}
	metricsCfg := coreops.MetricsConfig{
		Pool: dbMgr.Pooled(), Admission: memAdmission, DataDir: cfg.DataDir, StartedAt: startedAt,
		ExtraExposers: []func() string{extwire.DefaultMetrics.FormatPrometheus},
	}
	supportBundleSvc := coreops.NewSupportBundleService(coreops.SupportBundleConfig{
		Pool: dbMgr.Pooled(), Admission: memAdmission, DataDir: cfg.DataDir, Version: config.Version, StartedAt: startedAt,
	})
	auditSvc, approvalSvc := coreops.NewAuditService(dbMgr.Pooled()), approvals.NewService(dbMgr.Pooled(), eventBus)
	approvalSvc.SetBusinessRoleResolver(authSvc.ResolveUsersByBusinessRoles)
	stopAuditMerkle := auditSvc.StartMerkleEpochLoop(bgCtx, coreops.DefaultAuditMerkleEpochInterval)
	jobQueues := map[string]platformjobs.QueueConfig{platformjobs.QueueHITLResume: {MaxWorkers: 4}}
	if refineryActive {
		jobQueues[platformjobs.QueueRefinery], jobQueues["refinery_fast"], jobQueues["refinery_heavy"] = platformjobs.QueueConfig{MaxWorkers: 1}, platformjobs.QueueConfig{MaxWorkers: 2}, platformjobs.QueueConfig{MaxWorkers: 1}
	}
	for _, pair := range []struct {
		mod, q string
		w      int
	}{{kb.ModuleSlug, platformjobs.QueueKBGardener, 4}, {tables.ModuleSlug, platformjobs.QueueTableRecalc, 2}, {workflows.ModuleSlug, platformjobs.QueueWorkflowAsync, 2}, {connectors.ModuleSlug, connectors.QueueConnectorSync, 2}} {
		if enabledModules[pair.mod] {
			jobQueues[pair.q] = platformjobs.QueueConfig{MaxWorkers: pair.w}
		}
	}
	jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool: dbMgr.Pooled(), DirectPool: dbMgr.Direct(), WorkerID: nodeID, Channel: platformjobs.NotifyChannel, Queues: jobQueues,
	})
	if err != nil {
		return nil, fmt.Errorf("initialize pg17 jobs worker pool: %w", err)
	}
	resolveDefaultOrgID := func(rCtx context.Context) string { return auth.LookupDefaultOrgIDPG(rCtx, dbMgr.Pooled()) }
	kernelFacade := newProdKernelFacade(cfg.DataDir, store, authSvc, vault, auditSvc, approvalSvc, resolveDefaultOrgID)
	addCleanup(func(context.Context) { kernelFacade.Close() })
	containerOpts := []extruntime.ContainerOption{
		extruntime.WithKernelFacade(kernelFacade), extruntime.WithJobBackend(newWorkerPoolJobBackend(jobPool)), extruntime.WithDriverEventBus(eventBus),
	}
	if pgCaps.PGVector {
		containerOpts = append(containerOpts, extruntime.WithPGCapabilities("pg.extension:vector"))
	}
	cordisContainer := extruntime.NewContainer(containerOpts...)
	wireHub := NewCordisWireHub(cordisContainer, extRegistry)
	BindCordisWireApprovals(wireHub, approvalSvc, authSvc, store)
	resolveSpaceSlug := func(rCtx context.Context, spaceID string) string {
		return storage.LookupSpaceSlugByID(rCtx, dbMgr.Pooled(), spaceID)
	}
	appDBPool := appdb.NewFromPool(dbMgr.Pooled(), appdb.Config{MaxConns: appdb.DefaultMaxConns})
	if gw := providers.AttachWireHostRPC(wireHub, providers.WireHostRPCDeps{
		DataDir:             cfg.DataDir,
		EventBus:            eventBus,
		BlobStore:           blobStore,
		RunTokens:           runTokens,
		GWClient:            gwClient,
		Workflows:           func() *workflows.Service { wf, _ := extruntime.LookupOne(cordisContainer, CapWorkflowsService); return wf },
		Ontology:            func() *ontology.Service { ont, _ := extruntime.LookupOne(cordisContainer, CapOntologyService); return ont },
		AppDB:               appDBPool,
		Vault:               vault,
		ResolveDefaultOrgID: resolveDefaultOrgID,
		ResolveSpaceSlug:    resolveSpaceSlug,
	}); gw != nil {
		addCleanup(func(context.Context) { _ = gw.Close() })
	}
	// Enable production ext/wire v2 Unix Domain Socket listener when configured.
	if udsPath := cfg.EffectiveWireSocketPath(); udsPath != "" {
		allowedUIDs := []int{os.Geteuid()}
		if cfg.AgentUID > 0 && cfg.AgentUID != os.Geteuid() {
			allowedUIDs = append(allowedUIDs, cfg.AgentUID)
		}
		udsLn, udsErr := extwire.ListenUDS(udsPath, wireHub, extwire.PeerOptions{
			AllowedPeerUIDs: allowedUIDs,
			AllowPeerUID: func(uid int) bool {
				if sup, ok := extruntime.LookupOne(cordisContainer, capPluginSupervisor); ok && sup != nil {
					return sup.HasAllocatedDynamicUID(uid)
				}
				return false
			},
			SocketGID: cfg.AgentGID,
		})
		if udsErr != nil {
			slog.Warn("ext/wire UDS listener failed to bind; falling back to WS/HTTP-stream transport", "socket_path", udsPath, "error", udsErr)
		} else {
			addCleanup(func(context.Context) { _ = udsLn.Close() })
			slog.Info("ext/wire v2 UDS listener active", "socket_path", udsPath)
		}
	}
	// Start real HTTP CONNECT netsec egress proxy when configured.
	proxyTokenStore := netsecproxy.NewMemoryTokenStore()
	extruntime.Provide(cordisContainer.RootScope(), capProxyTokenStore, proxyTokenStore)
	if proxyAddr := cfg.EffectiveNetsecProxyAddr(); proxyAddr != "" {
		proxySrv, proxyErr := startDaemonNetsecProxy(proxyAddr, proxyTokenStore, authSvc, extRegistry, wireHub, blockedGatewayPorts, cfg.GatewayAllowPrivateLAN)
		if proxyErr != nil {
			slog.Warn("netsec egress proxy failed to listen; plugin egress proxy disabled on this instance", "addr", proxyAddr, "error", proxyErr)
		} else {
			addCleanup(func(sCtx context.Context) { _ = proxySrv.Close(sCtx) })
			slog.Info("netsec HTTP CONNECT egress proxy active", "addr", proxySrv.Addr())
		}
	}
	aiDeps := &aiwiring.Deps{
		ResolveDefaultOrgID: resolveDefaultOrgID,
		ResolveSpaceSlug:    resolveSpaceSlug,
		DataDir: cfg.DataDir, GatewayStore: gwStore, GatewayClient: gwClient,
		ExtRegistry: extRegistry, Container: cordisContainer, ToolRegistry: cordisContainer.Tools(), ApprovalsSvc: approvalSvc, EventBus: eventBus,
	}
	bag := NewServiceBag()
	SetService(bag, CapWireHub, wireHub)
	SetService(bag, CapBlobStore, blobStore)
	SetService(bag, capRuntimeDriver, runtimeDriver)
	SetService(bag, capClusterBridge, clusterBridge)
	SetService(bag, capComputeNodeHub, computeNodeHub)
	SetService(bag, capRunTokens, runTokens)
	SetService(bag, capNodeID, nodeID)
	var kbVFS *kb.VFSService
	var kbRefinery *refinery.RefineryService
	var extRefinery *refinery.ExternalRefineryClient
	var tablesStore *tables.Store
	if enabledModules[kb.ModuleSlug] {
		kbVFS, err = kb.NewVFSService(kb.VFSConfig{DataDir: cfg.DataDir, Pool: dbMgr.Pooled(), EventBus: eventBus, Admission: memAdmission, BlobStore: blobStore})
		if err != nil {
			return nil, fmt.Errorf("initialize kb vfs service: %w", err)
		}
		addCleanup(func(context.Context) { _ = kbVFS.Close() })
		aiDeps.KBVFS = kbVFS
		SetService(bag, CapKBVFS, kbVFS)
		if refineryActive && strings.TrimSpace(cfg.RefineryURL) != "" {
			extRefinery, err = refinery.NewExternalRefineryClient(refinery.ExternalRefineryConfig{BaseURL: cfg.RefineryURL, APIKey: cfg.RefineryAPIKey, Engine: cfg.RefineryEngine, AllowPrivateLoopback: true})
			if err != nil {
				return nil, fmt.Errorf("initialize external refinery client: %w", err)
			}
		}
		if refineryActive {
			kbEmbedder := aiwiring.BuildKBEmbedder(aiDeps)
			aiDeps.SetKBEmbedder(kbEmbedder)
			SetService(bag, CapKBEmbedder, kbEmbedder)
			kbRefinery, err = refinery.NewRefineryService(refinery.RefineryConfig{DataDir: cfg.DataDir, VFS: kbVFS, EventBus: eventBus, Admission: memAdmission, ExternalClient: extRefinery, Embedder: kbEmbedder})
			if err != nil {
				return nil, fmt.Errorf("initialize ext-refinery service: %w", err)
			}
			addCleanup(func(context.Context) { _ = kbRefinery.Close() })
			SetService(bag, CapRefineryService, kbRefinery)
		}
		kbSearch := kb.NewSearchService(dbMgr.Pooled())
		aiDeps.KBSearch = kbSearch
		SetService(bag, CapKBSearch, kbSearch)
	}
	if enabledModules[tables.ModuleSlug] {
		tablesStore = tables.NewStoreWithPools(dbMgr.Pooled(), dbMgr.Direct(), tables.WithEventBus(eventBus))
		tables.StartRuntimeWorkers(bgCtx, tablesStore, dbMgr.Direct())
		aiDeps.TablesStore = tablesStore
		SetService(bag, CapTablesStore, tablesStore)
	}
	toolReg := buildDaemonToolRegistry(aiDeps, enabledModules)
	clusterSecret := strings.TrimSpace(cfg.ClusterSecret)
	if clusterSecret == "" {
		if derived, dErr := vault.DeriveKey("fdbase-cluster-ha-hmac", 32); dErr == nil {
			clusterSecret = fmt.Sprintf("%x", derived)
		}
	}
	peerURL := platformha.ResolveAdvertisePeerURL(cfg.NodePeerURL, cfg.Port)
	haPeers := platformha.NewPeerRegistry(nodeID, peerURL, platformha.ParsePeers(cfg.ClusterPeers))
	haPeers.SetSelfMeta(config.Version, cfg.DeployMode)
	haBus, err = platformha.NewControlBus(platformha.BusConfig{DirectPool: dbMgr.Direct(), NodeID: nodeID, Channel: cfg.ClusterChannel, Peers: haPeers, ClusterSecret: clusterSecret})
	if err != nil {
		return nil, fmt.Errorf("initialize HA control bus: %w", err)
	}
	if err := haBus.Start(bgCtx); err != nil {
		return nil, fmt.Errorf("start HA control bus: %w", err)
	}
	runTokens.SetControlBus(haBus)
	authSvc.SetControlBus(haBus)
	gwStore.SetControlBus(haBus)
	peerDiscoveryLoop, peerDiscErr := platformha.StartPeerDiscovery(bgCtx, platformha.PeerDiscoveryConfig{
		Pool:       dbMgr.Pooled(),
		Bus:        haBus,
		Peers:      haPeers,
		NodeID:     nodeID,
		PeerURL:    peerURL,
		Version:    config.Version,
		DeployMode: cfg.DeployMode,
	})
	if peerDiscErr != nil {
		slog.Warn("failed to start HA peer discovery loop", "error", peerDiscErr)
	}
	var unsubTablesHA func()
	if tablesStore != nil {
		unsubTablesHA = tablesStore.AttachHABroadcaster(haBus)
	}
	subscribeApprovalCardRequests(eventBus, cordisContainer, approvalSvc, cfg.PublicURL)
	dualLedgerSvc, gdprSvc := coreops.NewDualLedgerService(dbMgr.Pooled()), coreops.NewGDPRService(dbMgr.Pooled(), eventBus)
	backupDataDir := cfg.DataDir
	if bDir := strings.TrimSpace(cfg.BackupsDir); bDir != "" && filepath.Base(filepath.Clean(bDir)) == "backups" {
		backupDataDir = filepath.Dir(filepath.Clean(bDir))
	}
	outboundPauseChecker := func(checkCtx context.Context) (bool, string) {
		paused, st := coreops.IsOutboundPausedOnRestore(checkCtx, dbMgr.Pooled(), backupDataDir)
		if !paused {
			return false, ""
		}
		if reason := strings.TrimSpace(st.Reason); reason != "" {
			return true, reason
		}
		return true, "pause_outbound_on_restore"
	}
	webhookSvc := platformwebhooks.NewService(platformwebhooks.Config{Pool: dbMgr.Pooled(), Vault: vault, AllowPrivateWebhooks: cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedGatewayPorts, OutboundPauseChecker: outboundPauseChecker})
	if _, whErr := webhookSvc.SubscribeSystemUpdateEvents(eventBus); whErr != nil {
		slog.Warn("failed to subscribe outbound webhooks to system update events", "error", whErr)
	}
	SetService(bag, CapWebhookService, webhookSvc)
	bs := &BuiltinBootstrapState{
		Cfg: cfg, DBMgr: dbMgr, Store: store, Vault: vault, EventBus: eventBus, ExtRegistry: extRegistry,
		Container: cordisContainer, AuthSvc: authSvc, GWStore: gwStore, ComputeSvc: computeSvc, ApprovalSvc: approvalSvc,
		DualLedgerSvc: dualLedgerSvc, GDPRSvc: gdprSvc, SupportBundleSvc: supportBundleSvc, AuditSvc: auditSvc,
		HABus: haBus, JobPool: jobPool, MemAdmission: memAdmission, AIDeps: aiDeps, ToolRegistry: toolReg,
		Services: bag, OutboundPauseChecker: outboundPauseChecker, RAGEnabled: ragEnabled, RefineryActive: refineryActive,
	}
	if err := ActivateRAGPluginIfEnabled(ctx, bs); err != nil {
		return nil, fmt.Errorf("activate optional rag-pgvector plugin: %w", err)
	}
	if err := ActivateRefineryPluginIfEnabled(ctx, bs); err != nil {
		return nil, fmt.Errorf("activate optional ext-refinery plugin: %w", err)
	}
	kbRefinery, _ = extruntime.LookupOne(cordisContainer, CapRefineryService)
	ActivateCoreCapabilities(bs)
	InitCoreAgentKernel(bs, runtimeDriver, clusterBridge, runTokens, nodeID)
	if err := RegisterAndBootBuiltinModules(ctx, bs, enabledModules); err != nil {
		return nil, fmt.Errorf("boot builtin modules in Cordis container: %w", err)
	}
	builtinCtrl.BindRuntime(cordisContainer, func(mCtx context.Context, slug string) error {
		return MigrateSingleModuleLocked(mCtx, dbMgr.Direct(), slug)
	})
	extruntime.Provide(cordisContainer.RootScope(), extruntime.CapBuiltinModuleController, builtinCtrl)
	opsProbe.SetMigrating(false)
	registerEmbeddedNodeHeartbeat(ctx, dbMgr, computeSvc, computeRuntimeLabel, cfg.PublicURL)
	_ = extRegistry.CheckAllHealth(ctx)
	unsubWireApprovalHA := BindCordisWireApprovalHA(wireHub, haBus, jobPool)
	if unsubWireApprovalHA != nil {
		addCleanup(func(context.Context) { unsubWireApprovalHA() })
	}
	RegisterCoreHITLJobHandlerWithWire(jobPool, approvalSvc, eventBus, func() *workflows.Service {
		wf, _ := extruntime.LookupOne(cordisContainer, CapWorkflowsService)
		return wf
	}, wireHub)
	if err := jobPool.Start(bgCtx); err != nil {
		return nil, fmt.Errorf("start pg17 jobs worker pool: %w", err)
	}
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir: backupDataDir, Pool: dbMgr.Pooled(), DirectDSN: cfg.EffectiveDirectDatabaseURL(),
		ExternalDBBackup: cfg.ExternalDBBackup, VaultKeyID: vault.PrimaryKeyID(),
	})
	if err != nil {
		return nil, fmt.Errorf("initialize pg17 backup manager: %w", err)
	}
	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir: cfg.DataDir, CurrentVersion: config.Version, Commit: config.Commit, BuildTime: config.BuildTime,
		ImageVariant: config.ImageVariant, DeployMode: cfg.DeployMode, BootID: config.CurrentBootID(), OfflineMode: cfg.OfflineMode,
		UpdateCheckEnabled: cfg.EffectiveUpdateCheckEnabled(), ManifestURL: cfg.UpdateManifestURL, MirrorURL: cfg.UpdateMirrorURL,
		Channel: cfg.UpdateChannel, ExternalDBBackup: cfg.ExternalDBBackup, UpdaterSocketPath: cfg.UpdaterSocketPath,
		DirectPool: dbMgr.Direct(), ControlBus: haBus, Peers: haPeers, EventBus: eventBus,
		NoticeCallback: func(nCtx context.Context, notice coreops.SystemUpdateNotice) error {
			return publishSystemUpdateNoticeEvent(nCtx, cordisContainer, eventBus, notice)
		},
	})
	if err != nil {
		return nil, fmt.Errorf("initialize system update service: %w", err)
	}
	updateSvc.Start(bgCtx)
	diagnosticsSvc := coreops.StartDiagnosticsServiceBestEffort(bgCtx, cfg, supportBundleSvc)
	metricsCfg.UpdateMetrics = updateSvc
	subscribeAuthRevokedFanout(eventBus, cordisContainer, runTokens, authEvents, computeSvc, computeNodeHub, haBus)
	router, _ := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg: cfg, Pool: dbMgr.Pooled(), DirectPool: dbMgr.Direct(), Store: store, OpsProbe: opsProbe,
		AuthSvc: authSvc, AuthEvents: authEvents, OIDCSvc: oidcSvc, BrandMgr: brandMgr,
		GWStore: gwStore, RunTokens: runTokens, GWProxy: gwProxy, ComputeSvc: computeSvc, ComputeNodeHub: computeNodeHub,
		ApprovalSvc: approvalSvc, ExtRegistry: extRegistry, CordisContainer: cordisContainer, WireHub: wireHub,
		HasPGVector: pgCaps.PGVector, RefineryEnabled: refineryActive, Metrics: coreops.NewMetricsCollector(metricsCfg), DualLedger: dualLedgerSvc,
		SupportBundle: supportBundleSvc, GDPRSvc: gdprSvc, BackupMgr: backupMgr, UpdateSvc: updateSvc, Diagnostics: diagnosticsSvc, HABus: haBus,
		JobPool: jobPool, EventBus: eventBus,
		SetSpacePolicy: func(pCtx context.Context, spaceID, policy string) error {
			if strings.TrimSpace(policy) != "" {
				if err := storage.SetSpaceModelPolicyPG(pCtx, dbMgr.Pooled(), spaceID, policy); err != nil {
					return err
				}
			}
			gwStore.InvalidateSpacePolicyCache("", spaceID)
			return nil
		},
	})
	// Register shutdown sequence in reverse order (LIFO inside Daemon.Close).
	warnClose := func(msg string, fn func(context.Context) error) func(context.Context) {
		return func(sCtx context.Context) {
			if err := fn(sCtx); err != nil {
				slog.Warn(msg, "error", err)
			}
		}
	}
	addCleanup(func(context.Context) { stopAuditMerkle() })
	addCleanup(warnClose("gateway usage flusher close returned error", gwStore.CloseUsageFlusher))
	addCleanup(func(context.Context) { gwProxy.Wait() })
	addCleanup(warnClose("auth service graceful close returned error", authSvc.Close))
	addCleanup(warnClose("jobs worker pool graceful stop returned error", jobPool.Stop))
	if peerDiscoveryLoop != nil {
		addCleanup(func(sCtx context.Context) { _ = peerDiscoveryLoop.Close(sCtx) })
	}
	addCleanup(func(context.Context) { _ = haBus.Close() })
	if unsubTablesHA != nil {
		addCleanup(func(context.Context) { unsubTablesHA() })
	}
	addCleanup(func(context.Context) { _ = computeNodeHub.Close() })
	addCleanup(warnClose("cordis container shutdown returned error", cordisContainer.Shutdown))
	addCleanup(func(context.Context) { diagnosticsSvc.Stop(); updateSvc.Stop(); _ = wireHub.Close() })
	_, headlessAgentEnabled := extruntime.LookupOne(cordisContainer, CapAgentService)
	slog.Info("starting fdbased control plane",
		"version", config.Version, "port", cfg.Port, "data_dir", cfg.DataDir, "storage_backend", store.BackendName(),
		"auth_enabled", authSvc != nil, "oidc_enabled", oidcSvc != nil, "backups_enabled", backupMgr != nil,
		"apps_dir", cfg.EffectiveAppsDir(), "gateway_enabled", gwProxy != nil, "headless_agent_enabled", headlessAgentEnabled,
		"dual_dsn_split", dbMgr.IsSplit(), "node_id", cfg.NodeID, "ha_enabled", haBus != nil, "jobs_enabled", jobPool != nil,
		"external_refinery_enabled", extRefinery != nil, "refinery_engine", cfg.RefineryEngine,
		"cluster_channel", cfg.ClusterChannel,
		"vault_key_id", vault.PrimaryKeyID(), "host_memory_mb", memSnap.HostMemoryMB, "memory_budget_mb", memSnap.TotalBudgetMB,
		"hnsw_maintenance_work_mem_mb", memSnap.MaintenanceWorkMemMB, "registered_extensions", len(extRegistry.List()),
		"profile", cfg.Profile, "pgvector_enabled", pgCaps.PGVector, "runtime_driver", runtimeDriver.Name(),
		"container_isolation", runtimeDriver.Capabilities().SupportsContainerIsolation, "agent_uid", cfg.AgentUID,
		"agent_gid", cfg.AgentGID,
	)
	d.router, d.container, d.extRegistry, d.eventBus, d.toolRegistry = router, cordisContainer, extRegistry, eventBus, toolReg
	ok = true
	return d, nil
}

func buildDaemonToolRegistry(aiDeps *aiwiring.Deps, enabledModules map[string]bool) *compose.CompositeToolRegistry {
	reg := aiwiring.BuildToolRegistry(aiDeps)
	if reg == nil {
		return nil
	}
	for _, pair := range [][2]string{{kb.ModuleSlug, "kb"}, {tables.ModuleSlug, "tables"}} {
		if !enabledModules[pair[0]] {
			reg.Unregister(pair[1])
		}
	}
	return reg
}

func resolveDaemonNodeID(cfgNodeID string) string {
	if id := strings.TrimSpace(cfgNodeID); id != "" {
		return id
	}
	if h, _ := os.Hostname(); strings.TrimSpace(h) != "" {
		return strings.TrimSpace(h)
	}
	return "fdbase-node-local"
}

// buildBlockedGatewayPorts returns the union of local/infrastructure ports blocked from
// SSRF/Gateway/Webhook dialing (control-plane HTTP, PostgreSQL 5432, PgBouncer 6432,
// RustFS/S3 9000/9001, Gotenberg 3000, metrics/exporters, and configured HA peer / DSN ports).
func buildBlockedGatewayPorts(cfg config.Config) []int {
	seen := make(map[int]struct{}, 16)
	out := make([]int, 0, 16)
	addPort := func(p int) {
		if p > 0 && p <= 65535 {
			if _, dup := seen[p]; !dup {
				seen[p] = struct{}{}
				out = append(out, p)
			}
		}
	}
	addURLPort := func(raw string) {
		s := strings.TrimSpace(raw)
		if s == "" {
			return
		}
		if u, err := url.Parse(s); err == nil && u.Port() != "" {
			if p, pErr := strconv.Atoi(u.Port()); pErr == nil {
				addPort(p)
			}
		}
	}
	addPort(netsec.ParseListenPort(cfg.Port))
	for _, infraPort := range []int{5432, 6432, 9000, 9001, 3000, 9090, 9100, 9187} {
		addPort(infraPort)
	}
	addURLPort(cfg.DatabaseURL)
	addURLPort(cfg.DatabaseDirectURL)
	addURLPort(cfg.S3Endpoint)
	addURLPort(cfg.RefineryURL)
	addURLPort(cfg.NodePeerURL)
	return out
}

func buildComputeNodeHub(computeSvc *compute.Service, effectiveNodeID string) *bridge.ComputeNodeWSHub {
	return bridge.NewComputeNodeWSHub(
		bridge.WithOnNodeCapabilities(func(nCtx context.Context, node contracts.OnlineComputeNode) {
			if computeSvc == nil {
				return
			}
			agents := make([]compute.InstalledAgentInfo, 0, len(node.InstalledAgents))
			for _, ag := range node.InstalledAgents {
				agents = append(agents, compute.InstalledAgentInfo{ID: ag.ID, DisplayName: ag.DisplayName, Binary: ag.Binary, Available: ag.Available, Version: ag.Version, Protocol: ag.Protocol, AuthReady: ag.AuthReady, Capabilities: append([]string(nil), ag.Capabilities...)})
			}
			models := make([]compute.LocalModelServerInfo, 0, len(node.LocalModels))
			for _, lm := range node.LocalModels {
				models = append(models, compute.LocalModelServerInfo{Engine: lm.Engine, BaseURL: lm.BaseURL, ProbeURL: lm.ProbeURL, Protocol: lm.Protocol, Status: lm.Status, LatencyMs: lm.LatencyMs, Models: append([]string(nil), lm.Models...)})
			}
			connNode := effectiveNodeID
			if _, err := computeSvc.UpdateNodeCapabilities(nCtx, node.Slug, compute.UpdateNodeCapabilitiesInput{
				Name: node.Name, Kind: node.Kind, Transport: compute.NodeTransportReverseWS, Capabilities: node.Capabilities,
				InstalledAgents: agents, LocalModels: models, MaxSlots: node.MaxSlots, ActiveSlots: node.ActiveSlots, Status: compute.NodeStatusOnline, ConnectedControlNode: &connNode,
			}); err != nil {
				slog.Warn("failed to sync compute node capabilities", "slug", node.Slug, "error", err)
			}
		}),
		bridge.WithOnNodeOffline(func(slug, reason string) {
			if computeSvc == nil {
				return
			}
			offCtx, cancelOff := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancelOff()
			clearNode := ""
			if _, err := computeSvc.UpdateNodeCapabilities(offCtx, slug, compute.UpdateNodeCapabilitiesInput{
				Transport: compute.NodeTransportReverseWS, Status: compute.NodeStatusOffline, ConnectedControlNode: &clearNode, ClearIfControlNode: effectiveNodeID,
			}); err != nil {
				slog.Debug("compute node offline status sync skipped", "slug", slug, "reason", reason, "error", err)
			}
		}),
	)
}

func initOptionalBlobStore(ctx context.Context, cfg config.Config, blockedPorts []int) (drivers.BlobStore, error) {
	if cfg.StorageBackend != config.StorageBackendS3 {
		return nil, nil
	}
	s3Store, err := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
		Endpoint: cfg.S3Endpoint, PublicEndpoint: cfg.S3PublicEndpoint, Region: cfg.S3Region, Bucket: cfg.S3Bucket, Prefix: cfg.S3Prefix,
		AccessKeyID: cfg.S3AccessKeyID, SecretAccessKey: cfg.S3SecretAccessKey, UsePathStyle: cfg.S3UsePathStyle,
		AllowPrivateLAN: cfg.S3AllowPrivateLAN, AllowLoopback: cfg.S3AllowPrivateLAN, BlockedPorts: blockedPorts,
	})
	if err != nil {
		return nil, fmt.Errorf("configure s3 blob store: %w", err)
	}
	ensureCtx, cancelEnsure := context.WithTimeout(ctx, 15*time.Second)
	ensureErr := s3Store.EnsureReady(ensureCtx)
	cancelEnsure()
	if ensureErr != nil {
		return nil, fmt.Errorf("ensure s3 blob store bucket ready: %w", ensureErr)
	}
	slog.Info("s3 blob store ready", "endpoint", cfg.S3Endpoint, "bucket", cfg.S3Bucket, "path_style", cfg.S3UsePathStyle)
	return s3Store, nil
}

func buildChannelReverseWSHub(cfg config.Config, extRegistry *registry.Registry) *bridge.ReverseWSHub {
	wsHub := bridge.NewReverseWSHub()
	wsHub.SetOnPluginRegister(func(_ context.Context, info bridge.ConnectedPluginInfo) {
		slug := strings.TrimSpace(info.Slug)
		if extRegistry == nil || slug == "" {
			return
		}
		ver := strings.TrimSpace(info.Version)
		if ver == "" {
			ver = config.Version
		}
		provides := make([]string, 0, len(info.Adapters)+3)
		seenAdapters := make(map[string]bool, len(info.Adapters)+1)
		supportsCards := info.CardCap.SupportsNativeCard || info.CardCap.Tier == ""
		supportsButtons := info.CardCap.SupportsInlineButtons || supportsCards
		if supportsCards {
			provides = append(provides, "channel.cards")
		}
		if supportsButtons {
			provides = append(provides, "channel.buttons")
		}
		for _, adapter := range info.Adapters {
			if drv := strings.ToLower(strings.TrimSpace(adapter)); drv != "" && !seenAdapters[drv] {
				seenAdapters[drv] = true
				provides = append(provides, "channel.driver:"+drv)
			}
		}
		if len(seenAdapters) == 0 {
			provides = append(provides, "channel.driver:"+slug)
		}
		m := &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2, ID: "ext.channel." + slug, Slug: slug, Version: ver,
			Name: map[string]string{"en": slug, "zh-CN": slug}, Description: map[string]string{"en": "Connected Reverse WebSocket JSON-RPC 2.0 channel plugin"},
			License:  "Apache-2.0",
			Runtime:  extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS, Endpoint: BuildReverseWSEndpointURL(cfg, slug)},
			Provides: provides,
		}
		if err := extRegistry.UpsertManifest(m, func(hCtx context.Context) extsdk.HealthStatus {
			if res, err := wsHub.CheckHealth(hCtx, slug); err != nil || !res.OK {
				msg := "unhealthy"
				if err != nil {
					msg = err.Error()
				}
				return extsdk.HealthStatus{Healthy: false, State: "degraded", Message: msg, CheckedAt: time.Now().UTC()}
			}
			return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "connected", CheckedAt: time.Now().UTC()}
		}); err != nil {
			slog.Warn("failed to register connected channel plugin in extRegistry", "slug", slug, "endpoint", m.Runtime.Endpoint, "error", err)
		}
	})
	wsHub.SetOnPluginDisconnect(func(slug, reason string) {
		if extRegistry == nil || strings.TrimSpace(slug) == "" {
			return
		}
		if _, stillConnected := wsHub.PluginInfo(slug); stillConnected {
			return
		}
		if err := extRegistry.Unregister(slug); err != nil && !errors.Is(err, registry.ErrNotFound) {
			slog.Warn("failed to unregister disconnected channel plugin", "slug", slug, "reason", reason, "error", err)
		}
	})
	return wsHub
}

func publishCloudEvent(ctx context.Context, container *extruntime.Container, eventBus drivers.EventBus, eventType, source, orgID, spaceID string, payload any) error {
	if ctx == nil {
		ctx = context.Background()
	}
	eventID, orgID, spaceID := uuid.NewString(), strings.TrimSpace(orgID), strings.TrimSpace(spaceID)
	var errs []error
	if container != nil {
		if evt, err := extsdk.NewDomainEvent(eventID, eventType, source, orgID, spaceID, "", payload); err != nil {
			errs = append(errs, err)
		} else if err := container.RootScope().PublishEvent(ctx, evt); err != nil {
			errs = append(errs, err)
		}
	}
	if eventBus != nil && (container == nil || !container.Events().IsBridgedTo(eventBus)) {
		if raw, err := json.Marshal(payload); err != nil {
			errs = append(errs, err)
		} else if err := eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion, ID: eventID, Type: eventType, Source: source,
			OrgID: orgID, SpaceID: spaceID, Time: time.Now().UTC(), Data: raw,
		}); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func publishSystemUpdateNoticeEvent(ctx context.Context, container *extruntime.Container, eventBus drivers.EventBus, n coreops.SystemUpdateNotice) error {
	return publishCloudEvent(ctx, container, eventBus, contracts.EventSystemUpdateNotice, "fdbase/core/ops/updater", "", "", contracts.SystemUpdateNoticeEvent{
		NoticeKey: n.NoticeKey, Kind: n.Kind, Severity: n.Severity, Title: n.Title, Summary: n.Summary,
		CurrentVersion: n.CurrentVersion, TargetVersion: n.TargetVersion, DeployMode: n.DeployMode,
		MigrationRisk: n.MigrationRisk, Highlights: n.Highlights, CVEIDs: n.CVEIDs,
	})
}

func subscribeApprovalCardRequests(eventBus drivers.EventBus, container *extruntime.Container, approvalSvc *approvals.Service, publicURL string) {
	if eventBus == nil || approvalSvc == nil {
		return
	}
	_, _ = eventBus.Subscribe(approvals.EventApprovalCreated, func(eCtx context.Context, ev drivers.Event) {
		var p approvals.ApprovalEventData
		if json.Unmarshal(ev.Data, &p) != nil || p.ApprovalID == "" {
			return
		}
		if req, err := approvalSvc.Get(eCtx, p.ApprovalID); err == nil {
			if card, cErr := approvalSvc.BuildAbstractCard(req, publicURL); cErr == nil && card != nil {
				_ = publishCloudEvent(eCtx, container, eventBus, contracts.EventApprovalCardRequested, "fdbase/core/approvals", req.OrgID, req.SpaceID,
					contracts.ApprovalCardRequestedEvent{ApprovalID: req.ID, OrgID: req.OrgID, SpaceID: req.SpaceID, PublicURL: publicURL, Card: card})
			}
		}
	})
}

func registerEmbeddedNodeHeartbeat(ctx context.Context, dbMgr *platformdb.Manager, computeSvc *compute.Service, runtimeLabel, publicURL string) {
	if computeSvc == nil {
		return
	}
	primaryOrgID, orgErr := auth.LookupPrimaryOrgIDPG(ctx, dbMgr.Pooled())
	if orgErr != nil || primaryOrgID == "" {
		if orgErr != nil {
			slog.Warn("skipping embedded compute node heartbeat: failed to lookup primary organization", "error", orgErr)
		}
		return
	}
	if _, hbErr := computeSvc.HeartbeatNode(ctx, compute.HeartbeatNodeInput{
		OrgID: primaryOrgID, Slug: "fdbased-embedded", Name: "FDBase Embedded Control Node", Kind: compute.NodeKindEmbedded,
		RuntimeDriver: runtimeLabel, MaxSlots: 4, ActiveSlots: 0, EndpointURL: publicURL, Status: compute.NodeStatusOnline, LeaseTTL: 10 * time.Minute,
	}); hbErr != nil {
		slog.Warn("failed to register embedded compute node heartbeat", "org_id", primaryOrgID, "error", hbErr)
	}
}

func subscribeAuthRevokedFanout(eventBus drivers.EventBus, cordisContainer *extruntime.Container, runTokens *gateway.RunTokenManager, authEvents *auth.EventHub, computeSvc *compute.Service, computeNodeHub *bridge.ComputeNodeWSHub, haBus *platformha.ControlBus) {
	_, _ = eventBus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, ev drivers.Event) {
		var payload auth.AuthRevokedPayload
		if json.Unmarshal(ev.Data, &payload) != nil || payload.UserID == "" {
			return
		}
		runTokens.RevokeUser(payload.UserID)
		_ = PublishCoreUserRevoked(context.Background(), cordisContainer, nil, payload.OrgID, payload.UserID, payload.Reason)
		if authEvents != nil {
			authEvents.BroadcastAuthRevoked(payload.UserID, payload.Reason)
		}
		if computeSvc != nil {
			rCtx, cancelR := context.WithTimeout(context.Background(), 3*time.Second)
			if _, rErr := computeSvc.RevokeNodesByOwner(rCtx, payload.OrgID, payload.UserID); rErr != nil {
				slog.Warn("failed to revoke user compute nodes on auth.revoked", "user_id", payload.UserID, "error", rErr)
			}
			cancelR()
		}
		if computeNodeHub != nil {
			closeCode := int(bridge.StatusCodeAuthRevoked)
			if payload.Reason == "user_disabled" {
				closeCode = int(bridge.StatusCodeUserDisabled)
			}
			computeNodeHub.DisconnectUser(payload.UserID, closeCode, payload.Reason)
		}
		if haBus != nil && !strings.HasPrefix(ev.Source, "ha:") {
			pubCtx, cancelPub := context.WithTimeout(context.Background(), 2*time.Second)
			if pubErr := haBus.Publish(pubCtx, platformha.ControlSignal{Type: platformha.EventAuthRevoked, OrgID: payload.OrgID, UserID: payload.UserID, Reason: payload.Reason}); pubErr != nil {
				slog.Warn("failed to publish cross-node auth_revoked signal", "user_id", payload.UserID, "error", pubErr)
			}
			cancelPub()
		}
	})
}
