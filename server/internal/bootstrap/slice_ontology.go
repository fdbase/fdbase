package bootstrap

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apiontology "github.com/realchendahuang/fdbase/server/internal/api/ontology"
	"github.com/realchendahuang/fdbase/server/internal/compose/ontologywire"
	"github.com/realchendahuang/fdbase/server/internal/config"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
)

var (
	CapOntologyService = ontology.CapService
	CapWireHub         = extruntime.NewToken[*extwire.Hub]("mod.svc.wire_hub", "v2")
)

func sliceOntology() BuiltinSlice {
	return BuiltinSlice{
		Slug:             ontology.ModuleSlug,
		Manifest:         ontology.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiontology.Handler{} },
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var pool, directPool *pgxpool.Pool
			if st.DBMgr != nil {
				pool, directPool = st.DBMgr.Pooled(), st.DBMgr.Direct()
			}
			wireHub, _ := GetService(st.Services, CapWireHub)
			return ontology.NewPlugin(ontology.PluginConfig{
				Version:     config.Version,
				Pool:        pool,
				DirectPool:  directPool,
				EventBus:    st.EventBus,
				SkipMigrate: true,
				Approvals:   &ontologywire.ApprovalsAdapter{Approvals: st.ApprovalSvc},
				Audit:       &ontologywire.AuditAdapter{Audit: st.AuditSvc},
				Spaces:      &ontologywire.SpaceStoreAdapter{Store: st.Store, Auth: st.AuthSvc},
				WireActions: &ontologywire.WireAdapter{Hub: wireHub},
				MountHTTP: func(s *extruntime.Scope, svc *ontology.Service) error {
					extruntime.Inject(s, CapTablesStore, func(c *extruntime.Scope, ts *tables.Store) error {
						svc.SetNativeTableBackend(&ontologywire.TablesAdapter{Store: ts})
						c.Defer(func(context.Context) error { svc.SetNativeTableBackend(nil); return nil })
						return nil
					})
					extruntime.Inject(s, CapKBVFS, func(c *extruntime.Scope, vfs *kb.VFSService) error {
						svc.SetVFSAssetBackend(&ontologywire.VFSAdapter{VFS: vfs})
						c.Defer(func(context.Context) error { svc.SetVFSAssetBackend(nil); return nil })
						return nil
					})
					extruntime.Inject(s, CapCollabService, func(c *extruntime.Scope, cs *collab.Service) error {
						svc.SetCollabLinkBackend(&ontologywire.CollabAdapter{Collab: cs})
						c.Defer(func(context.Context) error { svc.SetCollabLinkBackend(nil); return nil })
						return nil
					})
					RegisterSpaceInUseGuardInScope(s, st.Store, ontology.ModuleSlug, svc.HasSpaceSchemas)
					RegisterSpaceDeleteHookInScope(s, st.Store, ontology.ModuleSlug, svc.OnSpaceDelete)
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiontology.Handler{
						Auth: st.AuthSvc, Store: st.Store, Ontology: svc,
					}))
					return nil
				},
			})
		},
	}
}
