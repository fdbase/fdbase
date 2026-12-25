package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	apiapprovals "github.com/fdbase/fdbase/server/internal/api/approvals"
	apiconv "github.com/fdbase/fdbase/server/internal/api/conversations"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apiops "github.com/fdbase/fdbase/server/internal/api/ops"
	apirefinery "github.com/fdbase/fdbase/server/internal/api/refinery"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/compose/synergy"
	"github.com/fdbase/fdbase/server/internal/compose/toolproviders"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/calendar"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/cloudassets"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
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
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens decoupling first-party plugins from centralized bootstrap fields.
// Modules disabled in Profile/Patch never activate and never provide these tokens (HTTP routes return 404).
var (
	CapRouteRegistrar            = extruntime.NewToken[httpx.RouteRegistrar]("mod.http.route_registrar", "v2")
	CapChunkIndex                = extruntime.NewToken[contracts.ChunkIndexStore]("mod.svc.chunk_index", "v2")
	CapCloudFileWriter           = kb.CapCloudFileWriter
	CapConversationRoomBridge    = conversations.CapConversationRoomBridge
	CapProjectVFSBridge          = kb.CapProjectVFSBridge
	CapProjectConversationBridge = conversations.CapProjectConversationBridge
	CapKBVFS                     = kb.CapVFSService
	CapKBSearch                  = kb.CapSearchService
	CapConnectorDocReader        = kb.CapConnectorDocReader
	CapKBEmbedder                = extruntime.NewToken[*refinery.GatewayEmbedder]("mod.svc.kb_embedder", "v2")
	CapRefineryService           = refinery.CapRefineryService
	CapRefineryTrigger           = refinery.CapRefineryTrigger
	CapQueryEmbedder             = refinery.CapQueryEmbedder
	CapTablesStore               = extruntime.NewToken[*tables.Store]("mod.svc.tables", "v2")
	CapConversationsService      = conversations.CapService
	CapConversationsHub          = conversations.CapHub
	CapChannelConversationSink   = conversations.CapChannelConversationSink
	CapRunnerRegistry            = conversations.CapRunnerRegistry
	CapRuntimeLister             = conversations.CapRuntimeLister
	CapAgentService              = extruntime.NewToken[*agent.Service]("core.svc.agent", "v2")
	CapAgentRunStore             = extruntime.NewToken[*agent.PGStore]("core.svc.agent_run_store", "v2")
	CapChannelsService           = extruntime.NewToken[*channels.Service]("mod.svc.channels", "v2")
	CapDevLogHub                 = extruntime.NewToken[*devstudio.LogHub]("mod.svc.dev_log_hub", "v2")
	CapAgentRoomsService         = extruntime.NewToken[*agentrooms.Service]("mod.svc.agentrooms", "v2")
	CapWorkflowsService          = extruntime.NewToken[*workflows.Service]("mod.svc.workflows", "v2")
	CapProjectsService           = extruntime.NewToken[*projects.Service]("mod.svc.projects", "v2")
	CapGitKBService              = extruntime.NewToken[*gitkb.Service]("mod.svc.gitkb", "v2")
	CapMeetingsService           = extruntime.NewToken[*meetings.Service]("mod.svc.meetings", "v2")
	CapCalendarService           = extruntime.NewToken[*calendar.Service]("mod.svc.calendar", "v2")
	CapMeetingsASRClient         = extruntime.NewToken[meetings.ASRClient]("mod.svc.meetings_asr", "v2")
	CapCollabService             = extruntime.NewToken[*collab.Service]("mod.svc.collab", "v2")
	CapCloudAssetsService        = extruntime.NewToken[*cloudassets.Service]("mod.svc.cloudassets", "v2")
	CapKBConnectorsService       = extruntime.NewToken[*kbconnectors.Service]("mod.svc.kbconnectors", "v2")
	CapWireHub                   = extruntime.NewToken[*extwire.Hub]("core.svc.wire_hub", "v2")
	CapBlobStore                 = extruntime.NewToken[drivers.BlobStore]("core.svc.blob_store", "v2")
	CapDevStudioService          = extruntime.NewToken[*devstudio.Service]("mod.svc.devstudio", "v2")

	// Narrow cross-layer adapter tokens provided exclusively by enabled Layer 3 module Scopes
	// and consumed dynamically by BuildControlPlaneRouter without concrete L3 struct fields.
	CapSpaceRootEnsurer       = extruntime.NewToken[SpaceRootEnsurer]("mod.hook.space_root_ensurer", "v2")
	CapStagedBatchLister      = extruntime.NewToken[apiapprovals.StagedBatchLister]("mod.hook.staged_batch_lister", "v2")
	CapASRStatusProbe         = extruntime.NewToken[apiops.ASRStatusProbe]("mod.hook.asr_status_probe", "v2")
	CapChannelStatusProbe     = extruntime.NewToken[apiops.ChannelStatusProbe]("mod.hook.channel_status_probe", "v2")
	CapExtChannelLister       = extruntime.NewToken[func(context.Context, string) ([]apiext.ChannelCatalogEntry, error)]("mod.hook.ext_channel_lister", "v2")
	CapExtDevStudioLister     = extruntime.NewToken[func(context.Context, string) (apiext.DevStudioCatalogSnapshot, error)]("mod.hook.ext_devstudio_lister", "v2")
	CapConversationsRunCtrl   = extruntime.NewToken[ConversationsRunControl]("mod.hook.conversations_run_ctrl", "v2")
	CapSearchEnricher         = extruntime.NewToken[SearchEnricher]("mod.hook.search_enricher", "v2")
	CapDevStudioComputeSource = extruntime.NewToken[func() *compute.Service]("mod.hook.devstudio_compute", "v2")
)

