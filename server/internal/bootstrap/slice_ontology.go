package bootstrap

import (
	"context"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apiontology "github.com/fdbase/fdbase/server/internal/api/ontology"
	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/config"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
)

var CapOntologyService = ontology.CapService

func sliceOntology() BuiltinSlice {
	return BuiltinSlice{
		Slug:             ontology.ModuleSlug,
		Manifest:         ontology.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiontology.Handler{} },
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			wireHub, _ := GetService(st.Services, CapWireHub)
			cfg := ontology.PluginConfig{
				Version: config.Version, EventBus: st.EventBus, SkipMigrate: true,
				Approvals:   &ontologywire.ApprovalsAdapter{Approvals: st.ApprovalSvc},
				Audit:       &ontologywire.AuditAdapter{Audit: st.AuditSvc},
				Spaces:      &ontologywire.SpaceStoreAdapter{Store: st.Store, Auth: st.AuthSvc},
				WireActions: &ontologywire.WireAdapter{Hub: wireHub},
				MountHTTP: func(s *extruntime.Scope, svc *ontology.Service) error {
					ontologywire.BindScopeBackends(s, svc, CapTablesStore, CapKBVFS, CapCollabService, st.Store, st.ApprovalSvc)
					RegisterSpaceInUseGuardInScope(s, st.Store, ontology.ModuleSlug, svc.HasSpaceSchemas)
					RegisterSpaceDeleteHookInScope(s, st.Store, ontology.ModuleSlug, svc.OnSpaceDelete)
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiontology.Handler{Auth: st.AuthSvc, Store: st.Store, Ontology: svc}))
					return nil
				},
			}
			if st.DBMgr != nil {
				cfg.Pool, cfg.DirectPool = st.DBMgr.Pooled(), st.DBMgr.Direct()
			}
			return ontology.NewPlugin(cfg)
		},
	}
}
