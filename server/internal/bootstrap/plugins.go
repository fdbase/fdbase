package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	apiagentrooms "github.com/realchendahuang/fdbase/server/internal/api/agentrooms"
	apichannels "github.com/realchendahuang/fdbase/server/internal/api/channels"
	apicloudassets "github.com/realchendahuang/fdbase/server/internal/api/cloudassets"
	apicollab "github.com/realchendahuang/fdbase/server/internal/api/collab"
	apiconv "github.com/realchendahuang/fdbase/server/internal/api/conversations"
	apidevstudio "github.com/realchendahuang/fdbase/server/internal/api/devstudio"
	apigitkb "github.com/realchendahuang/fdbase/server/internal/api/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	apimeetings "github.com/realchendahuang/fdbase/server/internal/api/meetings"
	apiprojects "github.com/realchendahuang/fdbase/server/internal/api/projects"
	apirefinery "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	apisamples "github.com/realchendahuang/fdbase/server/internal/api/samples"
	apitables "github.com/realchendahuang/fdbase/server/internal/api/tables"
	apiworkflows "github.com/realchendahuang/fdbase/server/internal/api/workflows"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/compose/aiwiring"
	"github.com/realchendahuang/fdbase/server/internal/compose/meetingswire"
	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/compose/toolproviders"
	"github.com/realchendahuang/fdbase/server/internal/compose/workflowexec"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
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
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens decoupling built-in first-party plugins from centralized bootstrap fields.
// Modules disabled in Profile/Patch never activate and never provide these tokens (HTTP routes return 404).
var (
	CapRouteRegistrar            = extruntime.NewToken[httpx.RouteRegistrar]("mod.http.route_registrar", "v2")
	CapChunkIndex                = extruntime.NewToken[platformdb.ChunkIndexStore]("mod.svc.chunk_index", "v2")
	CapCloudFileWriter           = extruntime.NewToken[platformdb.CloudFileWriter]("mod.svc.cloud_file_writer", "v2")
	CapConversationRoomBridge    = extruntime.NewToken[platformdb.ConversationRoomBridge]("mod.svc.conversation_room_bridge", "v2")
	CapProjectVFSBridge          = kb.CapProjectVFSBridge
	CapProjectConversationBridge = extruntime.NewToken[platformdb.ProjectConversationBridge]("mod.svc.project_conversation_bridge", "v2")
	CapRefineryService           = refinery.CapRefineryService
	CapRefineryTrigger           = refinery.CapRefineryTrigger
	CapQueryEmbedder             = refinery.CapQueryEmbedder
	CapAgentRoomsService         = extruntime.NewToken[*agentrooms.Service]("mod.svc.agentrooms", "v2")
	CapWorkflowsService          = extruntime.NewToken[*workflows.Service]("mod.svc.workflows", "v2")
	CapProjectsService           = extruntime.NewToken[*projects.Service]("mod.svc.projects", "v2")
	CapGitKBService              = extruntime.NewToken[*gitkb.Service]("mod.svc.gitkb", "v2")
	CapMeetingsService           = extruntime.NewToken[*meetings.Service]("mod.svc.meetings", "v2")
	CapMeetingsASRClient         = extruntime.NewToken[meetings.ASRClient]("mod.svc.meetings_asr", "v2")
	CapCollabService             = extruntime.NewToken[*collab.Service]("mod.svc.collab", "v2")
	CapCloudAssetsService        = extruntime.NewToken[*cloudassets.Service]("mod.svc.cloudassets", "v2")
	CapDevStudioService          = extruntime.NewToken[*devstudio.Service]("mod.svc.devstudio", "v2")
)

type builtinPlugin struct {
	manifest extsdk.ManifestV2
	apply    func(s *extruntime.Scope) error
}

func (p builtinPlugin) Manifest() extsdk.ManifestV2     { return p.manifest }
func (p builtinPlugin) Apply(s *extruntime.Scope) error { return p.apply(s) }

func builtinPluginManifest(slug, nameEN, nameZH string, provides []string, events ...*extsdk.EventHooks) extsdk.ManifestV2 {
	var ev *extsdk.EventHooks
	for _, e := range events {
		if e != nil {
			ev = &extsdk.EventHooks{
				Subscribes: append([]string(nil), e.Subscribes...),
				Emits:      append([]string(nil), e.Emits...),
			}
			break
		}
	}
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + slug,
		Slug:          slug,
		Version:       config.Version,
		Name:          map[string]string{"en": nameEN, "zh-CN": nameZH},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Provides: provides,
		Events:   ev,
	}
}

func registerBuiltinModuleInScope(st *BuiltinBootstrapState, s *extruntime.Scope, mod extsdk.Extension) error {
	if st == nil || st.ExtRegistry == nil {
		return nil
	}
	m := mod.Manifest()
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

// BuiltinBootstrapState holds shared microkernel dependencies and activated module services
// wired through Cordis plugin Scopes.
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
	ConvSvc          *conversations.Service
	ConvHub          *conversations.Hub
	RunnerRegistry   *conversations.RunnerRegistry
	ComputeSvc       *compute.Service
	KBVFS            *kb.VFSService
	KBRefinery       *refinery.RefineryService
	KBSearch         *kb.SearchService
	KBEmbedder       *refinery.GatewayEmbedder
	TablesStore      *tables.Store
	ApprovalSvc      *approvals.Service
	ChannelsSvc      *channels.Service
	DualLedgerSvc    *coreops.DualLedgerService
	GDPRSvc          *coreops.GDPRService
	SupportBundleSvc *coreops.SupportBundleService
	AuditSvc         *coreops.AuditService
	HABus            *platformha.ControlBus
	JobPool          *platformjobs.WorkerPool
	MemAdmission     *platformmem.Admission
	DevLogHub        *devstudio.LogHub
	AIDeps           *aiwiring.Deps
	ToolRegistry     *compose.CompositeToolRegistry
	RAGEnabled       bool
	RefineryActive   bool
}

