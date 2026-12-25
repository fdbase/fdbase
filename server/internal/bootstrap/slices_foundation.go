package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	apiapprovals "github.com/fdbase/fdbase/server/internal/api/approvals"
	apichannels "github.com/fdbase/fdbase/server/internal/api/channels"
	apiconv "github.com/fdbase/fdbase/server/internal/api/conversations"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	apiops "github.com/fdbase/fdbase/server/internal/api/ops"
	apiprojects "github.com/fdbase/fdbase/server/internal/api/projects"
	apisamples "github.com/fdbase/fdbase/server/internal/api/samples"
	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/compose/clusterbridge"
	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/compose/toolproviders"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/samples"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	capRuntimeDriver  = extruntime.NewToken[drivers.RuntimeDriver]("core.svc.runtime_driver", "v2")
	capClusterBridge  = extruntime.NewToken[*clusterbridge.Bridge]("core.svc.cluster_bridge", "v2")
	capComputeNodeHub = extruntime.NewToken[*bridge.ComputeNodeWSHub]("core.svc.compute_node_hub", "v2")
	capRunTokens      = extruntime.NewToken[*gateway.RunTokenManager]("core.svc.run_tokens", "v2")
	capNodeID         = extruntime.NewToken[string]("core.cfg.node_id", "v2")
)

func sliceKB() BuiltinSlice {
	return BuiltinSlice{
		Slug:             kb.ModuleSlug,
		Manifest:         kb.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apikb.Handler{} },
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var kbPool, kbDirectPool *pgxpool.Pool
			if st.DBMgr != nil {
				kbPool = st.DBMgr.Pooled()
				kbDirectPool = st.DBMgr.Direct()
			}
			var kbMetricRegs []func(contracts.DashboardMetricCollector) func()
			if st.DualLedgerSvc != nil {
				kbMetricRegs = append(kbMetricRegs, st.DualLedgerSvc.RegisterMetricCollector)
			}
			if st.ApprovalSvc != nil {
				kbMetricRegs = append(kbMetricRegs, st.ApprovalSvc.RegisterMetricCollector)
			}
			kbEmbedder, _ := GetService(st.Services, CapKBEmbedder)
			var staticQueryEmb contracts.QueryEmbedder
			if kbEmbedder != nil {
				staticQueryEmb = kbEmbedder
			}
			kbVFS, _ := GetService(st.Services, CapKBVFS)
			kbSearch, _ := GetService(st.Services, CapKBSearch)

			return kb.NewPlugin(kb.PluginConfig{
				Slug:                         kb.ModuleSlug,
				Version:                      config.Version,
				DataDir:                      st.Cfg.DataDir,
				Pool:                         kbPool,
				DirectPool:                   kbDirectPool,
				Store:                        st.Store,
				EventBus:                     st.EventBus,
				Admission:                    st.MemAdmission,
				Approvals:                    st.ApprovalSvc,
				Auth:                         st.AuthSvc,
				JobPool:                      st.JobPool,
				SkipMigrate:                  true,
				VFS:                          kbVFS,
				Search:                       kbSearch,
				Embedder:                     staticQueryEmb,
				MetricRegistrars:             kbMetricRegs,
				DisableDefaultSearchProvider: true,
				DisableDefaultResolver:       true,
				MountHTTP: func(s *extruntime.Scope, vfsSvc *kb.VFSService, searchSvc *kb.SearchService) error {
					if vfsSvc != nil {
						extruntime.Provide(s, CapSpaceRootEnsurer, SpaceRootEnsurer(vfsSvc))
						s.RegisterResolver([]string{"vfs", "kb"}, &providers.VFSFileResolver{Store: st.Store, VFS: vfsSvc})
						providers.RegisterKBDocResolverInScope(s, st.Store, st.AuthSvc, vfsSvc)
					}
					if searchSvc != nil {
						s.RegisterSearchProvider(&providers.KBSearchProvider{KBSearch: searchSvc, VFS: vfsSvc, Embedder: staticQueryEmb}, extruntime.WithSearchKinds("documents"), extruntime.WithSearchPriority(90))
						providers.RegisterMCPKBToolsInScope(s, providers.MCPBuiltinDeps{Auth: st.AuthSvc, Store: st.Store, KBSearch: searchSvc})
					}
					kbHandler := &apikb.Handler{
						Auth: st.AuthSvc, Store: st.Store, Audit: st.AuditSvc, Vault: st.Vault,
						ExtRegistry: st.ExtRegistry, Container: st.Container,
						KBVFS: vfsSvc, KBSearch: searchSvc, KBEmbedder: staticQueryEmb, Jobs: st.JobPool,
					}
					extruntime.Inject(s, CapRefineryTrigger, func(child *extruntime.Scope, trig contracts.RefineryTrigger) error {
						kbHandler.SetRefineryTrigger(trig)
						child.Defer(func(context.Context) error { kbHandler.SetRefineryTrigger(nil); return nil })
						return nil
					})
					extruntime.Inject(s, CapQueryEmbedder, func(child *extruntime.Scope, emb contracts.QueryEmbedder) error {
						kbHandler.SetQueryEmbedder(emb)
						child.Defer(func(context.Context) error { kbHandler.SetQueryEmbedder(staticQueryEmb); return nil })
						return nil
					})
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(kbHandler))
					if st.EventBus != nil && st.ApprovalSvc != nil {
						if sub, subErr := st.EventBus.Subscribe(extsdk.EventVFSFileUpserted, func(eCtx context.Context, ev drivers.Event) {
							if strings.TrimSpace(ev.OrgID) == "" {
								return
							}
							var p struct {
								FileID  string `json:"file_id"`
								RelPath string `json:"rel_path"`
								ActorID string `json:"actor_id"`
							}
							_ = json.Unmarshal(ev.Data, &p)
							if strings.HasPrefix(strings.TrimSpace(p.RelPath), ".") {
								return
							}
							actorType, actorID := "user", strings.TrimSpace(p.ActorID)
							if actorID == "" {
								actorType, actorID = "system", "vfs"
							}
							recordAsyncAudit(eCtx, st.ApprovalSvc, approvals.AuditEntry{
								OrgID: ev.OrgID, SpaceID: ev.SpaceID, ActorType: actorType, ActorID: actorID, Action: extsdk.EventVFSFileUpserted,
								TargetType: "space_file", TargetID: p.FileID, ImpactMetrics: map[string]any{"documents_processed": 1, "estimated_hours_saved": 0.35}, Detail: map[string]any{"rel_path": p.RelPath},
							})
						}); subErr == nil && sub != nil {
							s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
						}
					}
					return nil
				},
			})
		},
	}
}

