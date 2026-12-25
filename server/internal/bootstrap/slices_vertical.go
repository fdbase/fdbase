package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	apicollab "github.com/fdbase/fdbase/server/internal/api/collab"
	apidevstudio "github.com/fdbase/fdbase/server/internal/api/devstudio"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	apigitkb "github.com/fdbase/fdbase/server/internal/api/gitkb"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apikbconnectors "github.com/fdbase/fdbase/server/internal/api/kbconnectors"
	apimeetings "github.com/fdbase/fdbase/server/internal/api/meetings"
	apiops "github.com/fdbase/fdbase/server/internal/api/ops"
	apiworkflows "github.com/fdbase/fdbase/server/internal/api/workflows"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/compose/meetingswire"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/compose/toolproviders"
	"github.com/fdbase/fdbase/server/internal/compose/workflowexec"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func resolveGatewayClient(st *BuiltinBootstrapState) *gateway.Client {
	if st.AIDeps != nil && st.AIDeps.GatewayClient != nil {
		return st.AIDeps.GatewayClient
	}
	if st.GWStore != nil {
		return gateway.NewClient(st.GWStore, gateway.WithClientAllowPrivateLAN(st.Cfg.GatewayAllowPrivateLAN))
	}
	return nil
}

func resolveExtToolRegistry(st *BuiltinBootstrapState) *extruntime.ToolRegistry {
	if st.Container != nil {
		return st.Container.Tools()
	}
	return nil
}