// ActivateCoreCapabilities binds ONLY Layer 1 microkernel capabilities (Approvals search/resolver,
// Approvals expiry sweep, Compute node reaper, and MCP built-in tools for active services) onto
// a dedicated Cordis core Scope. All Layer 3 modules (kb, tables, conversations, channels, samples, etc.)
// are activated strictly inside their own plugin Scopes when enabled by Profile/Patch.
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

	providers.RegisterMCPBuiltinToolsInScope(coreScope, providers.MCPBuiltinDeps{
		Auth:           st.AuthSvc,
		Store:          st.Store,
		Gateway:        st.GWStore,
		KBSearch:       st.KBSearch,
		Tables:         st.TablesStore,
		Approvals:      st.ApprovalSvc,
		RunnerRegistry: st.RunnerRegistry,
	})

	if st.ApprovalSvc != nil {
		approvalSvc := st.ApprovalSvc
		coreScope.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "approvals.expire",
			Interval:    30 * time.Second,
			TickTimeout: 20 * time.Second,
		}, func(tCtx context.Context) {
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
	collector platformdb.DashboardMetricCollector,
) {
	if s == nil || collector == nil {
		return
	}
	if dualLedger != nil {
		unsub := dualLedger.RegisterMetricCollector(collector)
		s.Defer(func(context.Context) error {
			unsub()
			return nil
		})
	}
	if approvalSvc != nil {
		unsub := approvalSvc.RegisterMetricCollector(collector)
		s.Defer(func(context.Context) error {
			unsub()
			return nil
		})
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
	s.Defer(func(context.Context) error {
		unsub()
		return nil
	})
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
	s.Defer(func(context.Context) error {
		unsub()
		return nil
	})
}

// ActivateRAGPluginIfEnabled activates the optional first-party ext-rag-pgvector plugin inside
// its own Cordis Scope when enabled by Profile/Patch & PG capabilities, wiring its ChunkIndexStore
// into core VFS/Refinery/Search/Tables/Store (and keeping 0 document_chunks SQL when disabled).
func ActivateRAGPluginIfEnabled(ctx context.Context, st *BuiltinBootstrapState) error {
	if st == nil || st.Container == nil || !st.RAGEnabled || st.DBMgr == nil {
		return nil
	}
	ragPlugin := builtinPlugin{
		manifest: builtinPluginManifest(
			ragpgvector.ModuleSlug,
			"PGVector Hybrid RAG Index",
			"PGVector 混合向量索引",
			[]string{"cap.rag.pgvector", "cap.chunk_index"},
			(&ragpgvector.Module{}).Manifest().Events,
		),
		apply: func(s *extruntime.Scope) error {
			mod := ragpgvector.NewModule(ragpgvector.Config{
				Pool:      st.DBMgr.Pooled(),
				EventBus:  st.EventBus,
				Admission: st.MemAdmission,
			})
			if err := mod.Init(ctx, nil); err != nil {
				return fmt.Errorf("init %s: %w", ragpgvector.ModuleSlug, err)
			}
			if err := mod.Start(ctx); err != nil {
				return fmt.Errorf("start %s: %w", ragpgvector.ModuleSlug, err)
			}
			if err := registerBuiltinModuleInScope(st, s, mod); err != nil {
				_ = mod.Stop(ctx)
				return fmt.Errorf("register %s in extRegistry: %w", ragpgvector.ModuleSlug, err)
			}
			s.Defer(func(dCtx context.Context) error {
				return mod.Stop(dCtx)
			})
			s.MountRoute("/api/v1/ext/routes/"+ragpgvector.ModuleSlug, PluginStatusHandler(ragpgvector.ModuleSlug))

			chunkStore := mod.Store()
			extruntime.Provide(s, CapChunkIndex, platformdb.ChunkIndexStore(chunkStore))
			if st.Store != nil {
				s.RegisterResolver(nil, &providers.DocumentChunkFallbackResolver{Store: st.Store, ChunkIndex: chunkStore})
			}
			return nil
		},
	}
	if err := st.Container.Register(ragPlugin); err != nil {
		return err
	}
	return st.Container.ActivatePlugin(ctx, ragpgvector.ModuleSlug)
}

// ActivateRefineryPluginIfEnabled registers the optional first-party document refinery plugin
// ("ext-refinery") via its vertical refinery.NewPlugin() entrypoint and activates it only when
// refineryActive is true (disabled in minimal profile or when disabled in FDBASE_PATCH_FILE).
func ActivateRefineryPluginIfEnabled(ctx context.Context, st *BuiltinBootstrapState) error {
	if st == nil || st.Container == nil || st.KBRefinery == nil || !st.RefineryActive {
		return nil
	}
	var qEmb platformdb.QueryEmbedder
	if st.KBEmbedder != nil {
		qEmb = st.KBEmbedder
	}
	var vfsBridge platformdb.VFSRefineryBridge
	if st.KBVFS != nil {
		vfsBridge = st.KBVFS
	}
	refPlugin := refinery.NewPlugin(refinery.PluginConfig{
		Version:       config.Version,
		DataDir:       st.Cfg.DataDir,
		VFS:           vfsBridge,
		EventBus:      st.EventBus,
		Admission:     st.MemAdmission,
		Embedder:      st.KBEmbedder,
		QueryEmbedder: qEmb,
		Service:       st.KBRefinery,
		MountHTTP: func(s *extruntime.Scope, svc *refinery.RefineryService, _ platformdb.QueryEmbedder) error {
			h := &apirefinery.Handler{
				Auth:     st.AuthSvc,
				Store:    st.Store,
				Refinery: svc,
				Jobs:     st.JobPool,
			}
			s.Defer(func(context.Context) error {
				h.SetRefinery(nil)
				return nil
			})
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(h))
			return nil
		},
	})
	if err := st.Container.Register(refPlugin); err != nil {
		return err
	}
	return st.Container.ActivatePlugin(ctx, refinery.ModuleSlug)
}

