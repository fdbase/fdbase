package main

import (
	"log/slog"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// newCordisWireHub creates the unified ext/wire v2 Hub bound to Cordis Container & extRegistry
// via extwire.Hub.BindRuntime so every external UDS / Reverse WS plugin automatically mounts
// its tools, search provider, resource resolvers, event subscriptions, UI slots, and health
// probes into a LIFO-disposed Cordis Scope.
func newCordisWireHub(container *extruntime.Container, extRegistry *registry.Registry) *extwire.Hub {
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