type builtinPlugin struct {
	manifest extsdk.ManifestV2
	apply    func(s *extruntime.Scope) error
}

func (p builtinPlugin) Manifest() extsdk.ManifestV2     { return p.manifest }
func (p builtinPlugin) Apply(s *extruntime.Scope) error { return p.apply(s) }

func registerBuiltinModuleInScope(st *BuiltinBootstrapState, s *extruntime.Scope, mod extsdk.Extension) error {
	if st == nil || st.ExtRegistry == nil {
		return nil
	}
	m := mod.Manifest()
	if st.Container != nil && st.EventBus != nil && st.Container.Events().IsBridgedTo(st.EventBus) {
		if err := st.ExtRegistry.Register(mod); err != nil {
			return err
		}
		slug := m.Slug
		s.Defer(func(context.Context) error {
			_ = st.ExtRegistry.Unregister(slug)
			return nil
		})
		return nil
	}
	hasReserved := false
	if m != nil && m.Events != nil {
		for _, pat := range m.Events.Subscribes {
			if extruntime.IsReservedEventPattern(pat) {
				hasReserved = true
				break
			}
		}
	}
	if !hasReserved {
		return st.ExtRegistry.RegisterInScope(s, mod)
	}
	if err := st.ExtRegistry.Register(mod); err != nil {
		return err
	}
	slug := m.Slug
	s.Defer(func(context.Context) error {
		_ = st.ExtRegistry.Unregister(slug)
		return nil
	})
	if eh, ok := mod.(extsdk.EventHandler); ok && m.Events != nil {
		for _, pat := range m.Events.Subscribes {
			if extruntime.IsReservedEventPattern(pat) {
				disp := st.Container.RootScope().OnEvent(pat, eh.OnEvent)
				s.Defer(func(context.Context) error {
					disp()
					return nil
				})
				continue
			}
			s.OnEvent(pat, eh.OnEvent)
		}
	}
	return nil
}

// PluginStatusHandler returns the standard JSON readiness response mounted at `/api/v1/ext/routes/<slug>`.
func PluginStatusHandler(slug string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plugin": slug,
			"status": "active",
		})
	})
}

