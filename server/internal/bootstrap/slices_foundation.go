package bootstrap

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"

	apiapprovals "github.com/realchendahuang/fdbase/server/internal/api/approvals"
	apichannels "github.com/realchendahuang/fdbase/server/internal/api/channels"
	apiconv "github.com/realchendahuang/fdbase/server/internal/api/conversations"
	apiext "github.com/realchendahuang/fdbase/server/internal/api/extensions"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	apiops "github.com/realchendahuang/fdbase/server/internal/api/ops"
	apiprojects "github.com/realchendahuang/fdbase/server/internal/api/projects"
	apisamples "github.com/realchendahuang/fdbase/server/internal/api/samples"
	apitables "github.com/realchendahuang/fdbase/server/internal/api/tables"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/samples"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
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
						providers.RegisterMCPKBToolsInScope(s, providers.MCPBuiltinDeps{
							Auth:     st.AuthSvc,
							Store:    st.Store,
							KBSearch: searchSvc,
						})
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
				RegisterSpaceInUseGuardInScope(s, st.Store, "tables", tblStore.HasSpaceTables)
				RegisterSpaceDeleteHookInScope(s, st.Store, "tables", tblStore.OnSpaceDelete)
				s.RegisterSearchProvider(&providers.TablesSearchProvider{Tables: tblStore}, extruntime.WithSearchKinds("tables"), extruntime.WithSearchPriority(85))
				s.RegisterSearchProvider(&providers.TableRecordsSearchProvider{Tables: tblStore, Auth: st.AuthSvc}, extruntime.WithSearchKinds("records"), extruntime.WithSearchPriority(80))
				s.RegisterResolver([]string{"tables"}, &providers.TablesResolver{Store: st.Store, Auth: st.AuthSvc, Tables: tblStore})
				providers.RegisterMCPTablesToolsInScope(s, providers.MCPBuiltinDeps{
					Auth:      st.AuthSvc,
					Store:     st.Store,
					Tables:    tblStore,
					Approvals: st.ApprovalSvc,
				})
				extruntime.Provide(s, CapStagedBatchLister, buildStagedBatchLister(tblStore))
				extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
					tblStore.SetChunkIndex(ci)
					child.Defer(func(context.Context) error { tblStore.SetChunkIndex(nil); return nil })
					return nil
				})
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apitables.Handler{
				Auth:     st.AuthSvc,
				Store:    st.Store,
				Tables:   tblStore,
				Gateway:  st.GWStore,
				KBVFS:    resolveService(st, CapKBVFS),
				KBSearch: resolveService(st, CapKBSearch),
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
			if chSvc != nil {
				extruntime.Provide(s, CapChannelsService, chSvc)
				if chSvc.Store() != nil {
					extruntime.Provide(s, CapChannelStatusProbe, buildChannelStatusProbe(chSvc))
					extruntime.Provide(s, CapExtChannelLister, buildExtChannelLister(chSvc))
				}
			}
			if st.SupportBundleSvc != nil && st.DBMgr != nil && st.DBMgr.Pooled() != nil {
				unsub := st.SupportBundleSvc.RegisterSectionProvider(
					channels.SupportBundleSectionFilename,
					channels.NewSupportBundleSectionProvider(st.DBMgr.Pooled()),
				)
				s.Defer(func(context.Context) error { unsub(); return nil })
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apichannels.Handler{
				Auth:     st.AuthSvc,
				Channels: chSvc,
			}))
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
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var pool *pgxpool.Pool
			if st.DBMgr != nil {
				pool = st.DBMgr.Pooled()
			}
			convSvc, _ := GetService(st.Services, CapConversationsService)
			convHub, _ := GetService(st.Services, CapConversationsHub)
			runnerReg, _ := GetService(st.Services, CapRunnerRegistry)

			return conversations.NewPlugin(conversations.PluginConfig{
				Pool:           pool,
				Service:        convSvc,
				Hub:            convHub,
				RunnerRegistry: runnerReg,
				MountExtra: func(s *extruntime.Scope, svc *conversations.Service, reg *conversations.RunnerRegistry) error {
					if svc != nil {
						extruntime.Provide(s, CapConversationsRunCtrl, ConversationsRunControl(convRunControlAdapter{svc: svc}))
						extruntime.Provide(s, CapSearchEnricher, SearchEnricher(func(ss *compose.SearchService) { ss.Conversations = svc }))
						RegisterSpaceInUseGuardInScope(s, st.Store, "conversations", svc.HasSpaceConversations)
						s.RegisterSearchProvider(&providers.ConversationsSearchProvider{Conversations: svc}, extruntime.WithSearchKinds("conversations"), extruntime.WithSearchPriority(70))
						s.RegisterResolver([]string{"conversations", "chat", "conv"}, &providers.ConversationsResolver{
							Store:         st.Store,
							Conversations: svc,
							CheckProjectAccess: func(cCtx context.Context, projectID string) error {
								projSvc, _ := extruntime.LookupOne(st.Container, CapProjectsService)
								return providers.CheckProjectIDAccess(cCtx, st.AuthSvc, projSvc, projectID, false)
							},
						})
					}
					if reg != nil {
						providers.RegisterMCPRuntimeToolsInScope(s, providers.MCPBuiltinDeps{
							Auth:           st.AuthSvc,
							Store:          st.Store,
							Gateway:        st.GWStore,
							RunnerRegistry: reg,
						})
					}
					if st.GDPRSvc != nil && pool != nil {
						unsub := st.GDPRSvc.RegisterDSARHook(conversations.ModuleSlug, conversations.NewDSARHook(pool))
						s.Defer(func(context.Context) error { unsub(); return nil })
					}
					convHandler := &apiconv.Handler{
						Auth:          st.AuthSvc,
						Store:         st.Store,
						Gateway:       st.GWStore,
						Audit:         st.AuditSvc,
						Conversations: svc,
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
				Auth:      st.AuthSvc,
				Store:     st.Store,
				Approvals: st.ApprovalSvc,
				Tables:    resolveService(st, CapTablesStore),
				KBVFS:     resolveService(st, CapKBVFS),
			}
			extruntime.Inject(s, CapRefineryTrigger, func(child *extruntime.Scope, trig contracts.RefineryTrigger) error {
				samplesHandler.KBRefinery = trig
				child.Defer(func(context.Context) error { samplesHandler.KBRefinery = nil; return nil })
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