func sliceWorkflows() BuiltinSlice {
	return BuiltinSlice{
		Slug: workflows.ModuleSlug, Manifest: workflows.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiworkflows.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			wfExecutor := workflowexec.BuildHardenedV2Executor(workflowexec.Deps{
				Approvals: st.ApprovalSvc, Tables: resolveService(st, CapTablesStore),
				Agent: resolveService(st, CapAgentService),
				Container: st.Container, KBSearch: resolveService(st, CapKBSearch), EventBus: st.EventBus,
				GatewayClient: resolveGatewayClient(st), ToolRegistry: st.ToolRegistry, ExtToolRegistry: resolveExtToolRegistry(st),
				Auth: st.AuthSvc, Store: st.Store, BlobStore: resolveService(st, CapBlobStore), PublicURL: st.Cfg.PublicURL,
			})
			mod := workflows.NewModule(st.DBMgr.Pooled(), wfExecutor, st.EventBus)
			mod.SetMigrationPool(st.DBMgr.Direct())
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			svc.SetVault(st.Vault)
			wfExecutor.BindService(svc)
			extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
				svc.SetChunkIndex(ci)
				child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
				return nil
			})
			RegisterDashboardCollectorInScope(s, st.DualLedgerSvc, st.ApprovalSvc, svc)
			RegisterSpaceInUseGuardInScope(s, st.Store, "workflows", svc.HasSpaceWorkflows)
			s.RegisterSearchProvider(&providers.WorkflowsSearchProvider{Workflows: svc}, extruntime.WithSearchKinds("workflows"), extruntime.WithSearchPriority(60))
			s.RegisterResolver([]string{"workflows", "ext:workflows"}, &providers.WorkflowsResolver{Store: st.Store, Workflows: svc})
			if st.ToolRegistry != nil {
				st.ToolRegistry.RegisterInScope(s, &toolproviders.WorkflowsProvider{GetService: func() *workflows.Service { return svc }, ResolveSpaceSlug: resolveToolSpaceSlug(st)})
			}
			s.RegisterScheduler(extruntime.ScheduledJobSpec{Name: "workflows.schedules", Interval: 15 * time.Second, TickTimeout: 45 * time.Second}, func(tCtx context.Context) {
				if n, err := svc.ProcessDueSchedules(tCtx, time.Now().UTC(), 20); err != nil {
					slog.Warn("workflows schedule sweep failed", "error", err)
				} else if n > 0 {
					slog.Info("workflows schedule sweep triggered runs", "count", n)
				}
			})
			s.RegisterScheduler(extruntime.ScheduledJobSpec{Name: "workflows.waits", Interval: 15 * time.Second, TickTimeout: 45 * time.Second}, func(tCtx context.Context) {
				if n, err := svc.ProcessDueWaits(tCtx, time.Now().UTC(), 50); err != nil {
					slog.Warn("workflows waits sweep failed", "error", err)
				} else if n > 0 {
					slog.Info("workflows waits sweep resumed runs", "count", n)
				}
			})
			s.RegisterScheduler(extruntime.ScheduledJobSpec{Name: "workflows.digests", Interval: 30 * time.Second, TickTimeout: 20 * time.Second}, func(tCtx context.Context) {
				if cards, err := svc.FlushDigests(tCtx, true); err != nil {
					slog.Warn("workflows digest flush failed", "error", err)
				} else if len(cards) > 0 {
					slog.Info("workflows digest buffer flushed", "cards", len(cards))
				}
			})
			if st.DualLedgerSvc != nil {
				dl := st.DualLedgerSvc
				s.RegisterMetricProvider(extruntime.MetricProviderFunc{Name: "workflows", Fn: func(mCtx context.Context, orgID, _ string) (extruntime.MetricSnapshot, error) {
					return extruntime.MetricSnapshot{"failed_workflow_runs_24h": dl.CountFailedWorkflowRuns24h(mCtx, orgID)}, nil
				}})
			}
			extruntime.Provide(s, CapWorkflowsService, svc)
			RegisterWorkflowJobHandler(st.JobPool, svc)
			if st.EventBus != nil && st.ApprovalSvc != nil {
				if sub, subErr := st.EventBus.Subscribe("ext.workflows.run.completed", func(eCtx context.Context, ev drivers.Event) {
					if strings.TrimSpace(ev.OrgID) == "" {
						return
					}
					var p struct {
						WorkflowID string `json:"workflow_id"`
						RunID      string `json:"run_id"`
					}
					_ = json.Unmarshal(ev.Data, &p)
					recordAsyncAudit(eCtx, st.ApprovalSvc, approvals.AuditEntry{
						OrgID: ev.OrgID, SpaceID: ev.SpaceID, ActorType: "system", ActorID: "mod-workflows", Action: "ext.workflows.run.completed",
						TargetType: "workflow_run", TargetID: p.RunID, ImpactMetrics: map[string]any{"workflows_completed": 1, "estimated_hours_saved": 0.25}, Detail: map[string]any{"workflow_id": p.WorkflowID, "run_id": p.RunID},
					})
				}); subErr == nil && sub != nil {
					s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
				}
			}
			mcpPub := workflowexec.NewWorkflowMCPPublisher(resolveExtToolRegistry(st), svc, st.AuthSvc, st.Store)
			if err := mcpPub.SyncAll(ctx); err != nil {
				slog.Warn("workflows mcp publisher initial sync failed", "error", err)
			}
			s.Defer(func(context.Context) error { mcpPub.Close(); return nil })
			wfHandler := &apiworkflows.Handler{Auth: st.AuthSvc, Store: st.Store, Workflows: svc, NodeCatalog: wfExecutor.ToolBridge(), MCPPublisher: mcpPub}
			extruntime.Inject(s, CapDevStudioService, func(child *extruntime.Scope, ds *devstudio.Service) error {
				wfHandler.SetDevStudio(ds)
				child.Defer(func(context.Context) error { wfHandler.SetDevStudio(nil); return nil })
				return nil
			})
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(wfHandler))
			return nil
		},
	}
}

func sliceGitKB() BuiltinSlice {
	return BuiltinSlice{
		Slug:             gitkb.ModuleSlug,
		Manifest:         gitkb.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apigitkb.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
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
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
				svc.SetChunkIndex(ci)
				child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
				return nil
			})
			extruntime.Provide(s, CapGitKBService, svc)
			RegisterSpaceInUseGuardInScope(s, st.Store, "gitkb", svc.HasSpaceRepositories)
			if st.ToolRegistry != nil {
				st.ToolRegistry.RegisterInScope(s, &toolproviders.GitProvider{
					GetService:       func() *gitkb.Service { return svc },
					ResolveSpaceSlug: resolveToolSpaceSlug(st),
				})
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apigitkb.Handler{
				Auth:  st.AuthSvc,
				Store: st.Store,
				GitKB: svc,
			}))
			return nil
		},
	}
}