func sliceTables() BuiltinSlice {
	return BuiltinSlice{
		Slug:             tables.ModuleSlug,
		Manifest:         tables.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apitables.Handler{} },
		Apply: func(_ context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			tblStore, _ := GetService(st.Services, CapTablesStore)
			if tblStore != nil {
				extruntime.Provide(s, CapTablesStore, tblStore)
				extruntime.Provide(s, tables.CapTableWashWriter, contracts.TableWashWriter(tblStore))
				RegisterTablesJobHandler(st.JobPool, tblStore)
				RegisterSpaceInUseGuardInScope(s, st.Store, "tables", tblStore.HasSpaceTables)
				RegisterSpaceDeleteHookInScope(s, st.Store, "tables", tblStore.OnSpaceDelete)
				s.RegisterSearchProvider(&providers.TablesSearchProvider{Tables: tblStore}, extruntime.WithSearchKinds("tables"), extruntime.WithSearchPriority(85))
				s.RegisterSearchProvider(&providers.TableRecordsSearchProvider{Tables: tblStore, Auth: st.AuthSvc}, extruntime.WithSearchKinds("records"), extruntime.WithSearchPriority(80))
				s.RegisterResolver([]string{"tables"}, &providers.TablesResolver{Store: st.Store, Auth: st.AuthSvc, Tables: tblStore})
				providers.RegisterMCPTablesToolsInScope(s, providers.MCPBuiltinDeps{Auth: st.AuthSvc, Store: st.Store, Tables: tblStore, Approvals: st.ApprovalSvc})
				extruntime.Provide(s, CapStagedBatchLister, buildStagedBatchLister(tblStore))
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
					tblStore.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { tblStore.SetChunkIndex(nil); return nil })
					return nil
				})
				ontologywire.BindTableGovernanceInScope(s, tblStore, st.ApprovalSvc, st.EventBus)
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apitables.Handler{
				Auth: st.AuthSvc, Store: st.Store, Tables: tblStore, Gateway: st.GWStore,
				KBVFS: apibridge.NewKBVFS(resolveService(st, CapKBVFS)), KBSearch: apibridge.NewKBSearch(resolveService(st, CapKBSearch)),
			}))
			s.MountRoute("/api/v1/ext/routes/"+tables.ModuleSlug, PluginStatusHandler(tables.ModuleSlug))
			return nil
		},
	}
}

