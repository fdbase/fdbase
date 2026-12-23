package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/channels"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/harness"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	platformnetmesh "github.com/realchendahuang/fdbase/server/internal/platform/netmesh"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		os.Exit(runAdminCLI(context.Background(), os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}

	dumpOpenAPI := flag.Bool("dump-openapi", false, "Print OpenAPI 3.1 JSON schema and exit")
	showVersion := flag.Bool("version", false, "Print fdbased version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("fdbased %s\n", server.Version)
		return
	}

	cfg := config.Load()

	if *dumpOpenAPI {
		localStore, _ := storage.NewLocalStore(os.TempDir())
		mgr := harness.NewManager(cfg.PiBin, cfg.DataDir, localStore, nil)
		defer mgr.Close()
		_, api := server.NewRouter(server.Dependencies{
			Config:  cfg,
			Store:   localStore,
			VFS:     spaces.NewVFS(cfg.DataDir),
			Harness: mgr,
			Brand:   brand.NewManager(""),
		})
		b, err := json.MarshalIndent(api.OpenAPI(), "", "  ")
		if err != nil {
			slog.Error("failed to serialize openapi schema", "error", err)
			os.Exit(1)
		}
		fmt.Println(string(b))
		return
	}

	if err := cfg.EnsureDataDirs(); err != nil {
		slog.Error("failed to initialize data directories", "data_dir", cfg.DataDir, "error", err)
		os.Exit(1)
	}

	runtimeDriver, computeRuntimeLabel, err := initRuntimeDriver(cfg)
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
	store, dbMgr, cleanupDB := initStore(ctx, cfg)
	opsProbe.SetMigrating(false)
	if cleanupDB != nil {
		defer cleanupDB()
	}

	if dbMgr != nil {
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
		go startPartitionMaintainer(ctx, dbMgr)
	} else {
		opsProbe.RegisterReadiness("local_store", func(_ context.Context) drivers.CheckResult {
			return drivers.CheckResult{
				Name:      "local_store",
				Status:    drivers.StatusOK,
				Message:   store.BackendName(),
				CheckedAt: time.Now().UTC(),
			}
		})
	}

	vfs := spaces.NewVFS(cfg.DataDir)
	if spList, err := store.ListSpaces(ctx); err == nil {
		for _, sp := range spList {
			_, _ = vfs.EnsureSpaceRoot(sp.Slug, sp.Name, sp.Description)
		}
	}

	mgr := harness.NewManager(cfg.PiBin, cfg.DataDir, store, nil)
	defer mgr.Close()

	runTokens, err := gateway.NewRunTokenManager(vault, gateway.DefaultRunTokenTTL)
	if err != nil {
		slog.Error("failed to initialize run token manager", "error", err)
		os.Exit(1)
	}

	startedAt := time.Now().UTC()

	var (
		authSvc           *auth.Service
		authEvents        = auth.NewEventHub()
		oidcSvc           *auth.OIDCService
		gwStore           *gateway.Store
		gwProxy           *gateway.ProxyHandler
		convSvc           *conversations.Service
		kbVFS             *kb.VFSService
		kbRefinery        *kb.RefineryService
		kbSearch          *kb.SearchService
		kbEmbedder        *kb.GatewayEmbedder
		extRefinery       *kb.ExternalRefineryClient
		asrClient         meetings.ASRClient
		tablesStore       *tables.Store
		approvalSvc       *approvals.Service
		wfModule          *workflows.Module
		wfSvc             *workflows.Service
		projectsModule    *projects.Module
		projectsSvc       *projects.Service
		agentRoomsModule  *agentrooms.Module
		agentRoomsSvc     *agentrooms.Service
		gitKBModule       *gitkb.Module
		gitKBSvc          *gitkb.Service
		meetingsModule    *meetings.Module
		meetingsSvc       *meetings.Service
		collabModule      *collab.Module
		collabSvc         *collab.Service
		cloudAssetsModule *cloudassets.Module
		cloudAssetsSvc    *cloudassets.Service
		devStudioModule   *devstudio.Module
		devStudioSvc      *devstudio.Service
		channelsSvc       *channels.Service
		wsHub             *bridge.ReverseWSHub
		computeNodeHub    *bridge.ComputeNodeWSHub
		runnerRegistry    *conversations.RunnerRegistry
		dualLedgerSvc     *coreops.DualLedgerService
		gdprSvc           *coreops.GDPRService
		backupMgr         *coreops.BackupManager
		haBus             *platformha.ControlBus
		jobPool           *platformjobs.WorkerPool
		piRunner          *conversations.PiRPCRunner
		stopSupervisor    func()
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

	computeNodeHub = bridge.NewComputeNodeWSHub(
		bridge.WithOnNodeCapabilities(func(nCtx context.Context, node conversations.OnlineComputeNode) {
			if devStudioSvc == nil {
				return
			}
			agents := make([]devstudio.InstalledAgentInfo, 0, len(node.InstalledAgents))
			for _, ag := range node.InstalledAgents {
				agents = append(agents, devstudio.InstalledAgentInfo{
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
			models := make([]devstudio.LocalModelServerInfo, 0, len(node.LocalModels))
			for _, lm := range node.LocalModels {
				models = append(models, devstudio.LocalModelServerInfo{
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
			if _, err := devStudioSvc.UpdateNodeCapabilities(nCtx, node.Slug, devstudio.UpdateNodeCapabilitiesInput{
				Name:                 node.Name,
				Kind:                 node.Kind,
				Transport:            devstudio.NodeTransportReverseWS,
				Capabilities:         node.Capabilities,
				InstalledAgents:      agents,
				LocalModels:          models,
				MaxSlots:             node.MaxSlots,
				ActiveSlots:          node.ActiveSlots,
				Status:               devstudio.NodeStatusOnline,
				ConnectedControlNode: &connNode,
			}); err != nil {
				slog.Warn("failed to sync compute node capabilities to devstudio", "slug", node.Slug, "error", err)
			}
		}),
		bridge.WithOnNodeOffline(func(slug, reason string) {
			if devStudioSvc == nil {
				return
			}
			offCtx, cancelOff := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancelOff()
			clearNode := ""
			if _, err := devStudioSvc.UpdateNodeCapabilities(offCtx, slug, devstudio.UpdateNodeCapabilitiesInput{
				Transport:            devstudio.NodeTransportReverseWS,
				Status:               devstudio.NodeStatusOffline,
				ConnectedControlNode: &clearNode,
				ClearIfControlNode:   effectiveNodeID,
			}); err != nil {
				slog.Debug("compute node offline status sync skipped", "slug", slug, "reason", reason, "error", err)
			}
		}),
	)

	clusterBridge := newClusterComputeNodeBridge(
		computeNodeHub,
		func(nCtx context.Context, slug string) (*devstudio.ComputeNode, error) {
			if devStudioSvc == nil {
				return nil, devstudio.ErrNotFound
			}
			return devStudioSvc.GetNodeBySlug(nCtx, "", slug)
		},
		func() *platformha.ControlBus { return haBus },
		effectiveNodeID,
	)

	tierAHITL := func(hCtx context.Context, req conversations.HITLPermissionRequest) (conversations.HITLPermissionDecision, error) {
		approver := BuildTierAHITLApprover(approvalSvc, eventBus)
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
			if gwStore == nil || strings.TrimSpace(spaceID) == "" {
				return conversations.SpaceModelPolicyAny, nil
			}
			return gwStore.SpaceModelPolicy(pCtx, spaceID)
		}),
	)
	registerServerACPRunners(runnerRegistry, cfg, runtimeDriver, vfs, tierAHITL)
	netMeshCtrl := platformnetmesh.NewMeshController()
	if cfg.NetMeshEnabled {
		if _, mErr := netMeshCtrl.Configure(ctx, platformnetmesh.MeshConfig{
			Enabled:       true,
			ControlURL:    cfg.NetMeshControlURL,
			Hostname:      cfg.NetMeshHostname,
			AuthKey:       cfg.NetMeshAuthKey,
			AdvertisePort: cfg.NetMeshAdvertisePort,
		}); mErr != nil {
			slog.Warn("failed to initialize optional netmesh overlay; keeping controller available for reconfiguration", "error", mErr)
		}
	}

	metricsCfg := coreops.MetricsConfig{
		Admission: memAdmission,
		DataDir:   cfg.DataDir,
		StartedAt: startedAt,
	}
	bundleCfg := coreops.SupportBundleConfig{
		Admission: memAdmission,
		DataDir:   cfg.DataDir,
		Version:   server.Version,
		StartedAt: startedAt,
	}

	if dbMgr != nil {
		metricsCfg.Pool = dbMgr.Pooled()
		bundleCfg.Pool = dbMgr.Pooled()

		authSvc = auth.NewService(dbMgr.Pooled(), eventBus)
		if err := auth.EnsureAuthChallengesSchema(ctx, dbMgr.Direct()); err != nil {
			slog.Error("failed to initialize auth_challenges schema", "error", err)
			os.Exit(1)
		}
		if err := auth.EnsureOIDCSchema(ctx, dbMgr.Direct()); err != nil {
			slog.Error("failed to initialize oidc schema", "error", err)
			os.Exit(1)
		}
		oidcSvc = auth.NewOIDCService(dbMgr.Pooled(), authSvc, vault)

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

		kbVFS, err = kb.NewVFSService(kb.VFSConfig{
			DataDir:   cfg.DataDir,
			Pool:      dbMgr.Pooled(),
			EventBus:  eventBus,
			Admission: memAdmission,
		})
		if err != nil {
			slog.Error("failed to initialize kb vfs service", "error", err)
			os.Exit(1)
		}
		defer func() { _ = kbVFS.Close() }()

		if strings.TrimSpace(cfg.RefineryURL) != "" {
			extRefinery, err = kb.NewExternalRefineryClient(kb.ExternalRefineryConfig{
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

		aiDeps := &AIWiringDeps{
			Pool:           dbMgr.Pooled(),
			DataDir:        cfg.DataDir,
			GatewayStore:   gwStore,
			GatewayClient:  gwClient,
			RunnerRegistry: runnerRegistry,
			KBVFS:          kbVFS,
			ExtRegistry:    extRegistry,
			EventBus:       eventBus,
		}
		kbEmbedder = BuildKBEmbedder(aiDeps)
		aiDeps.SetKBEmbedder(kbEmbedder)

		kbRefinery, err = kb.NewRefineryService(kb.RefineryConfig{
			DataDir:        cfg.DataDir,
			Pool:           dbMgr.Pooled(),
			VFS:            kbVFS,
			EventBus:       eventBus,
			Admission:      memAdmission,
			ExternalClient: extRefinery,
			Embedder:       kbEmbedder,
		})
		if err != nil {
			slog.Error("failed to initialize kb refinery service", "error", err)
			os.Exit(1)
		}
		defer func() { _ = kbRefinery.Close() }()

		kbSearch = kb.NewSearchService(dbMgr.Pooled())
		tablesStore = tables.NewStoreWithPools(dbMgr.Pooled(), dbMgr.Direct(), tables.WithEventBus(eventBus))
		approvalSvc = approvals.NewService(dbMgr.Pooled(), eventBus)

		convStore := conversations.NewPGStore(dbMgr.Pooled())
		convHub := conversations.NewHub(0)
		aiDeps.ConvStore = convStore
		aiDeps.ConvHub = convHub
		aiDeps.KBSearch = kbSearch
		aiDeps.TablesStore = tablesStore
		aiDeps.ApprovalsSvc = approvalSvc
		nodeID := strings.TrimSpace(cfg.NodeID)
		if nodeID == "" {
			nodeID, _ = os.Hostname()
		}
		if strings.TrimSpace(nodeID) == "" {
			nodeID = "fdbase-node-local"
		}

		if err := platformjobs.EnsureSchema(ctx, dbMgr.Direct()); err != nil {
			slog.Error("failed to initialize pg17 jobs schema", "error", err)
			os.Exit(1)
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

		piRunner, err = buildPiRPCRunner(cfg, runtimeDriver, memAdmission, vfs, gwStore, runTokens)
		if err != nil {
			slog.Error("failed to initialize PiRPCRunner", "error", err)
			os.Exit(1)
		}
		_ = runnerRegistry.Register(piRunner)
		aiDeps.PiRunner = piRunner
		convRunner := BuildUnifiedConversationRunner(aiDeps)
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
					if err != nil || run.ExecutionLocality != conversations.LocalityElectronLocal {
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

		clusterSecret := strings.TrimSpace(cfg.ClusterSecret)
		if clusterSecret == "" {
			if derived, dErr := vault.DeriveKey("fdbase-cluster-ha-hmac", 32); dErr == nil {
				clusterSecret = fmt.Sprintf("%x", derived)
			}
		}
		haPeers := platformha.NewPeerRegistry(nodeID, cfg.NodePeerURL, platformha.ParsePeers(cfg.ClusterPeers))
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

		// Mount FDBase Channel Plugin Protocol v1.0 bridge & 3-builtin channel dispatcher
		wsHub = bridge.NewReverseWSHub()
		chStore := channels.NewStore(dbMgr.Pooled(), vault)
		locker := drivers.NewMemoryLocker()
		pwaKey, _ := vault.DeriveKey(platformcrypto.DomainAppHMAC, 32)
		channelsSvc = channels.NewService(channels.ServiceConfig{
			Store:           chStore,
			Hub:             wsHub,
			WebhookVerifier: bridge.NewWebhookVerifier(),
			EventBus:        eventBus,
			Locker:          locker,
			InboundSink:     &channelInboundAdapter{vfs: kbVFS, refinery: kbRefinery, convs: convSvc},
			ApprovalDecider: &channelApprovalAdapter{approvals: approvalSvc, publicURL: cfg.PublicURL},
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

		// Mount official optional module #3 (early): mod-agent-rooms via ext/registry
		// Wired before mod-workflows so scheduled agent_prompt steps can target AI employee profiles.
		agentRoomsModule = agentrooms.NewModule(
			dbMgr.Pooled(),
			agentrooms.WithEventBus(eventBus),
			agentrooms.WithTurnExecutor(BuildAgentRoomsTurnExecutor(aiDeps)),
			agentrooms.WithMessageObserver(BuildAgentRoomsSSEObserver(convHub)),
		)
		if err := agentRoomsModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-agent-rooms module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(agentRoomsModule); err != nil {
			slog.Error("failed to register mod-agent-rooms in ext registry", "error", err)
			os.Exit(1)
		}
		if err := agentRoomsModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-agent-rooms module", "error", err)
			os.Exit(1)
		}
		agentRoomsSvc = agentRoomsModule.Service()

		// Mount official optional module #1: mod-workflows via ext/registry (zero cross-module coupling).
		// Hardened ActionExecutor (SSRF-safe webhooks, nil-safe sync agent prompts, KB search) wired in composition root.
		wfExecutor := BuildHardenedWorkflowExecutor(HardenedWorkflowExecutorDeps{
			Approvals:     approvalSvc,
			Tables:        tablesStore,
			Conversations: convSvc,
			AgentRooms:    agentRoomsSvc,
			KBSearch:      kbSearch,
			EventBus:      eventBus,
			Channels:      channelsSvc,
			PublicURL:     cfg.PublicURL,
		})
		wfModule = workflows.NewModule(dbMgr.Pooled(), wfExecutor, eventBus)
		if err := wfModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-workflows module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(wfModule); err != nil {
			slog.Error("failed to register mod-workflows in ext registry", "error", err)
			os.Exit(1)
		}
		if err := wfModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-workflows module", "error", err)
			os.Exit(1)
		}
		wfSvc = wfModule.Service()

		// Mount official optional module #2: mod-projects via ext/registry
		// Subscribes to vfs.file.upserted & kb.source.indexed for automatic stale marking.
		projectsModule = projects.NewModule(dbMgr.Pooled(), eventBus)
		if err := projectsModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-projects module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(projectsModule); err != nil {
			slog.Error("failed to register mod-projects in ext registry", "error", err)
			os.Exit(1)
		}
		if err := projectsModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-projects module", "error", err)
			os.Exit(1)
		}
		projectsSvc = projectsModule.Service()

		// Mount official optional module #4: mod-git-kb via ext/registry
		allowLANGit := parseEnvBool("FDBASE_GIT_ALLOW_LAN")
		allowLocalGit := parseEnvBool("FDBASE_GIT_ALLOW_LOCAL_FOR_TEST")
		gitKBModule, err = gitkb.NewModule(gitkb.ServiceConfig{
			Pool:              dbMgr.Pooled(),
			Vault:             vault,
			DataDir:           cfg.DataDir,
			EventBus:          eventBus,
			AllowLAN:          allowLANGit,
			AllowLocalForTest: allowLocalGit,
		})
		if err != nil {
			slog.Error("failed to construct mod-git-kb module", "error", err)
			os.Exit(1)
		}
		if err := gitKBModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-git-kb module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(gitKBModule); err != nil {
			slog.Error("failed to register mod-git-kb in ext registry", "error", err)
			os.Exit(1)
		}
		if err := gitKBModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-git-kb module", "error", err)
			os.Exit(1)
		}
		gitKBSvc = gitKBModule.Service()

		// Mount official optional module #5: mod-meetings via ext/registry
		var meetingOpts []meetings.ServiceOption
		if gwStore != nil {
			meetingOpts = append(meetingOpts,
				meetings.WithEnhancer(BuildMeetingsLLMEnhancer(gwStore)),
				meetings.WithASRResolver(BuildMeetingsASRResolver(gwStore)),
			)
		}
		if kbVFS != nil {
			meetingOpts = append(meetingOpts, meetings.WithAudioDeleter(BuildMeetingsAudioDeleter(dbMgr.Pooled(), kbVFS)))
		}
		if strings.TrimSpace(cfg.ASRURL) != "" {
			asrClient, err = meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
				BaseURL: cfg.ASRURL,
				APIKey:  cfg.ASRAPIKey,
				Model:   cfg.ASRModel,
			})
			if err != nil {
				slog.Error("failed to initialize meetings ASR client", "url", cfg.ASRURL, "model", cfg.ASRModel, "error", err)
				os.Exit(1)
			}
			meetingOpts = append(meetingOpts, meetings.WithASRClient(asrClient))
		}
		meetingsModule = meetings.NewModule(dbMgr.Pooled(), eventBus, meetingOpts...)
		if err := meetingsModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-meetings module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(meetingsModule); err != nil {
			slog.Error("failed to register mod-meetings in ext registry", "error", err)
			os.Exit(1)
		}
		if err := meetingsModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-meetings module", "error", err)
			os.Exit(1)
		}
		meetingsSvc = meetingsModule.Service()

		// Mount official optional module #6: mod-collab via ext/registry
		collabModule = collab.NewModule(dbMgr.Pooled(), eventBus)
		if err := collabModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-collab module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(collabModule); err != nil {
			slog.Error("failed to register mod-collab in ext registry", "error", err)
			os.Exit(1)
		}
		if err := collabModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-collab module", "error", err)
			os.Exit(1)
		}
		collabSvc = collabModule.Service()

		// Mount official optional module #7: mod-cloud-assets via ext/registry
		cloudAssetsModule = cloudassets.NewModule(cloudassets.ServiceConfig{
			Pool:     dbMgr.Pooled(),
			Vault:    vault,
			EventBus: eventBus,
			OnFileSynced: func(sCtx context.Context, ev cloudassets.FileSyncedEvent) {
				if jobPool == nil || strings.TrimSpace(ev.SpaceSlug) == "" || strings.TrimSpace(ev.RelPath) == "" {
					return
				}
				payload, _ := json.Marshal(map[string]any{
					"space_slug": ev.SpaceSlug,
					"space_id":   ev.SpaceID,
					"rel_path":   ev.RelPath,
					"file_id":    ev.FileID,
				})
				enqCtx, cancelEnq := context.WithTimeout(sCtx, 2*time.Second)
				defer cancelEnq()
				_, _ = jobPool.Enqueue(enqCtx, platformjobs.JobInput{
					Queue:     platformjobs.QueueRefinery,
					Kind:      "kb.refine_file",
					Payload:   payload,
					DedupeKey: fmt.Sprintf("cloud_refine:%s:%s:%s", ev.SpaceSlug, ev.RelPath, ev.ExternalRev),
				})
			},
		})
		if err := cloudAssetsModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-cloud-assets module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(cloudAssetsModule); err != nil {
			slog.Error("failed to register mod-cloud-assets in ext registry", "error", err)
			os.Exit(1)
		}
		if err := cloudAssetsModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-cloud-assets module", "error", err)
			os.Exit(1)
		}
		cloudAssetsSvc = cloudAssetsModule.Service()

		// Mount official optional module #8: mod-dev-studio via ext/registry
		devStudioModule, err = devstudio.NewModule(devstudio.ServiceConfig{
			Pool:         dbMgr.Pooled(),
			DirectPool:   dbMgr.Direct(),
			Vault:        vault,
			EventBus:     eventBus,
			ArtifactsDir: cfg.EffectiveAppsDir(),
			LogHub:       devLogHub,
		})
		if err != nil {
			slog.Error("failed to construct mod-dev-studio module", "error", err)
			os.Exit(1)
		}
		if err := devStudioModule.Init(ctx, nil); err != nil {
			slog.Error("failed to initialize mod-dev-studio module", "error", err)
			os.Exit(1)
		}
		if err := extRegistry.Register(devStudioModule); err != nil {
			slog.Error("failed to register mod-dev-studio in ext registry", "error", err)
			os.Exit(1)
		}
		if err := devStudioModule.Start(ctx); err != nil {
			slog.Error("failed to start mod-dev-studio module", "error", err)
			os.Exit(1)
		}
		devStudioSvc = devStudioModule.Service()

		// Attach optional modules to the smart AI conversation & tool runtime (late binding, zero cross-module imports).
		aiDeps.AttachModules(projectsSvc, meetingsSvc, wfSvc, devStudioSvc)

		// Register local embedded compute node heartbeat against the real primary organization.
		var primaryOrgID string
		if orgErr := dbMgr.Pooled().QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&primaryOrgID); orgErr != nil {
			slog.Warn("skipping embedded compute node heartbeat: failed to lookup primary organization", "error", orgErr)
		} else if primaryOrgID != "" {
			if _, hbErr := devStudioSvc.HeartbeatNode(ctx, devstudio.HeartbeatNodeInput{
				OrgID:         primaryOrgID,
				Slug:          "fdbased-embedded",
				Name:          "FDBase Embedded Control Node",
				Kind:          devstudio.NodeKindEmbedded,
				RuntimeDriver: computeRuntimeLabel,
				MaxSlots:      4,
				ActiveSlots:   0,
				EndpointURL:   cfg.PublicURL,
				Status:        devstudio.NodeStatusOnline,
				LeaseTTL:      10 * time.Minute,
			}); hbErr != nil {
				slog.Warn("failed to register embedded compute node heartbeat", "org_id", primaryOrgID, "error", hbErr)
			}
		}

		_ = extRegistry.CheckAllHealth(ctx)

		registerJobHandlers(jobPool, approvalSvc, kbRefinery, wfSvc, tablesStore, eventBus)
		if err := jobPool.Start(ctx); err != nil {
			slog.Error("failed to start pg17 jobs worker pool", "error", err)
			os.Exit(1)
		}

		// Start unified background scheduler supervisor (workflows schedules/digests, approvals expire, meetings purge, compute reaper).
		stopSupervisor = StartBackgroundSupervisor(ctx, BackgroundSupervisorDeps{
			Workflows: wfSvc,
			Approvals: approvalSvc,
			Meetings:  meetingsSvc,
			DevStudio: devStudioSvc,
		})

		dualLedgerSvc = coreops.NewDualLedgerService(dbMgr.Pooled())
		gdprSvc = coreops.NewGDPRService(dbMgr.Pooled(), eventBus)

		backupDataDir := cfg.DataDir
		if bDir := strings.TrimSpace(cfg.BackupsDir); bDir != "" && filepath.Base(filepath.Clean(bDir)) == "backups" {
			backupDataDir = filepath.Dir(filepath.Clean(bDir))
		}
		backupMgr, err = coreops.NewBackupManager(coreops.BackupConfig{
			DataDir:   backupDataDir,
			Pool:      dbMgr.Pooled(),
			DirectDSN: cfg.EffectiveDirectDatabaseURL(),
		})
		if err != nil {
			slog.Error("failed to initialize pg17 backup manager", "data_dir", backupDataDir, "error", err)
			os.Exit(1)
		}

		// Wire immediate revocation fan-out: DisableUser / AdminResetPassword / GDPR Erase -> EventBus(auth.revoked) ->
		// revoke active RunTokens, close live SSE streams (Conversation + AuthEvents), wipe personal ComputeNode tokens,
		// disconnect active ComputeNode WS tunnels (4401/4403), and broadcast across HA peers.
		_, _ = eventBus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, ev drivers.Event) {
			var payload auth.AuthRevokedPayload
			if unmarshalErr := json.Unmarshal(ev.Data, &payload); unmarshalErr == nil && payload.UserID != "" {
				runTokens.RevokeUser(payload.UserID)
				convSvc.BroadcastAuthRevoked(payload.UserID)
				if authEvents != nil {
					authEvents.BroadcastAuthRevoked(payload.UserID, payload.Reason)
				}
				if devStudioSvc != nil {
					rCtx, cancelR := context.WithTimeout(context.Background(), 3*time.Second)
					if _, rErr := devStudioSvc.RevokeNodesByOwner(rCtx, payload.OrgID, payload.UserID); rErr != nil {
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
	supportBundleSvc := coreops.NewSupportBundleService(bundleCfg)

	var dbPool *pgxpool.Pool
	if dbMgr != nil {
		dbPool = dbMgr.Pooled()
	}

	router, _ := server.NewRouter(server.Dependencies{
		Config:        cfg,
		DBPool:        dbPool,
		Store:         store,
		VFS:           vfs,
		Harness:       mgr,
		Ops:           opsProbe,
		Auth:          authSvc,
		AuthEvents:    authEvents,
		OIDC:          oidcSvc,
		Brand:         brandMgr,
		Gateway:       gwStore,
		RunTokens:     runTokens,
		GatewayProxy:   gwProxy,
		Conversations:  convSvc,
		RunnerRegistry: runnerRegistry,
		ComputeNodeHub: computeNodeHub,
		KBVFS:          kbVFS,
		KBRefinery:    kbRefinery,
		KBSearch:      kbSearch,
		KBEmbedder:    kbEmbedder,
		Tables:        tablesStore,
		Approvals:     approvalSvc,
		Workflows:     wfSvc,
		Projects:      projectsSvc,
		AgentRooms:    agentRoomsSvc,
		GitKB:         gitKBSvc,
		Meetings:      meetingsSvc,
		ExtRegistry:   extRegistry,
		Collab:        collabSvc,
		CloudAssets:   cloudAssetsSvc,
		DevStudio:     devStudioSvc,
		Channels:      channelsSvc,
		Metrics:       metricsCollector,
		DualLedger:    dualLedgerSvc,
		SupportBundle: supportBundleSvc,
		GDPR:          gdprSvc,
		Backups:       backupMgr,
		NetMesh:       netMeshCtrl,
		HA:            haBus,
		Jobs:          jobPool,
		EventBus:      eventBus,
		SetSpaceModelPolicy: func(pCtx context.Context, spaceID, policy string) error {
			if dbMgr == nil {
				return nil
			}
			_, err := dbMgr.Pooled().Exec(pCtx, `UPDATE spaces SET model_policy = $2 WHERE id = $1::uuid`, spaceID, policy)
			return err
		},
	})

	probe := harness.Probe(ctx, cfg.PiBin)
	slog.Info("starting fdbased control plane",
		"version", server.Version,
		"port", cfg.Port,
		"data_dir", cfg.DataDir,
		"storage_backend", store.BackendName(),
		"auth_enabled", authSvc != nil,
		"oidc_enabled", oidcSvc != nil,
		"backups_enabled", backupMgr != nil,
		"apps_dir", cfg.EffectiveAppsDir(),
		"netmesh_state", netMeshCtrl.GetStatus().State,
		"gateway_enabled", gwProxy != nil,
		"conversations_enabled", convSvc != nil,
		"dual_dsn_split", dbMgr != nil && dbMgr.IsSplit(),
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
	if stopSupervisor != nil {
		stopSupervisor()
	}
	if wfModule != nil {
		_ = wfModule.Stop(shutdownCtx)
	}
	if projectsModule != nil {
		_ = projectsModule.Stop(shutdownCtx)
	}
	if agentRoomsModule != nil {
		_ = agentRoomsModule.Stop(shutdownCtx)
	}
	if gitKBModule != nil {
		_ = gitKBModule.Stop(shutdownCtx)
	}
	if meetingsModule != nil {
		_ = meetingsModule.Stop(shutdownCtx)
	}
	if collabModule != nil {
		_ = collabModule.Stop(shutdownCtx)
	}
	if cloudAssetsModule != nil {
		_ = cloudAssetsModule.Stop(shutdownCtx)
	}
	if devStudioModule != nil {
		_ = devStudioModule.Stop(shutdownCtx)
	}
	if netMeshCtrl != nil {
		_ = netMeshCtrl.Stop(shutdownCtx)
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
	if gwProxy != nil {
		gwProxy.Wait()
	}
}

func initStore(ctx context.Context, cfg config.Config) (storage.Store, *platformdb.Manager, func()) {
	if cfg.DatabaseURL != "" {
		poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()

		dbMgr, err := platformdb.NewManager(poolCtx, platformdb.Config{
			PooledURL: cfg.DatabaseURL,
			DirectURL: cfg.DatabaseDirectURL,
		})
		if err != nil {
			slog.Error("postgres dual-dsn manager init failed", "error", err)
			os.Exit(1)
		}

		if err := dbMgr.Ping(poolCtx); err != nil {
			dbMgr.Close()
			slog.Error("postgres ping failed", "error", err)
			os.Exit(1)
		}

		if err := storage.Migrate(poolCtx, dbMgr.Direct()); err != nil {
			dbMgr.Close()
			slog.Error("postgres migration failed", "error", err)
			os.Exit(1)
		}

		if err := storage.EnsureMonthlyPartitions(poolCtx, dbMgr.Direct(), time.Now().UTC()); err != nil {
			dbMgr.Close()
			slog.Error("postgres partition bootstrap failed", "error", err)
			os.Exit(1)
		}

		return storage.NewPostgresStore(dbMgr.Pooled()), dbMgr, dbMgr.Close
	}

	localStore, err := storage.NewLocalStore(cfg.DataDir)
	if err != nil {
		slog.Error("failed to initialize local metadata store", "error", err)
		os.Exit(1)
	}
	return localStore, nil, nil
}

// startPartitionMaintainer periodically pre-creates monthly partitions for audit_logs
// and llm_usage_logs so month rollovers never fail.
func startPartitionMaintainer(ctx context.Context, dbMgr *platformdb.Manager) {
	ticker := time.NewTicker(12 * time.Hour)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			maintCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			if err := storage.EnsureMonthlyPartitions(maintCtx, dbMgr.Direct(), now.UTC()); err != nil {
				slog.Warn("periodic monthly partition ensure failed", "error", err)
			}
			cancel()
		}
	}
}

// buildPiRPCRunner constructs the production PiRPCRunner bound to RuntimeDriver,
// heavy-task memory admission, local OpenAI-compatible control-plane gateway URL,
// and short-lived per-run RunToken issuance (zero upstream API keys in child env).
func buildPiRPCRunner(
	cfg config.Config,
	runtimeDriver drivers.RuntimeDriver,
	memAdmission *platformmem.Admission,
	vfs *spaces.VFS,
	gwStore *gateway.Store,
	runTokens *gateway.RunTokenManager,
) (*conversations.PiRPCRunner, error) {
	port := strings.TrimSpace(cfg.Port)
	if port == "" {
		port = "8080"
	}
	gatewayURL := fmt.Sprintf("http://127.0.0.1:%s%s", port, gateway.OpenAIGatewayPrefix)
	tokenDir := filepath.Join(cfg.DataDir, "runtime", "tokens")

	return conversations.NewPiRPCRunner(conversations.PiRunnerConfig{
		Driver:         runtimeDriver,
		Admission:      memAdmission,
		Binary:         cfg.PiBin,
		TokenDir:       tokenDir,
		GatewayURL:     gatewayURL,
		DefaultWorkDir: cfg.DataDir,
		WorkDirResolver: func(req conversations.RunRequest) string {
			slug := strings.TrimSpace(req.Conversation.SpaceSlug)
			if slug == "" {
				slug = "org-all"
			}
			if vfs != nil {
				if dir, err := vfs.EnsureSpaceRoot(slug, slug, ""); err == nil && dir != "" {
					return dir
				}
			}
			return cfg.DataDir
		},
		TokenIssuer: func(tCtx context.Context, req conversations.RunRequest) (string, func(), error) {
			if runTokens == nil {
				return "", nil, fmt.Errorf("run token manager unavailable")
			}
			policy := gateway.ModelPolicyAny
			if gwStore != nil && req.SpaceID != "" {
				if p, err := gwStore.SpaceModelPolicy(tCtx, req.SpaceID); err == nil && p != "" {
					policy = p
				}
			}
			tok, err := runTokens.Issue(gateway.RunTokenClaims{
				RunID:          req.Run.ID,
				OrgID:          req.OrgID,
				UserID:         req.Actor.UserID,
				SpaceID:        req.SpaceID,
				ConversationID: req.Conversation.ID,
				ModelPolicy:    policy,
			}, 0)
			if err != nil {
				return "", nil, err
			}
			runID := req.Run.ID
			return tok, func() {
				if runID != "" {
					runTokens.RevokeRun(runID)
				}
			}, nil
		},
		AgentUID: cfg.AgentUID,
		AgentGID: cfg.AgentGID,
	})
}

// registerServerACPRunners registers allowlisted open-source BYOK ACP CLI runners
// (opencode / goose / dsh / gemini / qwen) into RunnerRegistry whenever their binary is
// installed on the host PATH. Never registers proprietary subscription OAuth proxies.
func registerServerACPRunners(
	reg *conversations.RunnerRegistry,
	cfg config.Config,
	runtimeDriver drivers.RuntimeDriver,
	vfs *spaces.VFS,
	hitlApprover conversations.HITLApprovalFunc,
) {
	if reg == nil {
		return
	}
	workDirResolver := func(req conversations.RunRequest) string {
		slug := strings.TrimSpace(req.Conversation.SpaceSlug)
		if slug == "" {
			slug = "org-all"
		}
		if vfs != nil {
			if dir, err := vfs.EnsureSpaceRoot(slug, slug, ""); err == nil && dir != "" {
				return dir
			}
		}
		return cfg.DataDir
	}
	for _, spec := range conversations.DefaultLocalCLIAgentSpecs {
		if spec.Protocol != "acp-stdio" || len(spec.ACPArgs) == 0 || spec.BillingMode != conversations.BillingModeBYOK {
			continue
		}
		if _, err := exec.LookPath(spec.Binary); err != nil {
			continue
		}
		r, err := conversations.NewACPRunner(conversations.ACPRunnerConfig{
			Engine:            spec.Engine,
			DisplayName:       spec.DisplayName,
			Binary:            spec.Binary,
			Args:              spec.ACPArgs,
			AllowedBinaries:   cfg.ACPAllowedBins,
			BillingMode:       spec.BillingMode,
			SupportsLocalOnly: spec.SupportsLocalOnly,
			HITLApproval:      hitlApprover,
			Driver:            runtimeDriver,
			DefaultWorkDir:    cfg.DataDir,
			WorkDirResolver:   workDirResolver,
			AgentUID:          cfg.AgentUID,
			AgentGID:          cfg.AgentGID,
		})
		if err != nil {
			slog.Warn("skipping server ACP runner registration", "engine", spec.Engine, "error", err)
			continue
		}
		_ = reg.Register(r)
	}
}

// registerJobHandlers binds the 4 standard PG17 transactional queues to real kernel services.
func registerJobHandlers(
	jobPool *platformjobs.WorkerPool,
	approvalSvc *approvals.Service,
	kbRefinery *kb.RefineryService,
	wfSvc *workflows.Service,
	tablesStore *tables.Store,
	eventBus drivers.EventBus,
) {
	if jobPool == nil {
		return
	}

	jobPool.RegisterQueue(platformjobs.QueueHITLResume, func(jCtx context.Context, job *platformjobs.Job) error {
		var payload struct {
			ApprovalID   string `json:"approval_id"`
			OrgID        string `json:"org_id"`
			SpaceID      string `json:"space_id"`
			SpaceSlug    string `json:"space_slug"`
			Kind         string `json:"kind"`
			Status       string `json:"status"`
			Decision     string `json:"decision"`
			DecidedBy    string `json:"decided_by"`
			DecisionNote string `json:"decision_note"`
			RunID        string `json:"run_id"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("hitl_resume: invalid payload: %w", err)
		}
		if strings.TrimSpace(payload.ApprovalID) == "" {
			return fmt.Errorf("hitl_resume: approval_id is required")
		}

		if approvalSvc != nil {
			if payload.OrgID == "" {
				if req, gErr := approvalSvc.Get(jCtx, payload.ApprovalID); gErr == nil {
					payload.OrgID = req.OrgID
					payload.SpaceID = req.SpaceID
					payload.SpaceSlug = req.SpaceSlug
					if payload.Kind == "" {
						payload.Kind = req.Kind
					}
					if payload.Status == "" {
						payload.Status = req.Status
					}
				}
			}
			if payload.OrgID != "" {
				if err := approvalSvc.RecordAudit(jCtx, approvals.AuditEntry{
					OrgID:      payload.OrgID,
					SpaceID:    payload.SpaceID,
					ActorType:  "system",
					ActorID:    "jobs:hitl_resume",
					Action:     "approval.hitl_resumed",
					TargetType: "approval",
					TargetID:   payload.ApprovalID,
					Detail: map[string]any{
						"job_id":        job.ID,
						"approval_id":   payload.ApprovalID,
						"kind":          payload.Kind,
						"status":        payload.Status,
						"decision":      payload.Decision,
						"decided_by":    payload.DecidedBy,
						"decision_note": payload.DecisionNote,
						"run_id":        payload.RunID,
					},
				}); err != nil {
					return fmt.Errorf("hitl_resume: record audit: %w", err)
				}
			}
		}

		if wfSvc != nil && payload.Kind == approvals.KindWorkflowGate {
			dec := strings.TrimSpace(payload.Decision)
			if dec == "" {
				dec = strings.TrimSpace(payload.Status)
			}
			if _, err := wfSvc.ResumeFromApproval(jCtx, payload.ApprovalID, dec); err != nil &&
				!errors.Is(err, workflows.ErrNotFound) &&
				!errors.Is(err, workflows.ErrRunNotWaiting) {
				return fmt.Errorf("hitl_resume: resume workflow: %w", err)
			}
		}

		if eventBus != nil {
			evData, _ := json.Marshal(map[string]any{
				"job_id":        job.ID,
				"approval_id":   payload.ApprovalID,
				"org_id":        payload.OrgID,
				"space_id":      payload.SpaceID,
				"space_slug":    payload.SpaceSlug,
				"kind":          payload.Kind,
				"status":        payload.Status,
				"decision":      payload.Decision,
				"decided_by":    payload.DecidedBy,
				"decision_note": payload.DecisionNote,
				"run_id":        payload.RunID,
			})
			subjectURI := ""
			if payload.SpaceSlug != "" {
				subjectURI = fmt.Sprintf("fdb://%s/approvals/%s", payload.SpaceSlug, payload.ApprovalID)
			}
			if err := eventBus.Publish(jCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				Type:        "approval.hitl.resumed",
				Source:      "fdbase/jobs/hitl_resume",
				OrgID:       payload.OrgID,
				SpaceID:     payload.SpaceID,
				SubjectURI:  subjectURI,
				Time:        time.Now().UTC(),
				Data:        evData,
			}); err != nil {
				return fmt.Errorf("hitl_resume: publish event: %w", err)
			}
		}
		return nil
	})

	refineryJobHandler := func(jCtx context.Context, job *platformjobs.Job) error {
		if kbRefinery == nil {
			return fmt.Errorf("refinery: kb refinery service unavailable")
		}
		var payload struct {
			SpaceSlug      string             `json:"space_slug"`
			RelPath        string             `json:"rel_path"`
			SpaceID        string             `json:"space_id"`
			Tier           string             `json:"tier"`
			Force          bool               `json:"force"`
			OCR            bool               `json:"ocr"`
			SourceProvider string             `json:"source_provider"`
			SourceKind     string             `json:"source_kind"`
			SourceURI      string             `json:"source_uri"`
			SourceRev      string             `json:"source_rev"`
			RelPathHint    string             `json:"rel_path_hint"`
			Chunks         []kb.DocumentChunk `json:"chunks"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("refinery: invalid payload: %w", err)
		}
		if strings.TrimSpace(payload.SpaceSlug) != "" && strings.TrimSpace(payload.RelPath) != "" {
			_, err := kbRefinery.RefineFileWithOptions(jCtx, strings.TrimSpace(payload.SpaceSlug), strings.TrimSpace(payload.RelPath), kb.RefineOptions{
				Tier:  strings.TrimSpace(payload.Tier),
				Force: payload.Force,
				OCR:   payload.OCR,
				JobID: job.ID,
			})
			return err
		}
		if strings.TrimSpace(payload.SpaceID) != "" && strings.TrimSpace(payload.SourceURI) != "" {
			return kbRefinery.IndexPolymorphicChunks(jCtx, kb.PolymorphicIndexInput{
				SpaceID:        strings.TrimSpace(payload.SpaceID),
				SourceProvider: strings.TrimSpace(payload.SourceProvider),
				SourceKind:     strings.TrimSpace(payload.SourceKind),
				SourceURI:      strings.TrimSpace(payload.SourceURI),
				SourceRev:      strings.TrimSpace(payload.SourceRev),
				RelPathHint:    strings.TrimSpace(payload.RelPathHint),
				Chunks:         payload.Chunks,
			})
		}
		return fmt.Errorf("refinery: payload requires (space_slug, rel_path) or (space_id, source_uri)")
	}
	jobPool.RegisterQueue(platformjobs.QueueRefinery, refineryJobHandler)
	jobPool.RegisterQueue("refinery_fast", refineryJobHandler)
	jobPool.RegisterQueue("refinery_heavy", refineryJobHandler)

	jobPool.RegisterQueue(platformjobs.QueueWorkflowAsync, func(jCtx context.Context, job *platformjobs.Job) error {
		if wfSvc == nil {
			return fmt.Errorf("workflow_async: workflows service unavailable")
		}
		var payload struct {
			WorkflowID   string          `json:"workflow_id"`
			ApprovalID   string          `json:"approval_id"`
			Decision     string          `json:"decision"`
			Depth        int             `json:"depth"`
			DedupeKey    string          `json:"dedupe_key"`
			TriggerEvent json.RawMessage `json:"trigger_event"`
			Force        bool            `json:"force"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("workflow_async: invalid payload: %w", err)
		}
		if wfID := strings.TrimSpace(payload.WorkflowID); wfID != "" {
			_, err := wfSvc.TriggerRun(jCtx, wfID, workflows.TriggerRunInput{
				Depth:        payload.Depth,
				DedupeKey:    strings.TrimSpace(payload.DedupeKey),
				TriggerEvent: payload.TriggerEvent,
				Force:        payload.Force,
			})
			return err
		}
		if appID := strings.TrimSpace(payload.ApprovalID); appID != "" {
			_, err := wfSvc.ResumeFromApproval(jCtx, appID, strings.TrimSpace(payload.Decision))
			if errors.Is(err, workflows.ErrRunNotWaiting) {
				return nil
			}
			return err
		}
		return fmt.Errorf("workflow_async: payload requires workflow_id or approval_id")
	})

	jobPool.RegisterQueue(platformjobs.QueueTableRecalc, func(jCtx context.Context, job *platformjobs.Job) error {
		if tablesStore == nil {
			return fmt.Errorf("table_recalc: tables store unavailable")
		}
		var payload struct {
			TableID   string   `json:"table_id"`
			RecordIDs []string `json:"record_ids"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("table_recalc: invalid payload: %w", err)
		}
		tableID := strings.TrimSpace(payload.TableID)
		if tableID == "" {
			return fmt.Errorf("table_recalc: table_id is required")
		}
		if len(payload.RecordIDs) > 0 {
			_, err := tablesStore.RecalculateRecords(jCtx, tableID, payload.RecordIDs)
			return err
		}
		_, err := tablesStore.RecalculateTable(jCtx, tableID)
		return err
	})
}

// newHarnessConversationRunner bridges core/conversations runs to PiRPCRunner
// (RunToken 0600 ephemeral files + RuntimeDriver isolation + local OpenAI gateway),
// gracefully falling back to zero-key sandbox mode when no upstream provider is configured.
func newHarnessConversationRunner(
	cfg config.Config,
	piRunner *conversations.PiRPCRunner,
	mgr *harness.Manager,
	store storage.Store,
	gwStore *gateway.Store,
	runTokens *gateway.RunTokenManager,
) conversations.Runner {
	return conversations.RunnerFunc(func(ctx context.Context, req conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
		if err := ctx.Err(); err != nil {
			return conversations.RunResult{}, err
		}

		runDir := filepath.Join(cfg.DataDir, "runtime", "sessions", req.Run.ID)

		hasEnvProvider := strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "" ||
			strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != "" ||
			strings.TrimSpace(os.Getenv("MINIMAX_API_KEY")) != ""

		hasConfiguredProvider := false
		if gwStore != nil && req.OrgID != "" {
			if providers, err := gwStore.ListProviders(ctx, req.OrgID); err == nil {
				for _, p := range providers {
					if p.Enabled && (p.HasAPIKey || p.IsLocal) {
						hasConfiguredProvider = true
						break
					}
				}
			}
		}

		// Zero-key sandbox fallback when neither gateway provider nor env API key is configured.
		if !hasEnvProvider && !hasConfiguredProvider {
			msg := "已收到消息。当前尚未配置上游模型密钥，系统处于零密钥体验模式；前往「系统设置 → 模型网关」配置供应商后即可启动满血 AI 员工。"
			emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: msg})
			return conversations.RunResult{
				ContentMD:  msg,
				SessionDir: runDir,
			}, nil
		}

		probe := harness.Probe(ctx, cfg.PiBin)
		if !probe.Available {
			msg := "已收到消息（当前主机未检测到 `pi` 运行时，已由控制面记录上下文）。"
			emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: msg})
			return conversations.RunResult{
				ContentMD:  msg,
				SessionDir: runDir,
			}, nil
		}

		// Delegate default/pi engine runs directly to production PiRPCRunner (0600 RunToken + RuntimeDriver).
		engine := strings.ToLower(strings.TrimSpace(req.Run.Engine))
		if (engine == "" || engine == "pi") && piRunner != nil {
			return piRunner.Run(ctx, req, emit)
		}

		policy := gateway.ModelPolicyAny
		if gwStore != nil && req.SpaceID != "" {
			if p, err := gwStore.SpaceModelPolicy(ctx, req.SpaceID); err == nil && p != "" {
				policy = p
			}
		}
		tokenPath := filepath.Join(runDir, "token")
		if runTokens != nil {
			tok, err := runTokens.Issue(gateway.RunTokenClaims{
				RunID:          req.Run.ID,
				OrgID:          req.OrgID,
				UserID:         req.Actor.UserID,
				SpaceID:        req.SpaceID,
				ConversationID: req.Conversation.ID,
				ModelPolicy:    policy,
			}, 0)
			if err != nil {
				return conversations.RunResult{}, err
			}
			if err := gateway.WriteTokenFile(tokenPath, tok); err != nil {
				return conversations.RunResult{}, err
			}
			defer func() {
				_ = gateway.ClearTokenFile(tokenPath)
				runTokens.RevokeRun(req.Run.ID)
			}()
		}

		// Fallback to harness.Manager when explicitly requested for non-pi engines.
		if mgr == nil || !hasEnvProvider || store == nil {
			msg := fmt.Sprintf("已签发受控 RunToken（policy=%s）并准备就绪，等待模型路由执行。", policy)
			emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: msg})
			return conversations.RunResult{
				ContentMD:  msg,
				SessionDir: runDir,
			}, nil
		}

		spaceSlug := req.Conversation.SpaceSlug
		if spaceSlug == "" {
			spaceSlug = "org-all"
		}
		sp, err := store.GetSpaceBySlug(ctx, spaceSlug)
		if err != nil {
			return conversations.RunResult{}, err
		}
		sess, err := mgr.CreateSession(ctx, sp, req.Conversation.Title, req.Mode, req.ModelAlias)
		if err != nil {
			return conversations.RunResult{}, err
		}
		_, ch, cancelSub, err := mgr.Subscribe(ctx, sess.ID, 0)
		if err != nil {
			return conversations.RunResult{}, err
		}
		defer cancelSub()

		if _, err := mgr.SendPrompt(ctx, sess.ID, req.UserMessage.ContentMD, req.StreamingMode); err != nil {
			return conversations.RunResult{}, err
		}

		var outText strings.Builder
		for {
			select {
			case <-ctx.Done():
				_ = mgr.Abort(context.Background(), sess.ID)
				return conversations.RunResult{
					ContentMD:  outText.String(),
					SessionDir: sess.SessionDir,
				}, ctx.Err()
			case ev, open := <-ch:
				if !open {
					return conversations.RunResult{
						ContentMD:  outText.String(),
						SessionDir: sess.SessionDir,
					}, nil
				}
				switch ev.Type {
				case "text_delta":
					var d struct {
						Delta string `json:"delta"`
					}
					if json.Unmarshal(ev.Data, &d) == nil && d.Delta != "" {
						outText.WriteString(d.Delta)
						emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: d.Delta})
					}
				case "thinking_delta":
					var d struct {
						Delta string `json:"delta"`
					}
					if json.Unmarshal(ev.Data, &d) == nil && d.Delta != "" {
						emit(conversations.RunEvent{Type: conversations.RunEventThinkingDelta, Delta: d.Delta})
					}
				case "agent_settled", "turn_end":
					return conversations.RunResult{
						ContentMD:  outText.String(),
						SessionDir: sess.SessionDir,
					}, nil
				}
			}
		}
	})
}