// PublishCoreUserRevoked emits a CloudEvents v1.0 `core.auth.user_revoked` event onto
// Cordis Container.Events() (and optionally drivers.EventBus). When the conversations
// module is active, its plugin subscriber receives the event and disconnects live SSE streams;
// when conversations is absent (minimal profile / bare kernel), this is a clean no-op.
func PublishCoreUserRevoked(ctx context.Context, container *extruntime.Container, eventBus drivers.EventBus, orgID, userID, reason string) error {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	payload := extsdk.AuthUserRevokedPayload{
		OrgID:  strings.TrimSpace(orgID),
		UserID: userID,
		Reason: strings.TrimSpace(reason),
	}
	eventID := uuid.NewString()
	bridged := container != nil && eventBus != nil && container.Events().IsBridgedTo(eventBus)
	var errs []error
	if container != nil {
		evt, err := extsdk.NewDomainEvent(
			eventID,
			extsdk.EventCoreAuthUserRevoked,
			"fdbase/core/auth",
			payload.OrgID,
			"",
			"",
			payload,
		)
		if err != nil {
			errs = append(errs, err)
		} else if err := container.RootScope().PublishEvent(ctx, evt); err != nil {
			errs = append(errs, err)
		}
	}
	if eventBus != nil && !bridged {
		raw, _ := json.Marshal(payload)
		if err := eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          eventID,
			Type:        extsdk.EventCoreAuthUserRevoked,
			Source:      "fdbase/core/auth",
			OrgID:       payload.OrgID,
			Time:        time.Now().UTC(),
			Data:        raw,
		}); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// BuiltinBootstrapState holds ONLY Layer 1/2 microkernel dependencies plus a typed ServiceBag
// for optional pre-constructed Layer 3 services (zero concrete L3 module struct fields).
type BuiltinBootstrapState struct {
	Cfg              config.Config
	DBMgr            *platformdb.Manager
	Store            storage.Store
	Vault            *platformcrypto.Vault
	EventBus         drivers.EventBus
	ExtRegistry      *registry.Registry
	Container        *extruntime.Container
	AuthSvc          *auth.Service
	GWStore          *gateway.Store
	ComputeSvc       *compute.Service
	ApprovalSvc      *approvals.Service
	DualLedgerSvc    *coreops.DualLedgerService
	GDPRSvc          *coreops.GDPRService
	SupportBundleSvc *coreops.SupportBundleService
	AuditSvc         *coreops.AuditService
	HABus            *platformha.ControlBus
	JobPool          *platformjobs.WorkerPool
	MemAdmission     *platformmem.Admission
	AIDeps           *aiwiring.Deps
	ToolRegistry     *compose.CompositeToolRegistry
	Services         *ServiceBag
	RAGEnabled       bool
	RefineryActive   bool
}

