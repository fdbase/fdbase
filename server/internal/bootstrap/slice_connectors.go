package bootstrap

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"

	apiconnectors "github.com/fdbase/fdbase/server/internal/api/connectors"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/takeoverwire"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

var CapConnectorsService = connectors.CapService

func sliceConnectors() BuiltinSlice {
	return BuiltinSlice{
		Slug:             connectors.ModuleSlug,
		Manifest:         connectors.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiconnectors.Handler{} },
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var (
				pool, directPool *pgxpool.Pool
				blockedPorts     []int
				appVerifier      connectors.ApprovalVerifier
				wireDisp         connectors.WireDispatcher
			)
			if st.DBMgr != nil {
				pool, directPool = st.DBMgr.Pooled(), st.DBMgr.Direct()
			}
			if p := netsec.ParseListenPort(st.Cfg.Port); p > 0 {
				blockedPorts = []int{p}
			}
			if st.ApprovalSvc != nil {
				appVerifier = st.ApprovalSvc
			}
			if wh := resolveService(st, CapWireHub); wh != nil {
				wireDisp = wh
			}
			return connectors.NewPlugin(connectors.PluginConfig{
				SkipMigrate: true,
				ServiceConfig: connectors.ServiceConfig{
					Pool: pool, DirectPool: directPool, Vault: st.Vault, EventBus: st.EventBus,
					Approvals: appVerifier, Wire: wireDisp, JobPool: st.JobPool,
					NetsecPolicy:  netsec.Policy{AllowPrivateLAN: st.Cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedPorts, DisableProxy: true},
					EnableMockERP: st.Cfg.ConnectorsEnableMockERP,
				},
				MountHTTP: func(s *extruntime.Scope, svc *connectors.Service) error {
					RegisterSpaceInUseGuardInScope(s, st.Store, connectors.ModuleSlug, svc.HasSpaceConnectorSources)
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiconnectors.Handler{Auth: st.AuthSvc, Store: st.Store, Connectors: svc}))
					extruntime.Inject(s, CapTablesStore, func(child *extruntime.Scope, tblStore *tables.Store) error {
						child.Defer(takeoverwire.AttachDiscoverer(tblStore, svc))
						return nil
					})
					return nil
				},
			})
		},
	}
}
