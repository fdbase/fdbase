package bootstrap

import (
	"log/slog"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// NewCordisWireHub creates the unified ext/wire v2 Hub bound to Cordis Container & extRegistry.
func NewCordisWireHub(container *extruntime.Container, extRegistry *registry.Registry) *extwire.Hub {
	hub := extwire.NewHub(extwire.HubOptions{
		OnConnect: func(slug string, peer *extwire.Peer, _ *extwire.RegisterParams) {
			slog.Info("ext/wire v2 plugin connected", "slug", slug, "transport", peer.TransportKind())
		},
		OnHealth: func(slug string, _ *extwire.Peer, st extsdk.HealthStatus) {
			slog.Debug("ext/wire v2 plugin health heartbeat", "slug", slug, "healthy", st.Healthy, "state", st.State)
		},
		OnDisconnect: func(slug string, _ *extwire.Peer) {
			slog.Info("ext/wire v2 plugin disconnected", "slug", slug)
		},
	})
	if container != nil {
		hub.BindRuntime(extwire.BindOptions{
			Container: container,
			Registry:  extRegistry,
		})
	}
	return hub
}

// BindCordisWireApprovals connects the host L1 approvals service to hub so plugins
// calling `approval.create` over Cordis Wire create scoped L1 approval records.
func BindCordisWireApprovals(hub *extwire.Hub, approvalSvc *approvals.Service, authSvc *auth.Service, store storage.Store) {
	if hub == nil || approvalSvc == nil {
		return
	}
	hub.SetApprovalCreator(providers.NewWireApprovalCreator(approvalSvc, authSvc, store))
}