// ActivateCoreCapabilities binds ONLY Layer 1 microkernel capabilities (Approvals search/resolver,
// Approvals expiry sweep, Compute node reaper, and the 3 Layer 1 core MCP tools) onto a dedicated
// Cordis core Scope. All Layer 3 modules (kb, tables, conversations, channels, samples, etc.)
// register their own services and MCP tools strictly inside their own plugin Scopes.
func ActivateCoreCapabilities(st *BuiltinBootstrapState) {
	if st == nil || st.Container == nil {
		return
	}
	coreScope := st.Container.RootScope().Fork("core:microkernel", extsdk.ScopeLevelHost)

	if st.DualLedgerSvc != nil {
		st.DualLedgerSvc.SetExplicitCollectorsOnly(true)
	}
	if st.ApprovalSvc != nil {
		st.ApprovalSvc.SetExplicitCollectorsOnly(true)
		coreScope.RegisterSearchProvider(&providers.ApprovalsSearchProvider{Approvals: st.ApprovalSvc}, extruntime.WithSearchKinds("approvals"), extruntime.WithSearchPriority(65))
		coreScope.RegisterResolver([]string{"approvals"}, &providers.ApprovalsResolver{Store: st.Store, Approvals: st.ApprovalSvc})
	}

	providers.RegisterMCPCoreToolsInScope(coreScope, providers.MCPCoreDeps{Auth: st.AuthSvc, Store: st.Store, Approvals: st.ApprovalSvc})
	if bs, ok := GetService(st.Services, CapBlobStore); ok && bs != nil {
		extruntime.Provide(coreScope, CapBlobStore, bs)
	}
	if washLLM := aiwiring.BuildWashLLMRunner(st.AIDeps, st.GWStore, st.Cfg.GatewayAllowPrivateLAN); washLLM != nil {
		extruntime.Provide(coreScope, aiwiring.CapWashLLMRunner, washLLM)
	}
	if _, err := synergy.MountHostRouter(st.Container); err != nil {
		slog.Warn("failed to mount host-scoped synergy router", "error", err)
	}

	if st.ApprovalSvc != nil {
		approvalSvc := st.ApprovalSvc
		if wh, ok := GetService(st.Services, CapWireHub); ok && wh != nil {
			BindCordisWireApprovals(wh, approvalSvc, st.AuthSvc, st.Store)
		}
		providers.BindApprovalHooksBridge(coreScope, st.EventBus, approvalSvc, st.Container.ApprovalHooks())
		coreScope.RegisterScheduler(extruntime.ScheduledJobSpec{Name: "approvals.expire", Interval: 30 * time.Second, TickTimeout: 20 * time.Second}, func(tCtx context.Context) {
			if n, err := approvalSvc.ExpirePending(tCtx); err != nil {
				slog.Warn("approvals expire sweep failed", "error", err)
			} else if n > 0 {
				slog.Info("expired pending approvals", "count", n)
			}
		})
	}
	if st.ComputeSvc != nil {
		computeSvc := st.ComputeSvc
		coreScope.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "compute.reap_nodes",
			Interval:    30 * time.Second,
			TickTimeout: 20 * time.Second,
		}, func(tCtx context.Context) {
			if n, err := computeSvc.ReapExpiredNodes(tCtx); err != nil {
				slog.Warn("compute node reap failed", "error", err)
			} else if n > 0 {
				slog.Info("reaped expired compute nodes", "count", n)
			}
		})
	}
}

func RegisterDashboardCollectorInScope(
	s *extruntime.Scope,
	dualLedger *coreops.DualLedgerService,
	approvalSvc *approvals.Service,
	collector contracts.DashboardMetricCollector,
) {
	if s == nil || collector == nil {
		return
	}
	if dualLedger != nil {
		unsub := dualLedger.RegisterMetricCollector(collector)
		s.Defer(func(context.Context) error { unsub(); return nil })
	}
	if approvalSvc != nil {
		unsub := approvalSvc.RegisterMetricCollector(collector)
		s.Defer(func(context.Context) error { unsub(); return nil })
	}
}

func RegisterSpaceInUseGuardInScope(s *extruntime.Scope, st storage.Store, name string, guard storage.SpaceInUseGuard) {
	if s == nil || guard == nil {
		return
	}
	pgStore, ok := st.(*storage.PostgresStore)
	if !ok || pgStore == nil {
		return
	}
	unsub := pgStore.RegisterSpaceInUseGuard(name, guard)
	s.Defer(func(context.Context) error { unsub(); return nil })
}

func RegisterSpaceDeleteHookInScope(s *extruntime.Scope, st storage.Store, name string, hook storage.SpaceDeleteHook) {
	if s == nil || hook == nil {
		return
	}
	pgStore, ok := st.(*storage.PostgresStore)
	if !ok || pgStore == nil {
		return
	}
	unsub := pgStore.RegisterSpaceDeleteHook(name, hook)
	s.Defer(func(context.Context) error { unsub(); return nil })
}

type convRunControlAdapter struct{ svc *conversations.Service }

func (a convRunControlAdapter) AbortConversation(ctx context.Context, convID string) error {
	return a.svc.AbortConversation(ctx, convID)
}
func (a convRunControlAdapter) KillSwitchAll(ctx context.Context, orgID string) error {
	_, err := a.svc.KillSwitchAll(ctx, orgID)
	return err
}