// channelApprovalAdapter bridges Channel Plugin Protocol v1.0 card_action & plaintext
// "/批准 <shortID>" / "/驳回 <shortID>" commands to microkernel approvals.Service.Decide.
type channelApprovalAdapter struct {
	approvals *approvals.Service
	publicURL string
}

func (a *channelApprovalAdapter) DecideByShortID(ctx context.Context, shortID, actor, decision, note string) (channels.ApprovalDecisionResult, error) {
	if a.approvals == nil {
		return channels.ApprovalDecisionResult{}, channels.ErrDeciderUnavailable
	}
	targetID := strings.TrimSpace(shortID)
	if _, err := a.approvals.Get(ctx, targetID); err != nil {
		// Resolve short hex prefix (e.g. 12-char ShortApprovalID) against pending approvals.
		cleanPrefix := strings.ToLower(strings.ReplaceAll(targetID, "-", ""))
		pending, listErr := a.approvals.List(ctx, approvals.ListFilter{
			Status: approvals.StatusPending,
			Limit:  200,
		})
		if listErr != nil {
			return channels.ApprovalDecisionResult{}, listErr
		}
		matched := ""
		for _, item := range pending {
			compact := strings.ToLower(strings.ReplaceAll(item.ID, "-", ""))
			if compact == cleanPrefix || strings.HasPrefix(compact, cleanPrefix) {
				matched = item.ID
				break
			}
		}
		if matched == "" {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		targetID = matched
	}

	updated, err := a.approvals.Decide(ctx, targetID, actor, decision, note)
	if err != nil {
		return channels.ApprovalDecisionResult{}, err
	}
	card, _ := a.approvals.BuildAbstractCard(updated, a.publicURL)
	return channels.ApprovalDecisionResult{
		ApprovalID:   updated.ID,
		Status:       updated.Status,
		DecidedBy:    updated.DecidedBy,
		DecisionNote: updated.DecisionNote,
		UpdatedCard:  card,
	}, nil
}

// channelInboundAdapter persists inbound channel attachments to Space VFS and messages
// to unified microkernel conversations.
type channelInboundAdapter struct {
	vfs      *kb.VFSService
	refinery *kb.RefineryService
	convs    *conversations.Service
}

func (s *channelInboundAdapter) RecordInbound(ctx context.Context, in channels.InboundRecordInput) (channels.InboundRecordResult, error) {
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "org-all"
	}

	var attachmentURIs []string
	if s.vfs != nil {
		for _, att := range in.Attachments {
			if len(att.Content) == 0 || strings.TrimSpace(att.FileName) == "" {
				continue
			}
			relPath := filepath.ToSlash(filepath.Join("inbox", in.ChannelSlug, filepath.Base(att.FileName)))
			if sf, err := s.vfs.WriteFile(ctx, spaceSlug, relPath, att.Content, att.MimeType, in.SenderHandle); err == nil {
				attachmentURIs = append(attachmentURIs, kb.BuildFileSourceURI(spaceSlug, sf.ID))
				if s.refinery != nil {
					_, _ = s.refinery.RefineFile(ctx, spaceSlug, sf.RelPath)
				}
			}
		}
	}

	res := channels.InboundRecordResult{
		AttachmentURIs: attachmentURIs,
	}
	if s.convs == nil {
		return res, nil
	}

	title := in.SenderName
	if title == "" {
		title = in.ExternalThreadKey
	}
	if title == "" {
		title = "Channel Thread"
	}
	conv, err := s.convs.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:             in.OrgID,
		SpaceSlug:         spaceSlug,
		Origin:            conversations.OriginChannel,
		SourceDriver:      in.SourceDriver,
		ChannelID:         in.ChannelID,
		ExternalThreadKey: in.ExternalThreadKey,
		ContactKey:        in.SenderHandle,
		Title:             title,
		Kind:              conversations.KindChannel,
		Mode:              conversations.ModeDirect,
	})
	if err != nil {
		return res, err
	}
	res.ConversationID = conv.ID
	if strings.TrimSpace(in.ContentMarkdown) != "" {
		sendRes, sendErr := s.convs.SendUserMessage(ctx, conversations.Actor{
			OrgID:             in.OrgID,
			DisplayName:       in.SenderName,
			ExternalMessageID: in.ExternalMessageID,
		}, conv.ID, in.ContentMarkdown, conversations.RunModeExecute)
		if sendErr == nil {
			res.MessageSeq = sendRes.UserMessage.Seq
			res.Deduplicated = sendRes.UserMessage.Deduplicated
		}
	}
	return res, nil
}

