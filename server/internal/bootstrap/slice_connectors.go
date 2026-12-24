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
					NetsecPolicy: netsec.Policy{AllowPrivateLAN: st.Cfg.GatewayAllowPrivateLAN, BlockedPorts: blockedPorts, DisableProxy: true},
				},
				MountHTTP: func(s *extruntime.Scope, svc *connectors.Service) error {
					RegisterSpaceInUseGuardInScope(s, st.Store, connectors.ModuleSlug, svc.HasSpaceConnectorSources)
					extruntime.Provide(s, CapRouteRegistrar, httpx.RouteRegistrar(&apiconnectors.Handler{Auth: st.AuthSvc, Store: st.Store, Connectors: svc}))
					return nil
				},
			})
		},
	}
}