func sliceConversations() BuiltinSlice {
	return BuiltinSlice{
		Slug: conversations.ModuleSlug, Manifest: conversations.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiconv.Handler{} },
		BuildPlugin: func(ctx context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var pool *pgxpool.Pool
			if st.DBMgr != nil {
				pool = st.DBMgr.Pooled()
			}
			convSvc, _ := GetService(st.Services, CapConversationsService)
			convHub, _ := GetService(st.Services, CapConversationsHub)
			runnerReg := resolveService(st, CapRunnerRegistry)
			ownedSvc := false
			var convStore *conversations.PGStore
			if convSvc == nil && pool != nil {
				runtimeDriver, _ := GetService(st.Services, capRuntimeDriver)
				cBridge, _ := GetService(st.Services, capClusterBridge)
				computeNodeHub, _ := GetService(st.Services, capComputeNodeHub)
				runTokens, _ := GetService(st.Services, capRunTokens)
				nodeID, _ := GetService(st.Services, capNodeID)
				if runnerReg == nil {
					InitCoreAgentKernel(st, runtimeDriver, cBridge, runTokens, nodeID)
					runnerReg = resolveService(st, CapRunnerRegistry)
				}
				convStore = conversations.NewPGStore(pool)
				if convHub == nil {
					convHub = conversations.NewHub(0)
				}
				if st.AIDeps != nil {
					st.AIDeps.RunnerRegistry, st.AIDeps.ConvStore, st.AIDeps.ConvHub = runnerReg, convStore, convHub
				}
				convSvc = conversations.NewService(convStore, convHub, st.MemAdmission, aiwiring.BuildUnifiedConversationRunner(st.AIDeps), conversations.WithOwnerNode(nodeID), conversations.WithEventBus(st.EventBus))
				ownedSvc = true
				aiwiring.AttachDesktopMirroredRunBridge(computeNodeHub, agent.NewPGStore(pool), convHub)
				probe := server.ProbePiRuntime(ctx, st.Cfg.PiBin)
				slog.Info("conversations module activated", "pi_available", probe.Available, "pi_version", probe.Version)
			}
			return conversations.NewPlugin(conversations.PluginConfig{
				Pool: pool, Service: convSvc, Hub: convHub, RunnerRegistry: runnerReg,
				MountExtra: func(s *extruntime.Scope, svc *conversations.Service, reg *agent.RunnerRegistry) error {
					if ownedSvc && svc != nil {
						s.Defer(func(dCtx context.Context) error { return svc.Close(dCtx) })
					}
					if convStore != nil && st.ToolRegistry != nil {
						st.ToolRegistry.RegisterInScope(s, &toolproviders.ConversationsProvider{Store: convStore, ResolveSpaceSlug: resolveToolSpaceSlug(st)})
					}
					if svc != nil {
						extruntime.Provide(s, CapConversationsRunCtrl, ConversationsRunControl(convRunControlAdapter{svc: svc}))
						extruntime.Provide(s, CapSearchEnricher, SearchEnricher(func(ss *compose.SearchService) { ss.Conversations = svc }))
						RegisterSpaceInUseGuardInScope(s, st.Store, "conversations", svc.HasSpaceConversations)
						s.RegisterSearchProvider(&providers.ConversationsSearchProvider{Conversations: svc}, extruntime.WithSearchKinds("conversations"), extruntime.WithSearchPriority(70))
						s.RegisterResolver([]string{"conversations", "chat", "conv"}, &providers.ConversationsResolver{
							Store: st.Store, Conversations: svc,
							CheckProjectAccess: func(cCtx context.Context, projectID string) error {
								projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
								return providers.CheckProjectIDAccess(cCtx, st.AuthSvc, projSvc, projectID, false)
							},
						})
					}
					if reg != nil {
						providers.RegisterMCPRuntimeToolsInScope(s, providers.MCPBuiltinDeps{Auth: st.AuthSvc, Store: st.Store, Gateway: st.GWStore, RunnerRegistry: reg})
					}
					if st.GDPRSvc != nil && pool != nil {
						unsub := st.GDPRSvc.RegisterDSARHook(conversations.ModuleSlug, conversations.NewDSARHook(pool))
						s.Defer(func(context.Context) error { unsub(); return nil })
					}
					convHandler := &apiconv.Handler{
						Auth: st.AuthSvc, Store: st.Store, Gateway: st.GWStore, Audit: st.AuditSvc,
						Conversations: svc, Compute: st.ComputeSvc, HA: st.HABus,
						CheckProjectAccess: func(cCtx context.Context, projectID, spaceID string) error {
							projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
							return httpx.CheckProjectBridgeReadAccess(cCtx, st.AuthSvc, apibridge.NewProjects(projSvc), projectID, spaceID)
						},
					}
					extruntime.Inject(s, CapAgentRoomsService, func(child *extruntime.Scope, ar *agentrooms.Service) error {
						convHandler.SetAgentRooms(apibridge.NewAgentProfiles(ar))
						child.Defer(func(context.Context) error { convHandler.SetAgentRooms(nil); return nil })
						return nil
					})
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(convHandler))
					s.MountRoute("/api/v1/ext/routes/"+conversations.ModuleSlug, PluginStatusHandler(conversations.ModuleSlug))
					return nil
				},
			})
		},
	}
}

