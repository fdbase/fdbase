package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/realchendahuang/fdbase/server/internal/compose/aiwiring"
	"github.com/realchendahuang/fdbase/server/internal/compose/clusterbridge"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	platformwebhooks "github.com/realchendahuang/fdbase/server/internal/platform/webhooks"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// RunDaemon boots and runs the full FDBase control plane daemon until SIGINT/SIGTERM.
func RunDaemon(cfg config.Config) {
	if err := cfg.EnsureDataDirs(); err != nil {
		slog.Error("failed to initialize data directories", "data_dir", cfg.DataDir, "error", err)
		os.Exit(1)
	}

	runtimeDriver, computeRuntimeLabel, err := InitRuntimeDriver(cfg)
	if err != nil {
		slog.Error("failed to initialize runtime driver", "runtime_driver", cfg.RuntimeDriver, "error", err)
		os.Exit(1)
	}
	if cr, ok := runtimeDriver.(*drivers.ContainerRuntime); ok {
		probeCtx, probeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		if dErr := cr.CheckDaemon(probeCtx); dErr != nil {
			slog.Warn("container runtime daemon probe failed; container spawns will fail until daemon is reachable",
				"driver", cr.Name(),
				"binary", cr.Config().Binary,
				"image", cr.Config().Image,
				"error", dErr,
			)
		}
		probeCancel()
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:     cfg.MasterKey,
		MasterKeyPrev: cfg.MasterKeyPrev,
		DataDir:       cfg.DataDir,
	})
	if err != nil {
		slog.Error("failed to initialize encryption vault", "error", err)
		os.Exit(1)
	}

	memAdmission := platformmem.NewAdmission(platformmem.Config{
		HostMemoryMB: cfg.HostMemoryLimitMB,
	})
	memSnap := memAdmission.Snapshot()

	extRegistry := registry.New()
	brandMgr := brand.NewManager(cfg.DataDir)
	eventBus := drivers.NewMemoryEventBus()
	defer func() { _ = eventBus.Close() }()

	enabledModules, profileErr := ResolveEnabledBuiltinModules(cfg)
	if profileErr != nil {
		slog.Error("failed to resolve FDBASE_PROFILE / FDBASE_PATCH_FILE", "profile", cfg.Profile, "patch_file", cfg.PatchFile, "error", profileErr)
		os.Exit(1)
	}

	opsProbe := drivers.NewStandardOpsProbe(drivers.DefaultProbeTimeout)
	opsProbe.RegisterLiveness("process", func(_ context.Context) drivers.CheckResult {
		return drivers.CheckResult{
			Name:      "process",
			Status:    drivers.StatusOK,
			Message:   "fdbased alive",
			CheckedAt: time.Now().UTC(),
		}
	})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	opsProbe.SetMigrating(true)
	store, dbMgr, cleanupDB, err := InitStore(ctx, cfg)
	if err != nil {
		slog.Error("failed to initialize storage backend", "error", err)
		os.Exit(1)
	}
	defer cleanupDB()

	// Probe optional PostgreSQL capabilities BEFORE migrations so rag-pgvector activation is known.
	pgCaps := storage.DetectCapabilities(ctx, dbMgr.Pooled())
	ragEnabled, ragErr := ResolveRAGPluginEnabled(cfg, pgCaps.PGVector)
	if ragErr != nil {
		slog.Error("failed to resolve rag-pgvector activation state", "error", ragErr)
		os.Exit(1)
	}

	migrationModules := make(map[string]bool, len(enabledModules)+1)
	for k, v := range enabledModules {
		if v {
			migrationModules[k] = true
		}
	}
	if ragEnabled {
		migrationModules[ragpgvector.ModuleSlug] = true
	}

	// Startup Schema Version Guard + serialized global-lock migrations (core + auth/jobs + ONLY enabled L3 modules).
	if err := RunAllMigrationsLocked(ctx, dbMgr.Direct(), migrationModules); err != nil {
		if errors.Is(err, storage.ErrIncompatibleSchema) {
			slog.Error("startup aborted by schema version guard", "version", config.Version, "error", err)
		} else {
			slog.Error("postgres migration failed", "error", err)
		}
		os.Exit(1)
	}

	var containerOpts []extruntime.ContainerOption
	if pgCaps.PGVector {
		containerOpts = append(containerOpts, extruntime.WithPGCapabilities("pg.extension:vector"))
	}
	cordisContainer := extruntime.NewContainer(containerOpts...)
	wireHub := NewCordisWireHub(cordisContainer, extRegistry)
	refineryActive, refErr := ResolveRefineryPluginEnabled(cfg, enabledModules)
	if refErr != nil {
		slog.Error("failed to resolve ext-refinery activation state", "error", refErr)
		os.Exit(1)
	}
	refineryEnabled := refineryActive

	opsProbe.RegisterReadiness("postgres", func(pCtx context.Context) drivers.CheckResult {
		start := time.Now()
		if err := dbMgr.Ping(pCtx); err != nil {
			return drivers.CheckResult{
				Name:      "postgres",
				Status:    drivers.StatusDown,
				Message:   err.Error(),
				LatencyMS: time.Since(start).Milliseconds(),
				CheckedAt: time.Now().UTC(),
			}
		}
		return drivers.CheckResult{
			Name:      "postgres",
			Status:    drivers.StatusOK,
			Message:   "connected",
			LatencyMS: time.Since(start).Milliseconds(),
			CheckedAt: time.Now().UTC(),
		}
	})
	go StartPartitionMaintainer(ctx, dbMgr)

	if enabledModules[kb.ModuleSlug] {
		if spList, err := store.ListSpaces(ctx); err == nil {
			for _, sp := range spList {
				_, _ = kb.EnsureSpaceRootForMount(cfg.DataDir, sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			}
		}
	}

	runTokens, err := gateway.NewRunTokenManager(vault, gateway.DefaultRunTokenTTL)
	if err != nil {
		slog.Error("failed to initialize run token manager", "error", err)
		os.Exit(1)
	}
	if err := runTokens.AttachPool(ctx, dbMgr.Pooled()); err != nil {
		slog.Warn("failed to attach run token revocation persistence pool", "error", err)
	}

	startedAt := time.Now().UTC()

	var (
		authSvc          *auth.Service
		authEvents       = auth.NewEventHub()
		oidcSvc          *auth.OIDCService
		gwStore          *gateway.Store
		gwProxy          *gateway.ProxyHandler
		convSvc          *conversations.Service
		kbVFS            *kb.VFSService
		kbRefinery       *refinery.RefineryService
		kbSearch         *kb.SearchService
		kbEmbedder       *refinery.GatewayEmbedder
		extRefinery      *refinery.ExternalRefineryClient
		asrClient        meetings.ASRClient
		tablesStore      *tables.Store
		approvalSvc      *approvals.Service
		wfSvc            *workflows.Service
		projectsSvc      *projects.Service
		agentRoomsSvc    *agentrooms.Service
		gitKBSvc         *gitkb.Service
		meetingsSvc      *meetings.Service
		collabSvc        *collab.Service
		cloudAssetsSvc   *cloudassets.Service
		devStudioSvc     *devstudio.Service
		channelsSvc      *channels.Service
		wsHub            *bridge.ReverseWSHub
		computeSvc       *compute.Service
		computeNodeHub   *bridge.ComputeNodeWSHub
		runnerRegistry   *conversations.RunnerRegistry
		dualLedgerSvc    *coreops.DualLedgerService
		gdprSvc          *coreops.GDPRService
		supportBundleSvc *coreops.SupportBundleService
		backupMgr        *coreops.BackupManager
		updateSvc        *coreops.UpdateService
		haBus            *platformha.ControlBus
		jobPool          *platformjobs.WorkerPool
		piRunner         *conversations.PiRPCRunner
	)

	devLogHub := devstudio.NewLogHub(devstudio.DefaultLogHubCapacity)

	var blockedGatewayPorts []int
	if listenPort := netsec.ParseListenPort(cfg.Port); listenPort > 0 {
		blockedGatewayPorts = []int{listenPort}
	}
	gateway.SetCatalogRefreshURL(cfg.CatalogRefreshURL)

	effectiveNodeID := strings.TrimSpace(cfg.NodeID)
	if effectiveNodeID == "" {
		effectiveNodeID, _ = os.Hostname()
	}
	if strings.TrimSpace(effectiveNodeID) == "" {
		effectiveNodeID = "fdbase-node-local"
	}

	computeSvc = compute.NewService(compute.Config{
		Pool:     dbMgr.Pooled(),
		EventBus: eventBus,
	})

	computeNodeHub = bridge.NewComputeNodeWSHub(
		bridge.WithOnNodeCapabilities(func(nCtx context.Context, node conversations.OnlineComputeNode) {
			if computeSvc == nil {
				return
			}
			agents := make([]compute.InstalledAgentInfo, 0, len(node.InstalledAgents))
			for _, ag := range node.InstalledAgents {
				agents = append(agents, compute.InstalledAgentInfo{
					ID:           ag.ID,
					DisplayName:  ag.DisplayName,
					Binary:       ag.Binary,
					Available:    ag.Available,
					Version:      ag.Version,
					Protocol:     ag.Protocol,
					AuthReady:    ag.AuthReady,
					Capabilities: append([]string(nil), ag.Capabilities...),
				})
			}
			models := make([]compute.LocalModelServerInfo, 0, len(node.LocalModels))
			for _, lm := range node.LocalModels {
				models = append(models, compute.LocalModelServerInfo{
					Engine:    lm.Engine,
					BaseURL:   lm.BaseURL,
					ProbeURL:  lm.ProbeURL,
					Protocol:  lm.Protocol,
					Status:    lm.Status,
					LatencyMs: lm.LatencyMs,
					Models:    append([]string(nil), lm.Models...),
				})
			}
			connNode := effectiveNodeID
			if _, err := computeSvc.UpdateNodeCapabilities(nCtx, node.Slug, compute.UpdateNodeCapabilitiesInput{
				Name:                 node.Name,
				Kind:                 node.Kind,
				Transport:            compute.NodeTransportReverseWS,
				Capabilities:         node.Capabilities,
				InstalledAgents:      agents,
				LocalModels:          models,
				MaxSlots:             node.MaxSlots,
				ActiveSlots:          node.ActiveSlots,
				Status:               compute.NodeStatusOnline,
				ConnectedControlNode: &connNode,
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
				Transport:            compute.NodeTransportReverseWS,
				Status:               compute.NodeStatusOffline,
				ConnectedControlNode: &clearNode,
				ClearIfControlNode:   effectiveNodeID,
			}); err != nil {
				slog.Debug("compute node offline status sync skipped", "slug", slug, "reason", reason, "error", err)
			}
		}),
	)

	clusterBridge := clusterbridge.New(
		computeNodeHub,
		func(nCtx context.Context, slug string) (*compute.ComputeNode, error) {
			if computeSvc == nil {
				return nil, compute.ErrNotFound
			}
			return computeSvc.GetNodeBySlug(nCtx, "", slug)
		},
		func() *platformha.ControlBus { return haBus },
		effectiveNodeID,
	)

	tierAHITL := func(hCtx context.Context, req conversations.HITLPermissionRequest) (conversations.HITLPermissionDecision, error) {
		approver := aiwiring.BuildTierAHITLApprover(approvalSvc, eventBus)
		if approver == nil {
			return conversations.HITLPermissionDecision{Approved: false, Note: "approvals service unavailable"}, nil
		}
		return approver(hCtx, req)
	}

	runnerRegistry = conversations.NewRunnerRegistry(
		conversations.WithDefaultEngine("pi"),
		conversations.WithNodeBridge(clusterBridge),
		conversations.WithLocalDiscovery(conversations.DiscoverLocalCLIAgents),
		conversations.WithSpacePolicyResolver(func(pCtx context.Context, spaceID string) (string, error) {
			if strings.TrimSpace(spaceID) == "" {
				return conversations.SpaceModelPolicyAny, nil
			}
			if gwStore != nil {
				if p, ok := auth.PrincipalFromContext(pCtx); ok && strings.TrimSpace(p.Org.ID) != "" {
					return gwStore.SpaceModelPolicy(pCtx, p.Org.ID, spaceID)
				}
			}
			if ext, ok := store.(storage.ExtendedStore); ok {
				return ext.GetSpaceModelPolicy(pCtx, spaceID)
			}
			return conversations.SpaceModelPolicyAny, nil
		}),
	)
	RegisterServerACPRunners(runnerRegistry, cfg, runtimeDriver, tierAHITL)

	metricsCfg := coreops.MetricsConfig{
		Pool:      dbMgr.Pooled(),
		Admission: memAdmission,
		DataDir:   cfg.DataDir,
		StartedAt: startedAt,
	}
	bundleCfg := coreops.SupportBundleConfig{
		Pool:      dbMgr.Pooled(),
		Admission: memAdmission,
		DataDir:   cfg.DataDir,
		Version:   config.Version,
		StartedAt: startedAt,
	}

	{
		authSvc = auth.NewService(dbMgr.Pooled(), eventBus)
		oidcSvc = auth.NewOIDCService(dbMgr.Pooled(), authSvc, vault, auth.WithOIDCNetsecPolicy(netsec.Policy{
			AllowPrivateLAN: cfg.GatewayAllowPrivateLAN,
			BlockedPorts:    blockedGatewayPorts,
			DisableProxy:    true,
		}))

		gwStore, err = gateway.NewStore(dbMgr.Pooled(), vault)
		if err != nil {
			slog.Error("failed to initialize gateway store", "error", err)
			os.Exit(1)
		}
		gwStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{
			AllowPrivateLAN: cfg.GatewayAllowPrivateLAN,
			BlockedPorts:    blockedGatewayPorts,
		})

		gwProxy, err = gateway.NewProxyHandler(
			runTokens,
			gwStore,
			gateway.WithAllowPrivateLAN(cfg.GatewayAllowPrivateLAN),
			gateway.WithBlockedPorts(blockedGatewayPorts...),
			gateway.WithLocalLLMNodeProxy(clusterBridge),
		)
		if err != nil {
			slog.Error("failed to initialize gateway proxy", "error", err)
			os.Exit(1)
		}
		gwClient := gateway.NewClient(
			gwStore,
			gateway.WithClientAllowPrivateLAN(cfg.GatewayAllowPrivateLAN),
			gateway.WithClientBlockedPorts(blockedGatewayPorts...),
		)

		var blobStore drivers.BlobStore
		if cfg.StorageBackend == config.StorageBackendS3 {
			s3Store, bErr := drivers.NewS3BlobStore(drivers.S3BlobStoreConfig{
				Endpoint:        cfg.S3Endpoint,
				PublicEndpoint:  cfg.S3PublicEndpoint,
				Region:          cfg.S3Region,
				Bucket:          cfg.S3Bucket,
				Prefix:          cfg.S3Prefix,
				AccessKeyID:     cfg.S3AccessKeyID,
				SecretAccessKey: cfg.S3SecretAccessKey,
				UsePathStyle:    cfg.S3UsePathStyle,
				AllowPrivateLAN: cfg.S3AllowPrivateLAN,
				AllowLoopback:   cfg.S3AllowPrivateLAN,
				BlockedPorts:    blockedGatewayPorts,
			})
			if bErr != nil {
				slog.Error("failed to configure s3 blob store", "endpoint", cfg.S3Endpoint, "bucket", cfg.S3Bucket, "error", bErr)
				os.Exit(1)
			}
			ensureCtx, cancelEnsure := context.WithTimeout(ctx, 15*time.Second)
			ensureErr := s3Store.EnsureReady(ensureCtx)
			cancelEnsure()
			if ensureErr != nil {
				slog.Error("failed to ensure s3 blob store bucket ready", "endpoint", cfg.S3Endpoint, "bucket", cfg.S3Bucket, "error", ensureErr)
				os.Exit(1)
			}
			blobStore = s3Store
			defer func() { _ = blobStore.Close() }()
			slog.Info("s3 blob store ready", "endpoint", cfg.S3Endpoint, "bucket", cfg.S3Bucket, "path_style", cfg.S3UsePathStyle)
		}

		supportBundleSvc = coreops.NewSupportBundleService(bundleCfg)
		auditSvc := coreops.NewAuditService(dbMgr.Pooled())

		aiDeps := &aiwiring.Deps{
			ResolveDefaultOrgID: func(rCtx context.Context) string {
				return auth.LookupDefaultOrgIDPG(rCtx, dbMgr.Pooled())
			},
			ResolveSpaceSlug: func(rCtx context.Context, spaceID string) string {
				return storage.LookupSpaceSlugByID(rCtx, dbMgr.Pooled(), spaceID)
			},
			DataDir:        cfg.DataDir,
			GatewayStore:   gwStore,
			GatewayClient:  gwClient,
			RunnerRegistry: runnerRegistry,
			ExtRegistry:    extRegistry,
			Container:      cordisContainer,
			ToolRegistry:   cordisContainer.Tools(),
			EventBus:       eventBus,
		}

		if enabledModules[kb.ModuleSlug] {
			kbVFS, err = kb.NewVFSService(kb.VFSConfig{
				DataDir:   cfg.DataDir,
				Pool:      dbMgr.Pooled(),
				EventBus:  eventBus,
				Admission: memAdmission,
				BlobStore: blobStore,
			})
			if err != nil {
				slog.Error("failed to initialize kb vfs service", "error", err)
				os.Exit(1)
			}
			defer func() { _ = kbVFS.Close() }()
			aiDeps.KBVFS = kbVFS

			if refineryActive && strings.TrimSpace(cfg.RefineryURL) != "" {
				extRefinery, err = refinery.NewExternalRefineryClient(refinery.ExternalRefineryConfig{
					BaseURL:              cfg.RefineryURL,
					APIKey:               cfg.RefineryAPIKey,
					Engine:               cfg.RefineryEngine,
					AllowPrivateLoopback: true,
				})
				if err != nil {
					slog.Error("failed to initialize external refinery client", "url", cfg.RefineryURL, "engine", cfg.RefineryEngine, "error", err)
					os.Exit(1)
				}
			}

			if refineryActive {
				kbEmbedder = aiwiring.BuildKBEmbedder(aiDeps)
				aiDeps.SetKBEmbedder(kbEmbedder)

				kbRefinery, err = refinery.NewRefineryService(refinery.RefineryConfig{
					DataDir:        cfg.DataDir,
					VFS:            kbVFS,
					EventBus:       eventBus,
					Admission:      memAdmission,
					ExternalClient: extRefinery,
					Embedder:       kbEmbedder,
				})
				if err != nil {
					slog.Error("failed to initialize ext-refinery service", "error", err)
					os.Exit(1)
				}
				defer func() { _ = kbRefinery.Close() }()
			}

			kbSearch = kb.NewSearchService(dbMgr.Pooled())
			aiDeps.KBSearch = kbSearch
		}

		if enabledModules[tables.ModuleSlug] {
			tablesStore = tables.NewStoreWithPools(dbMgr.Pooled(), dbMgr.Direct(), tables.WithEventBus(eventBus))
			aiDeps.TablesStore = tablesStore
		}
		approvalSvc = approvals.NewService(dbMgr.Pooled(), eventBus)
		aiDeps.ApprovalsSvc = approvalSvc

		var convHub *conversations.Hub
		nodeID := strings.TrimSpace(cfg.NodeID)
		if nodeID == "" {
			nodeID, _ = os.Hostname()
		}
		if strings.TrimSpace(nodeID) == "" {
			nodeID = "fdbase-node-local"
		}

		jobPool, err = platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
			Pool:       dbMgr.Pooled(),
			DirectPool: dbMgr.Direct(),
			WorkerID:   nodeID,
			Channel:    platformjobs.NotifyChannel,
			Queues: map[string]platformjobs.QueueConfig{
				platformjobs.QueueRefinery:      {MaxWorkers: 1},
				"refinery_fast":                 {MaxWorkers: 2},
				"refinery_heavy":                {MaxWorkers: 1},
				platformjobs.QueueTableRecalc:   {MaxWorkers: 2},
				platformjobs.QueueHITLResume:    {MaxWorkers: 4},
				platformjobs.QueueWorkflowAsync: {MaxWorkers: 2},
			},
		})
		if err != nil {
			slog.Error("failed to initialize pg17 jobs worker pool", "error", err)
			os.Exit(1)
		}

		if enabledModules[conversations.ModuleSlug] {
			convStore := conversations.NewPGStore(dbMgr.Pooled())
			convHub = conversations.NewHub(0)
			aiDeps.ConvStore = convStore
			aiDeps.ConvHub = convHub

			piRunner, err = BuildPiRPCRunner(cfg, runtimeDriver, gwStore, runTokens)
			if err != nil {
				slog.Error("failed to initialize PiRPCRunner", "error", err)
				os.Exit(1)
			}
			_ = runnerRegistry.Register(piRunner)
			aiDeps.PiRunner = piRunner
			convRunner := aiwiring.BuildUnifiedConversationRunner(aiDeps)
			convSvc = conversations.NewService(convStore, convHub, memAdmission, convRunner, conversations.WithOwnerNode(nodeID))
			if computeNodeHub != nil {
				type mirroredRunInfo struct {
					convID   string
					nodeSlug string
				}
				var mirroredRuns sync.Map
				computeNodeHub.SetOnExternalRunEvent(func(ev bridge.ExternalRunEvent) {
					var info mirroredRunInfo
					if cached, ok := mirroredRuns.Load(ev.RunID); ok {
						info = cached.(mirroredRunInfo)
					} else {
						rCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
						run, err := convStore.GetRun(rCtx, ev.RunID)
						cancel()
						if err != nil || run.ExecutionLocality != conversations.LocalityDesktopLocal {
							return
						}
						var meta struct {
							ComputeNodeSlug string `json:"compute_node_slug"`
						}
						_ = json.Unmarshal(run.RunnerMeta, &meta)
						info = mirroredRunInfo{convID: run.ConversationID, nodeSlug: strings.TrimSpace(meta.ComputeNodeSlug)}
						mirroredRuns.Store(ev.RunID, info)
					}
					if info.nodeSlug != "" && info.nodeSlug != ev.NodeSlug {
						return
					}
					evType := string(ev.Event.Type)
					if evType == "" {
						evType = conversations.EventStatus
					}
					convHub.Publish(info.convID, evType, map[string]any{
						"run_id":       ev.RunID,
						"node_slug":    ev.NodeSlug,
						"seq":          ev.Seq,
						"delta":        ev.Event.Delta,
						"tool_call_id": ev.Event.ToolCallID,
						"tool_name":    ev.Event.ToolName,
						"payload":      ev.Event.Payload,
					})
					switch ev.Kind {
					case "completed", "done", "failed", "error", "aborted":
						mirroredRuns.Delete(ev.RunID)
					}
				})
			}
		}

		clusterSecret := strings.TrimSpace(cfg.ClusterSecret)
		if clusterSecret == "" {
			if derived, dErr := vault.DeriveKey("fdbase-cluster-ha-hmac", 32); dErr == nil {
				clusterSecret = fmt.Sprintf("%x", derived)
			}
		}
		haPeers := platformha.NewPeerRegistry(nodeID, cfg.NodePeerURL, platformha.ParsePeers(cfg.ClusterPeers))
		haPeers.SetSelfMeta(config.Version, cfg.DeployMode)
		haBus, err = platformha.NewControlBus(platformha.BusConfig{
			DirectPool:    dbMgr.Direct(),
			NodeID:        nodeID,
			Channel:       cfg.ClusterChannel,
			Peers:         haPeers,
			ClusterSecret: clusterSecret,
		})
		if err != nil {
			slog.Error("failed to initialize HA control bus", "error", err)
			os.Exit(1)
		}
		if err := haBus.Start(ctx); err != nil {
			slog.Error("failed to start HA control bus", "error", err)
			os.Exit(1)
		}
		defer func() { _ = haBus.Close() }()
		runTokens.SetControlBus(haBus)

		// Mount FDBase Channel Plugin Protocol JSON-RPC 2.0 Reverse WS bridge ONLY when channels module is enabled.
		if enabledModules[channels.ModuleSlug] {
			wsHub = bridge.NewReverseWSHub()
			wsHub.SetOnPluginRegister(func(_ context.Context, info bridge.ConnectedPluginInfo) {
				if extRegistry == nil || strings.TrimSpace(info.Slug) == "" {
					return
				}
				slug := strings.TrimSpace(info.Slug)
				ver := strings.TrimSpace(info.Version)
				if ver == "" {
					ver = config.Version
				}
				channelContribs := make([]extsdk.ChannelContribution, 0, len(info.Adapters)+1)
				seenAdapters := make(map[string]struct{}, len(info.Adapters)+1)
				supportsCards := info.CardCap.SupportsNativeCard || info.CardCap.Tier == ""
				supportsButtons := info.CardCap.SupportsInlineButtons || info.CardCap.SupportsNativeCard || info.CardCap.Tier == ""
				for _, adapter := range info.Adapters {
					drv := strings.TrimSpace(adapter)
					if drv == "" {
						continue
					}
					if _, dup := seenAdapters[drv]; dup {
						continue
					}
					seenAdapters[drv] = struct{}{}
					channelContribs = append(channelContribs, extsdk.ChannelContribution{
						Driver:          drv,
						SupportsCards:   supportsCards,
						SupportsButtons: supportsButtons,
					})
				}
				if len(channelContribs) == 0 {
					channelContribs = append(channelContribs, extsdk.ChannelContribution{
						Driver:          slug,
						SupportsCards:   supportsCards,
						SupportsButtons: supportsButtons,
					})
				}
				m := &extsdk.Manifest{
					SchemaVersion: extsdk.SchemaVersionV1,
					ID:            "ext.channel." + slug,
					Slug:          slug,
					Version:       ver,
					Name:          map[string]string{"en": slug, "zh-CN": slug},
					Description:   map[string]string{"en": "Connected Reverse WebSocket JSON-RPC 2.0 channel plugin"},
					License:       "Apache-2.0",
					Runtime: extsdk.RuntimeSpec{
						Tier:      extsdk.TierSidecar,
						Transport: extsdk.TransportReverseWS,
						Endpoint:  BuildReverseWSEndpointURL(cfg, slug),
					},
					Contributes: extsdk.Contributes{
						Channels: channelContribs,
					},
				}
				if err := extRegistry.UpsertManifest(m, func(hCtx context.Context) extsdk.HealthStatus {
					res, err := wsHub.CheckHealth(hCtx, slug)
					if err != nil || !res.OK {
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
				// Guard against racing with a newer replacement connection for the same slug.
				if _, stillConnected := wsHub.PluginInfo(slug); stillConnected {
					return
				}
				if err := extRegistry.Unregister(slug); err != nil && !errors.Is(err, registry.ErrNotFound) {
					slog.Warn("failed to unregister disconnected channel plugin", "slug", slug, "reason", reason, "error", err)
				}
			})
			chStore := channels.NewStore(dbMgr.Pooled(), vault)
			locker := drivers.NewMemoryLocker()
			pwaKey, _ := vault.DeriveKey(platformcrypto.DomainAppHMAC, 32)
			var inboundRefTrigger platformdb.RefineryTrigger
			if kbRefinery != nil {
				inboundRefTrigger = kbRefinery
			}
			channelsSvc = channels.NewService(channels.ServiceConfig{
				Store:           chStore,
				Hub:             wsHub,
				WebhookVerifier: bridge.NewWebhookVerifier(),
				EventBus:        eventBus,
				Locker:          locker,
				InboundSink:     &ChannelInboundAdapter{VFS: kbVFS, Refinery: inboundRefTrigger, Convs: convSvc},
				ApprovalDecider: &ChannelApprovalAdapter{Approvals: approvalSvc, PublicURL: cfg.PublicURL},
				PublicBaseURL:   cfg.PublicURL,
				PWASignSecret:   string(pwaKey),
				DefaultSpace:    "org-all",
			})

			// Broadcast newly created HITL approvals to connected channel plugins (best-effort)
			_, _ = eventBus.Subscribe(approvals.EventApprovalCreated, func(eCtx context.Context, ev drivers.Event) {
				var payload approvals.ApprovalEventData
				if json.Unmarshal(ev.Data, &payload) != nil || payload.ApprovalID == "" {
					return
				}
				req, gErr := approvalSvc.Get(eCtx, payload.ApprovalID)
				if gErr != nil {
					return
				}
				card, cErr := approvalSvc.BuildAbstractCard(req, cfg.PublicURL)
				if cErr != nil || card == nil {
					return
				}
				_, _ = channelsSvc.BroadcastApprovalCard(eCtx, card)
			})
		}

		// Record Impact business outcome audit increments from domain CloudEvents (zero cross-module imports).
		_, _ = eventBus.Subscribe(extsdk.EventVFSFileUpserted, func(eCtx context.Context, ev drivers.Event) {
			if strings.TrimSpace(ev.OrgID) == "" {
				return
			}
			var payload struct {
				FileID  string `json:"file_id"`
				RelPath string `json:"rel_path"`
				ActorID string `json:"actor_id"`
			}
			_ = json.Unmarshal(ev.Data, &payload)
			if strings.HasPrefix(strings.TrimSpace(payload.RelPath), ".meetings/") {
				return
			}
			actorID := strings.TrimSpace(payload.ActorID)
			actorType := "user"
			if actorID == "" {
				actorID = "vfs"
				actorType = "system"
			}
			baseCtx := context.Background()
			if eCtx != nil {
				baseCtx = context.WithoutCancel(eCtx)
			}
			go func() {
				auditCtx, cancel := context.WithTimeout(baseCtx, 3*time.Second)
				defer cancel()
				_ = approvalSvc.RecordAudit(auditCtx, approvals.AuditEntry{
					OrgID:      ev.OrgID,
					SpaceID:    ev.SpaceID,
					ActorType:  actorType,
					ActorID:    actorID,
					Action:     extsdk.EventVFSFileUpserted,
					TargetType: "space_file",
					TargetID:   payload.FileID,
					ImpactMetrics: map[string]any{
						"documents_processed":   1,
						"estimated_hours_saved": 0.35,
					},
					Detail: map[string]any{
						"rel_path": payload.RelPath,
					},
				})
			}()
		})

		_, _ = eventBus.Subscribe("ext.workflows.run.completed", func(eCtx context.Context, ev drivers.Event) {
			if strings.TrimSpace(ev.OrgID) == "" {
				return
			}
			var payload struct {
				WorkflowID string `json:"workflow_id"`
				RunID      string `json:"run_id"`
			}
			_ = json.Unmarshal(ev.Data, &payload)
			baseCtx := context.Background()
			if eCtx != nil {
				baseCtx = context.WithoutCancel(eCtx)
			}
			go func() {
				auditCtx, cancel := context.WithTimeout(baseCtx, 3*time.Second)
				defer cancel()
				_ = approvalSvc.RecordAudit(auditCtx, approvals.AuditEntry{
					OrgID:      ev.OrgID,
					SpaceID:    ev.SpaceID,
					ActorType:  "system",
					ActorID:    "mod-workflows",
					Action:     "ext.workflows.run.completed",
					TargetType: "workflow_run",
					TargetID:   payload.RunID,
					ImpactMetrics: map[string]any{
						"workflows_completed":   1,
						"estimated_hours_saved": 0.25,
					},
					Detail: map[string]any{
						"workflow_id": payload.WorkflowID,
						"run_id":      payload.RunID,
					},
				})
			}()
		})

		dualLedgerSvc = coreops.NewDualLedgerService(dbMgr.Pooled())
		gdprSvc = coreops.NewGDPRService(dbMgr.Pooled(), eventBus)

		// Invert ALL core capabilities and profile/patch-enabled built-in modules through Cordis plugin Scopes.
		// Disabled modules never initialize, never mount HTTP routes (404), and never register tools/search/schedulers.
		bootstrap := &BuiltinBootstrapState{
			Cfg:              cfg,
			DBMgr:            dbMgr,
			Store:            store,
			Vault:            vault,
			EventBus:         eventBus,
			ExtRegistry:      extRegistry,
			Container:        cordisContainer,
			AuthSvc:          authSvc,
			GWStore:          gwStore,
			ConvSvc:          convSvc,
			ConvHub:          convHub,
			RunnerRegistry:   runnerRegistry,
			ComputeSvc:       computeSvc,
			KBVFS:            kbVFS,
			KBRefinery:       kbRefinery,
			KBSearch:         kbSearch,
			KBEmbedder:       kbEmbedder,
			TablesStore:      tablesStore,
			ApprovalSvc:      approvalSvc,
			ChannelsSvc:      channelsSvc,
			DualLedgerSvc:    dualLedgerSvc,
			GDPRSvc:          gdprSvc,
			SupportBundleSvc: supportBundleSvc,
			AuditSvc:         auditSvc,
			HABus:            haBus,
			JobPool:          jobPool,
			MemAdmission:     memAdmission,
			DevLogHub:        devLogHub,
			AIDeps:           aiDeps,
			ToolRegistry:     aiwiring.BuildToolRegistry(aiDeps),
			RAGEnabled:       ragEnabled,
			RefineryActive:   refineryActive,
		}
		if err := ActivateRAGPluginIfEnabled(ctx, bootstrap); err != nil {
			slog.Error("failed to activate optional rag-pgvector plugin", "error", err)
			os.Exit(1)
		}
		if err := ActivateRefineryPluginIfEnabled(ctx, bootstrap); err != nil {
			slog.Error("failed to activate optional ext-refinery plugin", "error", err)
			os.Exit(1)
		}
		kbRefinery, _ = extruntime.LookupOne(cordisContainer, CapRefineryService)
		ActivateCoreCapabilities(bootstrap)
		if err := RegisterAndBootBuiltinModules(ctx, bootstrap, enabledModules); err != nil {
			slog.Error("failed to boot builtin modules in Cordis container", "error", err)
			os.Exit(1)
		}

		agentRoomsSvc, _ = extruntime.LookupOne(cordisContainer, CapAgentRoomsService)
		wfSvc, _ = extruntime.LookupOne(cordisContainer, CapWorkflowsService)
		projectsSvc, _ = extruntime.LookupOne(cordisContainer, CapProjectsService)
		gitKBSvc, _ = extruntime.LookupOne(cordisContainer, CapGitKBService)
		meetingsSvc, _ = extruntime.LookupOne(cordisContainer, CapMeetingsService)
		asrClient, _ = extruntime.LookupOne(cordisContainer, CapMeetingsASRClient)
		collabSvc, _ = extruntime.LookupOne(cordisContainer, CapCollabService)
		cloudAssetsSvc, _ = extruntime.LookupOne(cordisContainer, CapCloudAssetsService)
		devStudioSvc, _ = extruntime.LookupOne(cordisContainer, CapDevStudioService)

		// All core + auth/jobs + profile-enabled module initializations are complete.
		opsProbe.SetMigrating(false)

		// Bind active optional & native modules onto AIWiringDeps (nil when disabled in Profile/Patch).
		aiDeps.AttachModules(projectsSvc, meetingsSvc, wfSvc, devStudioSvc)
		aiDeps.AttachNativeModules(gitKBSvc, collabSvc)

		// Register local embedded compute node heartbeat against the real primary organization.
		if computeSvc != nil {
			if primaryOrgID, orgErr := auth.LookupPrimaryOrgIDPG(ctx, dbMgr.Pooled()); orgErr != nil {
				slog.Warn("skipping embedded compute node heartbeat: failed to lookup primary organization", "error", orgErr)
			} else if primaryOrgID != "" {
				if _, hbErr := computeSvc.HeartbeatNode(ctx, compute.HeartbeatNodeInput{
					OrgID:         primaryOrgID,
					Slug:          "fdbased-embedded",
					Name:          "FDBase Embedded Control Node",
					Kind:          compute.NodeKindEmbedded,
					RuntimeDriver: computeRuntimeLabel,
					MaxSlots:      4,
					ActiveSlots:   0,
					EndpointURL:   cfg.PublicURL,
					Status:        compute.NodeStatusOnline,
					LeaseTTL:      10 * time.Minute,
				}); hbErr != nil {
					slog.Warn("failed to register embedded compute node heartbeat", "org_id", primaryOrgID, "error", hbErr)
				}
			}
		}

		_ = extRegistry.CheckAllHealth(ctx)

		RegisterJobHandlers(jobPool, approvalSvc, kbRefinery, wfSvc, tablesStore, eventBus)
		if err := jobPool.Start(ctx); err != nil {
			slog.Error("failed to start pg17 jobs worker pool", "error", err)
			os.Exit(1)
		}

		backupDataDir := cfg.DataDir
		if bDir := strings.TrimSpace(cfg.BackupsDir); bDir != "" && filepath.Base(filepath.Clean(bDir)) == "backups" {
			backupDataDir = filepath.Dir(filepath.Clean(bDir))
		}
		backupMgr, err = coreops.NewBackupManager(coreops.BackupConfig{
			DataDir:          backupDataDir,
			Pool:             dbMgr.Pooled(),
			DirectDSN:        cfg.EffectiveDirectDatabaseURL(),
			ExternalDBBackup: cfg.ExternalDBBackup,
		})
		if err != nil {
			slog.Error("failed to initialize pg17 backup manager", "data_dir", backupDataDir, "error", err)
			os.Exit(1)
		}

		// Subscribe outbound HMAC webhooks to all 5 system.update.* CloudEvents.
		webhookSvc := platformwebhooks.NewService(platformwebhooks.Config{
			Pool:                 dbMgr.Pooled(),
			Vault:                vault,
			AllowPrivateWebhooks: cfg.GatewayAllowPrivateLAN,
			BlockedPorts:         blockedGatewayPorts,
		})
		if _, whErr := webhookSvc.SubscribeSystemUpdateEvents(eventBus); whErr != nil {
			slog.Warn("failed to subscribe outbound webhooks to system update events", "error", whErr)
		}

		// Initialize & start FDBase UpdateService (zero-telemetry signed manifest poller, HA leader lock,
		// multi-hop planner, offline .fdbpkg staging, channel card fan-out, and OEM socket IPC).
		updateSvc, err = coreops.NewUpdateService(coreops.UpdateServiceConfig{
			DataDir:            cfg.DataDir,
			CurrentVersion:     config.Version,
			Commit:             config.Commit,
			BuildTime:          config.BuildTime,
			ImageVariant:       config.ImageVariant,
			DeployMode:         cfg.DeployMode,
			BootID:             config.CurrentBootID(),
			OfflineMode:        cfg.OfflineMode,
			UpdateCheckEnabled: cfg.EffectiveUpdateCheckEnabled(),
			ManifestURL:        cfg.UpdateManifestURL,
			MirrorURL:          cfg.UpdateMirrorURL,
			Channel:            cfg.UpdateChannel,
			ExternalDBBackup:   cfg.ExternalDBBackup,
			UpdaterSocketPath:  cfg.UpdaterSocketPath,
			DirectPool:         dbMgr.Direct(),
			ControlBus:         haBus,
			Peers:              haPeers,
			EventBus:           eventBus,
			NoticeCallback: func(nCtx context.Context, notice coreops.SystemUpdateNotice) error {
				if channelsSvc == nil {
					return nil
				}
				_, _, bErr := channelsSvc.BroadcastSystemNoticeCard(nCtx, channels.SystemNotice{
					NoticeKey:      notice.NoticeKey,
					Kind:           notice.Kind,
					Severity:       notice.Severity,
					Title:          notice.Title,
					Summary:        notice.Summary,
					CurrentVersion: notice.CurrentVersion,
					TargetVersion:  notice.TargetVersion,
					DeployMode:     notice.DeployMode,
					MigrationRisk:  notice.MigrationRisk,
					Highlights:     notice.Highlights,
					CVEIDs:         notice.CVEIDs,
				})
				return bErr
			},
		})
		if err != nil {
			slog.Error("failed to initialize system update service", "error", err)
			os.Exit(1)
		}
		updateSvc.Start(ctx)
		metricsCfg.UpdateMetrics = updateSvc

		// Wire immediate revocation fan-out: DisableUser / AdminResetPassword / GDPR Erase -> EventBus(auth.revoked) ->
		// revoke active RunTokens, close live SSE streams (Conversation + AuthEvents), wipe personal ComputeNode tokens,
		// disconnect active ComputeNode WS tunnels (4401/4403), and broadcast across HA peers.
		_, _ = eventBus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, ev drivers.Event) {
			var payload auth.AuthRevokedPayload
			if unmarshalErr := json.Unmarshal(ev.Data, &payload); unmarshalErr == nil && payload.UserID != "" {
				runTokens.RevokeUser(payload.UserID)
				if convSvc != nil {
					convSvc.BroadcastAuthRevoked(payload.UserID)
				}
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
					if pubErr := haBus.Publish(pubCtx, platformha.ControlSignal{
						Type:   platformha.EventAuthRevoked,
						OrgID:  payload.OrgID,
						UserID: payload.UserID,
						Reason: payload.Reason,
					}); pubErr != nil {
						slog.Warn("failed to publish cross-node auth_revoked signal", "user_id", payload.UserID, "error", pubErr)
					}
					cancelPub()
				}
			}
		})
	}

	metricsCollector := coreops.NewMetricsCollector(metricsCfg)

	router, _ := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg:             cfg,
		Pool:            dbMgr.Pooled(),
		Store:           store,
		OpsProbe:        opsProbe,
		AuthSvc:         authSvc,
		AuthEvents:      authEvents,
		OIDCSvc:         oidcSvc,
		BrandMgr:        brandMgr,
		GWStore:         gwStore,
		RunTokens:       runTokens,
		GWProxy:         gwProxy,
		ConvSvc:         convSvc,
		RunnerRegistry:  runnerRegistry,
		ComputeSvc:      computeSvc,
		ComputeNodeHub:  computeNodeHub,
		KBVFS:           kbVFS,
		KBRefinery:      kbRefinery,
		KBSearch:        kbSearch,
		KBEmbedder:      kbEmbedder,
		TablesStore:     tablesStore,
		ApprovalSvc:     approvalSvc,
		WFSvc:           wfSvc,
		ProjectsSvc:     projectsSvc,
		AgentRoomsSvc:   agentRoomsSvc,
		GitKBSvc:        gitKBSvc,
		MeetingsSvc:     meetingsSvc,
		ExtRegistry:     extRegistry,
		CordisContainer: cordisContainer,
		WireHub:         wireHub,
		HasPGVector:     pgCaps.PGVector,
		RefineryEnabled: refineryEnabled,
		CollabSvc:       collabSvc,
		CloudAssetsSvc:  cloudAssetsSvc,
		DevStudioSvc:    devStudioSvc,
		ChannelsSvc:     channelsSvc,
		Metrics:         metricsCollector,
		DualLedger:      dualLedgerSvc,
		SupportBundle:   supportBundleSvc,
		GDPRSvc:         gdprSvc,
		BackupMgr:       backupMgr,
		UpdateSvc:       updateSvc,
		HABus:           haBus,
		JobPool:         jobPool,
		EventBus:        eventBus,
		SetSpacePolicy: func(pCtx context.Context, spaceID, policy string) error {
			return storage.SetSpaceModelPolicyPG(pCtx, dbMgr.Pooled(), spaceID, policy)
		},
	})

	probe := server.ProbePiRuntime(ctx, cfg.PiBin)
	slog.Info("starting fdbased control plane",
		"version", config.Version,
		"port", cfg.Port,
		"data_dir", cfg.DataDir,
		"storage_backend", store.BackendName(),
		"auth_enabled", authSvc != nil,
		"oidc_enabled", oidcSvc != nil,
		"backups_enabled", backupMgr != nil,
		"apps_dir", cfg.EffectiveAppsDir(),
		"gateway_enabled", gwProxy != nil,
		"conversations_enabled", convSvc != nil,
		"dual_dsn_split", dbMgr.IsSplit(),
		"node_id", cfg.NodeID,
		"ha_enabled", haBus != nil,
		"jobs_enabled", jobPool != nil,
		"pi_rpc_runner_enabled", piRunner != nil,
		"external_refinery_enabled", extRefinery != nil,
		"refinery_engine", cfg.RefineryEngine,
		"asr_enabled", asrClient != nil,
		"asr_model", cfg.ASRModel,
		"cluster_channel", cfg.ClusterChannel,
		"vault_key_id", vault.PrimaryKeyID(),
		"host_memory_mb", memSnap.HostMemoryMB,
		"memory_budget_mb", memSnap.TotalBudgetMB,
		"hnsw_maintenance_work_mem_mb", memSnap.MaintenanceWorkMemMB,
		"registered_extensions", len(extRegistry.List()),
		"profile", cfg.Profile,
		"pgvector_enabled", pgCaps.PGVector,
		"runtime_driver", runtimeDriver.Name(),
		"container_isolation", runtimeDriver.Capabilities().SupportsContainerIsolation,
		"agent_uid", cfg.AgentUID,
		"agent_gid", cfg.AgentGID,
		"pi_available", probe.Available,
		"pi_version", probe.Version,
	)

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
	}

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
		os.Exit(1)
	}
	if updateSvc != nil {
		updateSvc.Stop()
	}
	if wireHub != nil {
		_ = wireHub.Close()
	}
	if cordisContainer != nil {
		if err := cordisContainer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("cordis container shutdown returned error", "error", err)
		}
	}
	if wsHub != nil {
		_ = wsHub.Close()
	}
	if computeNodeHub != nil {
		_ = computeNodeHub.Close()
	}
	if haBus != nil {
		_ = haBus.Close()
	}
	if jobPool != nil {
		if err := jobPool.Stop(shutdownCtx); err != nil {
			slog.Warn("jobs worker pool graceful stop returned error", "error", err)
		}
	}
	if convSvc != nil {
		_ = convSvc.Close(shutdownCtx)
	}
	if authSvc != nil {
		if err := authSvc.Close(shutdownCtx); err != nil {
			slog.Warn("auth service graceful close returned error", "error", err)
		}
	}
	if gwProxy != nil {
		gwProxy.Wait()
	}
}