func sliceMeetings() BuiltinSlice {
	return BuiltinSlice{
		Slug:             meetings.ModuleSlug,
		Manifest:         meetings.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apimeetings.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			kbVFS := resolveService(st, CapKBVFS)
			var meetingOpts []meetings.ServiceOption
			if gwClient := resolveGatewayClient(st); gwClient != nil {
				meetingOpts = append(meetingOpts, meetings.WithEnhancer(meetingswire.BuildLLMEnhancer(gwClient)))
			}
			if st.GWStore != nil {
				meetingOpts = append(meetingOpts, meetings.WithASRResolver(meetingswire.BuildASRResolver(st.GWStore)))
			}
			meetingOpts = append(meetingOpts, meetingswire.BuildVoiceServiceOptions(meetingswire.VoiceServiceDeps{
				Auth: st.AuthSvc, Store: st.Store, VFS: kbVFS, Vault: st.Vault, Audit: st.AuditSvc,
				ExtRegistry: st.ExtRegistry, Container: st.Container, WireHub: resolveService(st, CapWireHub), PublicBaseURL: st.Cfg.PublicURL,
			})...)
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
			actionBridge := meetingswire.NewActionApprovalBridge(st.ApprovalSvc, nil, st.AuthSvc)
			meetingOpts = append(meetingOpts, meetings.WithActionApprovalBridge(actionBridge))
			if st.Container != nil {
				meetingOpts = append(meetingOpts, meetings.WithResolverRegistry(st.Container.Resolvers()))
			}
			mod := meetings.NewModule(st.DBMgr.Pooled(), st.EventBus, meetingOpts...)
			mod.SetMigrationPool(st.DBMgr.Direct())
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			svc.RegisterTranscriptionJobHandler(st.JobPool)
			meetingswire.BindEvidenceBridgesInScope(s, svc, CapOntologyService, st.ApprovalSvc, st.EventBus)
			s.RegisterApprovalHook(svc)
			extruntime.Inject(s, CapOntologyService, func(child *extruntime.Scope, ontSvc *ontology.Service) error {
				actionBridge.SetOntology(ontSvc)
				child.Defer(func(context.Context) error { actionBridge.SetOntology(nil); return nil })
				return nil
			})
			extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
				svc.SetChunkIndex(ci)
				child.Defer(func(context.Context) error { svc.SetChunkIndex(nil); return nil })
				return nil
			})
			extruntime.Provide(s, CapMeetingsService, svc)
			extruntime.Provide(s, CapASRStatusProbe, apiops.ASRStatusProbe(func(pCtx context.Context, orgID string) (bool, string, string) {
				_, status := svc.ResolveASR(pCtx, orgID)
				return status.Configured, status.Source, status.Model
			}))
			extruntime.Provide(s, CapSearchEnricher, SearchEnricher(func(ss *compose.SearchService) { ss.Meetings = svc }))
			RegisterDashboardCollectorInScope(s, st.DualLedgerSvc, st.ApprovalSvc, svc)
			RegisterSpaceInUseGuardInScope(s, st.Store, "meetings", svc.HasSpaceMeetings)
			s.RegisterSearchProvider(&providers.MeetingsSearchProvider{Meetings: svc}, extruntime.WithSearchKinds("meetings"), extruntime.WithSearchPriority(75))
			s.RegisterResolver([]string{"meetings", "ext:meetings"}, &providers.MeetingsResolver{Store: st.Store, Meetings: svc})
			if st.ToolRegistry != nil {
				st.ToolRegistry.RegisterInScope(s, &toolproviders.MeetingsProvider{
					GetService:       func() *meetings.Service { return svc },
					ResolveSpaceSlug: resolveToolSpaceSlug(st),
				})
			}
			s.RegisterScheduler(extruntime.ScheduledJobSpec{
				Name: "meetings.purge_raw", Interval: 5 * time.Minute, TickTimeout: 60 * time.Second,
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
				KBVFS:    apibridge.NewKBVFS(kbVFS),
				Tables:   apibridge.NewTables(resolveService(st, CapTablesStore)),
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(meetingsHandler))
			return nil
		},
	}
}