// RegisterAndBootBuiltinModules registers all 8 optional built-in modules as Cordis Plugins
// and activates ONLY the ones enabled by FDBASE_PROFILE + optional FDBASE_PATCH_FILE.
// Disabled modules are never initialized, never mount routes/tools/search/resolvers/schedulers,
// and never appear in /api/v1/extensions/ui-manifest.
func RegisterAndBootBuiltinModules(ctx context.Context, st *BuiltinBootstrapState, enabledModules map[string]bool) error {
	if st == nil || st.Container == nil {
		return nil
	}
	skipMigrateCfg := map[string]any{"skip_migrate": true}

	resolveSpaceSlug := func(rCtx context.Context, inv conversations.ToolInvocation) string {
		if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
			return s
		}
		if st.DBMgr != nil && st.DBMgr.Pooled() != nil && strings.TrimSpace(inv.SpaceID) != "" {
			if slug := storage.LookupSpaceSlugByID(rCtx, st.DBMgr.Pooled(), inv.SpaceID); slug != "" {
				return slug
			}
		}
		return "org-all"
	}

	bindModuleLifecycle := func(s *extruntime.Scope, mod extsdk.Extension) error {
		if err := mod.Init(ctx, skipMigrateCfg); err != nil {
			return fmt.Errorf("init %s: %w", mod.Manifest().Slug, err)
		}
		if err := mod.Start(ctx); err != nil {
			return fmt.Errorf("start %s: %w", mod.Manifest().Slug, err)
		}
		if err := registerBuiltinModuleInScope(st, s, mod); err != nil {
			_ = mod.Stop(ctx)
			return fmt.Errorf("register %s in extRegistry: %w", mod.Manifest().Slug, err)
		}
		m := mod
		s.Defer(func(dCtx context.Context) error {
			return m.Stop(dCtx)
		})
		s.MountRoute("/api/v1/ext/routes/"+mod.Manifest().Slug, PluginStatusHandler(mod.Manifest().Slug))
		return nil
	}

	var kbPool, kbDirectPool *pgxpool.Pool
	if st.DBMgr != nil {
		kbPool = st.DBMgr.Pooled()
		kbDirectPool = st.DBMgr.Direct()
	}
	var kbMetricRegs []func(platformdb.DashboardMetricCollector) func()
	if st.DualLedgerSvc != nil {
		dl := st.DualLedgerSvc
		kbMetricRegs = append(kbMetricRegs, dl.RegisterMetricCollector)
	}
	if st.ApprovalSvc != nil {
		ap := st.ApprovalSvc
		kbMetricRegs = append(kbMetricRegs, ap.RegisterMetricCollector)
	}
	var staticQueryEmb platformdb.QueryEmbedder
	if st.KBEmbedder != nil {
		staticQueryEmb = st.KBEmbedder
	}

	plugins := []extruntime.Plugin{
		// Foundational L3 Module A: ext-vfs (`kb`) self-contained vertical plugin (pure VFS + native FTS search; zero refinery coupling)
		kb.NewPlugin(kb.PluginConfig{
			Slug:                         kb.ModuleSlug,
			Version:                      config.Version,
			DataDir:                      st.Cfg.DataDir,
			Pool:                         kbPool,
			DirectPool:                   kbDirectPool,
			Store:                        st.Store,
			EventBus:                     st.EventBus,
			Admission:                    st.MemAdmission,
			SkipMigrate:                  true,
			VFS:                          st.KBVFS,
			Search:                       st.KBSearch,
			Embedder:                     staticQueryEmb,
			MetricRegistrars:             kbMetricRegs,
			DisableDefaultSearchProvider: true,
			DisableDefaultResolver:       true,
			MountHTTP: func(s *extruntime.Scope, vfsSvc *kb.VFSService, searchSvc *kb.SearchService) error {
				if vfsSvc != nil {
					s.RegisterResolver([]string{"vfs", "kb"}, &providers.VFSFileResolver{Store: st.Store, VFS: vfsSvc})
				}
				if searchSvc != nil {
					kbSearchProv := &providers.KBSearchProvider{KBSearch: searchSvc, Embedder: staticQueryEmb}
					s.RegisterSearchProvider(kbSearchProv, extruntime.WithSearchKinds("documents"), extruntime.WithSearchPriority(90))
				}
				kbHandler := &apikb.Handler{
					Auth:       st.AuthSvc,
					Store:      st.Store,
					Audit:      st.AuditSvc,
					KBVFS:      vfsSvc,
					KBSearch:   searchSvc,
					KBEmbedder: staticQueryEmb,
					Jobs:       st.JobPool,
				}
				extruntime.Inject(s, CapRefineryTrigger, func(child *extruntime.Scope, trig platformdb.RefineryTrigger) error {
					kbHandler.SetRefineryTrigger(trig)
					child.Defer(func(context.Context) error { kbHandler.SetRefineryTrigger(nil); return nil })
					return nil
				})
				extruntime.Inject(s, CapQueryEmbedder, func(child *extruntime.Scope, emb platformdb.QueryEmbedder) error {
					kbHandler.SetQueryEmbedder(emb)
					child.Defer(func(context.Context) error { kbHandler.SetQueryEmbedder(staticQueryEmb); return nil })
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(kbHandler))
				return nil
			},
		}),

		// Foundational L3 Module B: tables (Multi-Dimensional Tables)
		builtinPlugin{
			manifest: builtinPluginManifest(tables.ModuleSlug, "Multi-Dimensional Tables", "多维表", []string{"cap.tables"}),
			apply: func(s *extruntime.Scope) error {
				if st.TablesStore != nil {
					tblStore := st.TablesStore
					RegisterSpaceInUseGuardInScope(s, st.Store, "tables", tblStore.HasSpaceTables)
					RegisterSpaceDeleteHookInScope(s, st.Store, "tables", tblStore.OnSpaceDelete)
					s.RegisterSearchProvider(&providers.TablesSearchProvider{Tables: tblStore}, extruntime.WithSearchKinds("tables"), extruntime.WithSearchPriority(85))
					s.RegisterSearchProvider(&providers.TableRecordsSearchProvider{Tables: tblStore, Auth: st.AuthSvc}, extruntime.WithSearchKinds("records"), extruntime.WithSearchPriority(80))
					s.RegisterResolver([]string{"tables"}, &providers.TablesResolver{Store: st.Store, Auth: st.AuthSvc, Tables: tblStore})
					extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
						tblStore.SetChunkIndex(ci)
						child.Defer(func(context.Context) error { tblStore.SetChunkIndex(nil); return nil })
						return nil
					})
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apitables.Handler{
					Auth:     st.AuthSvc,
					Store:    st.Store,
					Tables:   st.TablesStore,
					Gateway:  st.GWStore,
					KBVFS:    st.KBVFS,
					KBSearch: st.KBSearch,
				}))
				s.MountRoute("/api/v1/ext/routes/"+tables.ModuleSlug, PluginStatusHandler(tables.ModuleSlug))
				return nil
			},
		},

		// Foundational L3 Module C: conversations (Unified Conversations & Agent Runs + GDPR DSAR Hook)
		builtinPlugin{
			manifest: builtinPluginManifest(conversations.ModuleSlug, "Conversations & Agent Runs", "统一会话与智能体运行", []string{"cap.conversations"}),
			apply: func(s *extruntime.Scope) error {
				if st.ConvSvc != nil {
					RegisterSpaceInUseGuardInScope(s, st.Store, "conversations", st.ConvSvc.HasSpaceConversations)
					s.RegisterSearchProvider(&providers.ConversationsSearchProvider{Conversations: st.ConvSvc}, extruntime.WithSearchKinds("conversations"), extruntime.WithSearchPriority(70))
					s.RegisterResolver([]string{"conversations", "chat", "conv"}, &providers.ConversationsResolver{
						Store:         st.Store,
						Conversations: st.ConvSvc,
						CheckProjectAccess: func(cCtx context.Context, projectID string) error {
							projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
							return providers.CheckProjectIDAccess(cCtx, st.AuthSvc, projSvc, projectID, false)
						},
					})
				}
				if st.DBMgr != nil && st.DBMgr.Pooled() != nil {
					extruntime.Provide(s, CapConversationRoomBridge, platformdb.ConversationRoomBridge(conversations.NewPGRoomBridge(st.DBMgr.Pooled())))
					extruntime.Provide(s, CapProjectConversationBridge, platformdb.ProjectConversationBridge(conversations.NewPGProjectConversationBridge(st.DBMgr.Pooled())))
				}
				if st.GDPRSvc != nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil {
					unsub := st.GDPRSvc.RegisterDSARHook(conversations.ModuleSlug, conversations.NewDSARHook(st.DBMgr.Pooled()))
					s.Defer(func(context.Context) error { unsub(); return nil })
				}
				convHandler := &apiconv.Handler{
					Auth:          st.AuthSvc,
					Store:         st.Store,
					Gateway:       st.GWStore,
					Audit:         st.AuditSvc,
					Conversations: st.ConvSvc,
					Compute:       st.ComputeSvc,
					HA:            st.HABus,
					CheckProjectAccess: func(cCtx context.Context, projectID, spaceID string) error {
						projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
						return apiprojects.CheckProjectIDAccess(cCtx, st.AuthSvc, projSvc, projectID, spaceID)
					},
				}
				extruntime.Inject(s, CapAgentRoomsService, func(child *extruntime.Scope, ar *agentrooms.Service) error {
					convHandler.AgentRooms = ar
					child.Defer(func(context.Context) error { convHandler.AgentRooms = nil; return nil })
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(convHandler))
				s.MountRoute("/api/v1/ext/routes/"+conversations.ModuleSlug, PluginStatusHandler(conversations.ModuleSlug))
				return nil
			},
		},

		// Foundational L3 Module D: channels (IM Channels + SupportBundle Hook)
		builtinPlugin{
			manifest: builtinPluginManifest(channels.ModuleSlug, "IM Channels", "消息渠道", []string{"cap.channels"}),
			apply: func(s *extruntime.Scope) error {
				if st.SupportBundleSvc != nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil {
					unsub := st.SupportBundleSvc.RegisterSectionProvider(
						channels.SupportBundleSectionFilename,
						channels.NewSupportBundleSectionProvider(st.DBMgr.Pooled()),
					)
					s.Defer(func(context.Context) error { unsub(); return nil })
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apichannels.Handler{
					Auth:     st.AuthSvc,
					Channels: st.ChannelsSvc,
				}))
				s.MountRoute("/api/v1/ext/routes/"+channels.ModuleSlug, PluginStatusHandler(channels.ModuleSlug))
				return nil
			},
		},

		// Foundational L3 Module E: samples (Zero-Key Sample Kits)
		builtinPlugin{
			manifest: builtinPluginManifest("samples", "Sample Kits", "零配置示例包", []string{"cap.samples"}),
			apply: func(s *extruntime.Scope) error {
				samplesHandler := &apisamples.Handler{
					Auth:      st.AuthSvc,
					Store:     st.Store,
					Approvals: st.ApprovalSvc,
					Tables:    st.TablesStore,
					KBVFS:     st.KBVFS,
				}
				extruntime.Inject(s, CapRefineryTrigger, func(child *extruntime.Scope, trig platformdb.RefineryTrigger) error {
					samplesHandler.KBRefinery = trig
					child.Defer(func(context.Context) error { samplesHandler.KBRefinery = nil; return nil })
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(samplesHandler))
				s.MountRoute("/api/v1/ext/routes/samples", PluginStatusHandler("samples"))
				return nil
			},
		},

		// 1. mod-agent-rooms (activated before mod-workflows so agent_prompt steps can target profiles)
		builtinPlugin{
			manifest: builtinPluginManifest(agentrooms.ModuleSlug, "Agent Rooms", "智能体群聊", []string{"cap.agentrooms"}, (&agentrooms.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod := agentrooms.NewModule(
					st.DBMgr.Pooled(),
					agentrooms.WithEventBus(st.EventBus),
					agentrooms.WithTurnExecutor(aiwiring.BuildAgentRoomsTurnExecutor(st.AIDeps)),
					agentrooms.WithMessageObserver(aiwiring.BuildAgentRoomsSSEObserver(st.ConvHub)),
				)
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Inject(s, CapConversationRoomBridge, func(child *extruntime.Scope, rb platformdb.ConversationRoomBridge) error {
					svc.SetConversationRoomBridge(rb)
					child.Defer(func(context.Context) error { svc.SetConversationRoomBridge(nil); return nil })
					return nil
				})
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
					svc.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
					return nil
				})
				extruntime.Provide(s, CapAgentRoomsService, svc)
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiagentrooms.Handler{
					Auth:          st.AuthSvc,
					Store:         st.Store,
					AgentRooms:    svc,
					Conversations: st.ConvSvc,
				}))
				return nil
			},
		},

		// 2. mod-workflows
		builtinPlugin{
			manifest: builtinPluginManifest(workflows.ModuleSlug, "Workflows", "自动化工作流", []string{"cap.workflows"}, (&workflows.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				arSvc, _ := extruntime.LookupOne(st.Container, CapAgentRoomsService)
				wfExecutor := workflowexec.BuildHardenedExecutor(workflowexec.Deps{
					Approvals:     st.ApprovalSvc,
					Tables:        st.TablesStore,
					Conversations: st.ConvSvc,
					AgentRooms:    arSvc,
					KBSearch:      st.KBSearch,
					EventBus:      st.EventBus,
					Channels:      st.ChannelsSvc,
					PublicURL:     st.Cfg.PublicURL,
				})
				mod := workflows.NewModule(st.DBMgr.Pooled(), wfExecutor, st.EventBus)
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				svc.SetVault(st.Vault)
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
					svc.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
					return nil
				})

				RegisterDashboardCollectorInScope(s, st.DualLedgerSvc, st.ApprovalSvc, svc)
				RegisterSpaceInUseGuardInScope(s, st.Store, "workflows", svc.HasSpaceWorkflows)

				s.RegisterSearchProvider(&providers.WorkflowsSearchProvider{Workflows: svc}, extruntime.WithSearchKinds("workflows"), extruntime.WithSearchPriority(60))
				s.RegisterResolver([]string{"workflows", "ext:workflows"}, &providers.WorkflowsResolver{Store: st.Store, Workflows: svc})
				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.WorkflowsProvider{
						GetService:       func() *workflows.Service { return svc },
						ResolveSpaceSlug: resolveSpaceSlug,
					})
				}
				s.RegisterScheduler(extruntime.ScheduledJobSpec{
					Name:        "workflows.schedules",
					Interval:    15 * time.Second,
					TickTimeout: 45 * time.Second,
				}, func(tCtx context.Context) {
					if n, err := svc.ProcessDueSchedules(tCtx, time.Now().UTC(), 20); err != nil {
						slog.Warn("workflows schedule sweep failed", "error", err)
					} else if n > 0 {
						slog.Info("workflows schedule sweep triggered runs", "count", n)
					}
				})
				s.RegisterScheduler(extruntime.ScheduledJobSpec{
					Name:        "workflows.digests",
					Interval:    30 * time.Second,
					TickTimeout: 20 * time.Second,
				}, func(tCtx context.Context) {
					if cards, err := svc.FlushDigests(tCtx, true); err != nil {
						slog.Warn("workflows digest flush failed", "error", err)
					} else if len(cards) > 0 {
						slog.Info("workflows digest buffer flushed", "cards", len(cards))
					}
				})
				if st.DualLedgerSvc != nil {
					dl := st.DualLedgerSvc
					s.RegisterMetricProvider(extruntime.MetricProviderFunc{
						Name: "workflows",
						Fn: func(mCtx context.Context, orgID, _ string) (extruntime.MetricSnapshot, error) {
							return extruntime.MetricSnapshot{
								"failed_workflow_runs_24h": dl.CountFailedWorkflowRuns24h(mCtx, orgID),
							}, nil
						},
					})
				}
				extruntime.Provide(s, CapWorkflowsService, svc)
				wfHandler := &apiworkflows.Handler{
					Auth:      st.AuthSvc,
					Store:     st.Store,
					Workflows: svc,
				}
				extruntime.Inject(s, CapDevStudioService, func(child *extruntime.Scope, ds *devstudio.Service) error {
					wfHandler.DevStudio = ds
					child.Defer(func(context.Context) error { wfHandler.DevStudio = nil; return nil })
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(wfHandler))
				return nil
			},
		},

		// 3. mod-projects
		builtinPlugin{
			manifest: builtinPluginManifest(projects.ModuleSlug, "Projects", "项目协作", []string{"cap.projects"}, (&projects.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod := projects.NewModule(st.DBMgr.Pooled(), st.EventBus)
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				if st.ApprovalSvc != nil {
					svc.SetApprovalBridge(st.ApprovalSvc)
					s.Defer(func(context.Context) error { svc.SetApprovalBridge(nil); return nil })
				}
				if st.Container != nil {
					svc.SetResolverRegistry(st.Container.Resolvers())
					s.Defer(func(context.Context) error { svc.SetResolverRegistry(nil); return nil })
				}
				extruntime.Inject(s, CapProjectVFSBridge, func(child *extruntime.Scope, vb platformdb.ProjectVFSBridge) error {
					svc.SetVFSBridge(vb)
					child.Defer(func(context.Context) error { svc.SetVFSBridge(nil); return nil })
					return nil
				})
				extruntime.Inject(s, CapProjectConversationBridge, func(child *extruntime.Scope, cb platformdb.ProjectConversationBridge) error {
					svc.SetConversationBridge(cb)
					child.Defer(func(context.Context) error { svc.SetConversationBridge(nil); return nil })
					return nil
				})
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
					svc.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
					return nil
				})
				extruntime.Provide(s, CapProjectsService, svc)
				RegisterSpaceInUseGuardInScope(s, st.Store, "projects", svc.HasSpaceProjects)

				s.RegisterSearchProvider(&providers.ProjectsSearchProvider{Auth: st.AuthSvc, Projects: svc}, extruntime.WithSearchKinds("projects"), extruntime.WithSearchPriority(78))
				s.RegisterResolver([]string{"projects", "ext:projects"}, &providers.ProjectsResolver{Store: st.Store, Auth: st.AuthSvc, Projects: svc})
				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.ProjectsProvider{
						GetService:       func() *projects.Service { return svc },
						EvidenceFetcher:  st.AIDeps.BuildProjectEvidenceFetcher,
						RenderPack:       aiwiring.RenderContextPackMarkdown,
						ResolveSpaceSlug: resolveSpaceSlug,
					})
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiprojects.Handler{
					Auth:       st.AuthSvc,
					Store:      st.Store,
					Projects:   svc,
					KBSearch:   st.KBSearch,
					KBEmbedder: staticQueryEmb,
				}))
				return nil
			},
		},

		// 4. mod-git-kb
		builtinPlugin{
			manifest: builtinPluginManifest(gitkb.ModuleSlug, "Git Knowledge Base", "Git 知识库", []string{"cap.gitkb"}, (&gitkb.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod, err := gitkb.NewModule(gitkb.ServiceConfig{
					Pool:              st.DBMgr.Pooled(),
					DirectPool:        st.DBMgr.Direct(),
					Vault:             st.Vault,
					DataDir:           st.Cfg.DataDir,
					EventBus:          st.EventBus,
					AllowLAN:          ParseEnvBool("FDBASE_GIT_ALLOW_LAN"),
					AllowLocalForTest: ParseEnvBool("FDBASE_GIT_ALLOW_LOCAL_FOR_TEST"),
				})
				if err != nil {
					return err
				}
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
					svc.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
					return nil
				})
				extruntime.Provide(s, CapGitKBService, svc)
				RegisterSpaceInUseGuardInScope(s, st.Store, "gitkb", svc.HasSpaceRepositories)

				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.GitProvider{
						GetService:       func() *gitkb.Service { return svc },
						ResolveSpaceSlug: resolveSpaceSlug,
					})
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apigitkb.Handler{
					Auth:  st.AuthSvc,
					Store: st.Store,
					GitKB: svc,
				}))
				return nil
			},
		},

		// 5. mod-meetings
		builtinPlugin{
			manifest: builtinPluginManifest(meetings.ModuleSlug, "Meetings", "会议纪要", []string{"cap.meetings"}, (&meetings.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				var meetingOpts []meetings.ServiceOption
				if st.GWStore != nil {
					meetingOpts = append(meetingOpts,
						meetings.WithEnhancer(meetingswire.BuildLLMEnhancer(st.GWStore)),
						meetings.WithASRResolver(meetingswire.BuildASRResolver(st.GWStore)),
					)
				}
				if st.KBVFS != nil {
					meetingOpts = append(meetingOpts, meetings.WithAudioDeleter(meetingswire.BuildAudioDeleter(st.KBVFS)))
				}
				if strings.TrimSpace(st.Cfg.ASRURL) != "" {
					asrClient, err := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
						BaseURL: st.Cfg.ASRURL,
						APIKey:  st.Cfg.ASRAPIKey,
						Model:   st.Cfg.ASRModel,
					})
					if err != nil {
						return fmt.Errorf("init meetings ASR client: %w", err)
					}
					extruntime.Provide(s, CapMeetingsASRClient, meetings.ASRClient(asrClient))
					meetingOpts = append(meetingOpts, meetings.WithASRClient(asrClient))
				}
				if st.Container != nil {
					meetingOpts = append(meetingOpts, meetings.WithResolverRegistry(st.Container.Resolvers()))
				}
				mod := meetings.NewModule(st.DBMgr.Pooled(), st.EventBus, meetingOpts...)
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci platformdb.ChunkIndexStore) error {
					svc.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
					return nil
				})
				extruntime.Provide(s, CapMeetingsService, svc)

				RegisterDashboardCollectorInScope(s, st.DualLedgerSvc, st.ApprovalSvc, svc)
				RegisterSpaceInUseGuardInScope(s, st.Store, "meetings", svc.HasSpaceMeetings)

				s.RegisterSearchProvider(&providers.MeetingsSearchProvider{Meetings: svc}, extruntime.WithSearchKinds("meetings"), extruntime.WithSearchPriority(75))
				s.RegisterResolver([]string{"meetings", "ext:meetings"}, &providers.MeetingsResolver{Store: st.Store, Meetings: svc})
				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.MeetingsProvider{
						GetService:       func() *meetings.Service { return svc },
						ResolveSpaceSlug: resolveSpaceSlug,
					})
				}
				s.RegisterScheduler(extruntime.ScheduledJobSpec{
					Name:        "meetings.purge_raw",
					Interval:    5 * time.Minute,
					TickTimeout: 60 * time.Second,
				}, func(tCtx context.Context) {
					if res, err := svc.PurgeExpiredRaw(tCtx, time.Now().UTC()); err != nil {
						slog.Warn("meetings raw retention purge failed", "error", err)
					} else if res != nil && res.PurgedCount > 0 {
						slog.Info("purged expired raw meetings", "purged", res.PurgedCount, "audio_deleted", res.AudioFilesDeleted)
					}
				})
				meetingsHandler := &apimeetings.Handler{
					Auth:     st.AuthSvc,
					Store:    st.Store,
					Meetings: svc,
					KBVFS:    st.KBVFS,
					Tables:   st.TablesStore,
				}
				extruntime.Inject(s, CapProjectsService, func(child *extruntime.Scope, ps *projects.Service) error {
					meetingsHandler.Projects = ps
					child.Defer(func(context.Context) error { meetingsHandler.Projects = nil; return nil })
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(meetingsHandler))
				return nil
			},
		},

		// 6. mod-collab
		builtinPlugin{
			manifest: builtinPluginManifest(collab.ModuleSlug, "Collaboration", "评论与反链", []string{"cap.collab"}, (&collab.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod := collab.NewModule(st.DBMgr.Pooled(), st.EventBus)
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Provide(s, CapCollabService, svc)

				s.RegisterSearchProvider(&providers.CollabCommentsSearchProvider{
					Collab: svc,
					CheckURIProjectAccess: func(cCtx context.Context, rawURI string, write bool) error {
						projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
						return providers.CheckCollabURIProjectAccess(cCtx, st.AuthSvc, projSvc, rawURI, write)
					},
				}, extruntime.WithSearchKinds("comments"), extruntime.WithSearchPriority(50))
				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.CollabProvider{
						GetService:       func() *collab.Service { return svc },
						ResolveSpaceSlug: resolveSpaceSlug,
					})
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apicollab.Handler{
					Auth:          st.AuthSvc,
					Store:         st.Store,
					Collab:        svc,
					Tables:        st.TablesStore,
					Conversations: st.ConvSvc,
					Approvals:     st.ApprovalSvc,
					CheckURIProjectAccess: func(cCtx context.Context, rawURI string, write bool) error {
						projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
						return apiprojects.CheckCollabURIProjectAccess(cCtx, st.AuthSvc, projSvc, rawURI, write)
					},
					ResolveURITitle: func(rCtx context.Context, parsed extsdk.ResourceURI) string {
						if parsed.Provider == "projects" || parsed.Provider == "ext:projects" {
							if projSvc, ok := extruntime.LookupOne(st.Container, CapProjectsService); ok && projSvc != nil && parsed.Kind == "project" {
								if proj, err := projSvc.GetProject(rCtx, parsed.ResourceID); err == nil {
									return proj.Name
								}
							}
						}
						if parsed.Provider == "meetings" || parsed.Provider == "ext:meetings" {
							if mtgSvc, ok := extruntime.LookupOne(st.Container, CapMeetingsService); ok && mtgSvc != nil && parsed.Kind == "meeting" {
								if m, err := mtgSvc.GetMeeting(rCtx, parsed.ResourceID); err == nil {
									return m.Title
								}
							}
						}
						return ""
					},
				}))
				return nil
			},
		},

		// 7. mod-cloud-assets
		builtinPlugin{
			manifest: builtinPluginManifest(cloudassets.ModuleSlug, "Cloud Assets", "云端资产", []string{"cap.cloudassets"}, (&cloudassets.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod := cloudassets.NewModule(cloudassets.ServiceConfig{
					Pool:       st.DBMgr.Pooled(),
					DirectPool: st.DBMgr.Direct(),
					Vault:      st.Vault,
					EventBus:   st.EventBus,
					OnFileSynced: func(sCtx context.Context, ev cloudassets.FileSyncedEvent) {
						if st.JobPool == nil || strings.TrimSpace(ev.SpaceSlug) == "" || strings.TrimSpace(ev.RelPath) == "" {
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
						_, _ = st.JobPool.Enqueue(enqCtx, platformjobs.JobInput{
							Queue:     platformjobs.QueueRefinery,
							Kind:      "kb.refine_file",
							Payload:   payload,
							DedupeKey: fmt.Sprintf("cloud_refine:%s:%s:%s", ev.SpaceSlug, ev.RelPath, ev.ExternalRev),
						})
					},
				})
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Provide(s, CapCloudAssetsService, svc)
				extruntime.Inject(s, CapCloudFileWriter, func(child *extruntime.Scope, w platformdb.CloudFileWriter) error {
					svc.SetVFSFileWriter(w)
					child.Defer(func(context.Context) error {
						svc.SetVFSFileWriter(nil)
						return nil
					})
					return nil
				})
				RegisterSpaceInUseGuardInScope(s, st.Store, "cloudassets", svc.HasSpaceAssetStores)
				if st.KBVFS != nil {
					vfsSvc := st.KBVFS
					vfsSvc.SetCloudAssetFetcher(svc)
					s.Defer(func(context.Context) error {
						vfsSvc.SetCloudAssetFetcher(nil)
						return nil
					})
				}
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apicloudassets.Handler{
					Auth:        st.AuthSvc,
					Store:       st.Store,
					CloudAssets: svc,
				}))
				return nil
			},
		},

		// 8. mod-dev-studio
		builtinPlugin{
			manifest: builtinPluginManifest(devstudio.ModuleSlug, "Dev Studio", "开发工作室", []string{"cap.devstudio"}, (&devstudio.Module{}).Manifest().Events),
			apply: func(s *extruntime.Scope) error {
				mod, err := devstudio.NewModule(devstudio.ServiceConfig{
					Pool:         st.DBMgr.Pooled(),
					DirectPool:   st.DBMgr.Direct(),
					Vault:        st.Vault,
					EventBus:     st.EventBus,
					ArtifactsDir: st.Cfg.EffectiveAppsDir(),
					LogHub:       st.DevLogHub,
					Compute:      st.ComputeSvc,
				})
				if err != nil {
					return err
				}
				mod.SetMigrationPool(st.DBMgr.Direct())
				if err := bindModuleLifecycle(s, mod); err != nil {
					return err
				}
				svc := mod.Service()
				extruntime.Provide(s, CapDevStudioService, svc)

				s.RegisterSearchProvider(&providers.DevStudioSearchProvider{DevStudio: svc}, extruntime.WithSearchKinds("apps", "skills", "mcp_servers"), extruntime.WithSearchPriority(55))
				s.RegisterResolver([]string{"devstudio", "apps"}, &providers.DevStudioResolver{Store: st.Store, DevStudio: svc})
				if st.ToolRegistry != nil {
					st.ToolRegistry.RegisterInScope(s, &toolproviders.ExternalMCPProvider{
						GetService: func() *devstudio.Service { return svc },
					})
				}
				devHandler := &apidevstudio.Handler{
					PublicURL:      st.Cfg.PublicURL,
					TrustedProxies: st.Cfg.TrustedProxies,
					Auth:           st.AuthSvc,
					Store:          st.Store,
					DevStudio:      svc,
					Tables:         st.TablesStore,
					KBVFS:          st.KBVFS,
				}
				extruntime.Inject(s, CapWorkflowsService, func(child *extruntime.Scope, wf *workflows.Service) error {
					devHandler.Workflows = wf
					child.Defer(func(context.Context) error {
						devHandler.Workflows = nil
						return nil
					})
					return nil
				})
				extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(devHandler))
				return nil
			},
		},
	}

	for _, p := range plugins {
		if err := st.Container.Register(p); err != nil {
			return err
		}
	}

	// Deterministic activation order: foundational L3 modules first (kb, tables, channels, conversations, samples),
	// followed by optional vertical modules honoring cross-module soft hooks.
	activationOrder := []string{
		kb.ModuleSlug,
		tables.ModuleSlug,
		channels.ModuleSlug,
		conversations.ModuleSlug,
		"samples",
		agentrooms.ModuleSlug,
		projects.ModuleSlug,
		devstudio.ModuleSlug,
		workflows.ModuleSlug,
		gitkb.ModuleSlug,
		meetings.ModuleSlug,
		collab.ModuleSlug,
		cloudassets.ModuleSlug,
	}
	for _, slug := range activationOrder {
		if !enabledModules[slug] {
			continue
		}
		if err := st.Container.ActivatePlugin(ctx, slug); err != nil {
			return fmt.Errorf("activate builtin plugin %q: %w", slug, err)
		}
	}
	return nil
}