func sliceChannels() BuiltinSlice {
	return BuiltinSlice{
		Slug:             channels.ModuleSlug,
		Manifest:         channels.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apichannels.Handler{} },
		Apply: func(_ context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			chSvc, _ := GetService(st.Services, CapChannelsService)
			if chSvc == nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil && st.Vault != nil {
				wsHub := buildChannelReverseWSHub(st.Cfg, st.ExtRegistry)
				s.Defer(func(context.Context) error { _ = wsHub.Close(); return nil })
				pwaKey, _ := st.Vault.DeriveKey(platformcrypto.DomainAppHMAC, 32)
				chSvc = channels.NewService(channels.ServiceConfig{
					Store: channels.NewStore(st.DBMgr.Pooled(), st.Vault), Hub: wsHub, WebhookVerifier: bridge.NewWebhookVerifier(), EventBus: st.EventBus,
					Locker: drivers.NewMemoryLocker(), InboundSink: &ChannelInboundAdapter{
						VFS: resolveService(st, CapKBVFS), Refinery: resolveService(st, CapRefineryTrigger),
						GetConvs: func() *conversations.Service {
							c, _ := extruntime.LookupOne(st.Container, CapConversationsService)
							return c
						},
					},
					ApprovalDecider: &ChannelApprovalAdapter{Approvals: st.ApprovalSvc, PublicURL: st.Cfg.PublicURL},
					PublicBaseURL:   st.Cfg.PublicURL, PWASignSecret: string(pwaKey), DefaultSpace: "org-all",
				})
			}
			if chSvc != nil {
				extruntime.Provide(s, CapChannelsService, chSvc)
				extruntime.Provide(s, extruntime.CapIMChannelCardPoster, channels.NewCardPosterAdapter(chSvc))
				channels.BindCloudEventSubscriptions(s, st.EventBus, chSvc)
				if chSvc.Store() != nil {
					extruntime.Provide(s, CapChannelStatusProbe, buildChannelStatusProbe(chSvc))
					extruntime.Provide(s, CapExtChannelLister, buildExtChannelLister(chSvc))
				}
			}
			if st.SupportBundleSvc != nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil {
				unsub := st.SupportBundleSvc.RegisterSectionProvider(channels.SupportBundleSectionFilename, channels.NewSupportBundleSectionProvider(st.DBMgr.Pooled()))
				s.Defer(func(context.Context) error { unsub(); return nil })
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apichannels.Handler{Auth: st.AuthSvc, Channels: chSvc}))
			s.MountRoute("/api/v1/ext/routes/"+channels.ModuleSlug, PluginStatusHandler(channels.ModuleSlug))
			return nil
		},
	}
}

type convRunControlAdapter struct {
	svc *conversations.Service
}

func (a convRunControlAdapter) AbortConversation(ctx context.Context, convID string) error {
	return a.svc.AbortConversation(ctx, convID)
}

func (a convRunControlAdapter) KillSwitchAll(ctx context.Context, orgID string) error {
	_, err := a.svc.KillSwitchAll(ctx, orgID)
	return err
}