func sliceCollab() BuiltinSlice {
	return BuiltinSlice{
		Slug:             collab.ModuleSlug,
		Manifest:         collab.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apicollab.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			mod := collab.NewModule(st.DBMgr.Pooled(), st.EventBus)
			mod.SetMigrationPool(st.DBMgr.Direct())
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			extruntime.Provide(s, CapCollabService, svc)
			extruntime.Provide(s, CapSearchEnricher, SearchEnricher(func(ss *compose.SearchService) { ss.Collab = svc }))
			checkURIAccess := func(cCtx context.Context, rawURI string, write bool) error {
				for _, r := range extruntime.Lookup(st.Container, extruntime.CapSpaceAccessResolver) {
					if r != nil {
						if err := r.CheckURIAccess(cCtx, rawURI, write); err != nil {
							return err
						}
					}
				}
				return nil
			}
			s.RegisterSearchProvider(&providers.CollabCommentsSearchProvider{
				Collab:                svc,
				CheckURIProjectAccess: checkURIAccess,
			}, extruntime.WithSearchKinds("comments"), extruntime.WithSearchPriority(50))
			if st.ToolRegistry != nil {
				st.ToolRegistry.RegisterInScope(s, &toolproviders.CollabProvider{
					GetService:       func() *collab.Service { return svc },
					ResolveSpaceSlug: resolveToolSpaceSlug(st),
				})
			}
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apicollab.Handler{
				Auth:      st.AuthSvc,
				Store:     st.Store,
				Collab:    svc,
				Approvals: st.ApprovalSvc,
				CheckURIProjectAccess: func(cCtx context.Context, rawURI string, write bool) error {
					if err := checkURIAccess(cCtx, rawURI, write); err != nil {
						return httpx.MapErr(err)
					}
					return nil
				},
				ResolveURITitle: func(rCtx context.Context, parsed extsdk.ResourceURI) string {
					if st.Container == nil {
						return ""
					}
					var principal extsdk.Principal
					if p, ok := auth.PrincipalFromContext(rCtx); ok {
						principal = extsdk.Principal{UserID: p.User.ID, OrgID: p.Org.ID, Role: p.User.Role}
					}
					if res, err := st.Container.Resolvers().Resolve(rCtx, principal, parsed); err == nil && res != nil {
						return res.Title
					}
					return ""
				},
			}))
			return nil
		},
	}
}

func sliceKBConnectors() BuiltinSlice {
	return BuiltinSlice{
		Slug:             kbconnectors.ModuleSlug,
		Manifest:         kbconnectors.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apikbconnectors.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			mod := kbconnectors.NewModule(kbconnectors.ServiceConfig{Pool: st.DBMgr.Pooled(), DirectPool: st.DBMgr.Direct(), Vault: st.Vault, BlobStore: resolveService(st, CapBlobStore), WireHub: resolveService(st, CapWireHub), Container: st.Container, EventBus: st.EventBus, AllowPrivateLAN: st.Cfg.GatewayAllowPrivateLAN})
			mod.SetMigrationPool(st.DBMgr.Direct())
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			extruntime.Provide(s, CapKBConnectorsService, svc)
			extruntime.Provide(s, CapConnectorDocReader, contracts.ConnectorDocReader(svc))
			RegisterSpaceInUseGuardInScope(s, st.Store, "kbconnectors", svc.HasSpaceBindings)
			s.RegisterSearchProvider(&kbconnectors.MirrorSearchProvider{Service: svc}, extruntime.WithSearchKinds("doc"), extruntime.WithSearchPriority(70))
			s.RegisterResolver(nil, &kbconnectors.MirrorResourceResolver{Service: svc})
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apikbconnectors.Handler{Auth: st.AuthSvc, Store: st.Store, Connectors: svc}))
			return nil
		},
	}
}