func parseEnvBool(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

// initRuntimeDriver selects the L2 compute/sandbox RuntimeDriver per FDBASE_RUNTIME_DRIVER
// (default "process" dual-UID isolation; "container"/"docker"/"podman"/"runsc" for fdbase-runner).
func initRuntimeDriver(cfg config.Config) (drivers.RuntimeDriver, string, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.RuntimeDriver))
	if mode == "" || mode == drivers.DriverProcess {
		return drivers.NewProcessRuntime(cfg.AgentUID, cfg.AgentGID), devstudio.RuntimeDriverProcess, nil
	}

	switch mode {
	case drivers.DriverContainer, drivers.DriverDocker, drivers.DriverPodman, drivers.DriverRunsc:
		binary := strings.TrimSpace(cfg.RunnerBinary)
		if binary == "" || (mode == drivers.DriverPodman && binary == drivers.DefaultContainerBinary) {
			if mode == drivers.DriverPodman {
				binary = drivers.DriverPodman
			} else {
				binary = drivers.DefaultContainerBinary
			}
		}
		ociRuntime := strings.TrimSpace(cfg.RunnerOCIRuntime)
		if mode == drivers.DriverRunsc && ociRuntime == "" {
			ociRuntime = drivers.DriverRunsc
		}
		spacesRoot := filepath.Join(cfg.DataDir, "spaces")
		if abs, err := filepath.Abs(spacesRoot); err == nil {
			spacesRoot = abs
		}
		cr := drivers.NewContainerRuntime(drivers.ContainerRuntimeConfig{
			Binary:               binary,
			Image:                cfg.RunnerImage,
			AllowedSpaceRoots:    []string{spacesRoot},
			Network:              cfg.RunnerNetwork,
			AgentUID:             cfg.AgentUID,
			AgentGID:             cfg.AgentGID,
			DefaultMemoryLimitMB: cfg.RunnerMemoryLimitMB,
			DefaultPIDsLimit:     cfg.RunnerPIDsLimit,
			DefaultCPUs:          cfg.RunnerCPUs,
			DefaultOOMScoreAdj:   drivers.DefaultChildOOMScoreAdj,
			Runtime:              ociRuntime,
		})
		label := devstudio.RuntimeDriverDocker
		switch cr.Name() {
		case drivers.DriverPodman:
			label = devstudio.RuntimeDriverPodman
		case drivers.DriverRunsc:
			label = devstudio.RuntimeDriverRunsc
		}
		return cr, label, nil
	default:
		return nil, "", fmt.Errorf("unsupported FDBASE_RUNTIME_DRIVER %q (expected process|container|docker|podman|runsc)", cfg.RuntimeDriver)
	}
}