func sliceConversations() BuiltinSlice {
	return BuiltinSlice{
		Slug:             conversations.ModuleSlug,
		Manifest:         conversations.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiconv.Handler{} },
		BuildPlugin: func(ctx context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var pool *pgxpool.Pool
			if st.DBMgr != nil {
				pool = st.DBMgr.Pooled()
			}
			convSvc, _ := GetService(st.Services, CapConversationsService)
			convHub, _ := GetService(st.Services, CapConversationsHub)
			runnerReg, _ := GetService(st.Services, CapRunnerRegistry)
			ownedSvc := false
			var convStore *conversations.PGStore
			var piRunner *conversations.PiRPCRunner

			if convSvc == nil && pool != nil {
				runtimeDriver, _ := GetService(st.Services, capRuntimeDriver)
				cBridge, _ := GetService(st.Services, capClusterBridge)
				computeNodeHub, _ := GetService(st.Services, capComputeNodeHub)
				runTokens, _ := GetService(st.Services, capRunTokens)
				nodeID, _ := GetService(st.Services, capNodeID)
				if runnerReg == nil {
					tierAHITL := func(hCtx context.Context, req conversations.HITLPermissionRequest) (conversations.HITLPermissionDecision, error) {
						if approver := aiwiring.BuildTierAHITLApprover(st.ApprovalSvc, st.EventBus); approver != nil {
							return approver(hCtx, req)
						}
						return conversations.HITLPermissionDecision{Approved: false, Note: "approvals service unavailable"}, nil
					}
					runnerReg = conversations.NewRunnerRegistry(
						conversations.WithDefaultEngine("pi"), conversations.WithNodeBridge(cBridge),
						conversations.WithLocalDiscovery(conversations.DiscoverLocalCLIAgents),
						conversations.WithSpacePolicyResolver(func(pCtx context.Context, spaceID string) (string, error) {
							if strings.TrimSpace(spaceID) == "" {
								return conversations.SpaceModelPolicyAny, nil
							}
							if p, ok := auth.PrincipalFromContext(pCtx); ok && strings.TrimSpace(p.Org.ID) != "" && st.GWStore != nil {
								return st.GWStore.SpaceModelPolicy(pCtx, p.Org.ID, spaceID)
							}
							if ext, ok := st.Store.(storage.ExtendedStore); ok {
								return ext.GetSpaceModelPolicy(pCtx, spaceID)
							}
							return conversations.SpaceModelPolicyAny, nil
						}),
					)
					RegisterServerACPRunners(runnerReg, st.Cfg, runtimeDriver, tierAHITL)
				}
				convStore = conversations.NewPGStore(pool)
				if convHub == nil {
					convHub = conversations.NewHub(0)
				}
				if runtimeDriver != nil && st.GWStore != nil && runTokens != nil {
					if pr, prErr := BuildPiRPCRunner(st.Cfg, runtimeDriver, st.GWStore, runTokens); prErr != nil {
						slog.Warn("conversations slice failed to initialize PiRPCRunner", "error", prErr)
					} else {
						piRunner = pr
						_ = runnerReg.Register(piRunner)
					}
				}
				if st.AIDeps != nil {
					st.AIDeps.RunnerRegistry, st.AIDeps.ConvStore, st.AIDeps.ConvHub, st.AIDeps.PiRunner = runnerReg, convStore, convHub, piRunner
				}
				convSvc = conversations.NewService(convStore, convHub, st.MemAdmission, aiwiring.BuildUnifiedConversationRunner(st.AIDeps), conversations.WithOwnerNode(nodeID), conversations.WithEventBus(st.EventBus))
				ownedSvc = true
				attachDesktopMirroredRunBridge(computeNodeHub, convStore, convHub)
				probe := server.ProbePiRuntime(ctx, st.Cfg.PiBin)
				slog.Info("conversations module activated", "pi_rpc_runner_enabled", piRunner != nil, "pi_available", probe.Available, "pi_version", probe.Version)
			}

			return conversations.NewPlugin(conversations.PluginConfig{
				Pool: pool, Service: convSvc, Hub: convHub, RunnerRegistry: runnerReg,
				MountExtra: func(s *extruntime.Scope, svc *conversations.Service, reg *conversations.RunnerRegistry) error {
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
							return apiprojects.CheckProjectIDAccess(cCtx, st.AuthSvc, projSvc, projectID, spaceID)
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

func sliceSamples() BuiltinSlice {
	return BuiltinSlice{
		Slug:             samples.ModuleSlug,
		Manifest:         samples.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apisamples.Handler{} },
		Apply: func(_ context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			samplesHandler := &apisamples.Handler{
				Auth: st.AuthSvc, Store: st.Store, Approvals: st.ApprovalSvc,
				Tables: apibridge.NewTables(resolveService(st, CapTablesStore)), KBVFS: apibridge.NewKBVFS(resolveService(st, CapKBVFS)),
			}
			extruntime.Inject(s, CapRefineryTrigger, func(child *extruntime.Scope, trig contracts.RefineryTrigger) error {
				samplesHandler.SetKBRefinery(trig)
				child.Defer(func(context.Context) error { samplesHandler.SetKBRefinery(nil); return nil })
				return nil
			})
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(samplesHandler))
			s.MountRoute("/api/v1/ext/routes/"+samples.ModuleSlug, PluginStatusHandler(samples.ModuleSlug))
			return nil
		},
	}
}

func buildStagedBatchLister(tblStore *tables.Store) apiapprovals.StagedBatchLister {
	return func(ctx context.Context, orgID string, spaceByID map[string]string, limit int) []apiapprovals.StagedBatchInboxItem {
		if limit <= 0 {
			limit = 20
		}
		var items []apiapprovals.StagedBatchInboxItem
		tbls, err := tblStore.ListTables(ctx, tables.ListTablesFilter{OrgID: orgID})
		if err != nil {
			return nil
		}
		for _, tbl := range tbls {
			spSlug, ok := spaceByID[tbl.SpaceID]
			if !ok {
				continue
			}
			batches, bErr := tblStore.ListStagedBatches(ctx, tbl.ID)
			if bErr != nil {
				continue
			}
			for _, b := range batches {
				items = append(items, apiapprovals.StagedBatchInboxItem{
					ID: b.ID, TableID: tbl.ID, TableName: tbl.Name, TableSlug: tbl.Slug,
					SpaceID: tbl.SpaceID, SpaceSlug: spSlug, SummaryText: b.SummaryText,
					ExtractMode: b.ExtractMode, RowCount: len(b.Rows),
					CreatedAt: b.CreatedAt, ExpiresAt: b.ExpiresAt,
					URI: fmt.Sprintf("fdb://%s/tables/table/%s", spSlug, tbl.ID),
				})
				if len(items) >= limit {
					return items
				}
			}
		}
		return items
	}
}

func buildChannelStatusProbe(chSvc *channels.Service) apiops.ChannelStatusProbe {
	return func(ctx context.Context, orgID string) ([]apiops.ChannelDiagSummary, error) {
		chs, err := chSvc.Store().List(ctx, orgID)
		if err != nil {
			return nil, err
		}
		hub := chSvc.Hub()
		out := make([]apiops.ChannelDiagSummary, 0, len(chs))
		for _, ch := range chs {
			out = append(out, apiops.ChannelDiagSummary{
				Slug: ch.Slug, Driver: ch.Driver, Transport: ch.Transport,
				Enabled: ch.Enabled, HasCredentials: ch.HasCredentials,
				Connected: hub != nil && hub.IsConnected(ch.Slug), LastCheck: ch.LastCheck,
			})
		}
		return out, nil
	}
}

func buildExtChannelLister(chSvc *channels.Service) func(context.Context, string) ([]apiext.ChannelCatalogEntry, error) {
	return func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error) {
		chs, err := chSvc.Store().List(ctx, orgID)
		if err != nil {
			return nil, err
		}
		hub := chSvc.Hub()
		out := make([]apiext.ChannelCatalogEntry, 0, len(chs))
		for _, ch := range chs {
			out = append(out, apiext.ChannelCatalogEntry{
				Slug: ch.Slug, Enabled: ch.Enabled,
				Connected: hub != nil && hub.IsConnected(ch.Slug), ManifestJSON: ch.ManifestJSON,
			})
		}
		return out, nil
	}
}

// ChannelInboundAdapter persists inbound channel attachments to Space VFS and messages
// to unified conversations.
type ChannelInboundAdapter struct {
	VFS      *kb.VFSService
	Refinery contracts.RefineryTrigger
	Convs    *conversations.Service
	GetConvs func() *conversations.Service
}

func (s *ChannelInboundAdapter) resolveConvs() *conversations.Service {
	if s.Convs != nil {
		return s.Convs
	}
	if s.GetConvs != nil {
		return s.GetConvs()
	}
	return nil
}

func (s *ChannelInboundAdapter) RecordInbound(ctx context.Context, in channels.InboundRecordInput) (channels.InboundRecordResult, error) {
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "org-all"
	}

	var attachmentURIs []string
	if s.VFS != nil {
		for _, att := range in.Attachments {
			if len(att.Content) == 0 || strings.TrimSpace(att.FileName) == "" {
				continue
			}
			relPath := filepath.ToSlash(filepath.Join("inbox", in.ChannelSlug, filepath.Base(att.FileName)))
			if sf, err := s.VFS.WriteFile(ctx, spaceSlug, relPath, att.Content, att.MimeType, in.SenderHandle); err == nil {
				attachmentURIs = append(attachmentURIs, kb.BuildFileSourceURI(spaceSlug, sf.ID))
				if s.Refinery != nil {
					_, _ = s.Refinery.TriggerRefine(ctx, spaceSlug, sf.RelPath, false)
				}
			}
		}
	}

	res := channels.InboundRecordResult{
		AttachmentURIs: attachmentURIs,
	}
	convs := s.resolveConvs()
	if convs == nil {
		return res, nil
	}

	title := in.SenderName
	if title == "" {
		title = in.ExternalThreadKey
	}
	if title == "" {
		title = "Channel Thread"
	}
	conv, err := convs.EnsureExternalThreadConversation(ctx, conversations.CreateConversationInput{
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
		actorOrgID := strings.TrimSpace(in.OrgID)
		if actorOrgID == "" {
			actorOrgID = conv.OrgID
		}
		sendRes, sendErr := convs.SendUserMessage(ctx, conversations.Actor{
			OrgID:             actorOrgID,
			DisplayName:       in.SenderName,
			ExternalMessageID: in.ExternalMessageID,
		}, conv.ID, in.ContentMarkdown, conversations.RunModeExecute)
		if sendErr != nil {
			return res, sendErr
		}
		res.MessageSeq = sendRes.UserMessage.Seq
		res.Deduplicated = sendRes.UserMessage.Deduplicated
	}
	return res, nil
}