func sliceDevStudio() BuiltinSlice {
	return BuiltinSlice{
		Slug:             devstudio.ModuleSlug,
		Manifest:         devstudio.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apidevstudio.Handler{} },
		Apply: func(ctx context.Context, s *extruntime.Scope, st *BuiltinBootstrapState) error {
			logHub := resolveService(st, CapDevLogHub)
			if logHub == nil {
				logHub = devstudio.NewLogHub(devstudio.DefaultLogHubCapacity)
				extruntime.Provide(s, CapDevLogHub, logHub)
			}
			mod, err := devstudio.NewModule(devstudio.ServiceConfig{
				Pool:         st.DBMgr.Pooled(),
				DirectPool:   st.DBMgr.Direct(),
				Vault:        st.Vault,
				EventBus:     st.EventBus,
				ArtifactsDir: st.Cfg.EffectiveAppsDir(),
				LogHub:       logHub,
				Compute:      st.ComputeSvc,
			})
			if err != nil {
				return err
			}
			mod.SetMigrationPool(st.DBMgr.Direct())
			if err := bindExtensionLifecycle(ctx, st, s, mod); err != nil {
				return err
			}
			svc := mod.Service()
			extruntime.Provide(s, CapDevStudioService, svc)
			extruntime.Provide(s, extruntime.CapSkillCatalogReader, apibridge.NewSkillCatalog(svc))
			extruntime.Provide(s, CapDevStudioComputeSource, svc.Compute)
			extruntime.Provide(s, CapExtDevStudioLister, buildExtDevStudioLister(svc))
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
				Tables:         apibridge.NewTables(resolveService(st, CapTablesStore)),
				KBVFS:          apibridge.NewKBVFS(resolveService(st, CapKBVFS)),
			}
			extruntime.Inject(s, CapWorkflowsService, func(child *extruntime.Scope, wf *workflows.Service) error {
				devHandler.SetWorkflows(apibridge.NewWorkflowExport(wf))
				child.Defer(func(context.Context) error { devHandler.SetWorkflows(nil); return nil })
				return nil
			})
			extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(devHandler))
			return nil
		},
	}
}

func buildExtDevStudioLister(ds *devstudio.Service) func(context.Context, string) (apiext.DevStudioCatalogSnapshot, error) {
	return func(ctx context.Context, orgID string) (apiext.DevStudioCatalogSnapshot, error) {
		var snap apiext.DevStudioCatalogSnapshot
		if skList, err := ds.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, Limit: 200}); err == nil {
			snap.SkillsCount = len(skList)
			for _, sk := range skList {
				if sk.Enabled {
					snap.SkillsEnabled++
				}
				name := strings.TrimSpace(sk.Name)
				if name == "" {
					name = sk.Slug
				}
				snap.Items = append(snap.Items, apiext.ExtensionCatalogItem{
					Slug: sk.Slug, ID: sk.ID, Name: name, NameZH: name,
					Description: sk.Description, Version: sk.Version, Category: "skill",
					Tier: "declarative", Slots: []string{"tool"},
					Permissions: []string{}, SecretFields: []string{}, Installed: true, Enabled: sk.Enabled,
				})
			}
		}
		if mcpList, err := ds.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: orgID, Limit: 200}); err == nil {
			snap.MCPCount = len(mcpList)
			for _, srv := range mcpList {
				if srv.Enabled {
					snap.MCPEnabled++
				}
				name := strings.TrimSpace(srv.Name)
				if name == "" {
					name = srv.Slug
				}
				snap.Items = append(snap.Items, apiext.ExtensionCatalogItem{
					Slug: srv.Slug, ID: srv.ID, Name: name, NameZH: name,
					Description: srv.EndpointURL, Version: "1.0.0", Category: "mcp",
					Tier: "sidecar", Transport: srv.Transport, Slots: []string{"tool"},
					Permissions: []string{}, SecretFields: []string{}, Installed: true, Enabled: srv.Enabled,
				})
			}
		}
		if appList, err := ds.ListApps(ctx, devstudio.ListAppsFilter{OrgID: orgID}); err == nil {
			snap.AppsCount = len(appList)
		}
		return snap, nil
	}
}