func resolveService[T any](st *BuiltinBootstrapState, tok extruntime.Token[T]) T {
	if st != nil && st.Container != nil {
		if v, ok := extruntime.LookupOne(st.Container, tok); ok {
			return v
		}
	}
	if st != nil && st.Services != nil {
		if v, ok := GetService(st.Services, tok); ok {
			return v
		}
	}
	var zero T
	return zero
}

func resolveToolSpaceSlug(st *BuiltinBootstrapState) func(context.Context, contracts.ToolInvocation) string {
	return func(rCtx context.Context, inv contracts.ToolInvocation) string {
		if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
			return s
		}
		if st != nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil && strings.TrimSpace(inv.SpaceID) != "" {
			if slug := storage.LookupSpaceSlugByID(rCtx, st.DBMgr.Pooled(), inv.SpaceID); slug != "" {
				return slug
			}
		}
		return "org-all"
	}
}

func bindExtensionLifecycle(ctx context.Context, st *BuiltinBootstrapState, s *extruntime.Scope, mod extsdk.Extension) error {
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		return fmt.Errorf("init %s: %w", mod.Manifest().Slug, err)
	}
	if err := mod.Start(ctx); err != nil {
		return fmt.Errorf("start %s: %w", mod.Manifest().Slug, err)
	}
	if err := registerBuiltinModuleInScope(st, s, mod); err != nil {
		_ = mod.Stop(ctx)
		return fmt.Errorf("register %s in extRegistry: %w", mod.Manifest().Slug, err)
	}
	s.Defer(func(dCtx context.Context) error { return mod.Stop(dCtx) })
	s.MountRoute("/api/v1/ext/routes/"+mod.Manifest().Slug, PluginStatusHandler(mod.Manifest().Slug))
	return nil
}

// OpenAPIRouteRegistrars returns empty route registrars for all first-party Layer 3 HTTP modules
// (including optional ext-refinery) for `--dump-openapi` generation.
func OpenAPIRouteRegistrars() []httpx.RouteRegistrar {
	out := DefaultModuleRegistrar().OpenAPIRegistrars()
	out = append(out, &apirefinery.Handler{})
	return out
}

// DefaultModuleRegistrar returns the canonical ordered BuiltinSlice registry for all 14 profile-controlled
// first-party Layer 3 modules. Every slice loads its authoritative ManifestV2 directly from its own module.
func DefaultModuleRegistrar() *ModuleRegistrar {
	return NewModuleRegistrar(
		sliceKB(), sliceTables(), sliceChannels(), sliceConversations(),
		sliceSamples(), sliceAgentRooms(), sliceProjects(), sliceDevStudio(),
		sliceWorkflows(), sliceGitKB(), sliceMeetings(), sliceCalendar(),
		sliceCollab(), sliceCloudAssets(), sliceKBConnectors(), sliceOntology(), sliceConnectors(),
	)
}

// RegisterAndBootBuiltinModules registers all first-party optional modules as Cordis Plugins via
// DefaultModuleRegistrar and activates ONLY the ones enabled by FDBASE_PROFILE + FDBASE_PATCH_FILE.
func RegisterAndBootBuiltinModules(ctx context.Context, st *BuiltinBootstrapState, enabledModules map[string]bool) error {
	return DefaultModuleRegistrar().BootEnabled(ctx, st, enabledModules)
}
