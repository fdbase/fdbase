package bootstrap

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"

	apiconnectors "github.com/realchendahuang/fdbase/server/internal/api/connectors"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/connectors"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

var (
	CapConnectorsService = connectors.CapService
	CapWireHub           = extruntime.NewToken[*extwire.Hub]("core.wire.hub", "v2")
)

func sliceConnectors() BuiltinSlice {
	return BuiltinSlice{
		Slug:             connectors.ModuleSlug,
		Manifest:         connectors.ManifestV2,
		OpenAPIRegistrar: func() httpx.RouteRegistrar { return &apiconnectors.Handler{} },
		BuildPlugin: func(_ context.Context, st *BuiltinBootstrapState) extruntime.Plugin {
			var blockedPorts []int
			if p := netsec.ParseListenPort(st.Cfg.Port); p > 0 {
				blockedPorts = []int{p}
			}
			var pool, directPool *pgxpool.Pool
			if st.DBMgr != nil {
				pool = st.DBMgr.Pooled()
				directPool = st.DBMgr.Direct()
			}
			var wireDisp connectors.WireDispatcher
			if wh := resolveService(st, CapWireHub); wh != nil {
				wireDisp = wh
			}
			var appVerifier connectors.ApprovalVerifier
			if st.ApprovalSvc != nil {
				appVerifier = st.ApprovalSvc
			}
			return connectors.NewPlugin(connectors.PluginConfig{
				SkipMigrate: true,
				ServiceConfig: connectors.ServiceConfig{
					Pool: pool, DirectPool: directPool, Vault: st.Vault, EventBus: st.EventBus,
					Approvals: appVerifier, Wire: wireDisp, JobPool: st.JobPool,
					NetsecPolicy: netsec.Policy{AllowPrivateLAN: st.Cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedPorts, DisableProxy: true},
				},
				MountHTTP: func(s *extruntime.Scope, svc *connectors.Service) error {
					RegisterSpaceInUseGuardInScope(s, st.Store, connectors.ModuleSlug, svc.HasSpaceConnectorSources)
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiconnectors.Handler{
						Auth:       st.AuthSvc,
						Store:      st.Store,
						Connectors: svc,
					}))
					return nil
				},
			})
		},
	}
}