// buildWorkflowActionExecutor wires mod-workflows steps directly to real microkernel services
// in the cmd/fdbased composition root so zero cross-module imports exist and no production step runs as a stub.
func buildWorkflowActionExecutor(
	approvalSvc *approvals.Service,
	tablesStore *tables.Store,
	convSvc *conversations.Service,
	eventBus drivers.EventBus,
	channelsSvc *channels.Service,
	publicURL string,
) workflows.ActionExecutor {
	webhookClient := &http.Client{Timeout: 10 * time.Second}

	return workflows.ActionExecutorFuncs{
		CreateApprovalFunc: func(aCtx context.Context, sc workflows.StepContext, req workflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
			if approvalSvc == nil {
				return "", nil, fmt.Errorf("workflows: approvals service unavailable")
			}
			created, err := approvalSvc.Create(aCtx, approvals.CreateInput{
				OrgID:          req.OrgID,
				SpaceID:        req.SpaceID,
				SpaceSlug:      req.SpaceSlug,
				Kind:           approvals.KindWorkflowGate,
				ContextSummary: req.ContextSummary,
				Payload:        req.Payload,
				ActorType:      "workflow",
				ActorID:        sc.WorkflowID,
			})
			if err != nil {
				return "", nil, err
			}
			outJSON, _ := json.Marshal(map[string]any{
				"approval_id": created.ID,
				"status":      created.Status,
				"kind":        created.Kind,
				"mode":        "kernel",
			})
			return created.ID, outJSON, nil
		},

		TableUpsertFunc: func(tCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if tablesStore == nil {
				return nil, fmt.Errorf("workflows: tables store unavailable")
			}
			var cfg struct {
				TableID     string                 `json:"table_id"`
				TableSlug   string                 `json:"table_slug"`
				RecordID    string                 `json:"record_id"`
				BatchID     string                 `json:"batch_id"`
				ReplaceData bool                   `json:"replace_data"`
				Data        map[string]any         `json:"data"`
				Fields      map[string]any         `json:"fields"`
				Rows        []tables.BatchRowInput `json:"rows"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows table_upsert: invalid config: %w", err)
				}
			}

			tableID := strings.TrimSpace(cfg.TableID)
			if tableID == "" && strings.TrimSpace(cfg.TableSlug) != "" {
				spaceRef := strings.TrimSpace(sc.SpaceID)
				if spaceRef == "" {
					spaceRef = strings.TrimSpace(sc.SpaceSlug)
				}
				tws, err := tablesStore.GetTableBySlug(tCtx, spaceRef, strings.TrimSpace(cfg.TableSlug))
				if err != nil {
					return nil, fmt.Errorf("workflows table_upsert: resolve table %q: %w", cfg.TableSlug, err)
				}
				tableID = tws.Table.ID
			}
			if tableID == "" {
				return nil, fmt.Errorf("workflows table_upsert: table_id or table_slug is required")
			}

			actor := tables.Actor{
				Type: tables.ActorWorkflow,
				ID:   "workflow:" + sc.WorkflowID,
			}

			if len(cfg.Rows) > 0 {
				res, err := tablesStore.CommitBatch(tCtx, tableID, actor, cfg.BatchID, cfg.Rows)
				if err != nil {
					return nil, err
				}
				out, _ := json.Marshal(map[string]any{
					"table_id":   tableID,
					"batch_id":   res.BatchID,
					"inserted":   res.Inserted,
					"updated":    res.Updated,
					"record_ids": res.RecordIDs,
					"mode":       "kernel",
				})
				return out, nil
			}

			data := cfg.Data
			if len(data) == 0 {
				data = cfg.Fields
			}
			rec, err := tablesStore.UpsertRecord(tCtx, tableID, actor, tables.UpsertRecordInput{
				RecordID:    strings.TrimSpace(cfg.RecordID),
				Data:        data,
				ReplaceData: cfg.ReplaceData,
				BatchID:     strings.TrimSpace(cfg.BatchID),
			})
			if err != nil {
				return nil, err
			}
			out, _ := json.Marshal(map[string]any{
				"table_id":     tableID,
				"record_id":    rec.ID,
				"auto_number":  rec.AutoNumber,
				"data_version": rec.DataVersion,
				"mode":         "kernel",
			})
			return out, nil
		},

		NotifyFunc: func(nCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if eventBus == nil {
				return nil, fmt.Errorf("workflows: event bus unavailable")
			}
			var cfg struct {
				Recipient        string         `json:"recipient"`
				UserID           string         `json:"user_id"`
				Channel          string         `json:"channel"`
				BroadcastChannel bool           `json:"broadcast_channel"`
				Title            string         `json:"title"`
				Message          string         `json:"message"`
				Body             string         `json:"body"`
				Digest           bool           `json:"digest"`
				Count            int            `json:"count"`
				Summary          string         `json:"summary"`
				Metadata         map[string]any `json:"metadata"`
			}
			if len(stepCfg) > 0 {
				_ = json.Unmarshal(stepCfg, &cfg)
			}

			recipient := strings.TrimSpace(cfg.Recipient)
			if recipient == "" {
				recipient = strings.TrimSpace(cfg.UserID)
			}
			title := strings.TrimSpace(cfg.Title)
			if title == "" {
				title = sc.WorkflowName
			}
			if title == "" {
				title = "Workflow Notification"
			}
			body := strings.TrimSpace(cfg.Message)
			if body == "" {
				body = strings.TrimSpace(cfg.Body)
			}
			if body == "" {
				body = strings.TrimSpace(cfg.Summary)
			}
			if body == "" {
				body = title
			}

			payload, err := json.Marshal(map[string]any{
				"workflow_id":   sc.WorkflowID,
				"workflow_name": sc.WorkflowName,
				"run_id":        sc.RunID,
				"step_index":    sc.StepIndex,
				"step_name":     sc.StepName,
				"recipient":     recipient,
				"channel":       strings.TrimSpace(cfg.Channel),
				"title":         title,
				"message":       body,
				"digest":        cfg.Digest,
				"count":         cfg.Count,
				"metadata":      cfg.Metadata,
			})
			if err != nil {
				return nil, fmt.Errorf("workflows notify: marshal payload: %w", err)
			}

			subjectURI := ""
			if sc.SpaceSlug != "" && sc.RunID != "" {
				subjectURI = fmt.Sprintf("fdb://%s/ext:workflows/run/%s", sc.SpaceSlug, sc.RunID)
			}
			if err := eventBus.Publish(nCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				Type:        "ext.workflows.notification.sent",
				Source:      "fdbase/modules/workflows",
				OrgID:       sc.OrgID,
				SpaceID:     sc.SpaceID,
				SubjectURI:  subjectURI,
				Time:        time.Now().UTC(),
				Data:        payload,
			}); err != nil {
				return nil, fmt.Errorf("workflows notify: publish event: %w", err)
			}

			channelsDelivered := 0
			if channelsSvc != nil && (cfg.BroadcastChannel || strings.TrimSpace(cfg.Channel) != "") {
				card := &extsdk.AbstractCardIR{
					CardID:       fmt.Sprintf("wf-%s-%d", sc.RunID, sc.StepIndex),
					Title:        title,
					Summary:      body,
					FallbackText: fmt.Sprintf("[%s] %s", title, body),
					FallbackURL:  publicURL,
				}
				if results, bErr := channelsSvc.BroadcastApprovalCard(nCtx, card); bErr == nil {
					for _, r := range results {
						if r.OK {
							channelsDelivered++
						}
					}
				}
			}

			out, _ := json.Marshal(map[string]any{
				"delivered":          true,
				"event_type":         "ext.workflows.notification.sent",
				"recipient":          recipient,
				"title":              title,
				"channels_delivered": channelsDelivered,
				"mode":               "kernel",
			})
			return out, nil
		},

		AgentPromptFunc: func(pCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if convSvc == nil {
				return nil, fmt.Errorf("workflows: conversations service unavailable")
			}
			var cfg struct {
				ConversationID string `json:"conversation_id"`
				Title          string `json:"title"`
				Prompt         string `json:"prompt"`
				Message        string `json:"message"`
				Mode           string `json:"mode"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows agent_prompt: invalid config: %w", err)
				}
			}

			prompt := strings.TrimSpace(cfg.Prompt)
			if prompt == "" {
				prompt = strings.TrimSpace(cfg.Message)
			}
			if prompt == "" {
				return nil, fmt.Errorf("workflows agent_prompt: prompt is required")
			}

			convID := strings.TrimSpace(cfg.ConversationID)
			if convID == "" {
				title := strings.TrimSpace(cfg.Title)
				if title == "" {
					title = fmt.Sprintf("Workflow: %s", sc.WorkflowName)
				}
				conv, err := convSvc.CreateConversation(pCtx, conversations.CreateConversationInput{
					OrgID:        sc.OrgID,
					SpaceID:      sc.SpaceID,
					SpaceSlug:    sc.SpaceSlug,
					Origin:       conversations.OriginNative,
					SourceDriver: conversations.SourceDriverFDBase,
					Title:        title,
					Kind:         conversations.KindDM,
					Mode:         conversations.ModeDirect,
				})
				if err != nil {
					return nil, fmt.Errorf("workflows agent_prompt: create conversation: %w", err)
				}
				convID = conv.ID
			}

			runMode := strings.TrimSpace(cfg.Mode)
			if runMode == "" {
				runMode = conversations.RunModeExecute
			}
			sendRes, err := convSvc.SendUserMessage(pCtx, conversations.Actor{
				OrgID:       sc.OrgID,
				DisplayName: fmt.Sprintf("Workflow %s", sc.WorkflowName),
			}, convID, prompt, runMode)
			if err != nil {
				return nil, fmt.Errorf("workflows agent_prompt: send message: %w", err)
			}

			out, _ := json.Marshal(map[string]any{
				"conversation_id": convID,
				"agent_run_id":    sendRes.Run.ID,
				"message_seq":     sendRes.UserMessage.Seq,
				"status":          sendRes.Run.Status,
				"mode":            "kernel",
			})
			return out, nil
		},

		HTTPWebhookFunc: func(wCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			var cfg struct {
				URL     string            `json:"url"`
				Method  string            `json:"method"`
				Headers map[string]string `json:"headers"`
				Body    json.RawMessage   `json:"body"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows http_webhook: invalid config: %w", err)
				}
			}
			rawURL := strings.TrimSpace(cfg.URL)
			u, err := url.Parse(rawURL)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
				return nil, fmt.Errorf("workflows http_webhook: valid http/https url is required")
			}
			if ip := net.ParseIP(u.Hostname()); ip != nil && ip.IsLinkLocalUnicast() {
				return nil, fmt.Errorf("workflows http_webhook: link-local metadata endpoint %q is blocked", u.Hostname())
			}

			method := strings.ToUpper(strings.TrimSpace(cfg.Method))
			if method == "" {
				method = http.MethodPost
			}
			bodyBytes := cfg.Body
			if len(bodyBytes) == 0 {
				bodyBytes, _ = json.Marshal(map[string]any{
					"workflow_id":   sc.WorkflowID,
					"workflow_name": sc.WorkflowName,
					"run_id":        sc.RunID,
					"step_index":    sc.StepIndex,
					"trigger_event": sc.TriggerEvent,
				})
			}

			req, err := http.NewRequestWithContext(wCtx, method, u.String(), bytes.NewReader(bodyBytes))
			if err != nil {
				return nil, fmt.Errorf("workflows http_webhook: build request: %w", err)
			}
			req.Header.Set("Content-Type", "application/json")
			for k, v := range cfg.Headers {
				if strings.TrimSpace(k) != "" {
					req.Header.Set(k, v)
				}
			}
			resp, err := webhookClient.Do(req)
			if err != nil {
				return nil, fmt.Errorf("workflows http_webhook: request failed: %w", err)
			}
			defer resp.Body.Close()
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
			if resp.StatusCode >= 400 {
				return nil, fmt.Errorf("workflows http_webhook: remote returned HTTP %d", resp.StatusCode)
			}
			out, _ := json.Marshal(map[string]any{
				"dispatched":  true,
				"status_code": resp.StatusCode,
				"url":         u.String(),
				"mode":        "kernel",
			})
			return out, nil
		},
	}
}
